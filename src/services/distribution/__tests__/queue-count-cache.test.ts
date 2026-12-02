/**
 * Cache da contagem de fila da tela da Distribuição (Redis falso, relógio
 * falso). "Réplica" = instância própria do módulo (`vi.resetModules`) sobre o
 * mesmo Redis, como dois processos.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://fake-redis.localhost:6379";
  delete process.env.REDIS_CACHE_URL;
  delete process.env.REDIS_CACHE_DB;
  return {
    redis: {
      store: new Map<string, { value: string; expiresAt: number | null }>(),
      calls: [] as string[],
      down: false,
    },
  };
});

vi.mock("ioredis", async () =>
  (await import("@/test-setup/fake-cache-redis")).fakeIoredisModule(h.redis),
);
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

type Mod = typeof import("../queue-count-cache");
type Variant = import("../queue-count-cache").QueueCountVariant;

async function replica(): Promise<Mod> {
  vi.resetModules();
  return import("../queue-count-cache");
}

const A: Variant = { organizationId: "org_a", departmentIds: [], countAgent: false };
const B: Variant = { organizationId: "org_b", departmentIds: [], countAgent: false };

/** Cálculo falso de `ms`, contando quantas vezes rodou. */
function counter(ms = 400) {
  const state = { runs: 0, value: 5, fail: false };
  const compute = async () => {
    state.runs++;
    await new Promise((r) => setTimeout(r, ms));
    if (state.fail) throw new Error("banco fora");
    return new Map([["u1", state.value]]);
  };
  return { state, compute };
}

/** Roda promessas com o relógio falso andando. */
async function settle<T>(promises: Promise<T>[], ms = 12_000) {
  const all = Promise.allSettled(promises);
  await vi.advanceTimersByTimeAsync(ms);
  return all;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-03T14:00:00.000Z"));
  h.redis.store.clear();
  h.redis.calls.length = 0;
  h.redis.down = false;
});
afterEach(() => vi.useRealTimers());
afterAll(() => {
  delete process.env.REDIS_URL;
});

