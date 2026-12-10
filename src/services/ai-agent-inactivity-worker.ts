/**
 * Worker de inatividade dos agentes de IA.
 *
 * A cada tick: aviso e encerramento por falta de resposta conforme a
 * configuração de cada agente (motor v2, "Começo e fim › Cliente sem
 * responder"), a agenda do v2 (retomada agendada e follow-up por etapa) e a
 * rede de segurança de inbound parado (conversa com
 * responsável IA sem resposta há muito tempo vai para a distribuição) e a
 * passada de cobertura de espera humana em modo sombra (só grava episódios).
 */

import { enqueueDistributionStuckInbound } from "@/lib/distribution-execute-queue";
import { scheduleBackgroundInterval, scheduleBackgroundTimeout } from "@/lib/background-timers";
import { getLogger } from "@/lib/logger";
import { STUCK_INBOUND_MS } from "@/services/ai/stuck-inbound-distribution";

const log = getLogger("ai-agent-inactivity-worker");

const INTERVAL_MS = Number(process.env.AI_AGENT_INACTIVITY_INTERVAL_MS) || 60_000;

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

let started = false;

/** Trava entre processos/réplicas: dura mais que uma passada longa e é solta no fim. */
const TICK_LOCK_KEY = "lock:ai-agent-inactivity-tick";
const TICK_LOCK_TTL_SEC = 600;
/** Sem reentrância no mesmo processo: uma passada ainda rodando impede a seguinte. */
let tickRunning = false;

/**
 * Uma passada por vez (incidente 10/12: passadas sobrepostas enviavam o mesmo
 * lembrete N vezes). Pula o tick se este processo já está rodando um ou se
 * outra réplica detém a trava; a trava é sempre solta no finally.
 */
export async function runGuardedTick(now: Date = new Date()): Promise<boolean> {
  if (tickRunning) {
    log.info("[ai-inactivity] passada anterior ainda rodando — tick pulado");
    return false;
  }
  tickRunning = true;
  let locked = false;
  try {
    const { tryClaim } = await import("@/lib/cache");
    locked = await tryClaim(TICK_LOCK_KEY, TICK_LOCK_TTL_SEC, String(process.pid));
    if (!locked) {
      log.info("[ai-inactivity] outra instância está na passada — tick pulado");
      return false;
    }
    await tickOnce(now);
    return true;
  } finally {
    if (locked) {
      try {
        const { del } = await import("@/lib/cache");
        await del(TICK_LOCK_KEY);
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] não soltou a trava do tick (expira sozinha)");
      }
    }
    tickRunning = false;
  }
}

export function startAIAgentInactivityWorker() {
  if (started) return;
  if (process.env.AI_AGENT_INACTIVITY_WORKER === "0") {
    log.info("[ai-inactivity] worker desativado via env");
    return;
  }
  started = true;
  const tick = async () => {
    try {
      await runGuardedTick();
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] tick falhou");
    }
  };
  // Primeiro tick depois de 20s pra dar tempo do servidor subir.
  scheduleBackgroundTimeout(() => {
    void tick();
    scheduleBackgroundInterval(() => void tick(), INTERVAL_MS);
  }, 20_000);
  log.info({ tickMs: INTERVAL_MS }, "[ai-inactivity] worker iniciado");
}

export async function tickOnce(now: Date = new Date()): Promise<void> {
  await import("@/services/ai-v2/inactivity")
    .then(({ processIdleV2 }) => processIdleV2(now))
    .catch((err) =>
      log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] v2 falhou"),
    );

  // Agenda do v2 (retomada agendada e follow-up por etapa): sem nada
  // configurado, não há linha e a passada não faz nada.
  if (process.env.AI_V2_AGENDA_WORKER !== "0") {
    await import("@/services/ai-v2/agenda-worker")
      .then(({ processAgendaV2 }) => processAgendaV2(now))
      .catch((err) =>
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] agenda v2 falhou"),
      );
  }

  try {
    const queued = await enqueueDistributionStuckInbound({
      apply: true,
      stuckMs: envMs("AI_AGENT_STUCK_INBOUND_MS", STUCK_INBOUND_MS),
    });
    if (!queued) {
      log.warn("[ai-inactivity] stuck-inbound não enfileirado (Redis/fila down)");
    }
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] enqueue stuck-inbound falhou");
  }

  // Cobertura de espera humana (modo SOMBRA): só registra episódios, NÃO envia
  // nada. Sem organização habilitada em sombra, a passada faz uma leitura e sai.
  // Roda DEPOIS da rede de segurança de inbound parado: um atraso dela
  // (orçamento de 20 s) não pode atrasar a distribuição.
  if (process.env.AI_HUMAN_WAIT_COVERAGE_WORKER !== "0") {
    await import("@/services/coverage/shadow/shadow-scan")
      .then(({ processHumanWaitCoverage }) => processHumanWaitCoverage(now))
      .catch((err) =>
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] cobertura (sombra) falhou"),
      );
  }
}
