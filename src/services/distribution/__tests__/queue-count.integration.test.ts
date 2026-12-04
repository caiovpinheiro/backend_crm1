/**
 * Contagem de fila antiga × SQL, com Postgres e Redis REAIS e descartáveis.
 *
 * Só roda com as travas: `DATABASE_URL` em localhost, banco terminado em
 * `_test`, `DISTQ_REDIS_URL` em localhost e `DISTQ_SYNTHETIC_DB=1`. Dados
 * sintéticos. CI: `.github/workflows/distribution-queue-integration.yml`.
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import path from "node:path";

import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  hostnameFromConnectionUrl,
  isDigitalOceanManagedHost,
} from "@/lib/warn-public-do-managed-hosts";

type CountDb = import("../queue").QueueCountDb;
/** Roda logo depois da contagem antiga, com o mesmo cliente (o `tx` da comparação). */
const hook = vi.hoisted(() => ({ afterLegacy: null as ((db: unknown) => Promise<void>) | null }));
vi.mock("../queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../queue")>();
  return {
    ...actual,
    countQueueByLoadingConversations: async (
      client: CountDb,
      opts: Parameters<typeof actual.countQueueByLoadingConversations>[1],
    ) => {
      const out = await actual.countQueueByLoadingConversations(client, opts);
      await hook.afterLegacy?.(client);
      return out;
    },
  };
});

function isLocal(url: string | undefined): boolean {
  const host = url ? hostnameFromConnectionUrl(url) : null;
  return (
    !!host &&
    !isDigitalOceanManagedHost(host) &&
    ["localhost", "127.0.0.1", "::1"].includes(host)
  );
}

const DB_URL = process.env.DATABASE_URL;
const REDIS_URL = process.env.DISTQ_REDIS_URL;
const ENABLED =
  isLocal(DB_URL) &&
  isLocal(REDIS_URL) &&
  new URL(DB_URL!).pathname.endsWith("_test") &&
  process.env.DISTQ_SYNTHETIC_DB === "1";

const sfx = randomBytes(4).toString("hex");
const orgA = `orga_${sfx}`;
const orgB = `orgb_${sfx}`;
const PEOPLE = 12;
const users = (org: string) => Array.from({ length: PEOPLE }, (_, i) => `u${i}_${org}`);
const depts = (org: string) => [`d0_${org}`, `d1_${org}`];
const channels = (org: string) => [`ch0_${org}`, `ch1_${org}`];

type Db = PrismaClient;
type Conv = Partial<Prisma.ConversationUncheckedCreateInput> & { assignedToId: string | null };

let db: Db;
let sqlLog: { query: string; params: string; duration: number }[] = [];
let queue: typeof import("../queue");
let sqlMod: typeof import("../queue-count-sql");
let compareMod: typeof import("../queue-count-compare");
let scoped: typeof import("@/lib/prisma")["prisma"];
let ctx: typeof import("@/lib/request-context");
let seq = 0;

function report(text: string): void {
  process.stdout.write(`\n${text}\n`);
  if (process.env.DISTQ_REPORT) appendFileSync(process.env.DISTQ_REPORT, `${text}\n`);
}

const inOrg = <T>(org: string, fn: () => Promise<T>) =>
  ctx.runWithContext({ organizationId: org, userId: "system", isSuperAdmin: false }, fn) as Promise<T>;

async function addConvs(org: string, rows: Conv[]): Promise<void> {
  await db.conversation.createMany({
    data: rows.map((r) => {
      seq++;
      return {
        id: `cv${seq}_${org}`,
        organizationId: org,
        number: seq,
        channel: "whatsapp",
        contactId: `ct0_${org}`,
        status: "OPEN",
        lastMessageDirection: "in",
        ...r,
      } as Prisma.ConversationCreateManyInput;
    }),
  });
}

async function both(
  org: string,
  opts: { countAgent?: boolean; departmentIds?: string[]; userIds?: string[] } = {},
) {
  const params = {
    organizationId: org,
    userIds: opts.userIds ?? users(org),
    departmentIds: opts.departmentIds ?? [],
    countAgent: opts.countAgent ?? false,
  };
  const legacy = await inOrg(org, () => queue.countQueueByLoadingConversations(scoped, params));
  const v2 = await inOrg(org, () => sqlMod.countQueueBySql(scoped, params));
  return { legacy, v2, sorted: (m: Map<string, number>) => [...m].sort() };
}

