/**
 * Proteção contra sobrecarga do processo (por réplica). Dois sinais, o maior
 * nível vale: (1) atraso do event loop (`perf_hooks.monitorEventLoopDelay`) e
 * (2) fila de espera por conexão do pool do Postgres (`waitingCount`). Acima
 * do limite, recusa primeiro as chamadas ACESSÓRIAS e de RELATÓRIO e depois
 * as LEITURAS PESADAS (classes de `api-cost-class.ts`). Essenciais (enviar
 * mensagem, salvar, mover, auth) e leituras comuns (lista do inbox, etc.)
 * nunca são recusadas aqui, em nenhum nível, por nenhum sinal.
 *
 * Ordem de recusa por nível
 * ─────────────────────────
 * - 0: ninguém.
 * - 1: `accessory` e `report_read`.
 * - 2: também `heavy_read`.
 * - nunca: `essential` e `cached_read`.
 *
 * Sinal 1 — event loop
 * ────────────────────
 * A janela (`OVERLOAD_WINDOW_MS`, 10 s) é dividida em 5 fatias. A cada fatia
 * o histograma é lido e zerado; o p99 da janela é o MAIOR p99 das fatias
 * dentro dela (conservador: uma fatia ruim já conta) e o p50 é a mediana dos
 * p50. Antes de completar a 1ª janela, vale o que já foi medido.
 *
 * Níveis (avaliados a cada fatia)
 * - 0: normal.
 * - 1: p99 da janela ≥ `OVERLOAD_P99_MS` (200) → 503 para o nível 1.
 * - 2: p99 continua ≥ `OVERLOAD_P99_MS` por mais uma janela inteira depois
 *   de entrar no nível 1, OU p99 ≥ `OVERLOAD_HEAVY_P99_MS` (500) → 503 também
 *   para `heavy_read`.
 * - Histerese: só volta a 0 quando o p99 da janela fica abaixo de
 *   `OVERLOAD_RECOVER_P99_MS` (150) — como o p99 é o máximo das fatias, isso
 *   exige uma janela inteira calma. Entre 150 e 200 o nível fica como está.
 *
 * Sinal 2 — espera por conexão do banco (só medindo por padrão)
 * ─────────────────────────────────────────────────────────────
 * O pool da API tem poucas conexões (20) e, quando elas acabam, as
 * requisições ESPERAM (até 8 s) sem atrasar o event loop — o sinal 1 não vê.
 * Aqui o `waitingCount` do pool registrado (`registerDbPool`) é amostrado a
 * cada `OVERLOAD_DB_POOL_SAMPLE_MS` (250 ms; timer com `unref`, uma leitura
 * de número; nada por requisição além de ler o nível já calculado). Uma
 * amostra conta como "esperando" com `waitingCount ≥ OVERLOAD_DB_POOL_MIN_WAITING`
 * (1): pool cheio SEM ninguém esperando é normal e não conta.
 * - 1: a fração da janela (`OVERLOAD_DB_POOL_WINDOW_MS`, 10 s) com gente
 *   esperando chega a `OVERLOAD_DB_POOL_ENTER_RATIO` (0,6, "a maior parte da
 *   janela"). A janela começa vazia: um pico isolado (ou o início do
 *   processo) não chega lá; são precisos ≥ 6 s de espera.
 * - 2: continua em ≥ 0,6 por mais uma janela inteira depois de entrar no 1.
 * - Histerese: volta a 0 só abaixo de `OVERLOAD_DB_POOL_RECOVER_RATIO` (0,2).
 *   Entre 0,2 e 0,6 o nível 1 fica como está; o nível 2 não fica preso: depois
 *   de uma janela inteira abaixo de 0,6 ele cai para o 1.
 * - Timer atrasado: uma leitura com espera vale por no máximo
 *   `ceil(ENTER_RATIO × janela) − 1` passos, então uma leitura sozinha nunca
 *   entra no nível 1; o que passa disso fica desconhecido (ver `DbPoolSignal`).
 *   Os prazos usam relógio monotônico (`performance.now()`).
 * - `OVERLOAD_DB_POOL_ENFORCE` ausente ou 0 (padrão): SÓ MEDE. Não recusa
 *   nada; cada chamada que ele recusaria sozinho (o event loop não recusou)
 *   conta em `crm_overload_db_pool_rejections_total{class,mode="measure"}` e a
 *   mudança de nível vai para o log (uma linha por mudança, nunca por
 *   requisição). Com 1, recusa (`mode="enforce"`, 503 igual ao do event loop).
 * - Sem pool registrado, valor inválido ou erro na leitura: vale 0 — a
 *   proteção nunca derruba requisição.
 * - O nível EM VIGOR é o maior entre os dois sinais; o do banco só entra com
 *   `OVERLOAD_DB_POOL_ENFORCE=1`. Gauges: `crm_overload_level` (em vigor),
 *   `crm_overload_db_pool_level` e `crm_overload_db_pool_waiting_ratio`
 *   (sempre medidos).
 *
 * Resposta 503: `{ message, code: "OVERLOADED", class, retryAfterMs }` +
 * `Retry-After`, `retryAfterMs` = `OVERLOAD_RETRY_AFTER_MS` (5000, entre 2 e
 * 5 s) — igual para os dois sinais. `OVERLOAD_P99_MS=0` desliga a proteção
 * INTEIRA: sem medidor de event loop, sem amostragem do banco, nenhum 503 e
 * gauges do banco em 0 (um único interruptor de emergência).
 *
 * Aquecimento (gate de carga, item E — deploy sem pico de sobrecarga)
 * ──────────────────────────────────────────────────────────────────
 * Nos primeiros `OVERLOAD_WARMUP_MS` (60 s) de vida do PROCESSO o event loop
 * atrasa por motivos que passam sozinhos (JIT, conexões novas com banco e
 * Redis, cache frio) — justamente quando todas as abas reconectam depois do
 * deploy. Nesse período a guarda MEDE (nível, p50/p99 e métricas seguem
 * valendo) mas NÃO recusa: a chamada que seria 503 passa e conta em
 * `crm_overload_warmup_spared_total{class}`. Vale para os dois sinais (no do
 * banco só conta ali com `OVERLOAD_DB_POOL_ENFORCE=1`; só medindo, o
 * aquecimento também não conta em `…db_pool_rejections_total`). Depois disso
 * o nível medido vale na hora (inclusive o que já vinha acima).
 * `OVERLOAD_WARMUP_MS=0` desliga o aquecimento.
 */
