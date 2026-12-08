/**
 * Cache da CONTAGEM de fila da tela da Distribuição. Só números por
 * atendente; status, pausa, horário, presença e elegibilidade ficam fora.
 *
 * Por que não `cache.wrapSwr`: passado o teto, ele chama o loader direto
 * quando a espera estoura, e sem Redis calcula em toda chave fria. Aqui a
 * regra é mais dura:
 *
 *   idade < 15 s          → serve.
 *   15 s ≤ idade < 2 min  → serve o anterior; UMA execução recalcula.
 *   ausente ou ≥ 2 min    → espera o recálculo em andamento, com timeout.
 *                           Estourou: `QueueCountPendingError`. Nunca um
 *                           segundo cálculo da mesma chave.
 *
 * Trava no Redis (`SET NX PX`, entre réplicas) + uma execução por processo.
 * Quem pega a trava relê o valor antes de calcular; gravar o resultado e
 * soltar a trava é um script só, e só vale se a trava ainda é de quem
 * calculou. Cálculo que falha deixa a trava marcada como `failed` por 15 s
 * (senão a fila de espera tentaria um por um).
 *
 * Redis fora: valor e trava em memória, por réplica, 1 cálculo por org a
 * cada 60 s. Versão 0 = sem versão (o contador mora no Redis).
 */
import { createHash } from "node:crypto";

import {
  getCacheClient,
  isCacheRedisDisabled,
  noteFailure,
  noteSuccess,
  waitUntilCacheReady,
} from "@/lib/cache/redis-client";
import { getLogger } from "@/lib/logger";

const log = getLogger("distribution.queue-cache");

export const QUEUE_FRESH_MS = 15_000;
export const QUEUE_MAX_AGE_MS = 120_000;
/** Maior que o pior cálculo: 8 s de espera no pool + 30 s de statement. */
export const QUEUE_LOCK_MS = 60_000;
export const QUEUE_FAILED_MS = 15_000;
export const QUEUE_WAIT_MS = 10_000;
export const QUEUE_LOCAL_INTERVAL_MS = 60_000;
const WAIT_POLL_MS = 150;
const VERSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const READER_MARK_MS = 10_000;
const LOCAL_MAX_ENTRIES = 1_000;

const PREFIX = "cache:distq:";
export const QUEUE_READERS_KEY = `${PREFIX}readers`;

export interface QueueCountVariant {
  organizationId: string;
  departmentIds: string[];
  countAgent: boolean;
}

export type QueueCacheResult = "hit" | "stale" | "miss";
export type QueueCacheStore = "redis" | "memory";

export interface QueueCountRead {
  counts: Map<string, number>;
  /** Quando o cálculo começou. */
  updatedAt: Date;
  version: number;
  result: QueueCacheResult;
  store: QueueCacheStore;
}

/** Não há valor de até 2 min e o cálculo em andamento não terminou a tempo. */
export class QueueCountPendingError extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Contagem de fila em cálculo.");
    this.name = "QueueCountPendingError";
  }
}

type Envelope = {
  org: string;
  version: number;
  updatedAt: number;
  counts: Record<string, number>;
};

/** Grava e solta a trava se ela ainda é nossa. Contagem igual = mesma versão. */
const STORE_SCRIPT = `-- crm:distq-store
if redis.call("get", KEYS[1]) ~= ARGV[1] then return -1 end
local prev = redis.call("get", KEYS[2])
local version = nil
if prev then
  local prevVersion, prevCounts = string.match(prev, "^(%d+)|%d+|(.*)$")
  if prevCounts == ARGV[3] then version = tonumber(prevVersion) end
end
if not version then version = redis.call("incr", KEYS[3]) end
redis.call("pexpire", KEYS[3], ARGV[5])
redis.call("set", KEYS[2], version .. "|" .. ARGV[2] .. "|" .. ARGV[3], "PX", ARGV[4])
redis.call("del", KEYS[1])
return version`;

