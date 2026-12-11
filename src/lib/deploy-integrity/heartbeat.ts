/**
 * Declaração de versão e sinal de vida por processo.
 *
 * No boot e a cada 30 s, cada processo grava no Redis uma chave própria com
 * `{appMode, gitSha, instanceId, startedAt, lastSeenAt}` e validade de 90 s.
 * Um processo que morre some do estado "vivo" sozinho (a chave expira); o
 * shutdown gracioso apaga a chave na hora. Um índice próprio (ZSET) evita varrer
 * o Redis compartilhado na leitura.
 *
 * Só leitura/escrita aditiva no Redis. Nada de credencial: o registro contém
 * apenas modo, SHA do commit, host e horários. `RUNTIME_HEARTBEAT=0` desliga.
 * Qualquer falha é engolida: o sinal de vida nunca derruba o processo.
 */
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";

import IORedis, { type Redis } from "ioredis";

import { waitForRedisWritable } from "@/lib/redis-ready";

export const HEARTBEAT_KEY_PREFIX = "deploy-integrity:hb:";
/**
 * Índice próprio (ZSET: membro = chave do sinal, pontuação = último sinal em
 * ms). A leitura consulta só este índice; nunca varre o Redis inteiro (que é
 * compartilhado e guarda milhares de outras chaves).
 */
export const HEARTBEAT_INDEX_KEY = "deploy-integrity:hb-index";
/** Janela lida do índice; quem decide se está vivo é o `evaluateFleet`. */
export const HEARTBEAT_INDEX_READ_WINDOW_MS = 5 * 60_000;
/** Entradas mais velhas que isto saem do índice (limpeza a cada sinal). */
export const HEARTBEAT_INDEX_PRUNE_MS = 60 * 60_000;
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_TTL_SEC = 90;

export type RuntimeInstance = {
  appMode: string;
  gitSha: string | null;
  instanceId: string;
  startedAt: string;
  lastSeenAt: string;
};

/** Subconjunto do ioredis usado aqui (facilita o teste com um falso). */
export type HeartbeatRedis = {
  set(key: string, value: string, mode: "EX", ttlSec: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zrem(key: string, member: string): Promise<unknown>;
  zremrangebyscore(key: string, min: string | number, max: string | number): Promise<unknown>;
  zrangebyscore(key: string, min: string | number, max: string | number): Promise<string[]>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  disconnect?: () => void;
};

export function heartbeatEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.RUNTIME_HEARTBEAT?.trim() !== "0";
}

export function normalizeGitSha(raw: string | undefined | null): string | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v || v === "unknown") return null;
  return /^[0-9a-f]{7,40}$/.test(v) ? v : null;
}

export function heartbeatKey(appMode: string, instanceId: string): string {
  return `${HEARTBEAT_KEY_PREFIX}${appMode}:${instanceId}`;
}

export function buildInstanceRecord(args: {
  appMode: string;
  startedAt: Date;
  now: Date;
  env?: Record<string, string | undefined>;
  host?: string;
  pid?: number;
  /** Sufixo aleatório por boot (padrão: gerado). */
  boot?: string;
}): RuntimeInstance {
  const env = args.env ?? process.env;
  return {
    appMode: args.appMode,
    gitSha: normalizeGitSha(env.GIT_SHA),
    // O PID é 1 em todo contêiner e o hostname pode ser igual entre réplicas
    // (ou entre o contêiner velho e o novo): o sufixo aleatório por boot evita
    // que duas instâncias gravem na mesma chave.
    instanceId: `${args.host ?? hostname()}:${args.pid ?? process.pid}:${args.boot ?? randomBytes(4).toString("hex")}`,
    startedAt: args.startedAt.toISOString(),
    lastSeenAt: args.now.toISOString(),
  };
}

export function parseInstance(raw: string | null): RuntimeInstance | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<RuntimeInstance>;
    if (
      typeof v.appMode !== "string" ||
      typeof v.instanceId !== "string" ||
      typeof v.startedAt !== "string" ||
      typeof v.lastSeenAt !== "string"
    ) {
      return null;
    }
    return {
      appMode: v.appMode,
      gitSha: normalizeGitSha(typeof v.gitSha === "string" ? v.gitSha : null),
      instanceId: v.instanceId,
      startedAt: v.startedAt,
      lastSeenAt: v.lastSeenAt,
    };
  } catch {
    return null;
  }
}

