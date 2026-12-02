/**
 * GET /api/distribution/responsibles — contagem com cache, só na tela.
 *
 * Rota e serviços reais; sessão, permissão, banco e Redis falsos. "Réplica" =
 * instância própria dos módulos (`vi.resetModules`) sobre o mesmo Redis.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

type FlagRow = { enabled: boolean } | null;

const h = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://fake-redis.localhost:6379";
  delete process.env.REDIS_CACHE_URL;
  delete process.env.REDIS_CACHE_DB;
  delete process.env.FEATURE_FLAG_DISTRIBUTION_QUEUE_COUNT_V2;
  return {
    redis: {
      store: new Map<string, { value: string; expiresAt: number | null }>(),
      calls: [] as string[],
      down: false,
    },
    org: "org_a",
    canView: true,
    /** Agregação SQL: chamadas por org. */
    sql: [] as string[],
    /** Contagem antiga (findMany de conversas): chamadas por org. */
    legacy: [] as string[],
    status: "ONLINE",
    delayMs: 20,
    failCount: false,
    flags: new Map<string, { enabled: boolean }>(),
    settings: new Map<string, string>(),
  };
});

vi.mock("ioredis", async () =>
  (await import("@/test-setup/fake-cache-redis")).fakeIoredisModule(h.redis),
);
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/auth-helpers", async () => {
  const ctx = await vi.importActual<typeof import("@/lib/request-context")>("@/lib/request-context");
  return {
    withOrgContext: (fn: (s: unknown) => unknown) => {
      const user = { id: "gestor", organizationId: h.org, isSuperAdmin: false };
      return ctx.runWithContext({ organizationId: h.org, userId: user.id, isSuperAdmin: false }, () =>
        fn({ user }),
      );
    },
    requireAuth: async () => ({ ok: true, session: { user: { id: "u1_org_a", organizationId: h.org } } }),
  };
});
vi.mock("@/lib/authz", () => ({
  loadAuthzContext: async () => ({}),
  can: (_c: unknown, key: string) => key === "distribution:view" && h.canView,
}));
vi.mock("@/services/organization-widgets", () => ({
  assertSmartDistributionEnabled: async () => undefined,
  WidgetNotEnabledError: class extends Error {},
}));
vi.mock("@/services/system-presence", () => ({ getSystemPresenceMap: async () => new Map() }));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingFor: async (org: string, key: string) => h.settings.get(`${org}:${key}`) ?? null,
}));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationFeatureFlag: {
      findUnique: async (a: { where: { organizationId_key: { organizationId: string } } }): Promise<FlagRow> =>
        h.flags.get(a.where.organizationId_key.organizationId) ?? null,
      upsert: async (a: { create: { organizationId: string; enabled: boolean } }) => {
        h.flags.set(a.create.organizationId, { enabled: a.create.enabled });
      },
    },
  },
}));
vi.mock("@/lib/prisma", () => {
  const wait = () => new Promise((r) => setTimeout(r, h.delayMs));
  return {
    prisma: {
      user: {
        findMany: async (a: { where: { organizationId: string } }) => [
          { id: `u1_${a.where.organizationId}`, name: "Ana", email: null, avatarUrl: null, role: "MEMBER" },
        ],
      },
      departmentMember: { findMany: async () => [] },
      distributionResponsible: { findMany: async () => [] },
      agentStatus: {
        findMany: async (a: { where: { userId: { in: string[] } } }) =>
          a.where.userId.in.map((userId) => ({ userId, status: h.status })),
      },
      agentSchedule: { findMany: async () => [] },
      conversation: {
        findMany: async (a: { where: { AND: [unknown, { assignedToId: { in: string[] } }] } }) => {
          h.legacy.push(h.org);
          await wait();
          return a.where.AND[1].assignedToId.in.map((assignedToId) => ({
            id: "c1", assignedToId, contactId: "ct1", channel: "whatsapp", channelId: null,
            hasHumanReply: false, hasAgentReply: false, lastMessageDirection: "in",
          }));
        },
      },
      $queryRaw: async (q: { values: unknown[] }) => {
        h.sql.push(q.values.find((v) => typeof v === "string" && v.startsWith("org_")) as string);
        await wait();
        if (h.failCount) throw new Error("banco fora");
        const users = q.values.find((v) => Array.isArray(v)) as string[];
        return users.map((userId) => ({ userId, queueCount: userId.endsWith("org_b") ? 900 : 7 }));
      },
      $executeRaw: async () => 0,
    },
  };
});

type Get = typeof import("./route")["GET"];

async function replica(): Promise<Get> {
  vi.resetModules();
  return (await import("./route")).GET;
}
const req = (headers: Record<string, string> = {}) =>
  new Request("https://api.test/api/distribution/responsibles", { headers });
const call = async (get: Get, headers?: Record<string, string>) => (await get(req(headers))) as Response;