describe("com Redis", () => {
  it("50 leituras simultâneas em 2 réplicas, cache vazio = 1 cálculo", async () => {
    const r1 = await replica();
    const r2 = await replica();
    expect(r1).not.toBe(r2);
    const { state, compute } = counter();
    const reads = Array.from({ length: 50 }, (_, i) =>
      (i % 2 === 0 ? r1 : r2).readQueueCounts(A, compute),
    );
    const out = await settle(reads);
    expect(out.every((o) => o.status === "fulfilled")).toBe(true);
    expect(state.runs).toBe(1);
    const values = out.map((o) => (o as PromiseFulfilledResult<Awaited<(typeof reads)[0]>>).value);
    expect(new Set(values.map((v) => v.counts.get("u1")))).toEqual(new Set([5]));
    expect(new Set(values.map((v) => v.version))).toEqual(new Set([1]));
  });

  it("50 leituras com valor vencido (15 s–2 min): todas recebem o anterior, 1 recálculo", async () => {
    const r1 = await replica();
    const r2 = await replica();
    const { state, compute } = counter();
    await settle([r1.readQueueCounts(A, compute)], 500);
    vi.setSystemTime(Date.now() + 20_000);
    state.value = 9;
    const reads = Array.from({ length: 50 }, (_, i) =>
      (i % 2 === 0 ? r1 : r2).readQueueCounts(A, compute),
    );
    const out = await settle(reads, 1_000);
    for (const o of out) {
      expect(o.status).toBe("fulfilled");
      const v = (o as PromiseFulfilledResult<Awaited<(typeof reads)[0]>>).value;
      expect(v.result).toBe("stale");
      expect(v.counts.get("u1")).toBe(5);
    }
    expect(state.runs).toBe(2);
    const after = await r2.readQueueCounts(A, compute);
    expect(after.result).toBe("hit");
    expect(after.counts.get("u1")).toBe(9);
    expect(state.runs).toBe(2);
  });

  it("5 min de leituras a cada 1 s em 2 réplicas: no máximo 1 cálculo a cada 15 s", async () => {
    const r1 = await replica();
    const r2 = await replica();
    const starts: number[] = [];
    const compute = async () => {
      starts.push(Date.now());
      await new Promise((r) => setTimeout(r, 300));
      return new Map([["u1", 1]]);
    };
    for (let s = 0; s < 300; s++) {
      void r1.readQueueCounts(A, compute).catch(() => undefined);
      void r2.readQueueCounts(A, compute).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(15_000);
    }
    expect(starts.length).toBeLessThanOrEqual(20);
    expect(starts.length).toBeGreaterThan(10);
  });

  it("outra réplica gravou entre a leitura e a trava: usa o valor dela, não recalcula", async () => {
    const mod = await replica();
    const { state, compute } = counter(10);
    await settle([mod.readQueueCounts(A, compute)], 50);
    vi.setSystemTime(Date.now() + 20_000);
    const key = mod.queueCountKey(A);
    const push = h.redis.calls.push.bind(h.redis.calls);
    h.redis.calls.push = (...c: string[]) => {
      if (c[0] === `SET ${mod.queueLockKey(key)}`) {
        const value = `2|${Date.now()}|${JSON.stringify({ org: "org_a", counts: { u1: 8 } })}`;
        h.redis.store.set(mod.queueValueKey(key), { value, expiresAt: null });
      }
      return push(...c);
    };
    try {
      await settle([mod.readQueueCounts(A, compute)], 50);
    } finally {
      h.redis.calls.push = push;
    }
    expect(state.runs).toBe(1);
    expect((await mod.readQueueCounts(A, compute)).counts.get("u1")).toBe(8);
    expect(h.redis.store.has(mod.queueLockKey(key))).toBe(false);
  });

  it("passou de 2 min: espera o recálculo em andamento da outra réplica, sem segundo cálculo", async () => {
    const r1 = await replica();
    const r2 = await replica();
    const { state, compute } = counter(3_000);
    await settle([r1.readQueueCounts(A, compute)], 3_500);
    vi.setSystemTime(Date.now() + 121_000);
    state.value = 7;
    const first = r1.readQueueCounts(A, compute);
    await vi.advanceTimersByTimeAsync(500);
    const second = r2.readQueueCounts(A, compute);
    const out = await settle([first, second], 4_000);
    expect(state.runs).toBe(2);
    for (const o of out) {
      const v = (o as PromiseFulfilledResult<Awaited<typeof first>>).value;
      expect(v.result).toBe("miss");
      expect(v.counts.get("u1")).toBe(7);
    }
  });

  it("cálculo mais lento que a espera: erro 'pendente', nunca um segundo cálculo", async () => {
    const r1 = await replica();
    const r2 = await replica();
    const { state, compute } = counter(25_000);
    const reads = [
      ...Array.from({ length: 10 }, () => r1.readQueueCounts(A, compute)),
      ...Array.from({ length: 10 }, () => r2.readQueueCounts(A, compute)),
    ];
    const out = await settle(reads, 11_000);
    expect(out.every((o) => o.status === "rejected")).toBe(true);
    for (const o of out) {
      expect((o as PromiseRejectedResult).reason.name).toBe("QueueCountPendingError");
    }
    // Nova leva enquanto o primeiro ainda roda.
    const again = await settle([r1.readQueueCounts(A, compute), r2.readQueueCounts(A, compute)], 10_500);
    expect(again.every((o) => o.status === "rejected")).toBe(true);
    expect(state.runs).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await r2.readQueueCounts(A, compute)).counts.get("u1")).toBe(5);
  });

  it("cálculo que falha não é refeito por cada leitura (15 s de pausa)", async () => {
    const r1 = await replica();
    const r2 = await replica();
    const { state, compute } = counter(100);
    state.fail = true;
    const reads = Array.from({ length: 20 }, (_, i) =>
      (i % 2 ? r1 : r2).readQueueCounts(A, compute),
    );
    const out = await settle(reads, 2_000);
    expect(out.every((o) => o.status === "rejected")).toBe(true);
    expect(state.runs).toBe(1);
    state.fail = false;
    vi.setSystemTime(Date.now() + 16_000);
    const ok = await settle([r1.readQueueCounts(A, compute)], 500);
    expect(ok[0]!.status).toBe("fulfilled");
    expect(state.runs).toBe(2);
  });

  it("versão só muda quando a contagem muda; updatedAt anda sempre", async () => {
    const r1 = await replica();
    const { state, compute } = counter(10);
    await settle([r1.readQueueCounts(A, compute)], 50);
    const v1 = await r1.readQueueCounts(A, compute);
    vi.setSystemTime(Date.now() + 16_000);
    await settle([r1.readQueueCounts(A, compute)], 50);
    const same = await r1.readQueueCounts(A, compute);
    expect(same.version).toBe(v1.version);
    expect(same.updatedAt.getTime()).toBeGreaterThan(v1.updatedAt.getTime());
    vi.setSystemTime(Date.now() + 16_000);
    state.value = 6;
    await settle([r1.readQueueCounts(A, compute)], 50);
    expect((await r1.readQueueCounts(A, compute)).version).toBe(v1.version + 1);
  });

  it("a chave separa org, departamentos (ordem não importa) e countAgent", async () => {
    const { queueCountKey } = await replica();
    const key = (v: Partial<Variant>) => queueCountKey({ ...A, ...v });
    expect(key({ departmentIds: ["x", "y"] })).toBe(key({ departmentIds: ["y", "x", "y"] }));
    const keys = [
      key({}),
      key({ organizationId: "org_b" }),
      key({ countAgent: true }),
      key({ departmentIds: ["x"] }),
      key({ departmentIds: ["x", "y"] }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("org B nunca recebe dado da org A, nem com o valor de A gravado na chave de B", async () => {
    const r1 = await replica();
    const a = counter(10);
    const b = counter(10);
    a.state.value = 111;
    b.state.value = 222;
    await settle([r1.readQueueCounts(A, a.compute)], 50);
    const [first] = await settle([r1.readQueueCounts(B, b.compute)], 50);
    expect((first as PromiseFulfilledResult<{ counts: Map<string, number> }>).value.counts.get("u1")).toBe(222);

    // Chave trocada à força no Redis: o valor traz a org e é recusado.
    const r2 = await replica();
    const stored = h.redis.store.get(r2.queueValueKey(r2.queueCountKey(A)))!;
    h.redis.store.set(r2.queueValueKey(r2.queueCountKey(B)), stored);
    const [swapped] = await settle([r2.readQueueCounts(B, b.compute)], 50);
    expect((swapped as PromiseFulfilledResult<{ counts: Map<string, number> }>).value.counts.get("u1")).toBe(222);
  });

  it("lista só as variantes lidas na janela", async () => {
    const r1 = await replica();
    const { compute } = counter(10);
    await settle([r1.readQueueCounts(A, compute)], 50);
    vi.setSystemTime(Date.now() + 130_000);
    await settle([r1.readQueueCounts(B, compute)], 50);
    expect(await r1.recentQueueReaders(120_000)).toEqual([B]);
  });
});

describe("Redis fora do ar", () => {
  it("nunca um cálculo por GET: 1 por org a cada 60 s, por réplica", async () => {
    h.redis.down = true;
    for (const mod of [await replica(), await replica()]) {
      const starts: number[] = [];
      const compute = async () => {
        starts.push(Date.now());
        await new Promise((r) => setTimeout(r, 300));
        return new Map([["u1", 1]]);
      };
      // 10 min, 5 GETs por segundo.
      for (let s = 0; s < 600; s++) {
        for (let i = 0; i < 5; i++) void mod.readQueueCounts(A, compute).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      for (let i = 1; i < starts.length; i++) {
        expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(60_000);
      }
      expect(starts.length).toBeLessThanOrEqual(10);
      expect(starts.length).toBeGreaterThanOrEqual(5);
    }
  });

  it("duas variantes da mesma org dividem o limite de 60 s; outra org não", async () => {
    h.redis.down = true;
    const mod = await replica();
    const { state, compute } = counter(10);
    const other: Variant = { ...A, countAgent: true };
    const out = await settle(
      [mod.readQueueCounts(A, compute), mod.readQueueCounts(other, compute), mod.readQueueCounts(B, compute)],
      100,
    );
    expect(out.map((o) => o.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect((out[1] as PromiseRejectedResult).reason.name).toBe("QueueCountPendingError");
    expect(state.runs).toBe(2);
  });

  it("cálculo que falha também espera 60 s", async () => {
    h.redis.down = true;
    const mod = await replica();
    const { state, compute } = counter(10);
    state.fail = true;
    await settle([mod.readQueueCounts(A, compute)], 100);
    for (let i = 0; i < 30; i++) {
      await settle([mod.readQueueCounts(A, compute)], 1_000);
    }
    expect(state.runs).toBe(1);
  });

  it("Redis cai depois de um cálculo: serve a cópia local, sem recalcular", async () => {
    const mod = await replica();
    const { state, compute } = counter(10);
    await settle([mod.readQueueCounts(A, compute)], 50);
    h.redis.down = true;
    const [o] = await settle([mod.readQueueCounts(A, compute)], 50);
    const v = (o as PromiseFulfilledResult<{ store: string; counts: Map<string, number> }>).value;
    expect(v.store).toBe("memory");
    expect(v.counts.get("u1")).toBe(5);
    expect(state.runs).toBe(1);
  });

  it("Redis cai no meio do cálculo: quem esperava recebe o resultado, 1 cálculo", async () => {
    const mod = await replica();
    const { state, compute } = counter(400);
    const reads = Array.from({ length: 10 }, () => mod.readQueueCounts(A, compute));
    await vi.advanceTimersByTimeAsync(100);
    h.redis.down = true;
    const out = await settle(reads, 2_000);
    expect(out.every((o) => o.status === "fulfilled")).toBe(true);
    expect(state.runs).toBe(1);
  });
});