import { monitorEventLoopDelay, performance, type IntervalHistogram } from "node:perf_hooks";

import type { ApiCostClass } from "@/lib/api-cost-class";
import { readDbPoolWaiting } from "@/lib/db-pool-metrics";
import { getLogger } from "@/lib/logger";
import { metrics } from "@/lib/metrics";

const log = getLogger("overload-guard");

export type OverloadLevel = 0 | 1 | 2;

export type OverloadConfig = {
  /** 0 = desligado. */
  thresholdMs: number;
  windowMs: number;
  heavyThresholdMs: number;
  recoverMs: number;
  retryAfterMs: number;
  /** Vida do processo (ms) em que a guarda mede mas não recusa. 0 = sem aquecimento. */
  warmupMs: number;
};

export const OVERLOAD_DEFAULTS = {
  thresholdMs: 200,
  windowMs: 10_000,
  retryAfterMs: 5_000,
  warmupMs: 60_000,
} as const;
const SLICES_PER_WINDOW = 5;

type Env = Record<string, string | undefined>;

function num(raw: string | undefined): number | null {
  const v = raw?.trim();
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function getOverloadConfig(env: Env = process.env): OverloadConfig {
  const thresholdMs = num(env.OVERLOAD_P99_MS) ?? OVERLOAD_DEFAULTS.thresholdMs;
  const windowMs = Math.max(1_000, num(env.OVERLOAD_WINDOW_MS) ?? OVERLOAD_DEFAULTS.windowMs);
  const heavy = num(env.OVERLOAD_HEAVY_P99_MS);
  const recover = num(env.OVERLOAD_RECOVER_P99_MS);
  const retry = num(env.OVERLOAD_RETRY_AFTER_MS) ?? OVERLOAD_DEFAULTS.retryAfterMs;
  return {
    thresholdMs,
    windowMs,
    heavyThresholdMs: heavy !== null && heavy > thresholdMs ? heavy : thresholdMs * 2.5,
    recoverMs: recover !== null && recover < thresholdMs ? recover : thresholdMs * 0.75,
    retryAfterMs: Math.min(5_000, Math.max(2_000, retry)),
    warmupMs: num(env.OVERLOAD_WARMUP_MS) ?? OVERLOAD_DEFAULTS.warmupMs,
  };
}

export type OverloadState = {
  level: OverloadLevel;
  /** Desde quando o p99 está ≥ limite (sem interrupção); `null` = não está. */
  aboveSince: number | null;
};

/** Transição pura de nível — testável sem relógio nem medidor. */
export function nextOverloadState(
  prev: OverloadState,
  sample: { p99Ms: number; now: number },
  cfg: OverloadConfig,
): OverloadState {
  if (cfg.thresholdMs <= 0) return { level: 0, aboveSince: null };
  const { p99Ms, now } = sample;
  if (p99Ms >= cfg.thresholdMs) {
    const aboveSince = prev.aboveSince ?? now;
    const persisted = prev.level >= 1 && now - aboveSince >= cfg.windowMs;
    const level: OverloadLevel =
      p99Ms >= cfg.heavyThresholdMs || persisted || prev.level === 2 ? 2 : 1;
    return { level, aboveSince };
  }
  if (p99Ms < cfg.recoverMs) return { level: 0, aboveSince: null };
  // Faixa de histerese: mantém o nível, mas a contagem de "acima" recomeça.
  return { level: prev.level, aboveSince: null };
}

/** `true` se a classe deve receber 503 no nível atual. */
export function overloadRejectsClass(level: OverloadLevel, cls: ApiCostClass): boolean {
  if (cls === "accessory" || cls === "report_read") return level >= 1;
  if (cls === "heavy_read") return level >= 2;
  return false;
}

export type DelaySample = { p50Ms: number; p99Ms: number };

export type OverloadSnapshot = DelaySample & { level: OverloadLevel };

/**
 * Guarda com medidor e relógio injetáveis. `tick()` = fim de uma fatia:
 * lê o medidor, atualiza a janela deslizante e o nível.
 */
export class OverloadGuard {
  private slices: Array<DelaySample & { at: number }> = [];
  private state: OverloadState = { level: 0, aboveSince: null };
  private last: DelaySample = { p50Ms: 0, p99Ms: 0 };

  constructor(
    private readonly readSlice: () => DelaySample,
    private readonly now: () => number,
    private readonly config: () => OverloadConfig,
  ) {}

  tick(): OverloadSnapshot {
    const cfg = this.config();
    const now = this.now();
    this.slices.push({ ...this.readSlice(), at: now });
    // Mantém só as fatias da última janela (tolerância de meia fatia).
    const sliceMs = cfg.windowMs / SLICES_PER_WINDOW;
    const from = now - cfg.windowMs + sliceMs / 2;
    this.slices = this.slices.filter((s) => s.at > from).slice(-SLICES_PER_WINDOW);
    const p99Ms = Math.max(...this.slices.map((s) => s.p99Ms));
    const p50s = this.slices.map((s) => s.p50Ms).sort((a, b) => a - b);
    const p50Ms = p50s[Math.floor(p50s.length / 2)] ?? 0;
    this.last = { p50Ms, p99Ms };
    const prevLevel = this.state.level;
    this.state = nextOverloadState(this.state, { p99Ms, now }, cfg);
    if (this.state.level !== prevLevel) {
      const payload = { from: prevLevel, to: this.state.level, p50Ms, p99Ms };
      if (this.state.level > prevLevel) log.warn(payload, "sobrecarga: nível subiu");
      else log.info(payload, "sobrecarga: nível desceu");
    }
    return this.snapshot();
  }

  snapshot(): OverloadSnapshot {
    return { level: this.state.level, ...this.last };
  }
}

// ── Sinal do banco: espera por conexão do pool ───────────────────────────

export type DbPoolConfig = {
  /** Recusa de verdade (`OVERLOAD_DB_POOL_ENFORCE=1`). Padrão: só mede. */
  enforce: boolean;
  /** Período da amostragem (ms). */
  sampleMs: number;
  /** Janela (ms): base da fração e do "mais uma janela inteira" do nível 2. */
  windowMs: number;
  /** `waitingCount` ≥ isto conta a amostra como "esperando". */
  minWaiting: number;
  /** Fração da janela esperando para entrar no nível 1. */
  enterRatio: number;
  /** Abaixo desta fração volta a 0 (histerese). */
  recoverRatio: number;
};

export const DB_POOL_DEFAULTS = {
  sampleMs: 250,
  windowMs: 10_000,
  minWaiting: 1,
  enterRatio: 0.6,
} as const;

function isTruthyEnv(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

/** `OVERLOAD_DB_POOL_ENFORCE` ligado? (1 leitura de env; só chamada quando o banco já recusaria.) */
export function isDbPoolEnforced(env: Env = process.env): boolean {
  return isTruthyEnv(env.OVERLOAD_DB_POOL_ENFORCE);
}

export function getDbPoolConfig(env: Env = process.env): DbPoolConfig {
  const windowMs = Math.max(1_000, num(env.OVERLOAD_DB_POOL_WINDOW_MS) ?? DB_POOL_DEFAULTS.windowMs);
  const sampleMs = Math.min(
    windowMs,
    Math.max(50, num(env.OVERLOAD_DB_POOL_SAMPLE_MS) ?? DB_POOL_DEFAULTS.sampleMs),
  );
  const minWaiting = Math.max(
    1,
    Math.floor(num(env.OVERLOAD_DB_POOL_MIN_WAITING) ?? DB_POOL_DEFAULTS.minWaiting),
  );
  const enter = num(env.OVERLOAD_DB_POOL_ENTER_RATIO);
  const enterRatio = enter !== null && enter > 0 && enter <= 1 ? enter : DB_POOL_DEFAULTS.enterRatio;
  const recover = num(env.OVERLOAD_DB_POOL_RECOVER_RATIO);
  return {
    enforce: isDbPoolEnforced(env),
    sampleMs,
    windowMs,
    minWaiting,
    enterRatio,
    recoverRatio: recover !== null && recover > 0 && recover < enterRatio ? recover : enterRatio / 3,
  };
}

/** Estado do sinal do banco: o do event loop mais o prazo de descida do nível 2. */
export type DbPoolState = OverloadState & {
  /**
   * Só no nível 2: desde quando a fração está abaixo de `enterRatio` (e ainda
   * não abaixo de `recoverRatio`). Zera quando a fração volta a `enterRatio`.
   */
  belowSince?: number | null;
};

/**
 * Transição pura de nível do sinal do banco — testável sem relógio nem pool.
 * `waitingRatio` = fração da janela com gente esperando conexão (0–1).
 * Parecido com `nextOverloadState`: entra no 1; sobe para o 2 só se continuar
 * acima por mais uma janela inteira; só volta a 0 abaixo do limite de
 * recuperação (entre os dois o nível 1 fica e a contagem de "acima" recomeça).
 * Diferença: o nível 2 não fica preso na faixa de histerese — depois de uma
 * janela inteira abaixo de `enterRatio` ele cai para o 1 (basta uma conexão
 * esperando em 25% das amostras para segurá-lo para sempre, senão).
 */
export function nextDbPoolState(
  prev: DbPoolState,
  sample: { waitingRatio: number; now: number },
  cfg: DbPoolConfig,
): DbPoolState {
  const { waitingRatio, now } = sample;
  if (waitingRatio >= cfg.enterRatio) {
    const aboveSince = prev.aboveSince ?? now;
    const persisted = prev.level >= 1 && now - aboveSince >= cfg.windowMs;
    return { level: persisted || prev.level === 2 ? 2 : 1, aboveSince };
  }
  if (waitingRatio < cfg.recoverRatio) return { level: 0, aboveSince: null };
  if (prev.level === 2) {
    const belowSince = prev.belowSince ?? now;
    if (now - belowSince >= cfg.windowMs) return { level: 1, aboveSince: null };
    return { level: 2, aboveSince: null, belowSince };
  }
  return { level: prev.level, aboveSince: null };
}

export type DbPoolSnapshot = {
  level: OverloadLevel;
  /** Fração (0–1) da janela com gente esperando conexão. */
  waitingRatio: number;
  /** Última leitura de `waitingCount`. */
  waiting: number;
};

const DB_POOL_ZERO: DbPoolSnapshot = { level: 0, waitingRatio: 0, waiting: 0 };

/**
 * Sinal do banco com leitor e relógio injetáveis. `sample()` = uma amostra:
 * lê a espera, atualiza a janela (anel de bits que começa VAZIO, então nem o
 * início do processo nem um pico isolado enchem a janela) e o nível. Nunca
 * lança.
 *
 * Timer atrasado (event loop ocupado): uma leitura com espera vale pelos
 * passos de `sampleMs` que ficaram para trás, mas no máximo por
 * `ceil(enterRatio × janela) − 1` posições — então UMA leitura sozinha nunca
 * chega a `enterRatio` (só uma janela com várias leituras chega). O que passa
 * do teto fica desconhecido: não vira espera e não apaga nada. Uma leitura
 * SEM espera escreve só o próprio passo: o atraso não prova calma, e a espera
 * real já medida só sai do anel pelo caminho normal (uma posição por leitura).
 * (Só se `enterRatio` ≤ 1/janela um passo sozinho já alcança o limite.)
 */
export class DbPoolSignal {
  private ring = new Uint8Array(0);
  private pos = 0;
  private hits = 0;
  private lastAt: number | null = null;
  private state: DbPoolState = { level: 0, aboveSince: null };
  private last: DbPoolSnapshot = DB_POOL_ZERO;

  constructor(
    private readonly readWaiting: () => number,
    private readonly now: () => number,
    private readonly config: () => DbPoolConfig,
  ) {}

  sample(): DbPoolSnapshot {
    const cfg = this.config();
    const now = this.now();
    const size = Math.max(1, Math.round(cfg.windowMs / cfg.sampleMs));
    if (this.ring.length !== size) {
      this.ring = new Uint8Array(size);
      this.pos = 0;
      this.hits = 0;
    }
    let waiting = 0;
    try {
      const raw = Number(this.readWaiting());
      waiting = Number.isFinite(raw) && raw > 0 ? raw : 0;
    } catch {
      waiting = 0;
    }
    const hit = waiting >= cfg.minWaiting ? 1 : 0;
    const elapsed = this.lastAt === null ? cfg.sampleMs : now - this.lastAt;
    const behind = Number.isFinite(elapsed) ? Math.max(1, Math.round(elapsed / cfg.sampleMs)) : 1;
    const maxFill = Math.max(1, Math.ceil(cfg.enterRatio * size) - 1);
    const steps = hit ? Math.min(behind, maxFill) : 1;
    this.lastAt = now;
    for (let i = 0; i < steps; i++) {
      this.hits += hit - this.ring[this.pos];
      this.ring[this.pos] = hit;
      this.pos = (this.pos + 1) % size;
    }
    const waitingRatio = this.hits / size;
    const prevLevel = this.state.level;
    this.state = nextDbPoolState(this.state, { waitingRatio, now }, cfg);
    this.last = { level: this.state.level, waitingRatio, waiting };
    if (this.state.level !== prevLevel) {
      const payload = {
        signal: "db_pool",
        from: prevLevel,
        to: this.state.level,
        waitingRatio: Math.round(waitingRatio * 100) / 100,
        waiting,
        enforce: cfg.enforce,
      };
      const mode = cfg.enforce ? "" : " (só medindo: não recusa)";
      if (this.state.level > prevLevel) log.warn(payload, `sobrecarga do banco: nível subiu${mode}`);
      else log.info(payload, `sobrecarga do banco: nível desceu${mode}`);
    }
    return this.last;
  }

  snapshot(): DbPoolSnapshot {
    return this.last;
  }
}

// ── Instância do processo ────────────────────────────────────────────────

type ProcessState = {
  guard: OverloadGuard | null;
  /** Vida do processo em ms (injetável nos testes). */
  uptimeMs: () => number;
  histogram: IntervalHistogram | null;
  timer: ReturnType<typeof setInterval> | null;
  /** Medidor indisponível neste runtime: não tenta de novo a cada requisição. */
  failed: boolean;
  /** Sinal do banco (espera por conexão). */
  dbSignal: DbPoolSignal | null;
  dbTimer: ReturnType<typeof setInterval> | null;
  dbFailed: boolean;
};

const globalForOverload = globalThis as typeof globalThis & { __crmOverloadGuard?: ProcessState };

function processState(): ProcessState {
  if (!globalForOverload.__crmOverloadGuard) {
    globalForOverload.__crmOverloadGuard = {
      guard: null,
      uptimeMs: processUptimeMs,
      histogram: null,
      timer: null,
      failed: false,
      dbSignal: null,
      dbTimer: null,
      dbFailed: false,
    };
  }
  return globalForOverload.__crmOverloadGuard;
}

const NS_PER_MS = 1e6;

function processUptimeMs(): number {
  return process.uptime() * 1_000;
}

/** Processo ainda no aquecimento (`OVERLOAD_WARMUP_MS`)? */
export function isOverloadWarmingUp(cfg: OverloadConfig = getOverloadConfig()): boolean {
  return cfg.warmupMs > 0 && processState().uptimeMs() < cfg.warmupMs;
}

/**
 * Liga o medidor deste processo (idempotente). Só roda onde a API atende
 * (chamado na 1ª requisição autenticada); no Vitest só com guarda injetada.
 */
export function ensureOverloadGuardStarted(): OverloadGuard | null {
  const s = processState();
  if (s.guard) return s.guard;
  if (s.failed || process.env.VITEST === "true") return null;
  const cfg = getOverloadConfig();
  if (cfg.thresholdMs <= 0) return null;
  try {
    const histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
    const guard = new OverloadGuard(
      () => {
        const sample =
          histogram.count > 0
            ? {
                p50Ms: histogram.percentile(50) / NS_PER_MS,
                p99Ms: histogram.percentile(99) / NS_PER_MS,
              }
            : { p50Ms: 0, p99Ms: 0 };
        histogram.reset();
        return sample;
      },
      () => Date.now(),
      () => getOverloadConfig(),
    );
    const timer = setInterval(() => guard.tick(), cfg.windowMs / SLICES_PER_WINDOW);
    timer.unref?.();
    s.guard = guard;
    s.histogram = histogram;
    s.timer = timer;
    return guard;
  } catch (err) {
    s.failed = true;
    log.warn({ err }, "monitorEventLoopDelay indisponível — proteção de sobrecarga desligada");
    return null;
  }
}

/** Nível e atraso do EVENT LOOP deste processo (0 se a guarda não está ligada). */
export function getOverloadSnapshot(): OverloadSnapshot {
  const guard = processState().guard ?? ensureOverloadGuardStarted();
  return guard ? guard.snapshot() : { level: 0, p50Ms: 0, p99Ms: 0 };
}

/**
 * Liga a amostragem do banco (idempotente), junto com a 1ª chamada guardada.
 * Sem pool registrado a leitura vale 0, então ligar cedo é inofensivo. No
 * Vitest só com sinal injetado; `OVERLOAD_P99_MS=0` não liga nada.
 */
export function ensureDbPoolSignalStarted(): DbPoolSignal | null {
  const s = processState();
  if (s.dbSignal) return s.dbSignal;
  if (s.dbFailed || process.env.VITEST === "true") return null;
  if (getOverloadConfig().thresholdMs <= 0) return null;
  try {
    // Relógio monotônico: ajuste do relógio do sistema não mexe nos prazos.
    const signal = new DbPoolSignal(readDbPoolWaiting, () => performance.now(), () => getDbPoolConfig());
    const timer = setInterval(() => signal.sample(), getDbPoolConfig().sampleMs);
    timer.unref?.();
    s.dbSignal = signal;
    s.dbTimer = timer;
    return signal;
  } catch (err) {
    s.dbFailed = true;
    log.warn({ err }, "amostragem do pool do banco indisponível — sinal do banco desligado");
    return null;
  }
}

/** Nível do sinal do banco (0 sem amostrador). Só lê um número já calculado. */
function dbPoolLevelNow(): OverloadLevel {
  const sig = processState().dbSignal ?? ensureDbPoolSignalStarted();
  return sig ? sig.snapshot().level : 0;
}

/** Sinal do banco deste processo (zeros com a proteção desligada ou sem pool). */
export function getDbPoolSnapshot(): DbPoolSnapshot {
  if (getOverloadConfig().thresholdMs <= 0) return DB_POOL_ZERO;
  const sig = processState().dbSignal ?? ensureDbPoolSignalStarted();
  return sig ? sig.snapshot() : DB_POOL_ZERO;
}

/**
 * Nível EM VIGOR: o maior entre event loop e banco. O banco só conta com
 * `OVERLOAD_DB_POOL_ENFORCE=1`; só medindo, é o nível do event loop.
 */
export function getEffectiveOverloadLevel(): OverloadLevel {
  const el = getOverloadSnapshot().level;
  if (!isDbPoolEnforced()) return el;
  return Math.max(el, getDbPoolSnapshot().level) as OverloadLevel;
}

export type OverloadRejection = {
  retryAfterMs: number;
  /** Qual sinal recusou. */
  signal: "event_loop" | "db_pool";
};

function countDbPoolRejection(cls: ApiCostClass, mode: "measure" | "enforce"): void {
  try {
    metrics.apiCost.dbPoolRejections.inc({ class: cls, mode });
  } catch {
    /* métrica nunca derruba a requisição */
  }
}

/**
 * Decide se a chamada desta classe recebe 503 agora. `null` = segue.
 * Nunca recusa `essential` nem `cached_read`. Event loop e banco valem pelo
 * maior nível; o banco só recusa com `OVERLOAD_DB_POOL_ENFORCE=1` — senão só
 * conta o que recusaria (`mode="measure"`). No aquecimento do processo
 * (`OVERLOAD_WARMUP_MS`) mede mas não recusa: conta a chamada poupada.
 */
export function checkOverload(cls: ApiCostClass): OverloadRejection | null {
  if (cls === "essential" || cls === "cached_read") return null;
  const cfg = getOverloadConfig();
  if (cfg.thresholdMs <= 0) return null;
  // Liga os medidores já na 1ª chamada, mesmo no aquecimento.
  const { level } = getOverloadSnapshot();
  let signal: OverloadRejection["signal"] | null = overloadRejectsClass(level, cls)
    ? "event_loop"
    : null;
  let dbMeasureOnly = false;
  if (!signal) {
    const dbLevel = dbPoolLevelNow();
    if (dbLevel > 0 && overloadRejectsClass(dbLevel, cls)) {
      if (isDbPoolEnforced()) signal = "db_pool";
      else dbMeasureOnly = true;
    }
  }
  if (!signal && !dbMeasureOnly) return null;
  if (isOverloadWarmingUp(cfg)) {
    if (signal) {
      try {
        metrics.apiCost.warmupSpared.inc({ class: cls });
      } catch {
        /* métrica nunca derruba a requisição */
      }
    }
    return null;
  }
  if (dbMeasureOnly) {
    countDbPoolRejection(cls, "measure");
    return null;
  }
  if (signal === "db_pool") countDbPoolRejection(cls, "enforce");
  return { retryAfterMs: cfg.retryAfterMs, signal: signal as OverloadRejection["signal"] };
}

/**
 * Só testes: injeta uma guarda (medidor/relógio falsos) ou limpa. Com guarda
 * injetada o processo conta como já aquecido, salvo `uptimeMs` próprio.
 * `dbSignal` injeta o sinal do banco (sem ele, no Vitest, vale 0).
 */
export function setOverloadGuardForTests(
  guard: OverloadGuard | null,
  opts: { uptimeMs?: () => number; dbSignal?: DbPoolSignal | null } = {},
): void {
  const s = processState();
  if (s.timer) clearInterval(s.timer);
  if (s.dbTimer) clearInterval(s.dbTimer);
  s.histogram?.disable();
  globalForOverload.__crmOverloadGuard = {
    guard,
    uptimeMs: opts.uptimeMs ?? (guard ? () => Number.POSITIVE_INFINITY : processUptimeMs),
    histogram: null,
    timer: null,
    failed: false,
    dbSignal: opts.dbSignal ?? null,
    dbTimer: null,
    dbFailed: false,
  };
}