/**
 * Lê as instâncias com sinal de vida recente pelo índice (custo proporcional ao
 * número de instâncias, não ao tamanho do Redis). Chave expirada vira `null` no
 * MGET e é ignorada.
 */
export async function readRuntimeInstances(
  redis: HeartbeatRedis,
  nowMs: number = Date.now(),
): Promise<RuntimeInstance[]> {
  const keys = await redis.zrangebyscore(
    HEARTBEAT_INDEX_KEY,
    nowMs - HEARTBEAT_INDEX_READ_WINDOW_MS,
    "+inf",
  );
  if (keys.length === 0) return [];
  const values = await redis.mget(...keys);
  const out: RuntimeInstance[] = [];
  for (const raw of values) {
    const inst = parseInstance(raw);
    if (inst) out.push(inst);
  }
  return out;
}

type State = {
  timer: ReturnType<typeof setInterval> | null;
  key: string;
  redis: HeartbeatRedis;
  ownsRedis: boolean;
  record: RuntimeInstance;
};

let state: State | null = null;

function createRedisFromEnv(): HeartbeatRedis | null {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  const client = new IORedis(url, {
    lazyConnect: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3_000,
    commandTimeout: 3_000,
    enableOfflineQueue: false,
  });
  client.on("error", () => {
    // silencia: o sinal de vida é best-effort.
  });
  return client as unknown as HeartbeatRedis;
}

export type StartOptions = {
  appMode?: string;
  redis?: HeartbeatRedis;
  now?: () => Date;
  intervalMs?: number;
  env?: Record<string, string | undefined>;
};

async function beat(): Promise<void> {
  const s = state;
  if (!s) return;
  s.record = { ...s.record, lastSeenAt: new Date().toISOString() };
  try {
    // Conexão recém-aberta com `enableOfflineQueue: false` rejeita comandos
    // até o estado `ready`; espera um pouco no primeiro sinal.
    if (s.ownsRedis) await waitForRedisWritable(s.redis as unknown as Redis, 3_000);
    await s.redis.set(s.key, JSON.stringify(s.record), "EX", HEARTBEAT_TTL_SEC);
    const nowMs = Date.now();
    await s.redis.zadd(HEARTBEAT_INDEX_KEY, nowMs, s.key);
    await s.redis.zremrangebyscore(HEARTBEAT_INDEX_KEY, "-inf", nowMs - HEARTBEAT_INDEX_PRUNE_MS);
  } catch {
    // Redis fora do ar: tenta de novo no próximo ciclo.
  }
}

/**
 * Inicia o sinal de vida (idempotente). Sem REDIS_URL, ou com
 * `RUNTIME_HEARTBEAT=0`, não faz nada. Nunca lança.
 */
export function startRuntimeHeartbeat(opts: StartOptions = {}): boolean {
  try {
    if (state) return true;
    const env = opts.env ?? process.env;
    if (!heartbeatEnabled(env)) return false;
    const appMode =
      (opts.appMode ?? env.APP_MODE ?? "api").trim().toLowerCase() || "api";
    const injected = opts.redis ?? null;
    const redis = injected ?? createRedisFromEnv();
    if (!redis) return false;
    const now = opts.now ?? (() => new Date());
    const record = buildInstanceRecord({ appMode, startedAt: now(), now: now(), env });
    state = {
      timer: null,
      key: heartbeatKey(record.appMode, record.instanceId),
      redis,
      ownsRedis: !injected,
      record,
    };
    void beat();
    const timer = setInterval(() => void beat(), opts.intervalMs ?? HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    state.timer = timer;
    return true;
  } catch {
    state = null;
    return false;
  }
}

/** Para o sinal de vida e apaga a chave (o processo sai do estado "vivo" na hora). */
export async function stopRuntimeHeartbeat(): Promise<void> {
  const s = state;
  state = null;
  if (!s) return;
  if (s.timer) clearInterval(s.timer);
  try {
    // Em paralelo: com Redis lento o passo leva no máximo um timeout (3 s), não dois.
    await Promise.all([s.redis.del(s.key), s.redis.zrem(HEARTBEAT_INDEX_KEY, s.key)]);
  } catch {
    // a chave expira em 90 s de qualquer forma.
  }
  if (s.ownsRedis) {
    try {
      s.redis.disconnect?.();
    } catch {
      // ignora
    }
  }
}

export function resetRuntimeHeartbeatForTests(): void {
  if (state?.timer) clearInterval(state.timer);
  state = null;
}
