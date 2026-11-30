/**
 * E0.6 — protocolo do webhook Stripe: assinatura, replay, reserva e
 * "processado só depois do efeito". O banco é falso aqui (só conta
 * transações); o efeito "uma vez só" contra Postgres real está em
 * `route.integration.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FakeCache, fakeStripeAdapter, sign, stripeRequest } from "./stripe-test-kit";

const h = vi.hoisted(() => ({
  cache: null as unknown as InstanceType<typeof import("./stripe-test-kit").FakeCache>,
  /** Próximos resultados de `createMany` do ledger (1 = efeito novo, 0 = já aplicado). */
  ledgerCounts: [] as number[],
  failNext: 0,
  upserts: 0,
  ledgerHistory: [] as Array<{ metadata: unknown }>,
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

vi.mock("@/lib/prisma-base", () => {
  const tx = {
    auditLog: {
      findMany: vi.fn(async () => h.ledgerHistory),
      createMany: vi.fn(async () => ({ count: h.ledgerCounts.shift() ?? 1 })),
    },
    organizationSubscription: {
      upsert: vi.fn(async () => {
        if (h.failNext > 0) {
          h.failNext--;
          throw new Error("db down");
        }
        h.upserts++;
        return {};
      }),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
    },
    organization: { findUnique: vi.fn(async () => ({ id: "org_1" })) },
    $executeRaw: vi.fn(async () => 0),
  };
  return {
    prismaBase: { $transaction: async (cb: (t: typeof tx) => unknown) => cb(tx) },
  };
});

import { POST } from "../route";

function subEvent(id = "evt_1", created = 1_700_000_100) {
  return {
    id,
    created,
    type: "customer.subscription.updated",
    data: {
      object: {
        id: "sub_1",
        status: "active",
        customer: "cus_1",
        current_period_start: 1_700_000_000,
        current_period_end: 1_702_000_000,
        cancel_at_period_end: false,
        metadata: { organization_id: "org_1", plan_key: "pro" },
      },
    },
  };
}

beforeEach(() => {
  h.cache = new FakeCache();
  h.ledgerCounts = [];
  h.failNext = 0;
  h.upserts = 0;
  h.ledgerHistory = [];
});

