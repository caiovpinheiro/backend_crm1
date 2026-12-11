/**
 * Resultado da transferência e o que ele muda no registro. Puro (sem banco),
 * em arquivo próprio para o motor, a inatividade e a agenda usarem sem puxar
 * a distribuição.
 */

import type { V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";

/**
 * Resultado da transferência. `ok: false` = a rota falhou: o registro do turno
 * NÃO pode dizer que transferiu. `queued`: a conversa foi para a fila humana
 * pela rota padrão (sem responsável). `keptWithAi`: sem rota humana, a conversa
 * segue com a IA.
 */
export type HandoffOutcome =
  | { ok: true }
  | { ok: false; error: string; queued: boolean; keptWithAi: boolean };

/** Código gravado no turno e no evento quando a transferência falha. */
export const HANDOFF_FAILED = "handoff_failed";

/**
 * O que o registro do turno e o estado da conversa devem dizer sobre a transferência.
 * Falhou e a conversa foi para a fila humana: dono "pessoa", mas sem `handoff` nem ok.
 * Falhou e a IA segue com ela: dono continua o agente.
 */
export function handoffTurnRecord(outcome: HandoffOutcome): {
  ok: boolean;
  handoff: boolean;
  owner: "pessoa" | "agente";
  error?: typeof HANDOFF_FAILED;
} {
  if (outcome.ok) return { ok: true, handoff: true, owner: "pessoa" };
  return { ok: false, handoff: false, owner: outcome.keptWithAi ? "agente" : "pessoa", error: HANDOFF_FAILED };
}

/**
 * Alerta de prazo (opcional): minutos configurados quando a transferência
 * chegou a uma pessoa (ou à fila humana). Ausente/desligado/destino IA = undefined.
 */
export function handoffSlaMinutes(
  config: Pick<V2AgentConfig, "handoff">,
  destination: Pick<V2Destination, "type">,
  outcome: HandoffOutcome,
): number | undefined {
  const minutes = config.handoff?.slaAlert?.minutes;
  if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1) return undefined;
  if (destination.type === "ai_agent") return undefined;
  if (!outcome.ok && !outcome.queued) return undefined;
  return minutes;
}
