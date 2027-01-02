/**
 * Último valor do board com recálculo por trás (Redis falso, timers falsos).
 *
 * Cada bloco cobre uma garantia: só atividade/TTL → último valor na hora e um
 * cálculo por chave; card → cálculo na hora; o carimbo que sai é o do corpo;
 * isolamento da chave; falha e Redis fora.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://fake-redis.localhost:6379";
  delete process.env.REDIS_CACHE_URL;
  delete process.env.REDIS_CACHE_DB;
  // Sem memória local da versão: cada leitura vê o bump de "outra réplica".
  process.env.CACHE_VERSION_MEMO_MS = "0";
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

import { boardStaleMaxSec, wrapBoardLastValue } from "@/lib/cache/board-last-value";
import { computeBoardEtag } from "@/lib/cache/board-etag";
import { invalidateBoardActivity, invalidateBoardData, invalidateOrgBoards } from "@/lib/cache/keys";
import { resetCacheVersionsForTests } from "@/lib/cache/versions";
import { canonicalBoardVariant } from "@/services/board-cache-variant";

const START = new Date("2026-12-28T12:00:00.000Z");
/** Org nova por teste: a espera entre tentativas do recálculo vive no processo. */
let ORG = "org-0";
let seq = 0;
const BASE = { orgId: ORG, pipelineId: "p1", variant: "v1", ttlSec: 45, volatile: false };

type Args = Partial<typeof BASE>;

/** "Banco": o quadro atual; cada cálculo devolve o que ele tem no fim. */
let db = "q1";
const compute = vi.fn(async () => JSON.stringify([db]));

function read(over: Args = {}, fn: () => Promise<string> = compute) {
  return wrapBoardLastValue({ ...BASE, orgId: ORG, ...over }, fn);
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0);
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

beforeEach(() => {
  vi.useFakeTimers();
  ORG = `org-${++seq}`;
  vi.setSystemTime(START);
  h.redis.store.clear();
  h.redis.calls.length = 0;
  h.redis.down = false;
  resetCacheVersionsForTests();
  db = "q1";
  compute.mockReset();
  compute.mockImplementation(async () => JSON.stringify([db]));
  delete process.env.BOARD_STALE_MAX_SEC;
});
afterEach(() => vi.useRealTimers());
afterAll(() => {
  delete process.env.REDIS_URL;
  delete process.env.CACHE_VERSION_MEMO_MS;
});

describe("1. só a atividade mudou, ou o TTL venceu", () => {
  it("mensagem: devolve o último quadro sem esperar e a leitura seguinte traz o novo", async () => {
    await read();
    db = "q2";
    await invalidateBoardActivity(ORG, "p1");
    const g = gate();
    compute.mockImplementationOnce(async () => {
      await g.wait;
      return JSON.stringify([db]);
    });

    // O cálculo está travado: se a leitura esperasse por ele, o teste não sairia daqui.
    const stale = await read();
    expect(stale).toMatchObject({ json: '["q1"]', source: "stale" });
    g.release();
    await flush();
    expect(await read()).toMatchObject({ json: '["q2"]', source: "hit" });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("TTL vencido: mesma regra", async () => {
    await read();
    db = "q2";
    vi.setSystemTime(START.getTime() + 46_000);
    expect(await read()).toMatchObject({ json: '["q1"]', source: "stale" });
    await flush();
    expect(await read()).toMatchObject({ json: '["q2"]', source: "hit" });
  });

  it("um cálculo por chave, com muitas leituras ao mesmo tempo", async () => {
    await read();
    await invalidateBoardActivity(ORG, "p1");
    const g = gate();
    compute.mockImplementation(async () => {
      await g.wait;
      return "[]";
    });
    const all = await Promise.all(Array.from({ length: 20 }, () => read()));
    expect(all.every((r) => r.source === "stale")).toBe(true);
    await read();
    await flush();
    expect(compute).toHaveBeenCalledTimes(2);
    g.release();
    await flush();
  });

  it("outra réplica já recalcula (lock no Redis): esta só devolve o último", async () => {
    await read();
    await invalidateBoardActivity(ORG, "p1");
    const g = gate();
    compute.mockImplementationOnce(async () => {
      await g.wait;
      return "[]";
    });
    await read();
    await flush();

    vi.resetModules();
    const other = await import("@/lib/cache/board-last-value");
    const otherCompute = vi.fn(async () => "[]");
    const r = await other.wrapBoardLastValue({ ...BASE, orgId: ORG }, otherCompute);
    await flush();
    expect(r.source).toBe("stale");
    expect(otherCompute).not.toHaveBeenCalled();
    g.release();
    await flush();
  });

  it("idade máxima: aos 180 s o valor não sai mais, quem pediu espera o novo", async () => {
    await read();
    db = "q2";
    vi.setSystemTime(START.getTime() + 179_000);
    compute.mockRejectedValueOnce(new Error("banco fora"));
    expect((await read()).json).toBe('["q1"]');
    await flush();
    vi.setSystemTime(START.getTime() + 180_000);
    expect(await read()).toMatchObject({ json: '["q2"]', source: "miss" });
  });

  it("a idade conta do INÍCIO do cálculo", async () => {
    compute.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 10_000);
      return '["q1"]';
    });
    expect((await read()).stamp.at).toBe(START.getTime());
  });

  it("filtro sem escritor rastreado: atividade ainda serve o último, mas nunca passa do TTL", async () => {
    await read({ volatile: true });
    await invalidateBoardActivity(ORG, "p1");
    expect((await read({ volatile: true })).source).toBe("stale");
    await flush();
    vi.setSystemTime(START.getTime() + 46_000);
    db = "q2";
    expect(await read({ volatile: true })).toMatchObject({ json: '["q2"]', source: "miss" });
  });

  it("BOARD_STALE_MAX_SEC=0 desliga; valor inválido cai no padrão", async () => {
    process.env.BOARD_STALE_MAX_SEC = "0";
    await read();
    db = "q2";
    await invalidateBoardActivity(ORG, "p1");
    expect(await read()).toMatchObject({ json: '["q2"]', source: "miss" });
    db = "q3";
    vi.setSystemTime(START.getTime() + 46_000);
    expect(await read()).toMatchObject({ json: '["q3"]', source: "miss" });

    process.env.BOARD_STALE_MAX_SEC = "abc";
    expect(boardStaleMaxSec()).toBe(180);
    process.env.BOARD_STALE_MAX_SEC = "99999";
    expect(boardStaleMaxSec()).toBe(900);
  });
});