describe("assinatura e replay", () => {
  it("Stripe desligado (stub) → 503, não 200: o evento fica na retentativa", async () => {
    const stripeMod = await import("@/lib/billing/stripe");
    const spy = vi
      .spyOn(stripeMod, "getStripeAdapter")
      .mockResolvedValueOnce({ ...fakeStripeAdapter(() => 0), enabled: false } as never);
    const res = await POST(stripeRequest(subEvent()));
    expect(res.status).toBe(503);
    expect(h.upserts).toBe(0);
    spy.mockRestore();
  });

  it.each([
    ["300 s no passado", -300, 200],
    ["301 s no passado", -301, 400],
    ["300 s no futuro", 300, 200],
    ["301 s no futuro", 301, 400],
  ])("fronteira do timestamp: %s", async (_label, delta, expected) => {
    const stripeMod = await import("@/lib/billing/stripe");
    const spy = vi.spyOn(stripeMod, "getStripeAdapter").mockResolvedValueOnce({
      ...fakeStripeAdapter(() => 0),
      verifyWebhook: (raw: string) => JSON.parse(raw),
    } as never);
    const now = 1_800_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    const res = await POST(stripeRequest(subEvent(), { tSec: now + delta }));
    expect(res.status).toBe(expected);
    dateSpy.mockRestore();
    spy.mockRestore();
  });

  it.each([
    ["sem t", "v1=abc"],
    ["t não numérico", "t=abc,v1=abc"],
  ])("cabeçalho com %s → 400 mesmo com verificador permissivo", async (_l, header) => {
    const stripeMod = await import("@/lib/billing/stripe");
    const spy = vi.spyOn(stripeMod, "getStripeAdapter").mockResolvedValueOnce({
      ...fakeStripeAdapter(() => 0),
      verifyWebhook: (raw: string) => JSON.parse(raw),
    } as never);
    const res = await POST(stripeRequest(subEvent(), { signature: header }));
    expect(res.status).toBe(400);
    expect(h.upserts).toBe(0);
    spy.mockRestore();
  });

  it("sem cabeçalho → 400", async () => {
    const res = await POST(
      new Request("http://localhost/x", { method: "POST", body: "{}" }),
    );
    expect(res.status).toBe(400);
  });

  it("assinatura inválida → 401, sem efeito nem marca", async () => {
    const body = JSON.stringify(subEvent());
    const res = await POST(
      stripeRequest(subEvent(), { signature: sign(body, Math.floor(Date.now() / 1000), "outro") }),
    );
    expect(res.status).toBe(401);
    expect(h.upserts).toBe(0);
    expect(h.cache.store.size).toBe(0);
  });

  it("replay com timestamp velho (assinatura válida para aquele t) → recusado, sem efeito", async () => {
    const old = Math.floor(Date.now() / 1000) - 301;
    const res = await POST(stripeRequest(subEvent(), { tSec: old }));
    expect([400, 401]).toContain(res.status);
    expect(h.upserts).toBe(0);
    expect(h.cache.store.size).toBe(0);
  });

  it("a rota recusa t fora da tolerância mesmo se o verificador aceitar", async () => {
    const stripeMod = await import("@/lib/billing/stripe");
    const spy = vi.spyOn(stripeMod, "getStripeAdapter").mockResolvedValueOnce({
      ...fakeStripeAdapter(() => 0),
      // Verificador permissivo (outro padrão de tolerância no SDK).
      verifyWebhook: (raw: string) => JSON.parse(raw),
    } as never);
    const old = Math.floor(Date.now() / 1000) - 3600;
    const res = await POST(stripeRequest(subEvent(), { tSec: old }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "timestamp outside tolerance" });
    expect(h.upserts).toBe(0);
    spy.mockRestore();
  });

  it.each([
    ["sem created", undefined],
    ["created não inteiro", "1700000100"],
    ["created 301 s no futuro", Math.floor(Date.now() / 1000) + 3600],
  ])("evento %s → 400, sem efeito (não fura nem envenena a ordem)", async (_l, created) => {
    const evt = { ...subEvent(), created } as Record<string, unknown>;
    if (created === undefined) delete evt.created;
    const res = await POST(stripeRequest(evt));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid event created" });
    expect(h.upserts).toBe(0);
  });

  it("evento sem id → 400, sem efeito", async () => {
    const { id: _drop, ...noId } = subEvent();
    const res = await POST(stripeRequest(noId));
    expect(res.status).toBe(400);
    expect(h.upserts).toBe(0);
  });
});

