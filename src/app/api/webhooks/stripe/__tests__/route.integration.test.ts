/**
 * E0.6 — idempotência dos EFEITOS do webhook Stripe contra Postgres LOCAL
 * (DATABASE_URL remota → skip, mesma regra de
 * `tenant-isolation.integration.test.ts`).
 *
 * Um gatilho de teste (`e06_it_*`, de `stripe-db-kit.ts`, criado e removido
 * aqui, só dispara para as orgs sintéticas deste arquivo) em
 * `organization_subscriptions`:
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

import { dbFaultKit } from "./stripe-db-kit";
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
let kit: ReturnType<typeof dbFaultKit>;
const configure: ReturnType<typeof dbFaultKit>["configure"] = (o, x) => kit.configure(o, x);
const effects: ReturnType<typeof dbFaultKit>["effects"] = (o) => kit.effects(o);
const waitEffectInFlight = (org: string) => kit.waitEffectInFlight(org);

async function newOrg(): Promise<string> {
  const n = orgIds.length;
  const org = await db.organization.create({
    data: { name: `E06 IT ${sfx} ${n}`, slug: `e06-it-${sfx}-${n}` },
  });
  orgIds.push(org.id);
  return org.id;
}

async function ledgerRows(eventId: string): Promise<number> {
  return db.auditLog.count({ where: { id: `stripe:${eventId}` } });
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
    kit = dbFaultKit(db, "it");
    await kit.install();
  });

  afterAll(async () => {
    if (!db) return;
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
    await kit.uninstall();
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
    await waitEffectInFlight(org);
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
    await waitEffectInFlight(org);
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
    const pid = await waitEffectInFlight(org);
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

  it("org do metadata inexistente: 503 sem marca; quando a org existe, a retentativa aplica", async () => {
    const id = evtId("noorg");
    const lateOrg = `e06-late-${sfx}`;
    const first = await POST(stripeRequest(subEvent(id, lateOrg)));
    expect(first.status).toBe(503);
    expect(await first.json()).toEqual({ error: "organization not found", code: "ORG_NOT_FOUND" });
    expect(await ledgerRows(id)).toBe(0);
    expect(await h.cache.api.get(`stripe:event:v2:${id}:applied`)).toBeUndefined();
    // Erro transitório (corrida/restauração): a org aparece e o Stripe retenta.
    await db.organization.create({
      data: { id: lateOrg, name: `E06 IT ${sfx} late`, slug: `e06-it-${sfx}-late` },
    });
    orgIds.push(lateOrg);
    const retry = await POST(stripeRequest(subEvent(id, lateOrg)));
    expect(await retry.json()).toEqual({ ok: true });
    expect((await db.organizationSubscription.findUnique({ where: { organizationId: lateOrg } }))?.status).toBe("ACTIVE");
  });

  describe("tenant: metadata não reatribui vínculo existente", () => {
    it("assinatura de outra org no metadata desta → quarentena, nenhuma das duas muda", async () => {
      const orgA = await newOrg();
      const orgB = await newOrg();
      await configure(orgA, {});
      await configure(orgB, {});
      const legitA = subEvent(evtId("tA"), orgA, "active", 1_700_000_100);
      expect(await (await POST(stripeRequest(legitA))).json()).toEqual({ ok: true });
      // Mesmo sub/cliente de A, mas metadata aponta B (metadata errado/manipulado).
      const hijack = {
        ...subEvent(evtId("tHijack"), orgB, "past_due", 1_700_000_500),
        data: { object: { ...legitA.data.object, status: "past_due", metadata: { organization_id: orgB, plan_key: "pro" } } },
      };
      expect(await (await POST(stripeRequest(hijack))).json()).toEqual({ ok: true, quarantined: true });
      expect((await db.organizationSubscription.findUnique({ where: { organizationId: orgA } }))?.status).toBe("ACTIVE");
      expect(await db.organizationSubscription.findUnique({ where: { organizationId: orgB } })).toBeNull();
      const q = await db.auditLog.findUnique({ where: { id: `stripe:${hijack.id}` } });
      expect(q?.action).toBe("stripe_event_quarantined");
      expect((q?.metadata as { reason?: string }).reason).toBe("stripe_ids_bound_to_other_org");
      // A quarentena (created 500) não envenena a ordem de B: evento legítimo mais velho entra.
      const legitB = subEvent(evtId("tB"), orgB, "active", 1_700_000_200);
      expect(await (await POST(stripeRequest(legitB))).json()).toEqual({ ok: true });
      expect(await effects(orgB)).toBe(1);
    });

    it("org já vinculada a outro cliente → quarentena, vínculo intacto", async () => {
      const org = await newOrg();
      await configure(org, {});
      expect(await (await POST(stripeRequest(subEvent(evtId("c1"), org)))).json()).toEqual({ ok: true });
      const other = subEvent(evtId("c2"), org, "active", 1_700_000_300);
      other.data.object.customer = `cus_outro_${sfx}`;
      other.data.object.id = `sub_outro_${sfx}`;
      expect(await (await POST(stripeRequest(other))).json()).toEqual({ ok: true, quarantined: true });
      const sub = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
      expect(sub?.stripeCustomerId).toBe(`cus_${org}`);
      expect(sub?.stripeSubscriptionId).toBe(`sub_${org}`);
      expect(await effects(org)).toBe(1);
    });
  });

  it("troca de assinatura: o fim da antiga não derruba a nova e não conta na ordem", async () => {
    const org = await newOrg();
    await configure(org, {});
    const oldSub = subEvent(evtId("sw_old"), org, "active", 1_700_000_100);
    oldSub.data.object.id = `sub_old_${sfx}`;
    expect(await (await POST(stripeRequest(oldSub))).json()).toEqual({ ok: true });
    const newSub = subEvent(evtId("sw_new"), org, "active", 1_700_000_200);
    newSub.data.object.id = `sub_new_${sfx}`;
    expect(await (await POST(stripeRequest(newSub))).json()).toEqual({ ok: true });
    const oldDeleted = {
      id: evtId("sw_old_del"),
      created: 1_700_000_300,
      type: "customer.subscription.deleted",
      data: { object: { id: `sub_old_${sfx}`, metadata: { organization_id: org } } },
    };
    expect(await (await POST(stripeRequest(oldDeleted))).json()).toEqual({ ok: true, ignored: "other_subscription" });
    const oldCanceledUpdate = subEvent(evtId("sw_old_upd"), org, "canceled", 1_700_000_400);
    oldCanceledUpdate.data.object.id = `sub_old_${sfx}`;
    expect(await (await POST(stripeRequest(oldCanceledUpdate))).json()).toEqual({ ok: true, ignored: "other_subscription" });
    let sub = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
    expect(sub?.status).toBe("ACTIVE");
    expect(sub?.stripeSubscriptionId).toBe(`sub_new_${sfx}`);
    // Atualização da nova com created entre a criação dela e os eventos ignorados: aplica.
    const newUpd = subEvent(evtId("sw_new_upd"), org, "past_due", 1_700_000_250);
    newUpd.data.object.id = `sub_new_${sfx}`;
    expect(await (await POST(stripeRequest(newUpd))).json()).toEqual({ ok: true });
    sub = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
    expect(sub?.status).toBe("PAST_DUE");
  });

  it("ledger guarda só identificadores e estado (minimização, P0-2)", async () => {
    const allowed = new Set([
      "planKey", "status", "stripeSubId", "attemptCount", "newStatus", "disposition",
      "skippedAction", "reason", "stripeEventId", "stripeEventType", "stripeEventCreated",
    ]);
    const rows = await db.auditLog.findMany({
      where: { organizationId: { in: orgIds }, id: { startsWith: "stripe:" } },
      select: { metadata: true, before: true, after: true, actorId: true, actorEmail: true, ip: true, userAgent: true },
    });
    expect(rows.length).toBeGreaterThan(10);
    for (const r of rows) {
      expect([r.before, r.after, r.actorId, r.actorEmail, r.ip, r.userAgent]).toEqual([null, null, null, null, null, null]);
      for (const k of Object.keys(r.metadata as object)) expect(allowed).toContain(k);
    }
  });

  it("transição v1: evento já aplicado pelo código antigo (sem ledger, com chave v1) reprocessa sem mudar o estado", async () => {
    const org = await newOrg();
    await configure(org, {});
    const created = subEvent(evtId("v1_created"), org, "active", 1_700_000_100);
    const failed = {
      id: evtId("v1_failed"),
      created: 1_700_000_200,
      type: "invoice.payment_failed",
      data: { object: { subscription: `sub_${org}`, attempt_count: 3 } },
    };
    const o = created.data.object;
    // Estado deixado pelo código antigo: assinatura gravada, auditoria com id aleatório, chave v1.
    await db.organizationSubscription.create({
      data: {
        organizationId: org, planKey: "pro", status: "UNPAID", stripeCustomerId: o.customer,
        stripeSubscriptionId: o.id, currentPeriodStart: new Date(o.current_period_start * 1000),
        currentPeriodEnd: new Date(o.current_period_end * 1000), cancelAtPeriodEnd: false,
      },
    });
    await h.cache.api.set(`stripe:event:${failed.id}`, true, 60);
    const before = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
    // Redelivery do último evento aplicado pelo código antigo.
    expect(await (await POST(stripeRequest(failed))).json()).toEqual({ ok: true });
    const after = await db.organizationSubscription.findUnique({ where: { organizationId: org } });
    expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null });
    // E uma redelivery mais velha (já aplicada antes) agora sai como stale, sem regredir o status.
    expect(await (await POST(stripeRequest(created))).json()).toEqual({ ok: true, stale: true });
    expect((await db.organizationSubscription.findUnique({ where: { organizationId: org } }))?.status).toBe("UNPAID");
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
      await waitEffectInFlight(org);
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
