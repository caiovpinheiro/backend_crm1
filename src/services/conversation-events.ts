/**
 * Eventos de atividade no chat da conversa (timeline do inbox).
 *
 * Distintos de notas internas (`messageType=note`): EVENT é ação automática
 * do sistema/agente IA; NOTE é anotação manual de um humano.
 *
 * Persistidos como `Message` com `messageType = "event:{action}"` — o campo
 * já é string livre, sem migration. `isPrivate=true` para não ir ao cliente
 * nem virar preview da lista.
 */

import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { getOrgIdOrNull } from "@/lib/request-context";
import { publishNewMessage } from "@/lib/realtime-events";
import { noteMessageChange, noteMessageChanges } from "@/lib/cache/message-versions";
import { primeMessageBoardScopes } from "@/lib/board-invalidation";

export const CONVERSATION_EVENT_ACTIONS = [
  "distribuicao",
  "atribuicao",
  "transferencia",
  "status",
  "tabulacao",
  "tag",
  "entrada",
  "saida",
  "ia",
  "template",
] as const;

export type ConversationEventAction =
  (typeof CONVERSATION_EVENT_ACTIONS)[number];

export const EVENT_MESSAGE_TYPE_PREFIX = "event:";

export function eventMessageType(action: ConversationEventAction): string {
  return `${EVENT_MESSAGE_TYPE_PREFIX}${action}`;
}

export function isEventMessageType(
  messageType: string | null | undefined,
): boolean {
  if (!messageType) return false;
  return (
    messageType === "event" ||
    messageType.startsWith(EVENT_MESSAGE_TYPE_PREFIX)
  );
}

/** Texto curto do evento de fila. Motivo técnico fica no meta/logs. */
export function queueWaitingConsultantText(
  departmentName?: string | null,
): string {
  const dept = (departmentName ?? "").trim();
  return dept
    ? `Enfileirada em ${dept} — sem consultor elegível`
    : "Enfileirada — sem consultor elegível";
}

/** Remove códigos SCREAMING_SNAKE e encurta copy legado de fila. */
function stripReasonCodesFromChatText(text: string): string {
  let t = text
    .replace(/\s*\([A-Z][A-Z0-9]*(_[A-Z0-9]+)+\)/g, "")
    .replace(/\s+[A-Z][A-Z0-9]*(_[A-Z0-9]+)+(?=\s|$)/g, "")
    .replace(/^Conversa enfileirada para\s+/i, "Enfileirada em ")
    .replace(/aguardando consultor elegível/gi, "sem consultor elegível")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+[—–-]\s*$/g, "")
    .trim();
  if (/^aguardando consultor/i.test(t) || /^sem consultor elegível$/i.test(t)) {
    return "Enfileirada — sem consultor elegível";
  }
  return t;
}

export async function createConversationEvent(args: {
  conversationId: string;
  action: ConversationEventAction;
  text: string;
  actor: string;
  /** User.id do agente humano — vai no SSE; o nome já vai em senderName. */
  actorUserId?: string | null;
  authorType?: "bot" | "system";
  /** Se houver mensagem recente com um destes prefixos, não duplica. */
  dedupeStartsWith?: string[];
  dedupeWindowMs?: number;
}): Promise<{ id: string } | null> {
  const text = stripReasonCodesFromChatText(args.text);
  if (!text) return null;

  const authorType = args.authorType ?? "system";
  const actor =
    args.actor.trim() || (authorType === "bot" ? "Agente IA" : "Sistema");

  if (args.dedupeStartsWith?.length && (args.dedupeWindowMs ?? 0) > 0) {
    const since = new Date(Date.now() - args.dedupeWindowMs!);
    const existing = await prisma.message.findFirst({
      where: {
        conversationId: args.conversationId,
        isPrivate: true,
        createdAt: { gte: since },
        AND: [
          {
            OR: [
              { messageType: "note" },
              { messageType: "event" },
              { messageType: { startsWith: EVENT_MESSAGE_TYPE_PREFIX } },
            ],
          },
          {
            OR: args.dedupeStartsWith.map((prefix) => ({
              content: { startsWith: prefix },
            })),
          },
        ],
      },
      select: { id: true },
    });
    if (existing) return existing;
  }

  const saved = await prisma.message.create({
    data: withOrgFromCtx({
      conversationId: args.conversationId,
      content: text,
      direction: "out",
      messageType: eventMessageType(args.action),
      isPrivate: true,
      authorType,
      senderName: actor,
      sendStatus: "sent",
    }),
  });
  void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);

  const conv = await prisma.conversation
    .findUnique({
      where: { id: args.conversationId },
      select: { contactId: true, organizationId: true },
    })
    .catch(() => null);

  publishNewMessage({
    organizationId: conv?.organizationId ?? getOrgIdOrNull(),
    conversationId: args.conversationId,
    contactId: conv?.contactId ?? null,
    direction: "out",
    messageType: saved.messageType,
    content: text,
    timestamp: saved.createdAt,
    senderName: actor,
    senderUserId: args.actorUserId ?? null,
  });

  return { id: saved.id };
}

export type ConversationEventInput = Parameters<typeof createConversationEvent>[0];

/**
 * Versão em lote de `createConversationEvent` (lotes de troca de
 * responsável). Mesmas linhas, mesmo dedupe e o mesmo `new_message` por
 * evento gravado; muda só o número de comandos: um `findMany` para o
 * dedupe, um `createManyAndReturn` e um `findMany` das conversas, qualquer
 * que seja o tamanho do lote. Falha do insert em lote cai no caminho de
 * um por um. Não lança.
 */