describe("dedupe depois do processamento", () => {
  it("falha na 1ª entrega e sucesso na 2ª: efeito aplicado uma vez (regressão do bug)", async () => {
    h.failNext = 1;
    const first = await POST(stripeRequest(subEvent()));
    expect(first.status).toBe(500);
    // Nada marcado: nem "processado", nem reserva presa.
    expect(await h.cache.api.get("stripe:event:v2:evt_1:applied")).toBeUndefined();
    expect(await h.cache.api.get("stripe:event:v2:evt_1:processing")).toBeUndefined();

    const retry = await POST(stripeRequest(subEvent()));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ ok: true });
    expect(h.upserts).toBe(1);
    expect(await h.cache.api.get("stripe:event:v2:evt_1:applied")).toBe(true);

    const third = await POST(stripeRequest(subEvent()));
    expect(await third.json()).toEqual({ ok: true, deduped: true });
    expect(h.upserts).toBe(1);
  });

  it("marca de processado é gravada só depois do efeito", async () => {
    let markedDuringEffect: unknown = "not-checked";
    const prismaMod = await import("@/lib/prisma-base");
    const original = prismaMod.prismaBase.$transaction;
    (prismaMod.prismaBase as { $transaction: unknown }).$transaction = async (
      cb: (tx: unknown) => unknown,
    ) => {
      markedDuringEffect = await h.cache.api.get("stripe:event:v2:evt_1:applied");
      return (original as (cb: (tx: unknown) => unknown) => unknown)(cb);
    };
    try {
      await POST(stripeRequest(subEvent()));
    } finally {
      (prismaMod.prismaBase as { $transaction: unknown }).$transaction = original;
    }
    expect(markedDuringEffect).toBeUndefined();
    expect(await h.cache.api.get("stripe:event:v2:evt_1:applied")).toBe(true);
  });

  it("entrega concorrente com reserva ativa → 409 (Stripe tenta de novo), sem efeito", async () => {
    await h.cache.api.tryClaim("stripe:event:v2:evt_1:processing", 60, "outra-entrega");
    const res = await POST(stripeRequest(subEvent()));
    expect(res.status).toBe(409);
    expect(h.upserts).toBe(0);
    // A reserva alheia continua lá.
    expect(await h.cache.api.getText("stripe:event:v2:evt_1:processing")).toBe("outra-entrega");
  });

  it("falha não solta reserva que já é de outra entrega (a nossa expirou)", async () => {
    const prismaMod = await import("@/lib/prisma-base");
    const original = prismaMod.prismaBase.$transaction;
    (prismaMod.prismaBase as { $transaction: unknown }).$transaction = async () => {
      // Nossa reserva expirou e outra entrega pegou durante o processamento.
      h.cache.store.delete("stripe:event:v2:evt_1:processing");
      await h.cache.api.tryClaim("stripe:event:v2:evt_1:processing", 60, "entrega-b");
      throw new Error("db down");
    };
    try {
      const res = await POST(stripeRequest(subEvent()));
      expect(res.status).toBe(500);
    } finally {
      (prismaMod.prismaBase as { $transaction: unknown }).$transaction = original;
    }
    expect(await h.cache.api.getText("stripe:event:v2:evt_1:processing")).toBe("entrega-b");
  });

  it("ledger diz que já foi aplicado → 200 sem reaplicar e grava a marca", async () => {
    h.ledgerCounts = [0];
    const res = await POST(stripeRequest(subEvent()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, alreadyApplied: true });
    expect(h.upserts).toBe(0);
    expect(await h.cache.api.get("stripe:event:v2:evt_1:applied")).toBe(true);
  });

  it("marca v1 (gravada ANTES do processamento pelo código antigo) não vale: reprocessa", async () => {
    await h.cache.api.set("stripe:event:evt_1", true, 60);
    const res = await POST(stripeRequest(subEvent()));
    expect(await res.json()).toEqual({ ok: true });
    expect(h.upserts).toBe(1);
  });

  it("evento mais velho que o último registrado na org → 200 stale, sem efeito", async () => {
    h.ledgerHistory = [{ metadata: { stripeEventCreated: 1_700_000_500 } }];
    const res = await POST(stripeRequest(subEvent("evt_old", 1_700_000_100)));
    expect(await res.json()).toEqual({ ok: true, stale: true });
    expect(h.upserts).toBe(0);
  });

  it("mesmo segundo do último registrado não conta como velho", async () => {
    h.ledgerHistory = [{ metadata: { stripeEventCreated: 1_700_000_100 } }];
    const res = await POST(stripeRequest(subEvent("evt_tie", 1_700_000_100)));
    expect(await res.json()).toEqual({ ok: true });
    expect(h.upserts).toBe(1);
  });

  it("tipo não tratado → 200 e marcado, sem efeito", async () => {
    const res = await POST(
      stripeRequest({ id: "evt_x", created: 1_700_000_100, type: "charge.refunded", data: { object: {} } }),
    );
    expect(res.status).toBe(200);
    expect(h.upserts).toBe(0);
    expect(await h.cache.api.get("stripe:event:v2:evt_x:applied")).toBe(true);
  });
});
