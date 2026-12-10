/**
 * Job diário de retenção, dentro do worker-meta-webhook (C4 da auditoria de
 * banco, 05/10).
 *
 * `meta_webhook_events` chegou a 3,7 M de linhas sem limpeza: o serviço de
 * retenção (`db-retention.ts`) e a rota de cron existiam, mas nada os
 * agendava. Este tick roda no worker que já grava/lê a tabela.
 *
 * Como funciona
 * ─────────────
 * - A cada 10 min o processo olha o relógio. Dentro da janela da madrugada
 *   (`DB_RETENTION_WORKER_HOUR_UTC`, default 6 = 03:00 em Brasília, por
 *   `WINDOW_HOURS` horas) tenta a trava do dia no Redis
 *   (`cache.tryClaim("db-retention:<data UTC>")`, SET NX). Só UMA
 *   instância por dia ganha — com 2 réplicas do worker, uma roda e a outra
 *   não faz nada. Worker fora do ar na janela = aquele dia é pulado; o
 *   seguinte recolhe o atraso (o corte é por data, nada se perde).
 * - Quem ganhou chama `runDbRetention` só para as tabelas de
 *   `DB_RETENTION_WORKER_TARGETS` (default `meta_webhook_events`), sem o
 *   `count(*)` prévio, com teto de lotes e pausa entre eles.
 * - Loga o total apagado por tabela.
 *
 * O que NÃO apaga: evento não processado (`processed = false`), qualquer
 * coisa mais nova que a janela (`DB_RETENTION_META_WEBHOOK_DAYS`, default
 * 30 dias), e nada se faltar um dos índices de que o DELETE depende.
 *
 * Env
 * ───
 *   DB_RETENTION_WORKER             "0" desliga o job (default ligado)
 *   DB_RETENTION_WORKER_HOUR_UTC    hora UTC em que a janela abre (6)
 *   DB_RETENTION_WORKER_TARGETS     tabelas, separadas por vírgula
 *   DB_RETENTION_WORKER_MAX_BATCHES lotes de 5 mil por tabela por noite (60
 *                                   = 300 mil linhas; a tabela ganha ~120
 *                                   mil por dia)
 *   DB_RETENTION_WORKER_PAUSE_MS    pausa entre lotes (250)
 *   DB_RETENTION_AI_TURN_TEXT_DAYS  dias; PREENCHIDA liga a anulação do texto de
 *                                   ai_simple_turn_logs (vazia = não roda; ver
 *                                   db-retention.ts). Entra sozinha na lista.
 *   DB_RETENTION_BACKLOG_COUNT      "1" LIGA a contagem de linhas além do
 *                                   prazo (E0.5a). Default DESLIGADA: chave de
 *                                   ativação, ligada só com ordem do dono.
 *   DB_RETENTION_BACKLOG_TABLES     canário: só estas tabelas (vírgula);
 *                                   vazio = todos os alvos do registro
 *   DB_RETENTION_BACKLOG_TIMEOUT_MS teto por contagem (20000)
 *
 * Contagem além do prazo (E0.5a)
 * ──────────────────────────────
 * Depois do expurgo, na mesma rodada, conta por tabela as linhas mais velhas
 * que o prazo de cada alvo do registro de dado de contato
 * (`services/privacy/contact-data-registry.ts`), declarado ou provisório, e
 * loga `[db-retention] fora do prazo`. Só `SELECT count(*)`: não apaga nada
 * e não muda quais tabelas o expurgo apaga. Falha na contagem não afeta o
 * expurgo.
 */
import { cache } from "@/lib/cache";
import { getLogger } from "@/lib/logger";
import { runDbRetention, type RetentionRun } from "@/services/db-retention";
import { AI_TURN_TEXT_KEY, aiTurnTextDays } from "@/services/db-retention-config";
import { countRetentionBacklog, type BacklogRow } from "@/services/privacy/retention-backlog";

const log = getLogger("db-retention-sweeper");

const TICK_MS = 10 * 60_000;
const WINDOW_HOURS = 3;
/** A trava dura mais que a janela: ninguém roda duas vezes no mesmo dia. */
const CLAIM_TTL_SEC = 20 * 60 * 60;
const DEFAULT_TARGETS = ["meta_webhook_events"];

function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** Chave de ativação (§2.1): desligada por padrão; só `"1"` liga. */
export function isBacklogCountEnabled(): boolean {
  return (process.env.DB_RETENTION_BACKLOG_COUNT ?? "").trim() === "1";
}

