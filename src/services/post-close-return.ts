/**
 * Regra "a IA só entra quando o atendimento é dela", parte 1: o que fazer
 * com a mensagem que chega logo depois de uma conversa encerrada.
 *
 * - Cortesia ("ok", "obrigado", 👍) nos N minutos após o encerramento, de
 *   quem quer que tenha encerrado (pessoa, fluxo ou agente): fica registrada
 *   na conversa encerrada. Não abre ticket, não chama a IA, não dispara
 *   fluxo. Antes virava ticket novo, herdava o agente de IA do contato e o
 *   agente respondia "posso ajudar em mais alguma coisa?" a um "obrigado".
 * - Mensagem com conteúdo nos M minutos após um atendimento feito por uma
 *   pessoa: o ticket novo não herda o agente de IA — vai para a equipe
 *   (distribuição), que tem o contexto.
 *
 * Janelas por organização: `conversation.postCloseCourtesyMinutes` (padrão
 * 15) e `conversation.postCloseReturnToHumanMinutes` (padrão 60); "0"
 * desliga. Independe do "Protocolo de encerramento". Nenhum domínio de
 * cliente.
 */

import { isIdleClosingText, messageHasMedia } from "@/lib/ai-agents/tabulation-classify-policy";
import { getLogger } from "@/lib/logger";
import { getOrgSettingFor, getOrgSettingOrDefault } from "@/lib/org-settings";
import { prisma } from "@/lib/prisma";
import { prismaBase } from "@/lib/prisma-base";
import { getOrgIdOrNull } from "@/lib/request-context";
import { captureCsatReply } from "@/services/csat/answer";
import { orgHasHumanRoute } from "@/services/distribution/return-route";

const log = getLogger("post-close-return");

export const POST_CLOSE_COURTESY_MINUTES_KEY = "conversation.postCloseCourtesyMinutes";
export const POST_CLOSE_RETURN_TO_HUMAN_MINUTES_KEY = "conversation.postCloseReturnToHumanMinutes";
export const POST_CLOSE_COURTESY_MINUTES_DEFAULT = 15;
export const POST_CLOSE_RETURN_TO_HUMAN_MINUTES_DEFAULT = 60;

export type RecentResolvedConversation = {
  id: string;
  organizationId: string;
  channelId: string | null;
  closedAt: Date | null;
  hasHumanReply: boolean;
};

export type PostCloseInbound =
  // Nota 1 a 5 da pesquisa de satisfação (CSAT): fica na conversa encerrada, como a cortesia.
  | { kind: "survey_answer"; conversation: RecentResolvedConversation; score: number }
  | { kind: "courtesy"; conversation: RecentResolvedConversation; windowMinutes: number }
  | { kind: "return_to_human"; conversation: RecentResolvedConversation; windowMinutes: number }
  // Voltou de atendimento de pessoa, mas a org não tem rota humana (distribuição
  // desligada, Por Leads ou sem widget): a IA atende como antes. Quem cria o
  // ticket registra `post_close_return_unrouted`.
  | { kind: "return_to_human_unrouted"; conversation: RecentResolvedConversation; windowMinutes: number };

/** Minutos de uma configuração da org; inválido cai no padrão, negativo vira 0. */
export async function postCloseWindowMinutes(key: string, fallback: number): Promise<number> {
  const raw = await getOrgSettingOrDefault(key, String(fallback));
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, n);
}

function isMediaMessage(messageType: string | null | undefined): boolean {
  return messageHasMedia({ direction: "in", content: "", messageType: messageType ?? "" });
}

/** Só texto curto de cortesia: sem mídia, sem pergunta, sem pedido. */
export function isCourtesyOnlyInbound(text: string | null | undefined, messageType: string | null | undefined): boolean {
  const content = (text ?? "").trim();
  if (!content) return false;
  if (messageHasMedia({ direction: "in", content: "", messageType: messageType ?? "" })) return false;
  return isIdleClosingText(content);
}

export async function findRecentResolvedConversation(args: {
  contactId: string;
  channel: string;
  channelId: string | null;
  withinMs: number;
  now?: Date;
}): Promise<RecentResolvedConversation | null> {
  const now = args.now ?? new Date();
  const since = new Date(now.getTime() - args.withinMs);
  const row = await prisma.conversation.findFirst({
    where: {
      contactId: args.contactId,
      channel: args.channel,
      status: "RESOLVED",
      closedAt: { gte: since },
      ...(args.channelId ? { channelId: args.channelId } : {}),
    },
    orderBy: { closedAt: "desc" },
    select: { id: true, organizationId: true, channelId: true, closedAt: true, hasHumanReply: true },
  });
  return row ?? null;
}

/**
 * Decide, antes de abrir um ticket novo, se a mensagem pertence ao
 * atendimento que acabou de encerrar. Nunca lança: na dúvida, segue o
 * caminho normal.
 */
