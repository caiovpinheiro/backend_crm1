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
/**
 * Janela lida do índice; quem decide se está vivo é o `evaluateFleet`. O membro
 * continua no índice depois que a chave expira (90 s), então a janela também
 * serve para contar quantos boots um modo teve (loop de quedas lento).
 */
export const HEARTBEAT_INDEX_READ_WINDOW_MS = 10 * 60_000;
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

/** Modo do serviço a partir da chave do índice (`prefixo + modo:instanceId`). */
export function appModeFromKey(key: string): string | null {
  if (!key.startsWith(HEARTBEAT_KEY_PREFIX)) return null;
  const mode = key.slice(HEARTBEAT_KEY_PREFIX.length).split(":")[0];
  return mode || null;
}

export type FleetSignals = {
  instances: RuntimeInstance[];
  /**
   * Boots por modo na janela do índice, inclusive os que já expiraram: cada boot
   * deixa um membro (a chave do sinal) que sobrevive à validade de 90 s.
   */
  bootsByMode: Record<string, number>;
};

/**
 * Lê as instâncias com sinal de vida recente e a contagem de boots por modo
 * pelo índice (custo proporcional ao número de instâncias, não ao tamanho do
 * Redis). Chave expirada vira `null` no MGET e não é instância, mas conta como boot.
 */
export async function readFleetSignals(
  redis: HeartbeatRedis,
  nowMs: number = Date.now(),
): Promise<FleetSignals> {
  const keys = await redis.zrangebyscore(
    HEARTBEAT_INDEX_KEY,
    nowMs - HEARTBEAT_INDEX_READ_WINDOW_MS,
    "+inf",
  );
  const bootsByMode: Record<string, number> = {};
  if (keys.length === 0) return { instances: [], bootsByMode };
  for (const key of keys) {
    const mode = appModeFromKey(key);
    if (mode) bootsByMode[mode] = (bootsByMode[mode] ?? 0) + 1;
  }
  const values = await redis.mget(...keys);
  const instances: RuntimeInstance[] = [];
  for (const raw of values) {
    const inst = parseInstance(raw);
    if (inst) instances.push(inst);
  }
  return { instances, bootsByMode };
}

export async function readRuntimeInstances(
  redis: HeartbeatRedis,
  nowMs: number = Date.now(),
): Promise<RuntimeInstance[]> {
  return (await readFleetSignals(redis, nowMs)).instances;
}

type State = {
  timer: ReturnType<typeof setInterval> | null;
  key: string;
  redis: HeartbeatRedis;
  ownsRedis: boolean;
  record: RuntimeInstance;
  /** Batida em andamento (o encerramento espera por ela antes de desconectar). */
  inflight: Promise<void> | null;
};

/**
 * Estado em `globalThis`: se o módulo for carregado duas vezes no mesmo processo
 * (bundles do Next, instrumentation + rota), só existe um sinal por processo.
 */
const globalForHeartbeat = globalThis as unknown as { __runtimeHeartbeatState?: State | null };
function getState(): State | null {
  return globalForHeartbeat.__runtimeHeartbeatState ?? null;
}
function setState(next: State | null): void {
  globalForHeartbeat.__runtimeHeartbeatState = next;
}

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
  /** Só para teste: trata o Redis injetado como próprio (stop chama `disconnect`). */
  ownsRedis?: boolean;
};

/** Teto da espera pela batida em voo no encerramento (o teto do shutdown é 25 s). */
const STOP_WAIT_INFLIGHT_MS = 4_000;

/** Dispara uma batida e guarda a promessa no estado, para o encerramento poder esperá-la. */
function runBeat(): void {
  const s = getState();
  if (!s) return;
  const p: Promise<void> = beat().finally(() => {
    if (s.inflight === p) s.inflight = null;
  });
  s.inflight = p;
}

async function beat(): Promise<void> {
  const s = getState();
  if (!s) return;
  s.record = { ...s.record, lastSeenAt: new Date().toISOString() };
  try {
    // Conexão recém-aberta com `enableOfflineQueue: false` rejeita comandos
    // até o estado `ready`; espera um pouco no primeiro sinal.
    if (s.ownsRedis) await waitForRedisWritable(s.redis as unknown as Redis, 3_000);
    // O encerramento pode ter rodado durante a espera: não recria a chave.
    if (getState() !== s) return;
    await s.redis.set(s.key, JSON.stringify(s.record), "EX", HEARTBEAT_TTL_SEC);
    const nowMs = Date.now();
    await s.redis.zadd(HEARTBEAT_INDEX_KEY, nowMs, s.key);
    await s.redis.zremrangebyscore(HEARTBEAT_INDEX_KEY, "-inf", nowMs - HEARTBEAT_INDEX_PRUNE_MS);
    // O encerramento rodou no meio da batida (depois do check, durante os
    // comandos): desfaz o que ela escreveu, senão a chave fantasma fica 90 s.
    if (getState() !== s) {
      await Promise.all([s.redis.del(s.key), s.redis.zrem(HEARTBEAT_INDEX_KEY, s.key)]);
    }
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
    if (getState()) return true;
    const env = opts.env ?? process.env;
    if (!heartbeatEnabled(env)) return false;
    const appMode =
      (opts.appMode ?? env.APP_MODE ?? "api").trim().toLowerCase() || "api";
    const injected = opts.redis ?? null;
    const redis = injected ?? createRedisFromEnv();
    if (!redis) return false;
    const now = opts.now ?? (() => new Date());
    const record = buildInstanceRecord({ appMode, startedAt: now(), now: now(), env });
    const created: State = {
      timer: null,
      key: heartbeatKey(record.appMode, record.instanceId),
      redis,
      ownsRedis: opts.ownsRedis ?? !injected,
      record,
      inflight: null,
    };
    setState(created);
    runBeat();
    const timer = setInterval(() => runBeat(), opts.intervalMs ?? HEARTBEAT_INTERVAL_MS);
    timer.unref?.();
    created.timer = timer;
    return true;
  } catch {
    setState(null);
    return false;
  }
}

/** Para o sinal de vida e apaga a chave (o processo sai do estado "vivo" na hora). */
export async function stopRuntimeHeartbeat(): Promise<void> {
  const s = getState();
  setState(null);
  if (!s) return;
  if (s.timer) clearInterval(s.timer);
  // Uma batida em voo desfaz sozinha o que escreveu (chave e índice) ao ver o
  // encerramento; espera por ela ANTES de apagar e de desconectar, senão o
  // disconnect corta o desfazer e a chave fantasma fica 90 s. Com teto: Redis
  // travado não pode estourar o prazo do shutdown.
  if (s.inflight) {
    let cap: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        s.inflight,
        new Promise<void>((res) => {
          cap = setTimeout(res, STOP_WAIT_INFLIGHT_MS);
          cap.unref?.();
        }),
      ]);
    } catch {
      // a batida nunca lança; defensivo.
    } finally {
      if (cap) clearTimeout(cap);
    }
  }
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
  const s = getState();
  if (s?.timer) clearInterval(s.timer);
  setState(null);
}