describe("2. o card mudou", () => {
  it.each([
    ["funil", () => invalidateBoardData(ORG, "p1")],
    ["org", () => invalidateOrgBoards(ORG)],
  ])("versão do %s: a leitura seguinte já traz a mudança", async (_n, bump) => {
    await read();
    db = "q2";
    await bump();
    expect(await read()).toMatchObject({ json: '["q2"]', source: "miss" });
  });

  it("cálculo por trás em andamento não serve a quem chegou depois da mudança", async () => {
    await read();
    await invalidateBoardActivity(ORG, "p1");
    const g = gate();
    compute.mockImplementationOnce(async () => {
      const seen = db; // leu o banco ANTES do movimento
      await g.wait;
      return JSON.stringify([seen]);
    });
    await read();
    await flush();

    db = "q2";
    await invalidateBoardData(ORG, "p1");
    expect(await read()).toMatchObject({ json: '["q2"]', source: "miss" });

    // O cálculo velho grava por cima; o carimbo dele o denuncia.
    g.release();
    await flush();
    expect((await read()).json).toBe('["q2"]');
  });

  it("outro funil ou outra org não recalcula", async () => {
    await read();
    await invalidateBoardData(ORG, "p2");
    await invalidateOrgBoards("org-b");
    expect((await read()).source).toBe("hit");
  });
});

describe("3. o ETag é do corpo que saiu", () => {
  const etagOf = (stamp?: Awaited<ReturnType<typeof read>>["stamp"]) =>
    computeBoardEtag({
      orgId: ORG,
      pipelineId: "p1",
      kind: "board",
      variant: "v1",
      freshness: { activity: true, volatile: false },
      stamp,
    });

  it("último valor sai com o carimbo antigo; o ETag atual nunca casa com ele", async () => {
    const first = await read();
    expect(await etagOf(first.stamp)).toBe(await etagOf());
    await invalidateBoardActivity(ORG, "p1");
    const stale = await read();
    expect(stale.stamp).toEqual(first.stamp);
    expect(await etagOf(stale.stamp)).not.toBe(await etagOf());
    await flush();
    expect(await etagOf((await read()).stamp)).toBe(await etagOf());
  });

  it("versão muda DURANTE o cálculo: o corpo leva a versão lida antes, e a leitura seguinte recalcula", async () => {
    compute.mockImplementationOnce(async () => {
      const seen = db;
      db = "q2";
      await invalidateBoardData(ORG, "p1");
      return JSON.stringify([seen]);
    });
    const during = await read();
    expect(during.json).toBe('["q1"]');
    expect(await etagOf(during.stamp)).not.toBe(await etagOf());
    const next = await read();
    expect(next.json).toBe('["q2"]');
    expect(await etagOf(next.stamp)).toBe(await etagOf());
  });

  it("balde de tempo também é o do corpo, não o da resposta", async () => {
    vi.setSystemTime(new Date("2026-12-28T12:14:50.000Z"));
    await read();
    vi.setSystemTime(new Date("2026-12-28T12:15:05.000Z"));
    const hit = await read();
    expect(hit.source).toBe("hit");
    expect(await etagOf(hit.stamp)).not.toBe(await etagOf());
  });
});