export async function resolvePostCloseInbound(args: {
  contactId: string;
  channel: string;
  channelId: string | null;
  text: string | null | undefined;
  messageType: string | null | undefined;
  now?: Date;
}): Promise<PostCloseInbound | null> {
  try {
    // Resposta da pesquisa de satisfação (CSAT): antes da cortesia. Só com a
    // pesquisa ligada na org e só se a mensagem pode ser nota ou opt-out; com
    // a chave ausente nada além da leitura da config (em cache) acontece.
    const csat = await captureCsatReply({
      organizationId: getOrgIdOrNull(),
      contactId: args.contactId,
      channelId: args.channelId,
      text: isMediaMessage(args.messageType) ? null : args.text,
      now: args.now,
    });
    if (csat?.kind === "answered") {
      const closed = await prisma.conversation.findUnique({
        where: { id: csat.conversationId },
        select: { id: true, organizationId: true, channelId: true, closedAt: true, hasHumanReply: true },
      });
      if (closed) {
        log.info({ contactId: args.contactId, conversationId: closed.id }, "[pós-encerramento] resposta da pesquisa fica na conversa encerrada; sem ticket novo, sem IA");
        return { kind: "survey_answer", conversation: closed, score: csat.score };
      }
    }
    const courtesyMinutes = await postCloseWindowMinutes(POST_CLOSE_COURTESY_MINUTES_KEY, POST_CLOSE_COURTESY_MINUTES_DEFAULT);
    if (courtesyMinutes > 0 && isCourtesyOnlyInbound(args.text, args.messageType)) {
      const recent = await findRecentResolvedConversation({
        contactId: args.contactId,
        channel: args.channel,
        channelId: args.channelId,
        withinMs: courtesyMinutes * 60_000,
        now: args.now,
      });
      if (recent) {
        log.info(
          { contactId: args.contactId, conversationId: recent.id, windowMinutes: courtesyMinutes },
          "[pós-encerramento] cortesia fica na conversa encerrada; sem ticket novo e sem IA",
        );
        return { kind: "courtesy", conversation: recent, windowMinutes: courtesyMinutes };
      }
    }
    const returnMinutes = await postCloseWindowMinutes(POST_CLOSE_RETURN_TO_HUMAN_MINUTES_KEY, POST_CLOSE_RETURN_TO_HUMAN_MINUTES_DEFAULT);
    if (returnMinutes > 0) {
      const recent = await findRecentResolvedConversation({
        contactId: args.contactId,
        channel: args.channel,
        channelId: args.channelId,
        withinMs: returnMinutes * 60_000,
        now: args.now,
      });
      if (recent?.hasHumanReply && !(await orgHasHumanRoute(recent.organizationId))) {
        log.warn(
          { contactId: args.contactId, conversationId: recent.id },
          "[pós-encerramento] retorno após atendimento de pessoa, mas a org não tem rota humana; a IA atende",
        );
        return { kind: "return_to_human_unrouted", conversation: recent, windowMinutes: returnMinutes };
      }
      if (recent?.hasHumanReply) {
        log.info(
          { contactId: args.contactId, conversationId: recent.id, windowMinutes: returnMinutes },
          "[pós-encerramento] último atendimento foi de uma pessoa; ticket novo vai para a equipe, não para a IA",
        );
        return { kind: "return_to_human", conversation: recent, windowMinutes: returnMinutes };
      }
    }
    return null;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "[pós-encerramento] decisão falhou; caminho normal");
    return null;
  }
}

/**
 * O ticket ainda é "retorno ao humano"? Deriva de dado persistido, sem coluna
 * nova: o ticket (WhatsApp) foi aberto pela mensagem do cliente (1ª mensagem
 * recebida), dentro da janela contada do encerramento de um atendimento em que
 * uma pessoa respondeu. O estado dura até alguém assumir com um agente de IA
 * ou o ticket encerrar: resposta de pessoa não o libera (responder não dá
 * dono ao ticket) e o prazo só decide se o ticket nasceu como retorno, não
 * quando a IA pode assumir. Ticket de origem nossa (automação, campanha,
 * operador) ou com agente de IA como responsável segue o caminho normal.
 * Nunca lança: na dúvida, `false`.
 */
export async function isReturnToHumanTicket(conversationId: string): Promise<boolean> {
  try {
    const conv = await prismaBase.conversation.findUnique({
      where: { id: conversationId },
      select: {
        organizationId: true,
        contactId: true,
        channel: true,
        channelId: true,
        status: true,
        createdAt: true,
        assignedTo: { select: { type: true } },
        messages: { orderBy: { createdAt: "asc" }, take: 1, select: { direction: true } },
      },
    });
    if (!conv || conv.status === "RESOLVED" || conv.channel !== "whatsapp") return false;
    if (conv.assignedTo?.type === "AI") return false;
    if (conv.messages[0]?.direction !== "in") return false;
    const raw = await getOrgSettingFor(conv.organizationId, POST_CLOSE_RETURN_TO_HUMAN_MINUTES_KEY);
    const parsed = Number.parseInt(String(raw ?? "").trim(), 10);
    const minutes = Number.isFinite(parsed) ? Math.max(0, parsed) : POST_CLOSE_RETURN_TO_HUMAN_MINUTES_DEFAULT;
    if (minutes <= 0) return false;
    const prev = await prismaBase.conversation.findFirst({
      where: {
        id: { not: conversationId },
        organizationId: conv.organizationId,
        contactId: conv.contactId,
        channel: conv.channel,
        status: "RESOLVED",
        closedAt: { not: null, lte: conv.createdAt },
        ...(conv.channelId ? { channelId: conv.channelId } : {}),
      },
      orderBy: { closedAt: "desc" },
      select: { closedAt: true, hasHumanReply: true },
    });
    if (!prev?.closedAt || !prev.hasHumanReply) return false;
    if (conv.createdAt.getTime() - prev.closedAt.getTime() > minutes * 60_000) return false;
    // Com pessoa como dona o ticket é dela. Sem dono e sem rota humana ninguém
    // atenderia: a IA volta a atender.
    if (conv.assignedTo?.type === "HUMAN") return true;
    return orgHasHumanRoute(conv.organizationId);
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "[pós-encerramento] estado de retorno ao humano falhou; caminho normal");
    return false;
  }
}
