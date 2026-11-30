/**
 * E0.6 — matriz EFEITO × CENÁRIO contra Postgres LOCAL (DATABASE_URL remota →
 * skip). Cada efeito que a rota sabe aplicar passa pelos mesmos 7 cenários:
 *
 *   1. duas entregas concorrentes (sem reserva: Redis fora, réplicas distintas)
 *   2. retry depois de 5xx (falha no meio, rollback)
 *   3. queda entre a aplicação do efeito e o commit da marca (backend morto
 *      com o efeito e a linha do ledger escritos e não commitados)
 *   4. queda depois do commit e antes da marca no Redis (marca perdida,
 *      reserva órfã)
 *   5. queda depois da marca no Redis e antes da resposta (reserva órfã)
 *   6. reserva expirada com a 1ª entrega ainda no banco
 *   7. evento fora de ordem (o efeito chega depois de um evento mais novo)
 *
 * "Efeito" = escrita commitada em `organization_subscriptions`, contada pelo
 * gatilho de `stripe-db-kit.ts` (tag `mx`), mais a linha `stripe:<id>` do
 * ledger. Aceite de cada cenário: exatamente 1 efeito commitado e 1 linha de
 * ledger para o evento (ou 0 efeitos e `stale` no 7), e o estado esperado.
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

type Db = typeof import("@/lib/prisma-base")["prismaBase"];
let db: Db;
let POST: typeof import("../route")["POST"];
let kit: ReturnType<typeof dbFaultKit>;
const sfx = randomBytes(4).toString("hex");
const orgIds: string[] = [];
let seq = 0;

type Status = "ACTIVE" | "TRIALING" | "PAST_DUE" | "UNPAID" | "CANCELED";

function subObject(org: string, status: string) {
  return {
    id: `sub_${org}`,
    status,
    customer: `cus_${org}`,
    current_period_start: 1_700_000_000,
    current_period_end: 1_702_000_000,
    cancel_at_period_end: false,
    metadata: { organization_id: org, plan_key: "pro" },
  };
}

/** Os efeitos da rota. `seed` = estado anterior (assinatura TRIALING em T=100). */
const EFFECTS: Array<{
  name: string;
  seed: boolean;
  event: (org: string, id: string, created: number) => object;
  expected: Status;
}> = [
  {
    name: "subscription.created (upsert, cria a linha)",
    seed: false,
    event: (org, id, created) => ({
      id, created, type: "customer.subscription.created",
      data: { object: subObject(org, "active") },
    }),
    expected: "ACTIVE",
  },
  {
    name: "subscription.updated (upsert)",
    seed: true,
    event: (org, id, created) => ({
      id, created, type: "customer.subscription.updated",
      data: { object: subObject(org, "past_due") },
    }),
    expected: "PAST_DUE",
  },
  {
    name: "subscription.deleted (cancela)",
    seed: true,
    event: (org, id, created) => ({
      id, created, type: "customer.subscription.deleted",
      data: { object: { id: `sub_${org}`, metadata: { organization_id: org } } },
    }),
    expected: "CANCELED",
  },
  {
    name: "invoice.payment_failed (status)",
    seed: true,
    event: (org, id, created) => ({
      id, created, type: "invoice.payment_failed",
      data: { object: { subscription: `sub_${org}`, attempt_count: 3 } },
    }),
    expected: "UNPAID",
  },
  {
    name: "invoice.payment_succeeded (status)",
    seed: true,
    event: (org, id, created) => ({
      id, created, type: "invoice.payment_succeeded",
      data: { object: { subscription: `sub_${org}` } },
    }),
    expected: "ACTIVE",
  },
];