export async function createConversationEventsMany(
  inputs: ConversationEventInput[],
): Promise<void> {
  const items = inputs
    .map((args) => {
      const text = stripReasonCodesFromChatText(args.text);
      const authorType = args.authorType ?? "system";
      const actor =
        args.actor.trim() || (authorType === "bot" ? "Agente IA" : "Sistema");
      const windowMs =
        args.dedupeStartsWith?.length && (args.dedupeWindowMs ?? 0) > 0
          ? args.dedupeWindowMs!
          : 0;
      return { args, text, authorType, actor, windowMs };
    })
    .filter((i) => i.text);
  if (items.length === 0) return;

  try {
    // Dedupe: uma leitura para o lote inteiro (maior janela, todos os
    // prefixos); cada item confere só a própria janela e os próprios prefixos.
    const withDedupe = items.filter((i) => i.windowMs > 0);
    let recent: { conversationId: string; content: string | null; createdAt: Date }[] = [];
    if (withDedupe.length > 0) {
      const maxWindow = Math.max(...withDedupe.map((i) => i.windowMs));
      const prefixes = [...new Set(withDedupe.flatMap((i) => i.args.dedupeStartsWith ?? []))];
      recent = await prisma.message.findMany({
        where: {
          conversationId: { in: [...new Set(withDedupe.map((i) => i.args.conversationId))] },
          isPrivate: true,
          createdAt: { gte: new Date(Date.now() - maxWindow) },
          AND: [
            {
              OR: [
                { messageType: "note" },
                { messageType: "event" },
                { messageType: { startsWith: EVENT_MESSAGE_TYPE_PREFIX } },
              ],
            },
            { OR: prefixes.map((prefix) => ({ content: { startsWith: prefix } })) },
          ],
        },
        select: { conversationId: true, content: true, createdAt: true },
      });
    }

    const now = Date.now();
    const accepted: typeof items = [];
    for (const item of items) {
      if (item.windowMs > 0) {
        const since = now - item.windowMs;
        const prefixes = item.args.dedupeStartsWith ?? [];
        const hit = (convId: string, content: string | null | undefined) =>
          convId === item.args.conversationId &&
          prefixes.some((p) => (content ?? "").startsWith(p));
        if (recent.some((r) => r.createdAt.getTime() >= since && hit(r.conversationId, r.content))) {
          continue;
        }
        // O caminho de um por um enxergaria o evento anterior do mesmo lote.
        if (accepted.some((a) => hit(a.args.conversationId, a.text))) continue;
      }
      accepted.push(item);
    }
    if (accepted.length === 0) return;

    let saved: {
      id: string;
      organizationId: string;
      conversationId: string;
      externalId: string | null;
      messageType: string;
      content: string | null;
      senderName: string | null;
      createdAt: Date;
    }[];
    try {
      saved = await prisma.message.createManyAndReturn({
        data: accepted.map((i) =>
          withOrgFromCtx({
            conversationId: i.args.conversationId,
            content: i.text,
            direction: "out",
            messageType: eventMessageType(i.args.action),
            isPrivate: true,
            authorType: i.authorType,
            senderName: i.actor,
            sendStatus: "sent",
          }),
        ),
        select: {
          id: true,
          organizationId: true,
          conversationId: true,
          externalId: true,
          messageType: true,
          content: true,
          senderName: true,
          createdAt: true,
        },
      });
    } catch {
      for (const i of accepted) {
        await createConversationEvent(i.args).catch(() => null);
      }
      return;
    }

    // `senderUserId` do SSE não fica na linha: casa pelo conteúdo gravado.
    const actorUserIdsByRow = new Map<string, (string | null)[]>();
    for (const i of accepted) {
      const key = `${i.args.conversationId}\u0000${eventMessageType(i.args.action)}\u0000${i.text}\u0000${i.actor}`;
      const list = actorUserIdsByRow.get(key) ?? [];
      list.push(i.args.actorUserId ?? null);
      actorUserIdsByRow.set(key, list);
    }

    void noteMessageChanges(
      saved.map((s) => ({
        organizationId: s.organizationId,
        conversationId: s.conversationId,
        kind: "new" as const,
        ids: [s.id, s.externalId],
      })),
    );

    const convIds = [...new Set(saved.map((s) => s.conversationId))];
    const convs = await prisma.conversation
      .findMany({
        where: { id: { in: convIds } },
        select: { id: true, contactId: true, organizationId: true },
      })
      .catch(() => []);
    const convById = new Map(convs.map((c) => [c.id, c]));

    // O `new_message` resolve o escopo do board por contato; uma consulta
    // para o lote em vez de uma por contato (mesmo resultado, cache de 60 s).
    const orgId = convs[0]?.organizationId ?? getOrgIdOrNull();
    if (orgId) {
      await primeMessageBoardScopes(
        orgId,
        convs.map((c) => c.contactId).filter((id): id is string => !!id),
      ).catch(() => {});
    }

    for (const s of saved) {
      const conv = convById.get(s.conversationId);
      const key = `${s.conversationId}\u0000${s.messageType}\u0000${s.content ?? ""}\u0000${s.senderName ?? ""}`;
      const senderUserId = actorUserIdsByRow.get(key)?.shift() ?? null;
      publishNewMessage({
        organizationId: conv?.organizationId ?? getOrgIdOrNull(),
        conversationId: s.conversationId,
        contactId: conv?.contactId ?? null,
        direction: "out",
        messageType: s.messageType,
        content: s.content ?? "",
        timestamp: s.createdAt,
        senderName: s.senderName,
        senderUserId,
      });
    }
  } catch {
    /* espelho não pode derrubar o lote */
  }
}
