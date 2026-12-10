/**
 * Decide se uma mensagem recebida abre turno do agente de IA.
 *
 * Ticket que voltou de um atendimento de pessoa (`returnToHuman`, janela
 * pós-encerramento) é da equipe: o 1º atendimento da IA já é pulado e o turno
 * também não pode abrir. Sem isto, quando nenhuma pessoa estava disponível o
 * resolvedor via a conversa sem dono e atribuía o agente de IA — o ticket
 * novo não tem estado de transferência, então nada o segurava.
 */
import { isReturnToHumanTicket } from "@/services/post-close-return";

export type AiTurnSkipReason =
  | "system_message"
  | "no_text"
  | "post_close_return_to_human"
  | "automation_consumed_silent"
  | "automation_replied"
  /** Política da org `automation_first`: automação com envio disparou e a IA cede (#precedência). */
  | "automation_precedence";

export function aiTurnSkipReason(input: {
  isSystemMessage?: boolean;
  hasText: boolean;
  returnToHuman?: boolean;
  automationReplied?: boolean;
  /** Fluxo ficou em silêncio com o cliente (observabilidade, #377). */
  automationKeptSilent?: boolean;
}): AiTurnSkipReason | null {
  if (input.isSystemMessage) return "system_message";
  if (!input.hasText) return "no_text";
  if (input.returnToHuman) return "post_close_return_to_human";
  if (input.automationReplied && input.automationKeptSilent) return "automation_consumed_silent";
  if (input.automationReplied) return "automation_replied";
  return null;
}

/** A conversa devolvida à equipe vem marcada pelo `findOrCreateConversation` dos canais. */
export function conversationIsReturnToHuman(conversation: object): boolean {
  return "returnToHuman" in conversation && Boolean((conversation as { returnToHuman?: unknown }).returnToHuman);
}

/**
 * Marca da criação (rápida) ou, nas mensagens seguintes do ticket, o estado
 * persistido: vale até um agente de IA assumir ou o ticket encerrar.
 */
export async function resolveReturnToHuman(conversation: { id: string }): Promise<boolean> {
  return conversationIsReturnToHuman(conversation) || (await isReturnToHumanTicket(conversation.id));
}