beforeEach(() => {
  vi.useRealTimers();
  h.redis.store.clear();
  h.redis.calls.length = 0;
  h.redis.down = false;
  h.org = "org_a";
  h.canView = true;
  h.sql.length = 0;
  h.legacy.length = 0;
  h.status = "ONLINE";
  h.delayMs = 20;
  h.failCount = false;
  h.flags.clear();
  h.settings.clear();
});
afterAll(() => {
  delete process.env.REDIS_URL;
});

describe("GET /api/distribution/responsibles", () => {
  it("50 GETs simultâneos em 2 réplicas = 1 cálculo, todos 200 com o mesmo updatedAt", async () => {
    const [a, b] = [await replica(), await replica()];
    h.delayMs = 300;
    const res = await Promise.all(Array.from({ length: 50 }, (_, i) => call(i % 2 ? a : b)));
    expect(res.map((r) => r.status)).toEqual(Array(50).fill(200));
    expect(h.sql).toEqual(["org_a"]);
    expect(h.legacy).toEqual([]);
    const bodies = await Promise.all(res.map((r) => r.json()));
    expect(new Set(bodies.map((x) => x.updatedAt)).size).toBe(1);
    expect(bodies[0].responsibles[0]).toMatchObject({ userId: "u1_org_a", queueCount: 7, totalQueueCount: 7 });
  });

  it("Redis fora do ar: 50 GETs numa réplica = 1 cálculo, todos 200", async () => {
    const get = await replica();
    h.redis.down = true;
    const res = await Promise.all(Array.from({ length: 50 }, () => call(get)));
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(h.sql).toEqual(["org_a"]);
  });

  it("usuário da org A nunca recebe dado da org B (e vice-versa), com os dois caches cheios", async () => {
    const get = await replica();
    h.org = "org_b";
    const b1 = await (await call(get)).json();
    h.org = "org_a";
    const a1 = await (await call(get)).json();
    h.org = "org_b";
    const b2 = await (await call(get)).json();
    expect(h.sql).toEqual(["org_b", "org_a"]);
    expect(a1.responsibles.map((r: { userId: string; queueCount: number }) => [r.userId, r.queueCount])).toEqual([["u1_org_a", 7]]);
    for (const b of [b1, b2]) {
      expect(b.responsibles.map((r: { userId: string; queueCount: number }) => [r.userId, r.queueCount])).toEqual([["u1_org_b", 900]]);
    }
    expect(JSON.stringify(a1)).not.toContain("org_b");
    const keys = [...h.redis.store.keys()].filter((k) => k.startsWith("cache:distq:v:"));
    expect(keys.sort()).toEqual(["cache:distq:v:org_a:all:0", "cache:distq:v:org_b:all:0"]);
  });

  it("sem distribution:view = 403 mesmo com cache cheio, e sem tocar no cache", async () => {
    const get = await replica();
    const warm = await call(get);
    const etag = warm.headers.get("etag")!;
    h.canView = false;
    h.redis.calls.length = 0;
    for (const headers of [undefined, { "if-none-match": etag }]) {
      const res = await call(get, headers);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ message: "Acesso negado.", required: "distribution:view" });
    }
    expect(h.redis.calls.filter((c) => c.includes("distq"))).toEqual([]);
    expect(h.sql).toEqual(["org_a"]);
  });

  it("ETag: mesmo conteúdo = 304 sem corpo; status muda na hora mesmo com a contagem em cache", async () => {
    const get = await replica();
    const first = await call(get);
    const etag = first.headers.get("etag")!;
    expect(first.headers.get("cache-control")).toBe("private, no-cache");
    const again = await call(get, { "if-none-match": etag });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    h.status = "AWAY";
    const changed = await call(get, { "if-none-match": etag });
    expect(changed.status).toBe(200);
    expect((await changed.json()).responsibles[0].status).toBe("AWAY");
    expect(h.sql).toEqual(["org_a"]);
  });

  it("Server-Timing traz queue;desc=miss com count, depois hit sem count", async () => {
    const get = await replica();
    const miss = (await call(get)).headers.get("server-timing")!;
    expect(miss).toMatch(/queue;dur=[\d.]+;desc="miss"/);
    expect(miss).toMatch(/count;dur=/);
    const hit = (await call(get)).headers.get("server-timing")!;
    expect(hit).toMatch(/queue;dur=[\d.]+;desc="hit"/);
    expect(hit).not.toMatch(/count;dur=/);
  });

  it("métricas: 1 miss, 2 hits, 1 cálculo v2", async () => {
    const get = await replica();
    const { metrics } = await import("@/lib/metrics");
    metrics.distributionQueue.reads.reset();
    metrics.distributionQueue.count.reset();
    await call(get);
    await call(get);
    await call(get);
    const reads = (await metrics.distributionQueue.reads.get()).values;
    expect(reads.map((v) => [v.labels.result, v.labels.store, v.value])).toEqual([
      ["miss", "redis", 1],
      ["hit", "redis", 2],
    ]);
    const count = (await metrics.distributionQueue.count.get()).values.find((v) => v.metricName?.endsWith("_count"));
    expect([count?.labels.source, count?.value]).toEqual(["v2", 1]);
  });

  it("erro no cálculo = 500, e não é repetido a cada GET", async () => {
    const get = await replica();
    h.failCount = true;
    expect((await call(get)).status).toBe(500);
    const second = await call(get);
    expect(second.status).toBe(503);
    expect(second.headers.get("retry-after")).toBe("15");
    expect(await second.json()).toMatchObject({ code: "QUEUE_COUNT_PENDING" });
    expect(h.sql).toEqual(["org_a"]);
  });
});