/** Troca a trava por `failed` (ou apaga, com PX 0) se ela ainda é nossa. */
const SETTLE_SCRIPT = `-- crm:distq-settle
if redis.call("get", KEYS[1]) ~= ARGV[1] then return 0 end
if tonumber(ARGV[2]) > 0 then
  redis.call("set", KEYS[1], "failed", "PX", ARGV[2])
else
  redis.call("del", KEYS[1])
end
return 1`;

const local = new Map<string, Envelope>();
/** org → início do último cálculo feito por este processo. */
const lastComputeAt = new Map<string, number>();
const computing = new Map<string, Promise<Envelope>>();
const attempts = new Map<string, Promise<Attempt>>();
const waits = new Map<string, Promise<Envelope>>();
const readerMarks = new Map<string, number>();
let bootWait: Promise<boolean> | null = null;

type Attempt = { kind: "value"; env: Envelope } | { kind: "busy" } | { kind: "failed" };
type Compute = () => Promise<Map<string, number>>;
type RedisClient = NonNullable<ReturnType<typeof getCacheClient>>;

class RedisDownError extends Error {}

function boundedSet<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key) && map.size >= LOCAL_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function queueCountKey(v: QueueCountVariant): string {
  const depts = [...new Set(v.departmentIds)].sort();
  const dept =
    depts.length === 0
      ? "all"
      : createHash("sha1").update(depts.join("\n")).digest("hex").slice(0, 20);
  return `${v.organizationId}:${dept}:${v.countAgent ? 1 : 0}`;
}

export const queueValueKey = (key: string) => `${PREFIX}v:${key}`;
export const queueLockKey = (key: string) => `${PREFIX}lock:${key}`;
export const queueVersionKey = (key: string) => `${PREFIX}ver:${key}`;

/** JSON com chaves ordenadas: contagem igual = texto igual. */
function encodeCounts(org: string, counts: Map<string, number>): string {
  const ordered = Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : 1)));
  return JSON.stringify({ org, counts: ordered });
}

function decode(raw: string | null, org: string): Envelope | null {
  const m = raw ? /^(\d+)\|(\d+)\|([\s\S]*)$/.exec(raw) : null;
  if (!m) return null;
  try {
    const body = JSON.parse(m[3]!) as { org?: unknown; counts?: unknown };
    // A org também vai no valor: chave errada nunca entrega dado de outra.
    if (body.org !== org || !body.counts || typeof body.counts !== "object") return null;
    return {
      org,
      version: Number(m[1]),
      updatedAt: Number(m[2]),
      counts: body.counts as Record<string, number>,
    };
  } catch {
    return null;
  }
}

const ageOf = (env: Envelope) => Math.max(0, Date.now() - env.updatedAt);

/** Guarda a cópia local mais nova e devolve a melhor entre as duas. */
function newest(key: string, env: Envelope | null): Envelope | null {
  const mine = local.get(key) ?? null;
  if (env && (!mine || env.updatedAt >= mine.updatedAt)) {
    boundedSet(local, key, env);
    return env;
  }
  return mine;
}

async function redisCall<T>(op: string, key: string, run: () => Promise<T>): Promise<T> {
  try {
    const out = await run();
    noteSuccess();
    return out;
  } catch (err) {
    noteFailure(err, key, op);
    throw new RedisDownError(op);
  }
}

/** Cliente do Redis; no 1º uso do processo espera a conexão abrir (até 1 s). */
async function redisClient(): Promise<RedisClient | null> {
  const ready = getCacheClient();
  if (ready || isCacheRedisDisabled()) return ready;
  bootWait ??= waitUntilCacheReady(1_000);
  await bootWait;
  return getCacheClient();
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer && "unref" in timer) timer.unref();
}

function withTimeout(pending: Promise<Envelope>): Promise<Envelope> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new QueueCountPendingError(5_000)),
      QUEUE_WAIT_MS,
    );
    unrefTimer(timer);
    pending.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** O cálculo em si: um por chave neste processo, venha de onde vier. */
