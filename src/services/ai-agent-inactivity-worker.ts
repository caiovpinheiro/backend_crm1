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

import { randomUUID } from "node:crypto";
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

/** Trava entre processos/réplicas só em volta da passada de lembretes (a mais longa). */
const TICK_LOCK_KEY = "lock:ai-agent-inactivity-tick";
const TICK_LOCK_TTL_SEC = 600;
/** Renovação do TTL durante a passada: uma passada longa não perde a trava. */
const TICK_LOCK_RENEW_MS = (TICK_LOCK_TTL_SEC * 1000) / 3;
/** Sem reentrância no mesmo processo: uma passada ainda rodando impede a seguinte. */
let tickRunning = false;

/**
 * Passada de lembretes, uma por vez (incidente 10/12: passadas sobrepostas
 * enviavam o mesmo lembrete N vezes). Pula se este processo já está rodando
 * uma ou se outra réplica detém a trava. A trava tem dono (token único), é
 * renovada enquanto a passada roda e só é solta por quem ainda é o dono.
 * Retorna true se a passada rodou.
 */
export async function runIdlePassGuarded(now: Date = new Date()): Promise<boolean> {
  if (tickRunning) {
    log.info("[ai-inactivity] passada anterior ainda rodando — passada de lembretes pulada");
    return false;
  }
  tickRunning = true;
  const token = `${process.pid}:${randomUUID()}`;
  let locked = false;
  let renew: ReturnType<typeof setInterval> | null = null;
  try {
    const cache = await import("@/lib/cache");
    locked = await cache.tryClaim(TICK_LOCK_KEY, TICK_LOCK_TTL_SEC, token);
    if (!locked) {
      log.info("[ai-inactivity] outra instância está na passada — passada de lembretes pulada");
      return false;
    }
    renew = setInterval(() => {
      cache.renewClaim(TICK_LOCK_KEY, token, TICK_LOCK_TTL_SEC).then((ok) => {
        if (!ok) log.warn("[ai-inactivity] trava da passada perdida (dono mudou ou expirou)");
      }).catch(() => undefined);
    }, TICK_LOCK_RENEW_MS);
    renew.unref?.();
    await import("@/services/ai-v2/inactivity")
      .then(({ processIdleV2 }) => processIdleV2(now))
      .catch((err) =>
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] v2 falhou"),
      );
    return true;
  } finally {
    if (renew) clearInterval(renew);
    if (locked) {
      try {
        const { releaseClaim } = await import("@/lib/cache");
        await releaseClaim(TICK_LOCK_KEY, token);
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] não soltou a trava do tick (expira sozinha)");
      }
    }
    tickRunning = false;
  }
}

/** Tick completo: passada de lembretes sob trava e, sem esperar por ela em outra réplica, o resto. */
export async function runGuardedTick(now: Date = new Date()): Promise<boolean> {
  const ran = await runIdlePassGuarded(now);
  await tickRest(now);
  return ran;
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
  await tickRest(now);
}

async function tickRest(now: Date): Promise<void> {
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

  // Entrega de voz incerta (áudio que seguiu "pending" depois da espera): decide o desfecho
  // (só a linha escrita, o texto de contingência uma vez, ou nada). Sem estado incerto, uma leitura e sai.
  if (process.env.AI_V2_VOICE_RECONCILE !== "0") {
    await import("@/services/ai-v2/voice-delivery-reconcile")
      .then(({ reconcileVoiceDeliveries }) => reconcileVoiceDeliveries(now))
      .catch((err) =>
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] reconciliação de voz falhou"),
      );
  }

  // Alerta de prazo da transferência (opcional, desligado por padrão): sem conversa armada,
  // a passada faz UMA leitura e sai. Sem sobreposição: o tick seguinte é pulado se esta ainda roda.
  if (process.env.AI_V2_HANDOFF_SLA_WORKER !== "0") {
    await import("@/services/ai-v2/handoff-sla-worker")
      .then(({ runHandoffSlaGuarded }) => runHandoffSlaGuarded(now))
      .catch((err) =>
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] alerta de prazo da transferência falhou"),
      );
  }

  // Pesquisa de satisfação (CSAT): roda DEPOIS da rede de inbound parado (um atraso dela não pode atrasar a
  // distribuição) e com orçamento de tempo próprio; desligada por padrão (chave de org
  // `csat.config` ausente). Sem org ligada, a passada faz UMA leitura e sai.
  if (process.env.CSAT_WORKER !== "0") {
    await import("@/services/csat/worker")
      .then(({ processCsat }) => processCsat(now))
      .catch((err) =>
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-inactivity] csat falhou"),
      );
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