describe("chave DISTRIBUTION_QUEUE_COUNT_V2", () => {
  it("ligada (padrão): agregação SQL", async () => {
    const get = await replica();
    expect((await call(get)).status).toBe(200);
    expect([h.sql.length, h.legacy.length]).toEqual([1, 0]);
  });

  it("desligada: contagem antiga, e cache e trava continuam (50 GETs, 2 réplicas, 1 cálculo)", async () => {
    h.flags.set("org_a", { enabled: false });
    const [a, b] = [await replica(), await replica()];
    h.delayMs = 300;
    const res = await Promise.all(Array.from({ length: 50 }, (_, i) => call(i % 2 ? a : b)));
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect([h.sql.length, h.legacy.length]).toEqual([0, 1]);
    expect((await res[0]!.json()).responsibles[0].queueCount).toBe(1);
  });

  it("desligar sem deploy: o mesmo processo passa para a contagem antiga", async () => {
    const get = await replica();
    await call(get);
    expect([h.sql.length, h.legacy.length]).toEqual([1, 0]);
    const { setFeatureFlag } = await import("@/lib/feature-flags");
    await setFeatureFlag({ organizationId: "org_a", key: "distribution_queue_count_v2", enabled: false });
    // Mesmo processo, 20 s depois: o valor venceu e o recálculo lê a chave.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 20_000);
    expect((await call(get)).headers.get("server-timing")).toContain('desc="stale"');
    await vi.waitFor(() => expect([h.sql.length, h.legacy.length]).toEqual([1, 1]));
    // E religar volta para a agregação SQL.
    await setFeatureFlag({ organizationId: "org_a", key: "distribution_queue_count_v2", enabled: true });
    vi.setSystemTime(Date.now() + 20_000);
    await call(get);
    await vi.waitFor(() => expect([h.sql.length, h.legacy.length]).toEqual([2, 1]));
  });
});

describe("fora do escopo segue na contagem antiga", () => {
  it("agent-capacity e a lista usada pelo motor não leem o cache nem a agregação SQL", async () => {
    const get = await replica();
    await call(get); // cache cheio
    h.redis.calls.length = 0;
    h.sql.length = 0;
    const { runWithContext } = await import("@/lib/request-context");
    const asA = <T>(fn: () => Promise<T>) =>
      runWithContext({ organizationId: "org_a", userId: "x", isSuperAdmin: false }, fn);

    const { GET: agentCapacity } = await import("@/app/api/inbox/agent-capacity/route");
    const capacity = await asA(() => agentCapacity());
    expect(capacity.status).toBe(200);
    expect((await capacity.json()).activeConversations).toBe(1);
    expect(h.legacy.length).toBe(1);

    const { getDistributionResponsibles } = await import("@/services/distribution/responsibles");
    const list = await asA(() => getDistributionResponsibles());
    expect(list[0]!.queueCount).toBe(1);
    expect(h.legacy.length).toBe(2);

    expect(h.sql).toEqual([]);
    expect(h.redis.calls.filter((c) => c.includes("distq"))).toEqual([]);
  });

  it("só a rota da tela importa a contagem com cache; só o worker importa a comparação", () => {
    const root = path.resolve(__dirname, "../../../../..");
    const sources = readdirSync(path.join(root, "src"), { recursive: true, encoding: "utf8" })
      .map((f) => f.replaceAll("\\", "/"))
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.ts$/.test(f) && !f.includes("__tests__/"))
      .map((f) => ({ f, text: readFileSync(path.join(root, "src", f), "utf8") }));
    const importers = (mod: string) =>
      sources.filter((s) => new RegExp(`from "[^"]*/${mod}"`).test(s.text)).map((s) => s.f);
    expect(importers("queue-count-screen")).toEqual(["app/api/distribution/responsibles/route.ts"]);
    expect(importers("queue-count-compare")).toEqual(["workers/distribution-worker.ts"]);
    expect(importers("queue-count-sql").sort()).toEqual([
      "services/distribution/queue-count-compare.ts",
      "services/distribution/queue-count-screen.ts",
    ]);
  }, 30_000);
});
