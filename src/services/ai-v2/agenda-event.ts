/**
 * Linha `kind = "event"` da agenda: aconteceu algo no negócio (resultado de uma
 * etapa externa, dúvida respondida) e a conversa precisa ser retomada. Usa a
 * mesma tabela e o mesmo worker da régua e do retorno combinado; o índice único
 * de abertos é por conversa E tipo, então não derruba o retorno pendente.
 * Nenhum domínio de cliente.
 */

import { randomUUID } from "node:crypto";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { agendaTimezone, nextAllowedSlot } from "./agenda";

/** Pessoa que escreveu há até isto ainda está na conversa: o evento sai já. */
export const EVENT_LIVE_CONVERSATION_MS = 60 * 60_000;
/** Marca a resposta da equipe dentro do complemento do evento. */
export const TEAM_ANSWER_PREFIX = "Resposta da equipe: ";

type EventDelegate = {
  findFirst: (args: { where: Record<string, unknown>; select: Record<string, boolean> }) => Promise<{ id: string } | null>;
  updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
  create: (args: { data: Record<string, unknown> }) => Promise<{ id: string }>;
};

function store(): EventDelegate {
  return (prisma as unknown as { aIV2ScheduledSend: EventDelegate }).aIV2ScheduledSend;
}

/**
 * Chave do evento do passo de automação: uma por conversa, passo e nota do
 * sinal. Sem nota, uma por dia (no fuso do agente): tolera etiqueta reaplicada.
 */
export function stepEventKey(args: { conversationId: string; stepId: string; noteId?: string | null; now: Date; timeZone: string }): string {
  const day = () => new Intl.DateTimeFormat("en-CA", { timeZone: args.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(args.now);
  return `evt:${args.conversationId}:${args.stepId}:${args.noteId || day()}`;
}

/** Chave do evento da dúvida respondida: uma por tarefa. */
export function questionEventKey(taskId: string): string {
  return `evt:question:${taskId}`;
}

/** Quando o evento sai: já, se a pessoa escreveu há pouco; senão na próxima janela de envio. */
export function eventDueAt(args: {
  now: Date;
  lastInboundAt: Date | null | undefined;
  config: Pick<V2AgentConfig, "autoSend" | "businessHours">;
}): Date {
  const live = !!args.lastInboundAt && args.now.getTime() - new Date(args.lastInboundAt).getTime() <= EVENT_LIVE_CONVERSATION_MS;
  return live ? args.now : nextAllowedSlot(args.now, args.config.autoSend?.sendWindow, agendaTimezone(args.config));
}

export type CreateEventSendResult =
  | { ok: true; id: string; dueAt?: Date; deduped?: true }
  | { ok: false; error: "event_busy" };

/**
 * Grava o evento. Contrato:
 * - roda dentro do contexto da org (`prisma` escopado);
 * - mesma `key` (em qualquer estado) = não grava de novo, devolve `deduped`;
 * - chave nova substitui o evento PENDENTE da conversa (`superseded`); se o
 *   anterior está sendo enviado agora, devolve `event_busy`;
 * - resposta da equipe no evento substituído passa para o novo (nunca se perde);
 * - não toca em linhas `scheduled` nem `followup`;
 * - erro de banco diferente de chave repetida sobe para quem chamou.
 */
export async function createEventSend(args: {
  conversationId: string;
  contactId: string;
  agentId: string;
  agentUserId: string;
  dealId: string | null;
  key: string;
  /** Motivo, entregue ao redator (até 500). */
  reason: string;
  /** Complemento (ex.: pergunta respondida), até 1000. */
  resumeContext?: string;
  config: Pick<V2AgentConfig, "autoSend" | "businessHours">;
  lastInboundAt: Date | null | undefined;
  now?: Date;
}): Promise<CreateEventSendResult> {
  const now = args.now ?? new Date();
  const byKey = () => store().findFirst({ where: { idempotencyKey: args.key }, select: { id: true } });
  const existing = await byKey();
  if (existing) return { ok: true, id: existing.id, deduped: true };

  let dealStageIdAtCreate: string | null = null;
  if (args.dealId) {
    const deal = await prisma.deal.findUnique({ where: { id: args.dealId }, select: { stageId: true } }).catch(() => null);
    dealStageIdAtCreate = deal?.stageId ?? null;
  }
  const prev = await store().findFirst({
    where: { conversationId: args.conversationId, kind: "event", status: "PENDING" },
    select: { reason: true, resumeContext: true },
  }) as { reason?: string | null; resumeContext?: string | null } | null;
  const carried = prev?.resumeContext?.startsWith(TEAM_ANSWER_PREFIX) ? prev : null;
  const own = args.resumeContext?.slice(0, 1000);
  const resumeContext = [carried?.resumeContext, own].filter(Boolean).join("\n") || null;
  const reason = [args.reason, carried?.reason].filter(Boolean).join(" | ").slice(0, 500) || null;
  await store().updateMany({
    where: { conversationId: args.conversationId, kind: "event", status: "PENDING" },
    data: { status: "CANCELLED", outcome: "superseded", cancelledAt: now },
  });
  const dueAt = eventDueAt({ now, lastInboundAt: args.lastInboundAt, config: args.config });
  try {
    const row = await store().create({
      data: withOrgFromCtx({
        id: randomUUID(),
        conversationId: args.conversationId,
        contactId: args.contactId,
        agentId: args.agentId,
        agentUserId: args.agentUserId,
        kind: "event",
        dealId: args.dealId,
        dealStageIdAtCreate,
        dueAt,
        requestedAt: now,
        reason,
        resumeContext,
        status: "PENDING",
        idempotencyKey: args.key,
      }),
    });
    return { ok: true, id: row.id, dueAt };
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== "P2002") throw err;
    const raced = await byKey();
    return raced ? { ok: true, id: raced.id, deduped: true } : { ok: false, error: "event_busy" };
  }
}

/**
 * Respostas da equipe que a pessoa ainda não recebeu, para o turno normal:
 * o evento está pendente, ou caiu porque ela escreveu. Depois que o agente
 * responde a uma mensagem posterior à criação do evento, dá-se por entregue.
 * Roda no contexto da org.
 */
export async function loadUndeliveredAnswers(args: { conversationId: string; agentUserId: string }): Promise<string[]> {
  const { conversationId } = args;
  const rows = await prisma.aIV2ScheduledSend.findMany({
    where: {
      conversationId,
      kind: "event",
      resumeContext: { startsWith: TEAM_ANSWER_PREFIX },
      OR: [{ status: { in: ["PENDING", "SENDING"] } }, { status: "CANCELLED", outcome: "client_replied" }],
    },
    orderBy: { createdAt: "desc" },
    take: 1,
    select: { createdAt: true, reason: true, resumeContext: true },
  });
  const out: string[] = [];
  for (const row of rows) {
    const visible = { conversationId, isPrivate: false };
    const inbound = await prisma.message.findFirst({ where: { ...visible, direction: "in", createdAt: { gt: row.createdAt } }, orderBy: { createdAt: "asc" }, select: { createdAt: true } });
    const replied = inbound
      ? await prisma.message.findFirst({ where: { ...visible, direction: "out", aiAgentUserId: args.agentUserId, createdAt: { gt: inbound.createdAt } }, select: { id: true } })
      : null;
    if (!replied) out.push([row.reason, row.resumeContext].filter(Boolean).join("\n"));
  }
  return out;
}
