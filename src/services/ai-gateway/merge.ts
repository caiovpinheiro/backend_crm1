/**
 * Ponto de conferência antes de enviar (agrupamento de mensagens do gateway).
 *
 * O gateway chama `checkpointBeforeSend` quando já tem a mensagem pronta e ainda
 * NÃO a enviou. Se o cliente escreveu de novo enquanto o turno rodava, o turno
 * novo está esperando; aqui ele é absorvido (uma vez por turno) e quem chama
 * decide, pelo estado que ele mesmo tem, o que refazer:
 *
 *   situação            executou ação?  enviou?   resultado
 *   "clean"             não             não       `redo_all`: descarta o rascunho e responde tudo junto
 *   "executed_unsent"   sim             não       `rewrite`: mantém o que foi feito e só reescreve a mensagem
 *   "sent"              (qualquer)      sim       `keep`: não absorve; o turno seguinte roda sabendo o que foi dito
 *
 * Nada aqui é chamado pelo motor atual. Sem regra de segmento, texto ou idioma.
 */
import { getLogger } from "@/lib/logger";
import { absorbNewerTurn, peekNewerWaitingTurn } from "@/services/ai/turn-manager";

const log = getLogger("ai-gateway.merge");

export type CheckpointSituation = "clean" | "executed_unsent" | "sent";

/** Estado do turno que só quem chama conhece. */
export type CheckpointState = {
  /** Alguma ação com efeito (envio de material, mudança de etapa, gravação, agendamento…) já rodou neste turno, nesta ou em tentativa anterior. */
  executedActions: boolean;
  /** A mensagem ao cliente deste turno já foi enviada. */
  sent: boolean;
};

export function classifyCheckpoint(s: CheckpointState): CheckpointSituation {
  if (s.sent) return "sent";
  return s.executedActions ? "executed_unsent" : "clean";
}

export type CheckpointArgs = {
  turnId?: string;
  /** `orgId` do GatewayArgs. */
  organizationId: string;
  /** `claimedAt` entregue pelo engine ao gateway (posse do turno). */
  claimedAt?: Date | null;
  /** Texto que o turno já estava respondendo (`userMessage`). */
  userMessage: string;
  state: CheckpointState;
};

export type CheckpointOutcome =
  | { kind: "keep"; reason: "sent" | "no_turn" | "none_waiting" | "already_absorbed" | "not_owner" | "lost_race" | "error"; situation: CheckpointSituation }
  | { kind: "redo_all"; situation: "clean"; absorbedTurnIds: string[]; absorbedMessageIds: string[]; absorbedText: string; mergedUserMessage: string }
  | { kind: "rewrite"; situation: "executed_unsent"; absorbedTurnIds: string[]; absorbedMessageIds: string[]; absorbedText: string; mergedUserMessage: string };

/**
 * `keep` = pode seguir (enviar o que tem, ou, se já enviou, terminar). Falha ao
 * consultar o banco também vira `keep/error`: o pior caso é o comportamento de
 * hoje (duas respostas), nunca uma resposta perdida.
 */
export async function checkpointBeforeSend(a: CheckpointArgs): Promise<CheckpointOutcome> {
  const situation = classifyCheckpoint(a.state);
  if (situation === "sent") return { kind: "keep", reason: "sent", situation };
  if (!a.turnId) return { kind: "keep", reason: "no_turn", situation };
  try {
    // Consulta barata antes de abrir transação.
    const peek = await peekNewerWaitingTurn({ turnId: a.turnId, organizationId: a.organizationId });
    if (peek.alreadyAbsorbed) return { kind: "keep", reason: "already_absorbed", situation };
    if (!peek.waiting) return { kind: "keep", reason: "none_waiting", situation };
    const r = await absorbNewerTurn({ turnId: a.turnId, organizationId: a.organizationId, claimedAt: a.claimedAt ?? null });
    if (!r.absorbed) return { kind: "keep", reason: r.reason, situation };
    const mergedUserMessage = [a.userMessage, r.text].filter((s) => s.trim()).join("\n");
    const base = { absorbedTurnIds: r.absorbedTurnIds, absorbedMessageIds: r.messageIds, absorbedText: r.text, mergedUserMessage };
    return situation === "clean" ? { kind: "redo_all", situation, ...base } : { kind: "rewrite", situation, ...base };
  } catch (err) {
    log.error({ turnId: a.turnId, err: err instanceof Error ? err.message : String(err) }, "[ai-gateway.merge] conferência falhou; segue sem absorver");
    return { kind: "keep", reason: "error", situation };
  }
}
