/**
 * Última mensagem RECEBIDA do cliente, exposta no passo Webhook como
 * `{{conversation.lastInboundMessage}}` (texto puro, ex.: "Oi tudo bem?").
 *
 * Lida no momento do passo (não no disparo), então pega também mensagens
 * que chegaram durante um atraso. Prefere a conversa do snapshot; sem ela,
 * usa a mensagem recebida mais recente de qualquer conversa do contato.
 * Notas internas e mensagens enviadas (agente/bot) são ignoradas.
 * Sem mensagem → string vazia.
 *
 * Mantenha alinhado com o grupo "Conversa" em
 * `frontend: src/lib/automation-webhook-variables.ts`.
 */
import { prisma } from "@/lib/prisma";

export const LAST_INBOUND_MESSAGE_KEY = "lastInboundMessage";

/** Algum template do passo cita a última mensagem recebida? Evita a query em todo webhook. */
export function webhookUsesLastInboundMessage(cfg: Record<string, unknown>): boolean {
  try {
    return JSON.stringify(cfg).includes(LAST_INBOUND_MESSAGE_KEY);
  } catch {
    return false;
  }
}

export async function loadLastInboundMessage(
  conversationId: string | null | undefined,
  contactId: string | null | undefined,
): Promise<string> {
  if (!conversationId && !contactId) return "";
  const where = conversationId
    ? { conversationId, direction: "in", isPrivate: false }
    : { conversation: { contactId: contactId as string }, direction: "in", isPrivate: false };
  const msg = await prisma.message.findFirst({
    where,
    orderBy: { createdAt: "desc" },
    select: { content: true },
  });
  return msg?.content ?? "";
}

/** Injeta `lastInboundMessage` dentro de `root.conversation` (cria o objeto se não houver conversa). */
export async function withLastInboundMessage(
  root: Record<string, unknown>,
  contactId: string | null | undefined,
): Promise<void> {
  const conv =
    root.conversation && typeof root.conversation === "object"
      ? (root.conversation as Record<string, unknown>)
      : null;
  const conversationId = typeof conv?.id === "string" ? conv.id : null;
  const text = await loadLastInboundMessage(conversationId, contactId);
  root.conversation = { ...(conv ?? {}), [LAST_INBOUND_MESSAGE_KEY]: text };
}