describe("4. a chave separa quem pode ver o quê", () => {
  it.each([
    ["org", { orgId: "org-b" }],
    ["funil", { pipelineId: "p2" }],
    ["variante (filtros, visibilidade, stageScope)", { variant: "v2" }],
  ])("%s diferente nunca recebe o último valor do outro", async (_n, over) => {
    await read();
    db = "outro";
    await invalidateBoardActivity(ORG, "p1");
    const r = await read(over);
    expect(r).toMatchObject({ json: '["outro"]', source: "miss" });
  });

  it("filtros, visibilidade e stageScope: cada um, sozinho, dá outra variante e outro valor", async () => {
    const pedido = {
      pipelineId: "p1",
      visibilityWhere: { ownerId: "u1" },
      statusFilter: "OPEN" as const,
      advancedFilters: { tagIds: ["t1"] },
      limitOptions: {},
      stageScope: "s1",
    };
    const variants = [
      pedido,
      { ...pedido, visibilityWhere: { ownerId: "u2" } },
      { ...pedido, visibilityWhere: null },
      { ...pedido, statusFilter: "WON" as const },
      { ...pedido, advancedFilters: { tagIds: ["t2"] } },
      { ...pedido, stageScope: "s1,s2" },
      { ...pedido, stageScope: null },
    ].map((p) => canonicalBoardVariant(p));
    expect(new Set(variants).size).toBe(variants.length);
    for (const [i, variant] of variants.entries()) {
      db = `q-${i}`;
      expect(await read({ variant })).toMatchObject({ json: `["q-${i}"]`, source: "miss" });
    }
    // E cada um continua achando só o seu.
    for (const [i, variant] of variants.entries()) {
      expect(await read({ variant })).toMatchObject({ json: `["q-${i}"]`, source: "hit" });
    }
  });
});

describe("5. falhas", () => {
  it("recálculo por trás falhou: o quadro continua abrindo, o erro não é guardado e tenta de novo depois", async () => {
    await read();
    db = "q2";
    await invalidateBoardActivity(ORG, "p1");
    compute.mockRejectedValueOnce(new Error("banco fora"));
    expect((await read()).json).toBe('["q1"]');
    await flush();
    // Espera entre tentativas: não martela o banco.
    expect((await read()).json).toBe('["q1"]');
    await flush();
    expect(compute).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_001);
    expect((await read()).json).toBe('["q1"]');
    await flush();
    expect((await read()).json).toBe('["q2"]');
  });

  it("cálculo esperado falhou: o erro sobe e não fica no cache", async () => {
    compute.mockRejectedValueOnce(new Error("banco fora"));
    await expect(read()).rejects.toThrow("banco fora");
    expect(await read()).toMatchObject({ json: '["q1"]', source: "miss" });
  });

  it("valor corrompido no Redis conta como ausente", async () => {
    await read();
    for (const [key, entry] of h.redis.store) if (key.includes(":last:")) entry.value = "lixo";
    db = "q2";
    expect(await read()).toMatchObject({ json: '["q2"]', source: "miss" });
  });

  // Por último: a queda deixa o circuito do Redis aberto neste processo.
  it("Redis fora: abre, guarda na memória do processo e respeita a mudança de card", async () => {
    h.redis.down = true;
    expect((await read()).json).toBe('["q1"]');
    expect((await read()).source).toBe("hit");
    db = "q2";
    await invalidateBoardActivity(ORG, "p1");
    expect(await read()).toMatchObject({ json: '["q1"]', source: "stale" });
    await flush();
    expect((await read()).json).toBe('["q2"]');
    db = "q3";
    await invalidateBoardData(ORG, "p1");
    expect((await read()).json).toBe('["q3"]');
  });
});
