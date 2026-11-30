/**
 * E0.6 — idempotência dos EFEITOS do webhook Stripe contra Postgres LOCAL
 * (DATABASE_URL remota → skip, mesma regra de
 * `tenant-isolation.integration.test.ts`).
 *
 * Um gatilho de teste (`e06_it_*`, criado e removido aqui, só dispara para
 * as orgs sintéticas deste arquivo) em `organization_subscriptions`:
 *   - conta cada efeito COMMITADO (`e06_it_effects`, desfeito em rollback);
 *   - injeta falha (via sequência, que sobrevive ao rollback) e espera
 *     (`pg_sleep`) para abrir a janela de concorrência.
 *
 * Cenários: falha e retentativa; duas entregas simultâneas (com a reserva
 * valendo e sem ela); reserva expirada no meio; processo morto no meio da
 * transação (`pg_terminate_backend`); falha depois do efeito aplicado
 * (marca perdida + reserva órfã); replay de cada tipo de evento sem Redis.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  hostnameFromConnectionUrl,
  isDigitalOceanManagedHost,
} from "@/lib/warn-public-do-managed-hosts";

import { FakeCache, fakeStripeAdapter, stripeRequest } from "./stripe-test-kit";

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const LOCAL = isSafeLocalPostgres(process.env.DATABASE_URL);

const h = vi.hoisted(() => ({
  cache: null as unknown as InstanceType<typeof import("./stripe-test-kit").FakeCache>,
}));

vi.mock("@/lib/cache", () => ({
  cache: new Proxy(
    {},
    { get: (_t, prop: string) => (h.cache.api as Record<string, unknown>)[prop] },
  ),
}));

vi.mock("@/lib/billing/stripe", () => ({
  getStripeAdapter: async () => fakeStripeAdapter(() => Math.floor(Date.now() / 1000)),
}));

const sfx = randomBytes(4).toString("hex");
const orgIds: string[] = [];

type Db = typeof import("@/lib/prisma-base")["prismaBase"];
let db: Db;
let POST: typeof import("../route")["POST"];

async function newOrg(): Promise<string> {
  const n = orgIds.length;
  const org = await db.organization.create({
    data: { name: `E06 IT ${sfx} ${n}`, slug: `e06-it-${sfx}-${n}` },
  });
  orgIds.push(org.id);
  return org.id;
}

async function configure(org: string, opts: { failTimes?: number; sleepMs?: number }) {
  await db.$executeRawUnsafe(
    `INSERT INTO e06_it_cfg (org, fail_until, sleep_ms) VALUES ($1, $2, $3)
     ON CONFLICT (org) DO UPDATE SET fail_until = EXCLUDED.fail_until, sleep_ms = EXCLUDED.sleep_ms`,
    org,
    opts.failTimes ?? 0,
    opts.sleepMs ?? 0,
  );
  await db.$executeRawUnsafe(`SELECT setval('e06_it_seq', 1, false)`);
}

async function effects(org: string): Promise<number> {
  const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*)::bigint AS n FROM e06_it_effects WHERE org = $1`,
    org,
  );
  return Number(rows[0]?.n ?? 0);
}

async function ledgerRows(eventId: string): Promise<number> {
  return db.auditLog.count({ where: { id: `stripe:${eventId}` } });
}

/** Espera a transação do efeito ficar ativa (presa no pg_sleep do gatilho). */
async function waitEffectInFlight(): Promise<number> {
  for (let i = 0; i < 100; i++) {
    const rows = await db.$queryRawUnsafe<{ pid: number }[]>(
      `SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND state = 'active' AND query ILIKE '%organization_subscriptions%'`,
    );
    if (rows[0]) return rows[0].pid;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("transação do efeito não apareceu");
}

function subEvent(eventId: string, org: string, status = "active", created = 1_700_000_100) {
  return {
    id: eventId,
    created,
    type: "customer.subscription.updated",
    data: {
      object: {
        id: `sub_${org}`,
        status,
        customer: `cus_${org}`,
        current_period_start: 1_700_000_000,
        current_period_end: 1_702_000_000,
        cancel_at_period_end: false,
        metadata: { organization_id: org, plan_key: "pro" },
      },
    },
  };
}

const evtId = (name: string) => `evt_${name}_${sfx}`;

describe.skipIf(!LOCAL)("webhook Stripe — efeito uma vez só (Postgres local)", () => {
  beforeAll(async () => {
    ({ prismaBase: db } = await import("@/lib/prisma-base"));
    ({ POST } = await import("../route"));
    await db.$executeRawUnsafe(`CREATE SEQUENCE IF NOT EXISTS e06_it_seq`);
    await db.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS e06_it_cfg (org text PRIMARY KEY, fail_until bigint NOT NULL DEFAULT 0, sleep_ms int NOT NULL DEFAULT 0)`,
    );
    await db.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS e06_it_effects (org text NOT NULL, at timestamptz NOT NULL DEFAULT now())`,
    );
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION e06_it_fn() RETURNS trigger AS $$
      DECLARE c e06_it_cfg%ROWTYPE;
      BEGIN
        SELECT * INTO c FROM e06_it_cfg WHERE org = NEW."organizationId";
        IF FOUND THEN
          IF c.sleep_ms > 0 THEN PERFORM pg_sleep(c.sleep_ms / 1000.0); END IF;
          IF nextval('e06_it_seq') <= c.fail_until THEN
            RAISE EXCEPTION 'e06_it: falha injetada';
          END IF;
          INSERT INTO e06_it_effects (org) VALUES (NEW."organizationId");
        END IF;
        RETURN NULL;
      END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS e06_it_trg ON organization_subscriptions`);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER e06_it_trg AFTER INSERT OR UPDATE ON organization_subscriptions
       FOR EACH ROW EXECUTE FUNCTION e06_it_fn()`,
    );
  });

  afterAll(async () => {
    if (!db) return;
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS e06_it_trg ON organization_subscriptions`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS e06_it_fn()`);
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS e06_it_cfg, e06_it_effects`);
    await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS e06_it_seq`);
    await db.$disconnect();
  });

  beforeEach(() => {
    h.cache = new FakeCache();
  });

  it("falha no meio (rollback) e retentativa: aplicado uma vez", async () => {
    const org = await newOrg();
    const id = evtId("retry");
    await configure(org, { failTimes: 1 });

    const first = await POST(stripeRequest(subEvent(id, org)));
    expect(first.status).toBe(500);
    expect(await effects(org)).toBe(0);
    expect(await ledgerRows(id)).toBe(0);

    const retry = await POST(stripeRequest(subEvent(id, org)));
    expect(await retry.json()).toEqual({ ok: true });
    expect(await effects(org)).toBe(1);
    expect(await ledgerRows(id)).toBe(1);
    const sub = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
    expect(sub?.status).toBe("ACTIVE");
    expect(sub?.planKey).toBe("pro");

    const again = await POST(stripeRequest(subEvent(id, org)));
    expect(await again.json()).toEqual({ ok: true, deduped: true });
    expect(await effects(org)).toBe(1);
  });

  it("duas entregas simultâneas com a reserva valendo: a segunda recebe 409", async () => {
    const org = await newOrg();
    const id = evtId("conc409");
    await configure(org, { sleepMs: 800 });

    const a = POST(stripeRequest(subEvent(id, org)));
    await waitEffectInFlight();
    const b = await POST(stripeRequest(subEvent(id, org)));
    expect(b.status).toBe(409);
    expect((await a).status).toBe(200);

    const bRetry = await POST(stripeRequest(subEvent(id, org)));
    expect(await bRetry.json()).toEqual({ ok: true, deduped: true });
    expect(await effects(org)).toBe(1);
    expect(await ledgerRows(id)).toBe(1);
  });

  it("duas entregas simultâneas sem reserva (Redis fora, réplicas distintas): o banco serializa", async () => {
    const org = await newOrg();
    const id = evtId("concnoredis");
    await configure(org, { sleepMs: 800 });
    h.cache.claimAlwaysWins = true;
    h.cache.dropSets = true;

    const [ra, rb] = await Promise.all([
      POST(stripeRequest(subEvent(id, org))),
      POST(stripeRequest(subEvent(id, org))),
    ]);
    const bodies = [await ra.json(), await rb.json()];
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect(bodies).toContainEqual({ ok: true });
    expect(bodies).toContainEqual({ ok: true, alreadyApplied: true });
    expect(await effects(org)).toBe(1);
    expect(await ledgerRows(id)).toBe(1);
  });

  it("reserva expira no meio do processamento: a segunda entrega entra e não reaplica", async () => {
    const org = await newOrg();
    const id = evtId("expired");
    await configure(org, { sleepMs: 800 });

    const a = POST(stripeRequest(subEvent(id, org)));
    await waitEffectInFlight();
    // 61 s depois, no relógio da reserva: ela expirou com A ainda rodando.
    h.cache.now = () => Date.now() + 61_000;
    const b = POST(stripeRequest(subEvent(id, org)));
    const [ra, rb] = await Promise.all([a, b]);
    expect(await ra.json()).toEqual({ ok: true });
    expect(await rb.json()).toEqual({ ok: true, alreadyApplied: true });
    expect(await effects(org)).toBe(1);
    expect(await ledgerRows(id)).toBe(1);
  });

  it("processo morre no meio da transação: nem efeito nem marca; retentativa após a reserva expirar aplica uma vez", async () => {
    const org = await newOrg();
    const id = evtId("crash");
    await configure(org, { sleepMs: 3000 });
    // Processo morto não solta a reserva.
    h.cache.dropDels = true;

    const a = POST(stripeRequest(subEvent(id, org)));
    const pid = await waitEffectInFlight();
    await db.$executeRawUnsafe(`SELECT pg_terminate_backend($1)`, pid);
    const ra = await a;
    expect(ra.status).toBe(500);
    expect(await effects(org)).toBe(0);
    expect(await ledgerRows(id)).toBe(0);
    expect(await db.organizationSubscription.findUnique({ where: { organizationId: org } })).toBeNull();
    expect(await h.cache.api.get(`stripe:event:v2:${id}:applied`)).toBeUndefined();

    // Reserva órfã: retentativa imediata leva 409.
    h.cache.dropDels = false;
    await configure(org, { sleepMs: 0 });
    expect((await POST(stripeRequest(subEvent(id, org)))).status).toBe(409);

    // Depois do TTL da reserva.
    h.cache.now = () => Date.now() + 61_000;
    const retry = await POST(stripeRequest(subEvent(id, org)));
    expect(await retry.json()).toEqual({ ok: true });
    expect(await effects(org)).toBe(1);
    expect(await ledgerRows(id)).toBe(1);
  });

  it("falha depois do efeito aplicado (marca não gravou, reserva órfã): retentativa não reaplica", async () => {
    const org = await newOrg();
    const id = evtId("aftercommit");
    await configure(org, {});
    h.cache.dropSets = true;
    h.cache.dropDels = true;

    const first = await POST(stripeRequest(subEvent(id, org)));
    expect(first.status).toBe(200);
    expect(await effects(org)).toBe(1);
    expect(await h.cache.api.get(`stripe:event:v2:${id}:applied`)).toBeUndefined();

    h.cache.dropSets = false;
    h.cache.dropDels = false;
    h.cache.now = () => Date.now() + 61_000;
    // Mesmo evento, payload igual; um update de status diferente no meio não
    // seria reaplicado por este id.
    const retry = await POST(stripeRequest(subEvent(id, org)));
    expect(await retry.json()).toEqual({ ok: true, alreadyApplied: true });
    expect(await effects(org)).toBe(1);
    expect(await ledgerRows(id)).toBe(1);
    expect(await h.cache.api.get(`stripe:event:v2:${id}:applied`)).toBe(true);
  });

  it("cada tipo de evento, entregue 3 vezes sem Redis, aplica uma vez", async () => {
    const org = await newOrg();
    h.cache.claimAlwaysWins = true;
    h.cache.dropSets = true;
    await configure(org, {});

    const created = {
      ...subEvent(evtId("t_created"), org, "active", 1_700_000_100),
      type: "customer.subscription.created",
    };
    const stripeSub = created.data.object.id;
    const failed = {
      id: evtId("t_failed"),
      created: 1_700_000_200,
      type: "invoice.payment_failed",
      data: { object: { subscription: stripeSub, attempt_count: 1 } },
    };
    const succeeded = {
      id: evtId("t_succeeded"),
      created: 1_700_000_300,
      type: "invoice.payment_succeeded",
      data: { object: { subscription: stripeSub } },
    };
    const deleted = {
      id: evtId("t_deleted"),
      created: 1_700_000_400,
      type: "customer.subscription.deleted",
      data: { object: { id: stripeSub, metadata: { organization_id: org } } },
    };

    const expected: Array<[object & { id: string }, string, number]> = [
      [created, "ACTIVE", 1],
      [failed, "PAST_DUE", 2],
      [succeeded, "ACTIVE", 3],
      [deleted, "CANCELED", 4],
    ];
    for (const [evt, status, n] of expected) {
      for (let i = 0; i < 3; i++) {
        const res = await POST(stripeRequest(evt));
        expect(res.status).toBe(200);
      }
      const sub = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
      expect(sub?.status).toBe(status);
      expect(await effects(org)).toBe(n);
      expect(await ledgerRows(evt.id)).toBe(1);
    }
    const audit = await db.auditLog.findMany({
      where: { organizationId: org },
      select: { action: true },
      orderBy: { createdAt: "asc" },
    });
    expect(audit.map((a) => a.action)).toEqual([
      "subscription_updated",
      "payment_failed",
      "payment_succeeded",
      "subscription_canceled",
    ]);
  });

  it("org do metadata inexistente: 200 sem efeito nem marca (antes: FK → 500 em loop)", async () => {
    const id = evtId("noorg");
    const res = await POST(stripeRequest(subEvent(id, `org_inexistente_${sfx}`)));
    expect(await res.json()).toEqual({ ok: true });
    expect(await ledgerRows(id)).toBe(0);
  });

  describe("ordem entre eventos diferentes", () => {
    it("retentativa tardia de update antigo depois do cancelamento não reativa", async () => {
      const org = await newOrg();
      await configure(org, {});
      const oldUpdate = subEvent(evtId("o1_old"), org, "active", 1_700_000_100);
      const newUpdate = subEvent(evtId("o1_new"), org, "past_due", 1_700_000_200);
      const deleted = {
        id: evtId("o1_del"),
        created: 1_700_000_300,
        type: "customer.subscription.deleted",
        data: { object: { id: `sub_${org}`, metadata: { organization_id: org } } },
      };
      await configure(org, { failTimes: 1 });
      expect((await POST(stripeRequest(oldUpdate))).status).toBe(500); // falhou
      expect(await (await POST(stripeRequest(newUpdate))).json()).toEqual({ ok: true });
      expect(await (await POST(stripeRequest(deleted))).json()).toEqual({ ok: true });
      // Retentativa do Stripe do evento que falhou, agora fora de ordem.
      expect(await (await POST(stripeRequest(oldUpdate))).json()).toEqual({ ok: true, stale: true });
      const sub = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
      expect(sub?.status).toBe("CANCELED");
      expect(sub?.planKey).toBe("free");
      expect(await effects(org)).toBe(2);
      const stale = await db.auditLog.findUnique({ where: { id: `stripe:${oldUpdate.id}` } });
      expect(stale?.action).toBe("stripe_event_ignored_stale");
      // Mais retentativas do velho: continua sem efeito.
      expect((await POST(stripeRequest(oldUpdate))).status).toBe(200);
      expect(await effects(org)).toBe(2);
    });

    it("cancelamento antes da criação local: a criação mais velha não cria assinatura ativa", async () => {
      const org = await newOrg();
      await configure(org, {});
      const deleted = {
        id: evtId("o2_del"),
        created: 1_700_000_300,
        type: "customer.subscription.deleted",
        data: { object: { id: `sub_${org}`, metadata: { organization_id: org } } },
      };
      expect(await (await POST(stripeRequest(deleted))).json()).toEqual({ ok: true });
      expect(await ledgerRows(deleted.id)).toBe(1);
      const created = {
        ...subEvent(evtId("o2_created"), org, "active", 1_700_000_100),
        type: "customer.subscription.created",
      };
      expect(await (await POST(stripeRequest(created))).json()).toEqual({ ok: true, stale: true });
      expect(await db.organizationSubscription.findUnique({ where: { organizationId: org } })).toBeNull();
      // Assinatura nova, mais recente que o cancelamento, entra normalmente.
      const resub = subEvent(evtId("o2_resub"), org, "active", 1_700_000_400);
      expect(await (await POST(stripeRequest(resub))).json()).toEqual({ ok: true });
      const sub = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
      expect(sub?.status).toBe("ACTIVE");
    });

    it("evento novo e velho simultâneos na mesma org: o lock serializa e o novo vence", async () => {
      const org = await newOrg();
      await configure(org, { sleepMs: 800 });
      const newer = subEvent(evtId("o3_new"), org, "past_due", 1_700_000_200);
      const older = subEvent(evtId("o3_old"), org, "active", 1_700_000_100);
      const a = POST(stripeRequest(newer));
      await waitEffectInFlight();
      const b = POST(stripeRequest(older));
      const [ra, rb] = await Promise.all([a, b]);
      expect(await ra.json()).toEqual({ ok: true });
      expect(await rb.json()).toEqual({ ok: true, stale: true });
      const sub = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
      expect(sub?.status).toBe("PAST_DUE");
      expect(await effects(org)).toBe(1);
    });
  });
});