function runCompute(key: string, org: string, compute: Compute): Promise<Envelope> {
  const running = computing.get(key);
  if (running) return running;
  const startedAt = Date.now();
  boundedSet(lastComputeAt, org, startedAt);
  const pending = (async () => {
    const counts = await compute();
    const env: Envelope = {
      org,
      version: 0,
      updatedAt: startedAt,
      counts: Object.fromEntries(counts),
    };
    newest(key, env);
    return env;
  })().finally(() => computing.delete(key));
  computing.set(key, pending);
  return pending;
}

// ── Com Redis ──────────────────────────────────────────────────────

async function readRedis(client: RedisClient, key: string, org: string): Promise<Envelope | null> {
  const raw = await redisCall("get", key, () => client.get(queueValueKey(key)));
  return decode(raw, org);
}

/** Uma tentativa de pegar a trava e recalcular (uma por processo). */
function attempt(
  client: RedisClient,
  key: string,
  org: string,
  compute: Compute,
): Promise<Attempt> {
  const running = attempts.get(key);
  if (running) return running;
  const pending = attemptOnce(client, key, org, compute).finally(() => attempts.delete(key));
  attempts.set(key, pending);
  return pending;
}

async function attemptOnce(
  client: RedisClient,
  key: string,
  org: string,
  compute: Compute,
): Promise<Attempt> {
  const lockKey = queueLockKey(key);
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const got = await redisCall("lock", key, () =>
    client.set(lockKey, token, "PX", QUEUE_LOCK_MS, "NX"),
  );
  if (got !== "OK") {
    const holder = await redisCall("get", key, () => client.get(lockKey));
    return { kind: holder === "failed" ? "failed" : "busy" };
  }

  const settle = (failedMs: number) =>
    client.eval(SETTLE_SCRIPT, 1, lockKey, token, String(failedMs)).catch(() => undefined);

  // Outra réplica pode ter gravado entre a leitura e a trava.
  let env: Envelope;
  try {
    const current = await readRedis(client, key, org);
    if (current && ageOf(current) < QUEUE_FRESH_MS) {
      await settle(0);
      newest(key, current);
      return { kind: "value", env: current };
    }
    env = await runCompute(key, org, compute);
  } catch (err) {
    await settle(err instanceof RedisDownError ? 0 : QUEUE_FAILED_MS);
    throw err;
  }

  try {
    const version = Number(
      await redisCall("store", key, () =>
        client.eval(
          STORE_SCRIPT,
          3,
          lockKey,
          queueValueKey(key),
          queueVersionKey(key),
          token,
          String(env.updatedAt),
          encodeCounts(org, new Map(Object.entries(env.counts))),
          String(Math.max(1, QUEUE_MAX_AGE_MS - ageOf(env))),
          String(VERSION_TTL_MS),
        ),
      ),
    );
    if (version > 0) {
      env = { ...env, version };
      newest(key, env);
    } else {
      log.warn({ key }, "trava expirou antes de gravar — resultado só nesta réplica");
    }
  } catch (err) {
    if (!(err instanceof RedisDownError)) throw err;
  }
  return { kind: "value", env };
}

/** Sem valor de até 2 min: espera quem está calculando (ou calcula). */
function waitForValue(
  client: RedisClient,
  key: string,
  org: string,
  compute: Compute,
): Promise<Envelope> {
  const running = waits.get(key);
  if (running) return running;
  const pending = (async () => {
    const deadline = Date.now() + QUEUE_WAIT_MS;
    for (;;) {
      const got = await attempt(client, key, org, compute);
      if (got.kind === "value") return got.env;
      if (got.kind === "failed") throw new QueueCountPendingError(QUEUE_FAILED_MS);
      if (Date.now() >= deadline) throw new QueueCountPendingError(5_000);
      await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
      const env = newest(key, await readRedis(client, key, org));
      if (env && ageOf(env) < QUEUE_MAX_AGE_MS) return env;
    }
  })().finally(() => waits.delete(key));
  waits.set(key, pending);
  return pending;
}

