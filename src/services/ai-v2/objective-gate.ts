/**
 * Cola entre o objetivo da missão e quem dispara o follow-up (agenda,
 * inatividade, áudio): lê o fato, passa pela porta e devolve a decisão. Quem
 * chama grava o registro (`objective-decisions.ts`) e age (cancela, segura,
 * envia). Nada de domínio de cliente.
 */

import type { V2Objective } from "@/lib/ai-v2/types";
import { decideObjectiveGate, type FactResolution, type ObjectiveGate } from "./objective";
import { resolveObjectiveFact } from "./objective-facts";
import type { ObjectiveReason } from "./objective-decisions";

export type ObjectiveEvaluation = {
  fact: FactResolution;
  gate: ObjectiveGate;
};

export async function evaluateObjective(args: {
  objective: V2Objective;
  organizationId: string;
  conversationId: string;
  contactId: string;
  /** Negócio da linha/conversa. Nunca "o mais recente do contato". */
  dealId: string | null;
  anchorAt: Date | null;
  rowCreatedAt: Date | null;
  now: Date;
  timeZone: string;
  heldSince: Date | null;
  firstPendingAt: Date | null;
  sentForObjective: number;
  /** Passo "no fim" da régua: não conta no teto nem fecha pela janela (só conclusão, desconhecido e envio ligado). */
  endStep?: boolean;
}): Promise<ObjectiveEvaluation> {
  const r = await resolveObjectiveFact(args);
  const gate = decideObjectiveGate({
    objective: args.objective,
    fact: r.fact,
    now: args.now,
    heldSince: args.heldSince,
    firstPendingAt: args.endStep ? null : args.firstPendingAt,
    deadlinePassed: args.endStep ? null : r.deadlinePassed,
    sentForObjective: args.endStep ? 0 : args.sentForObjective,
  });
  return { fact: r.fact, gate };
}

/** Motivo do registro para a decisão da porta. */
export function gateReason(g: ObjectiveGate): ObjectiveReason {
  if (g.action === "send") return "objective_pending";
  if (g.action === "cancel") return g.reason;
  return g.reason === "objective_unknown" ? "objective_unknown" : g.reason === "conflict" ? "conflict" : "send_disabled";
}