async function setup(seed: boolean) {
  const n = seq++;
  const org = (
    await db.organization.create({ data: { name: `E06 MX ${sfx} ${n}`, slug: `e06-mx-${sfx}-${n}` } })
  ).id;
  orgIds.push(org);
  await kit.configure(org, {});
  if (seed) {
    const seedEvt = {
      id: `evt_mx_seed_${sfx}_${n}`,
      created: 1_700_000_100,
      type: "customer.subscription.created",
      data: { object: subObject(org, "trialing") },
    };
    expect(await (await POST(stripeRequest(seedEvt))).json()).toEqual({ ok: true });
  }
  const base = await kit.effects(org);
  const id = `evt_mx_${sfx}_${n}`;
  return {
    org,
    id,
    /** Efeitos commitados por ESTE evento (descontado o seed). */
    delta: async () => (await kit.effects(org)) - base,
    ledger: () => db.auditLog.count({ where: { id: `stripe:${id}` } }),
    status: async () =>
      (await db.organizationSubscription.findUnique({ where: { organizationId: org } }))?.status ?? null,
    seedStatus: seed ? ("TRIALING" as Status) : null,
  };
}

describe.skipIf(!LOCAL)("matriz efeito × cenário (Postgres local)", () => {
  beforeAll(async () => {
    ({ prismaBase: db } = await import("@/lib/prisma-base"));
    ({ POST } = await import("../route"));
    kit = dbFaultKit(db, "mx");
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

  describe.each(EFFECTS)("$name", (fx) => {
    const T = 1_700_000_200;

    it("1. duas entregas concorrentes → 1 efeito", async () => {
      const c = await setup(fx.seed);
      await kit.configure(c.org, { sleepMs: 600 });
      h.cache.claimAlwaysWins = true;
      h.cache.dropSets = true;
      const evt = fx.event(c.org, c.id, T);
      const [ra, rb] = await Promise.all([POST(stripeRequest(evt)), POST(stripeRequest(evt))]);
      const bodies = [await ra.json(), await rb.json()];
      expect(bodies).toContainEqual({ ok: true });
      expect(bodies).toContainEqual({ ok: true, alreadyApplied: true });
      expect(await c.delta()).toBe(1);
      expect(await c.ledger()).toBe(1);
      expect(await c.status()).toBe(fx.expected);
    });

    it("2. retry depois de 5xx → 0 efeitos na falha, 1 no retry", async () => {
      const c = await setup(fx.seed);
      await kit.configure(c.org, { failTimes: 1 });
      const evt = fx.event(c.org, c.id, T);
      expect((await POST(stripeRequest(evt))).status).toBe(500);
      expect(await c.delta()).toBe(0);
      expect(await c.ledger()).toBe(0);
      expect(await c.status()).toBe(c.seedStatus);
      expect(await (await POST(stripeRequest(evt))).json()).toEqual({ ok: true });
      expect(await (await POST(stripeRequest(evt))).json()).toEqual({ ok: true, deduped: true });
      expect(await c.delta()).toBe(1);
      expect(await c.ledger()).toBe(1);
      expect(await c.status()).toBe(fx.expected);
    });

    it("3. queda entre o efeito e o commit da marca → nada persiste; retry após TTL aplica 1", async () => {
      const c = await setup(fx.seed);
      await kit.configure(c.org, { sleepMs: 3000 });
      h.cache.dropDels = true; // processo morto não solta a reserva
      const evt = fx.event(c.org, c.id, T);
      const a = POST(stripeRequest(evt));
      // Efeito e linha do ledger já escritos na transação; o gatilho segura antes do commit.
      const pid = await kit.waitEffectInFlight(c.org);
      await db.$executeRawUnsafe(`SELECT pg_terminate_backend($1)`, pid);
      expect((await a).status).toBe(500);
      expect(await c.delta()).toBe(0);
      expect(await c.ledger()).toBe(0);
      expect(await c.status()).toBe(c.seedStatus);
      h.cache.dropDels = false;
      await kit.configure(c.org, {});
      expect((await POST(stripeRequest(evt))).status).toBe(409); // reserva órfã
      h.cache.now = () => Date.now() + 61_000;
      expect(await (await POST(stripeRequest(evt))).json()).toEqual({ ok: true });
      expect(await c.delta()).toBe(1);
      expect(await c.ledger()).toBe(1);
      expect(await c.status()).toBe(fx.expected);
    });

    it("4. queda depois do commit e antes da marca no Redis → retry não reaplica", async () => {
      const c = await setup(fx.seed);
      h.cache.dropSets = true;
      h.cache.dropDels = true;
      const evt = fx.event(c.org, c.id, T);
      await POST(stripeRequest(evt)); // resposta irrelevante: o processo "morreu"
      expect(await c.delta()).toBe(1);
      expect(await h.cache.api.get(`stripe:event:v2:${c.id}:applied`)).toBeUndefined();
      h.cache.dropSets = false;
      h.cache.dropDels = false;
      h.cache.now = () => Date.now() + 61_000;
      expect(await (await POST(stripeRequest(evt))).json()).toEqual({ ok: true, alreadyApplied: true });
      expect(await c.delta()).toBe(1);
      expect(await c.ledger()).toBe(1);
      expect(await c.status()).toBe(fx.expected);
    });

    it("5. queda depois da marca e antes da resposta → retry imediato é deduped (não 409)", async () => {
      const c = await setup(fx.seed);
      h.cache.dropDels = true; // marca gravada; reserva ficou (processo morreu antes de apagá-la e responder)
      const evt = fx.event(c.org, c.id, T);
      await POST(stripeRequest(evt));
      expect(await h.cache.api.get(`stripe:event:v2:${c.id}:applied`)).toBe(true);
      expect(await h.cache.api.getText(`stripe:event:v2:${c.id}:processing`)).toBeTruthy();
      h.cache.dropDels = false;
      expect(await (await POST(stripeRequest(evt))).json()).toEqual({ ok: true, deduped: true });
      expect(await c.delta()).toBe(1);
      expect(await c.ledger()).toBe(1);
      expect(await c.status()).toBe(fx.expected);
    });

    it("6. reserva expirada com a 1ª entrega no banco → 1 efeito", async () => {
      const c = await setup(fx.seed);
      await kit.configure(c.org, { sleepMs: 600 });
      const evt = fx.event(c.org, c.id, T);
      const a = POST(stripeRequest(evt));
      await kit.waitEffectInFlight(c.org);
      h.cache.now = () => Date.now() + 61_000;
      const b = POST(stripeRequest(evt));
      const bodies = [await (await a).json(), await (await b).json()];
      expect(bodies).toContainEqual({ ok: true });
      expect(bodies).toContainEqual({ ok: true, alreadyApplied: true });
      expect(await c.delta()).toBe(1);
      expect(await c.ledger()).toBe(1);
      expect(await c.status()).toBe(fx.expected);
    });

    it("7. fora de ordem: chega depois de um evento mais novo → stale, 0 efeitos", async () => {
      const c = await setup(fx.seed);
      // Evento mais novo (T+100) muda o estado para algo distinto do esperado.
      const newer = {
        id: `${c.id}_newer`,
        created: T + 100,
        type: "customer.subscription.updated",
        data: { object: subObject(c.org, fx.expected === "ACTIVE" ? "past_due" : "active") },
      };
      expect(await (await POST(stripeRequest(newer))).json()).toEqual({ ok: true });
      const after = await c.status();
      const base = await c.delta();
      const res = await POST(stripeRequest(fx.event(c.org, c.id, T)));
      expect(await res.json()).toEqual({ ok: true, stale: true });
      expect((await c.delta()) - base).toBe(0);
      expect(await c.status()).toBe(after);
      const row = await db.auditLog.findUnique({ where: { id: `stripe:${c.id}` } });
      expect(row?.action).toBe("stripe_event_ignored_stale");
      // Retentativas do atrasado continuam sem efeito.
      h.cache = new FakeCache();
      await POST(stripeRequest(fx.event(c.org, c.id, T)));
      expect((await c.delta()) - base).toBe(0);
    });
  });
});