async function readWithRedis(
  client: RedisClient,
  key: string,
  org: string,
  compute: Compute,
): Promise<QueueCountRead> {
  const env = newest(key, await readRedis(client, key, org));
  if (env && ageOf(env) < QUEUE_FRESH_MS) return toRead(env, "hit", "redis");
  if (env && ageOf(env) < QUEUE_MAX_AGE_MS) {
    void attempt(client, key, org, compute).catch((err) => {
      log.warn({ err, key }, "recálculo em segundo plano falhou");
    });
    return toRead(env, "stale", "redis");
  }
  return toRead(await withTimeout(waitForValue(client, key, org, compute)), "miss", "redis");
}

// ── Sem Redis ──────────────────────────────────────────────────────

async function readLocal(key: string, org: string, compute: Compute): Promise<QueueCountRead> {
  const env = local.get(key) ?? null;
  if (env && ageOf(env) < QUEUE_LOCAL_INTERVAL_MS) return toRead(env, "hit", "memory");

  const nextAt = (lastComputeAt.get(org) ?? -Infinity) + QUEUE_LOCAL_INTERVAL_MS;
  const allowed = Date.now() >= nextAt;
  if (env && ageOf(env) < QUEUE_MAX_AGE_MS) {
    if (allowed) {
      void runCompute(key, org, compute).catch((err) => {
        log.warn({ err, key }, "recálculo em segundo plano falhou (sem Redis)");
      });
    }
    return toRead(env, "stale", "memory");
  }
  if (!allowed && !computing.has(key)) {
    throw new QueueCountPendingError(Math.max(1_000, nextAt - Date.now()));
  }
  return toRead(await withTimeout(runCompute(key, org, compute)), "miss", "memory");
}

// ── API ────────────────────────────────────────────────────────────

function toRead(env: Envelope, result: QueueCacheResult, store: QueueCacheStore): QueueCountRead {
  return {
    counts: new Map(Object.entries(env.counts)),
    updatedAt: new Date(env.updatedAt),
    version: env.version,
    result,
    store,
  };
}

/** Contagem da variante, do cache ou calculada por `compute` (regras no topo). */
export async function readQueueCounts(
  variant: QueueCountVariant,
  compute: Compute,
): Promise<QueueCountRead> {
  const key = queueCountKey(variant);
  const org = variant.organizationId;
  const client = await redisClient();
  if (!client) return readLocal(key, org, compute);
  markReader(client, variant, key);
  try {
    return await readWithRedis(client, key, org, compute);
  } catch (err) {
    if (err instanceof RedisDownError) return readLocal(key, org, compute);
    throw err;
  }
}

/** Anota "esta variante foi lida agora" (no máx. 1 escrita/10 s por processo). */
function markReader(client: RedisClient, variant: QueueCountVariant, key: string): void {
  const now = Date.now();
  if (now - (readerMarks.get(key) ?? 0) < READER_MARK_MS) return;
  boundedSet(readerMarks, key, now);
  const field = JSON.stringify({
    organizationId: variant.organizationId,
    departmentIds: [...new Set(variant.departmentIds)].sort(),
    countAgent: variant.countAgent,
  });
  void client
    .hset(QUEUE_READERS_KEY, field, String(now))
    .then(noteSuccess, (err: unknown) => noteFailure(err, key, "reader"));
}

/** Variantes lidas nos últimos `withinMs` (o worker compara só estas). */
export async function recentQueueReaders(withinMs: number): Promise<QueueCountVariant[]> {
  const client = getCacheClient();
  if (!client) return [];
  const all = await redisCall("readers", QUEUE_READERS_KEY, () =>
    client.hgetall(QUEUE_READERS_KEY),
  );
  const out: QueueCountVariant[] = [];
  const old: string[] = [];
  for (const [field, at] of Object.entries(all)) {
    if (Date.now() - Number(at) > withinMs) {
      old.push(field);
      continue;
    }
    try {
      out.push(JSON.parse(field) as QueueCountVariant);
    } catch {
      old.push(field);
    }
  }
  if (old.length > 0) await client.hdel(QUEUE_READERS_KEY, ...old).catch(() => undefined);
  return out;
}

/** Só para testes: esquece o estado deste processo. */
export function resetQueueCountCacheForTests(): void {
  for (const m of [local, lastComputeAt, computing, attempts, waits, readerMarks]) m.clear();
  bootWait = null;
}