async function expectEqual(org: string, opts: Parameters<typeof both>[1], u0?: number) {
  const r = await both(org, opts);
  expect(r.sorted(r.v2)).toEqual(r.sorted(r.legacy));
  if (u0 !== undefined) expect(r.v2.get(users(org)[0]!) ?? 0).toBe(u0);
  return r;
}

describe.skipIf(!ENABLED)("contagem de fila (Postgres e Redis reais)", () => {
  beforeAll(async () => {
    process.env.REDIS_URL = REDIS_URL;
    delete process.env.REDIS_CACHE_URL;
    delete process.env.REDIS_CACHE_DB;
    // Cliente com log de consulta, usado pelo app no lugar do `prismaBase`.
    const client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DB_URL }),
      log: [{ emit: "event", level: "query" }],
    } as never) as Db;
    (client as unknown as { $on: (e: "query", cb: (q: Prisma.QueryEvent) => void) => void }).$on(
      "query",
      (q) => sqlLog.push({ query: q.query, params: q.params, duration: q.duration }),
    );
    (globalThis as { prismaBase?: unknown }).prismaBase = client;
    db = client;
    ctx = await import("@/lib/request-context");
    scoped = (await import("@/lib/prisma")).prisma;
    queue = await import("../queue");
    sqlMod = await import("../queue-count-sql");
    compareMod = await import("../queue-count-compare");
    expect((await import("@/lib/prisma-base")).prismaBase).toBe(client);

    for (const org of [orgA, orgB]) {
      await db.organization.create({ data: { id: org, name: org, slug: org.replace("_", "-") } });
      await db.user.createMany({
        data: users(org).map((id) => ({ id, name: id, email: `${id}@t.local`, role: "MEMBER" as const, type: "HUMAN" as const, organizationId: org })),
      });
      await db.department.createMany({ data: depts(org).map((id, i) => ({ id, number: i + 1, name: id, organizationId: org })) as never });
      await db.channel.createMany({ data: channels(org).map((id, i) => ({ id, number: i + 1, name: id, organizationId: org, type: "WHATSAPP", provider: "META_CLOUD_API" })) as never });
      await db.contact.createMany({
        data: Array.from({ length: 200 }, (_, i) => ({ id: `ct${i}_${org}`, number: i + 1, name: `C${i}`, organizationId: org })) as never,
      });
    }
    // Contato de id vazio: único jeito de existir conversa "sem contato" que a
    // contagem antiga consegue ler (a coluna é NOT NULL).
    await db.contact.create({ data: { id: "", number: 999, name: "vazio", organizationId: orgA } as never });
  }, 60_000);

  beforeEach(async () => {
    await db.conversation.deleteMany({ where: { organizationId: { in: [orgA, orgB] } } });
    sqlLog = [];
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  describe("nova = antiga", () => {
    const u = `u0_${orgA}`;

    it("Entrada (sem resposta) e Aguardando (respondida, cliente falou por último) somam", async () => {
      await addConvs(orgA, [
        { assignedToId: u, contactId: `ct1_${orgA}` },
        { assignedToId: u, contactId: `ct2_${orgA}`, lastMessageDirection: "out" },
        { assignedToId: u, contactId: `ct3_${orgA}`, lastMessageDirection: null },
        { assignedToId: u, contactId: `ct4_${orgA}`, hasHumanReply: true },
        { assignedToId: u, contactId: `ct5_${orgA}`, hasHumanReply: true, lastMessageDirection: "out" },
        { assignedToId: u, contactId: `ct6_${orgA}`, hasHumanReply: true, lastMessageDirection: null },
      ]);
      await expectEqual(orgA, {}, 4);
    });

    it("visibilidade/status: RESOLVED, closedAt, followUpAt, hasError e sem atendente ficam fora", async () => {
      await addConvs(orgA, [
        { assignedToId: u, contactId: `ct1_${orgA}` },
        { assignedToId: u, contactId: `ct2_${orgA}`, status: "RESOLVED" },
        { assignedToId: u, contactId: `ct3_${orgA}`, closedAt: new Date() },
        { assignedToId: u, contactId: `ct4_${orgA}`, followUpAt: new Date() },
        { assignedToId: u, contactId: `ct5_${orgA}`, hasError: true },
        { assignedToId: null, contactId: `ct6_${orgA}` },
      ]);
      await expectEqual(orgA, {}, 1);
    });

    it("resposta de IA: countAgentReplyAsAnswered desligado e ligado", async () => {
      await addConvs(orgA, [
        { assignedToId: u, contactId: `ct1_${orgA}`, hasAgentReply: true, lastMessageDirection: "out" },
        { assignedToId: u, contactId: `ct2_${orgA}`, hasAgentReply: true, lastMessageDirection: "in" },
        { assignedToId: u, contactId: `ct3_${orgA}`, hasAgentReply: true, hasHumanReply: true, lastMessageDirection: "out" },
        { assignedToId: u, contactId: `ct4_${orgA}` },
      ]);
      await expectEqual(orgA, { countAgent: false }, 3);
      await expectEqual(orgA, { countAgent: true }, 2);
    });

    it("departamento: um, vários, nenhum e conversa sem departamento", async () => {
      const [d0, d1] = depts(orgA) as [string, string];
      await addConvs(orgA, [
        { assignedToId: u, contactId: `ct1_${orgA}`, departmentId: d0 },
        { assignedToId: u, contactId: `ct2_${orgA}`, departmentId: d1 },
        { assignedToId: u, contactId: `ct3_${orgA}`, departmentId: d1 },
        { assignedToId: u, contactId: `ct4_${orgA}` },
      ]);
      await expectEqual(orgA, {}, 4);
      await expectEqual(orgA, { departmentIds: [d0] }, 1);
      await expectEqual(orgA, { departmentIds: [d1] }, 2);
      await expectEqual(orgA, { departmentIds: [d0, d1] }, 3);
    });

    it("dedup por contato+canal+conta; channel vazio e channelId NULL/preenchido são cards diferentes", async () => {
      const [c0, c1] = channels(orgA) as [string, string];
      await addConvs(orgA, [
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "whatsapp", channelId: c0 },
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "whatsapp", channelId: c0 }, // repetida
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "whatsapp", channelId: c1 },
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "whatsapp", channelId: null },
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "whatsapp", channelId: null }, // repetida
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "", channelId: null },
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "", channelId: null }, // repetida
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "", channelId: c0 },
        { assignedToId: u, contactId: `ct1_${orgA}`, channel: "instagram", channelId: c0 },
      ]);
      await expectEqual(orgA, {}, 6);
    });

    it("os dois grupos são deduplicados em separado e somados", async () => {
      await addConvs(orgA, [
        { assignedToId: u, contactId: `ct1_${orgA}` },
        { assignedToId: u, contactId: `ct1_${orgA}` },
        { assignedToId: u, contactId: `ct1_${orgA}`, hasHumanReply: true },
        { assignedToId: u, contactId: `ct1_${orgA}`, hasHumanReply: true },
      ]);
      await expectEqual(orgA, {}, 2);
    });

    it("mesmo contato com dois atendentes conta um card para cada", async () => {
      await addConvs(orgA, [
        { assignedToId: u, contactId: `ct1_${orgA}` },
        { assignedToId: `u1_${orgA}`, contactId: `ct1_${orgA}` },
      ]);
      const r = await expectEqual(orgA, {}, 1);
      expect(r.v2.get(`u1_${orgA}`)).toBe(1);
    });

    it("sem contato (id vazio): 1 card por conversa", async () => {
      await addConvs(orgA, [
        { assignedToId: u, contactId: "" },
        { assignedToId: u, contactId: "" },
        { assignedToId: u, contactId: "", hasHumanReply: true },
      ]);
      await expectEqual(orgA, {}, 3);
    });

    it("sem contato/canal (NULL de verdade): igual à chave de card em JS", async () => {
      // As colunas são NOT NULL no schema; o banco descartável solta a trava
      // dentro de uma transação desfeita. A contagem antiga não consegue LER
      // NULL aqui (o Prisma recusa), então a referência é `inboxCardGroupKey`
      // aplicada às linhas cruas.
      const { inboxCardGroupKey } = await import("@/lib/conversation-reply-marking");
      const rollback = new Error("desfaz");
      await db
        .$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`ALTER TABLE "conversations" ALTER COLUMN "contactId" DROP NOT NULL, ALTER COLUMN "channel" DROP NOT NULL`);
          const ins = (id: string, contact: string | null, channel: string | null, channelId: string | null) =>
            tx.$executeRawUnsafe(
              `INSERT INTO "conversations" ("id","organizationId","number","channel","contactId","channelId","assignedToId","status","lastMessageDirection","updatedAt")
               VALUES ($1,$2,$3,$4,$5,$6,$7,'OPEN','in',now())`,
              id, orgA, 500_000 + ++seq, channel, contact, channelId, u,
            );
          await ins(`n1_${sfx}`, null, null, null);
          await ins(`n2_${sfx}`, null, null, null);
          await ins(`n3_${sfx}`, `ct1_${orgA}`, null, null);
          await ins(`n4_${sfx}`, `ct1_${orgA}`, "", null); // NULL e "" = mesmo card
          await ins(`n5_${sfx}`, `ct1_${orgA}`, null, channels(orgA)[0]!);
          await ins(`n6_${sfx}`, `ct1_${orgA}`, "whatsapp", null);
          const rows = await tx.$queryRawUnsafe<{ id: string; contactId: string | null; channel: string | null; channelId: string | null }[]>(
            `SELECT "id","contactId","channel","channelId" FROM "conversations" WHERE "organizationId" = $1`, orgA,
          );
          const expected = new Set(rows.map(inboxCardGroupKey)).size;
          const v2 = await sqlMod.countQueueBySql(tx, { organizationId: orgA, userIds: [u], countAgent: false });
          expect(rows.length).toBe(6);
          expect(expected).toBe(5);
          expect(v2.get(u)).toBe(expected);
          throw rollback;
        })
        .catch((e) => {
          if (e !== rollback) throw e;
        });
    });

    it("5.000 conversas aleatórias: igual em toda combinação de IA × departamento", async () => {
      // Semente fixa: a falha é reproduzível.
      let s = 20261202;
      const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const rows: Conv[] = Array.from({ length: 5_000 }, () => ({
        assignedToId: rnd() < 0.1 ? null : pick(users(orgA)),
        contactId: rnd() < 0.03 ? "" : `ct${Math.floor(rnd() * 200)}_${orgA}`,
        channel: pick(["whatsapp", "instagram", "", "a::b"]),
        channelId: pick([null, ...channels(orgA)]),
        departmentId: pick([null, ...depts(orgA)]),
        status: rnd() < 0.8 ? "OPEN" : "RESOLVED",
        closedAt: rnd() < 0.1 ? new Date() : null,
        followUpAt: rnd() < 0.1 ? new Date() : null,
        hasError: rnd() < 0.1,
        hasHumanReply: rnd() < 0.5,
        hasAgentReply: rnd() < 0.5,
        lastMessageDirection: pick(["in", "out", null]),
      }));
      await addConvs(orgA, rows);
      let total = 0;
      for (const countAgent of [false, true]) {
        for (const departmentIds of [[], [depts(orgA)[0]!], depts(orgA)]) {
          const r = await expectEqual(orgA, { countAgent, departmentIds });
          total += [...r.v2.values()].reduce((a, b) => a + b, 0);
        }
      }
      expect(total).toBeGreaterThan(1_000);
    }, 60_000);
  });

  it("org A nunca conta conversa da org B, nem pedindo os atendentes de B", async () => {
    await addConvs(orgB, Array.from({ length: 9 }, (_, i) => ({ assignedToId: `u0_${orgB}`, contactId: `ct${i}_${orgB}` })));
    await addConvs(orgA, [{ assignedToId: `u0_${orgA}` }]);
    const r = await expectEqual(orgA, { userIds: [...users(orgA), ...users(orgB)] }, 1);
    expect([...r.v2.keys()]).toEqual([`u0_${orgA}`]);
    expect((await both(orgB)).v2.get(`u0_${orgB}`)).toBe(9);
  });

  it("comparação do worker: mesmo snapshot, somente leitura, zero divergências; divergência forçada aparece", async () => {
    await addConvs(orgA, Array.from({ length: 30 }, (_, i) => ({ assignedToId: `u${i % 3}_${orgA}`, contactId: `ct${i}_${orgA}` })));
    // Entre as duas contagens da comparação, outra conexão cria conversa na fila.
    let seen: unknown = null;
    hook.afterLegacy = async (client) => {
      seen = await (client as Db).$queryRawUnsafe(
        `SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro`,
      );
      await addConvs(orgA, [{ assignedToId: `u0_${orgA}`, contactId: `ct99_${orgA}` }]);
    };
    const out = await compareMod
      .compareQueueCounts({ organizationId: orgA, departmentIds: [], countAgent: false })
      .finally(() => {
        hook.afterLegacy = null;
      });
    expect(seen).toEqual([{ iso: "repeatable read", ro: "on" }]);
    expect(out).toEqual({ users: PEOPLE, diffs: [] });
    expect((await both(orgA)).v2.get(`u0_${orgA}`)).toBe(11); // a conversa nova existe
    expect(compareMod.diffQueueCounts(new Map([["a", 1], ["b", 2]]), new Map([["b", 3]]))).toEqual([
      { userId: "a", legacy: 1, v2: 0 },
      { userId: "b", legacy: 2, v2: 3 },
    ]);
  });

  it("rodada do worker: compara só a org lida nos últimos 2 min, uma vez por janela de 10 min", async () => {
    await addConvs(orgA, [{ assignedToId: `u0_${orgA}` }]);
    const { waitUntilCacheReady } = await import("@/lib/cache");
    const { getCacheClient } = await import("@/lib/cache/redis-client");
    const { metrics } = await import("@/lib/metrics");
    const screen = await import("../queue-count-screen");
    expect(await waitUntilCacheReady(5_000)).toBe(true);
    const redis = getCacheClient()!;
    await redis.flushdb();
    const compared = async () =>
      (await metrics.distributionQueue.compare.get()).values.map((v) => [v.labels.result, v.value]);

    // Org B "lida" há 3 min: fora da janela. Org A lida agora.
    await redis.hset(
      "cache:distq:readers",
      JSON.stringify({ organizationId: orgB, departmentIds: [], countAgent: false }),
      String(Date.now() - 180_000),
    );
    await inOrg(orgA, () => screen.readScreenQueueCounts(orgA, users(orgA)));
    const seen: string[] = [];
    hook.afterLegacy = async () => {
      seen.push(ctx.getOrgIdOrThrow());
    };
    await compareMod.runQueueCountComparison();
    await compareMod.runQueueCountComparison(); // mesma janela: não repete
    hook.afterLegacy = null;
    expect(seen).toEqual([orgA]);
    expect(await compared()).toEqual([["equal", 1]]);
    expect(Object.keys(await redis.hgetall("cache:distq:readers")).length).toBe(1);
  });

  it("a transação da comparação recusa escrita e não vê o que mudou depois de começar", async () => {
    await addConvs(orgA, [{ assignedToId: `u0_${orgA}` }]);
    await expect(
      inOrg(orgA, () =>
        scoped.$transaction(
          async (tx) => {
            await tx.$executeRaw`SET TRANSACTION READ ONLY`;
            const p = { organizationId: orgA, userIds: users(orgA), countAgent: false };
            const before = await queue.countQueueByLoadingConversations(tx, p);
            await addConvs(orgA, [{ assignedToId: `u0_${orgA}`, contactId: `ct9_${orgA}` }]);
            const after = await sqlMod.countQueueBySql(tx, p);
            expect([...after]).toEqual([...before]);
            await tx.$executeRaw`DELETE FROM "conversations" WHERE "organizationId" = ${orgA}`;
          },
          { isolationLevel: "RepeatableRead" },
        ),
      ),
    ).rejects.toThrow(/read-only transaction/i);
  });

  it("50 leituras simultâneas em 2 PROCESSOS (25 + 25) = 1 cálculo", async () => {
    await addConvs(orgA, Array.from({ length: 60 }, (_, i) => ({ assignedToId: `u${i % 6}_${orgA}`, contactId: `ct${i}_${orgA}` })));
    const { default: IORedis } = await import("ioredis");
    const redis = new IORedis(REDIS_URL!);
    const next = (c: ChildProcess) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        c.once("message", (m) => resolve(m as Record<string, unknown>));
        c.once("exit", (code) => reject(new Error(`réplica saiu com ${code}`)));
      });
    try {
      // Cada rodada: processos novos (sem cópia local) e Redis sem o valor.
      for (let round = 1; round <= 3; round++) {
        const old = await redis.keys("cache:distq:*");
        if (old.length > 0) await redis.del(...old);
        const children = [1, 2].map(() =>
          fork(path.join(__dirname, "queue-count-replica.ts"), [], {
            execArgv: ["--import", "tsx"],
            env: { ...process.env, REDIS_URL, LOG_LEVEL: "error" },
          }),
        );
        try {
          await Promise.all(children.map(next));
          const answers = children.map(next);
          for (const c of children) {
            c.send({ organizationId: orgA, userIds: users(orgA), reads: 25 });
          }
          const out = (await Promise.all(answers)) as {
            computes: number;
            ok: number;
            errors: string[];
            totals: number[];
          }[];
          report(`2 processos, rodada ${round}: ${JSON.stringify(out)}`);
          expect(out.map((o) => o.errors)).toEqual([[], []]);
          expect(out.reduce((n, o) => n + o.ok, 0)).toBe(50);
          expect(out.map((o) => o.totals)).toEqual([[60], [60]]);
          expect(out.reduce((n, o) => n + o.computes, 0)).toBe(1);
        } finally {
          for (const c of children) c.kill();
        }
      }
    } finally {
      redis.disconnect();
    }
  }, 90_000);

  it("SQL real das duas contagens, plano e tempo com ~21 mil conversas na fila", async () => {
    await db.$executeRawUnsafe(
      `INSERT INTO "conversations" ("id","organizationId","number","channel","contactId","channelId","assignedToId","status","hasHumanReply","hasAgentReply","lastMessageDirection","updatedAt")
       SELECT 'big'||i||$2, $1, 1000000+i, 'whatsapp', 'ct'||(i%200)||'_'||$1, NULL, 'u'||(i%${PEOPLE})||'_'||$1, 'OPEN', i%2=0, i%3=0, CASE WHEN i%2=0 THEN 'in' ELSE 'out' END, now()
       FROM generate_series(1,21000) i`, orgA, sfx,
    );
    await db.$executeRawUnsafe(`ANALYZE "conversations"`);
    const userIds = users(orgA);
    const params = { organizationId: orgA, userIds, countAgent: false };
    await both(orgA); // aquece
    sqlLog = [];
    const blocked = async (fn: () => Promise<Map<string, number>>) => {
      const { monitorEventLoopDelay, performance } = await import("node:perf_hooks");
      const lag = monitorEventLoopDelay({ resolution: 1 });
      lag.enable();
      const t0 = performance.now();
      const counts = await fn();
      const ms = performance.now() - t0;
      lag.disable();
      return { ms: Math.round(ms), maxLagMs: Math.round(lag.max / 1e6), total: [...counts.values()].reduce((a, b) => a + b, 0) };
    };
    const legacy = await blocked(() => inOrg(orgA, () => queue.countQueueByLoadingConversations(scoped, params)));
    const legacySql = sqlLog.at(-1)!;
    sqlLog = [];
    const v2 = await blocked(() => inOrg(orgA, () => sqlMod.countQueueBySql(scoped, params)));
    const v2Sql = sqlLog.at(-1)!;
    expect(v2.total).toBe(legacy.total);
    const explain = async (q: { query: string }, args: unknown[]) =>
      (await db.$queryRawUnsafe<{ "QUERY PLAN": string }[]>(`EXPLAIN (ANALYZE, BUFFERS) ${q.query}`, ...args))
        .map((r) => r["QUERY PLAN"])
        .join("\n");
    report(`ANTIGA sql: ${legacySql.query}\nANTIGA params: ${legacySql.params}`);
    report(`NOVA sql: ${v2Sql.query}\nNOVA params: ${v2Sql.params}`);
    report(`tempo: antiga ${JSON.stringify(legacy)} nova ${JSON.stringify(v2)}`);
    report(`NOVA plano:\n${await explain(v2Sql, [false, orgA, userIds])}`);
    // Com departamento e com resposta de IA, só para registrar o SQL.
    sqlLog = [];
    await both(orgA, { countAgent: true, departmentIds: depts(orgA) });
    for (const q of sqlLog) report(`variante sql: ${q.query}\nvariante params: ${q.params}`);
  }, 120_000);
});