function backlogTables(): string[] {
  return (process.env.DB_RETENTION_BACKLOG_TABLES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isDbRetentionWorkerEnabled(): boolean {
  return (process.env.DB_RETENTION_WORKER ?? "1").trim() !== "0";
}

function workerTargets(): string[] {
  const raw = process.env.DB_RETENTION_WORKER_TARGETS?.trim();
  const list = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const base = list.length > 0 ? list : DEFAULT_TARGETS;
  // Uma chave só: preencher DB_RETENTION_AI_TURN_TEXT_DAYS liga a anulação do
  // texto dos turnos da IA também aqui; vazia, a lista não muda.
  return aiTurnTextDays() !== null && !base.includes(AI_TURN_TEXT_KEY) ? [...base, AI_TURN_TEXT_KEY] : base;
}

/** `true` dentro da janela diária (hora UTC configurada + `WINDOW_HOURS`). */
export function isInsideRetentionWindow(now: Date): boolean {
  const opensAt = envInt("DB_RETENTION_WORKER_HOUR_UTC", 6, 0, 23);
  const hoursSinceOpen = (now.getUTCHours() - opensAt + 24) % 24;
  return hoursSinceOpen < WINDOW_HOURS;
}

/** Chave da trava: uma por dia UTC em que a janela ABRIU. */
export function retentionClaimKey(now: Date): string {
  const opensAt = envInt("DB_RETENTION_WORKER_HOUR_UTC", 6, 0, 23);
  // Janela que cruza a meia-noite UTC pertence ao dia em que abriu.
  const opened = new Date(now.getTime());
  if (now.getUTCHours() < opensAt) opened.setUTCDate(opened.getUTCDate() - 1);
  return `db-retention:${opened.toISOString().slice(0, 10)}`;
}

export type RetentionTickResult =
  | { ran: false; reason: "disabled" | "outside-window" | "claimed-elsewhere" }
  | { ran: true; run: RetentionRun; backlog?: BacklogRow[] };

/**
 * Um tick. Exportado para teste e para rodar à mão; `now` injetável.
 * Nunca lança: falha é logada e o dia fica para a próxima janela (a trava
 * já foi gasta — de propósito, para uma falha não virar laço de tentativas
 * em cima de um banco que já está sofrendo).
 */
export async function runDbRetentionTick(now: Date = new Date()): Promise<RetentionTickResult> {
  if (!isDbRetentionWorkerEnabled()) return { ran: false, reason: "disabled" };
  if (!isInsideRetentionWindow(now)) return { ran: false, reason: "outside-window" };
  if (!(await cache.tryClaim(retentionClaimKey(now), CLAIM_TTL_SEC))) {
    return { ran: false, reason: "claimed-elsewhere" };
  }

  const startedAt = Date.now();
  const run = await runDbRetention({
    apply: true,
    only: workerTargets(),
    count: false,
    maxBatches: envInt("DB_RETENTION_WORKER_MAX_BATCHES", 60, 1, 400),
    pauseMs: envInt("DB_RETENTION_WORKER_PAUSE_MS", 250, 0, 10_000),
  });
  for (const t of run.targets) {
    const payload = {
      table: t.key,
      cutoff: t.cutoff,
      deleted: t.deleted,
      batches: t.batches,
      hitCap: t.hitCap,
      ms: Date.now() - startedAt,
    };
    if (t.skipped) {
      log.warn({ ...payload, skipped: t.skipped }, "[db-retention] tabela pulada");
    } else {
      log.info(
        payload,
        t.scrubbed
          ? `[db-retention] ${t.key}: ${t.deleted} linhas com texto anulado`
          : `[db-retention] ${t.key}: ${t.deleted} linhas apagadas`,
      );
    }
  }
  const backlog = await logRetentionBacklog();
  return backlog ? { ran: true, run, backlog } : { ran: true, run };
}

/** Contagem de linhas além do prazo, por tabela. Nunca lança. */
async function logRetentionBacklog(): Promise<BacklogRow[] | undefined> {
  if (!isBacklogCountEnabled()) return undefined;
  try {
    const startedAt = Date.now();
    const rows = await countRetentionBacklog({
      timeoutMs: envInt("DB_RETENTION_BACKLOG_TIMEOUT_MS", 20_000, 1_000, 120_000),
      only: backlogTables(),
    });
    for (const b of rows) {
      log.info(
        {
          table: b.table,
          status: b.status,
          days: b.days,
          cutoff: b.cutoff,
          overdue: b.overdue,
          estRows: b.estRows,
          estAt: b.estAt,
          role: b.role,
          durationMs: b.durationMs,
          skipped: b.skipped,
        },
        `[db-retention] fora do prazo ${b.table}: ${b.overdue ?? b.skipped}`,
      );
    }
    log.info(
      {
        tables: rows.length,
        counted: rows.filter((r) => r.overdue !== null).length,
        skipped: rows.filter((r) => r.skipped).length,
        totalMs: Date.now() - startedAt,
      },
      "[db-retention] contagem fora do prazo concluída",
    );
    return rows;
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "[db-retention] contagem fora do prazo falhou",
    );
    return undefined;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Liga o tick no processo (idempotente). No-op com `DB_RETENTION_WORKER=0`. */
export function startDbRetentionSweeper(): void {
  if (timer || !isDbRetentionWorkerEnabled()) return;
  const tick = () => {
    if (running) return;
    running = true;
    void runDbRetentionTick()
      .catch((err) => {
        log.error(
          { err: err instanceof Error ? err.message : String(err) },
          "[db-retention] rodada falhou",
        );
      })
      .finally(() => {
        running = false;
      });
  };
  timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  log.info({ tickMs: TICK_MS, targets: workerTargets() }, "[db-retention] job diário ligado");
}

export function stopDbRetentionSweeper(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}
