/**
 * Desfecho do negócio ligado à conversa: gravação da atribuição.
 *
 * Quando um negócio muda para GANHO ou PERDIDO, grava UMA linha estruturada em
 * `deal_conversation_outcomes`: org, negócio, contato, a conversa mais recente
 * (aberta, ou encerrada nos últimos N dias), quem atendeu primeiro e por último
 * (IA = id do agente, pessoa = id do usuário, robô), contagens de saída e horários.
 *
 * Garantias:
 *  - SÓ ids, códigos, contadores e horários. Nenhuma coluna de texto é lida
 *    (nem `messages.content`, nem nome, telefone, e-mail ou comentário).
 *  - Best-effort: `recordDealOutcome` nunca lança; falha só vira log. O negócio
 *    não é alterado por nada daqui (só leituras + 1 INSERT na tabela nova).
 *  - Idempotente: unique (dealId, outcome, outcomeAt) + skipDuplicates.
 *  - Liga por padrão (telemetria sem efeito ao cliente); DEAL_OUTCOME_ATTRIBUTION=0 desliga.
 *
 * Pontos de gancho (idempotentes entre si):
 *  - `createDealEvent` / `createDealEventsMany` (services/deals.ts) com `STATUS_CHANGED`
 *    para WON/LOST (kanban, PUT /status, lote, jobs, mark_deal_won/lost);
 *  - `updateDeal` com troca de etapa que sincroniza status (IA v2, importação),
 *    `createDeal` já em etapa final e os passos `move_stage`/`update_field` da automação
 *    (não gravam STATUS_CHANGED). `source` indica o caminho.
 */

import type { Prisma } from "@prisma/client";

import { getLogger } from "@/lib/logger";
import { NON_CHAT_MESSAGE_TYPES } from "@/lib/conversation-last-message";
import { prismaBase } from "@/lib/prisma-base";

import {
  attendanceKindOf,
  attendantKindOf,
  pickOutcomeConversation,
  type AttendantKind,
} from "./classify";
import { normalizeContactSource, SOURCE_MIN_CONTACTS } from "./source";
import { dealOutcomeAttributionEnabled, dealOutcomeLookbackDays } from "./config";

const log = getLogger("deal-outcome");

export type DealOutcome = "WON" | "LOST";
export type RecordDealOutcomeInput = {
  dealId: string;
  outcome: DealOutcome;
  source?: string;
};
export type RecordDealOutcomeResult =
  | { recorded: true; conversationId: string | null }
  | { recorded: false; reason: "disabled" | "deal_not_found" | "status_mismatch" | "duplicate" | "no_closed_at" | "error" };

type Db = typeof prismaBase;
/** De onde veio o id humano: event (MESSAGE_SENT da própria mensagem), assignee (responsável atual, só se for pessoa) ou null. */
type AttendantIdSource = "event" | "assignee" | null;

/** Saída de chat visível: não privada, não nota/evento/reação, não falha. */
function outboundChatWhere(
  organizationId: string,
  conversationId: string,
  outcomeAt: Date,
): Prisma.MessageWhereInput {
  return {
    // Só o que existia até o fechamento: o resultado não depende do atraso da fila.
    createdAt: { lte: outcomeAt },
    organizationId,
    conversationId,
    direction: "out",
    isPrivate: false,
    sendStatus: { not: "failed" },
    messageType: { notIn: [...NON_CHAT_MESSAGE_TYPES, "reaction"] },
    NOT: { messageType: { startsWith: "event" } },
  };
}

export async function recordDealOutcome(
  input: RecordDealOutcomeInput,
  db: Db = prismaBase,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RecordDealOutcomeResult> {
  if (!dealOutcomeAttributionEnabled(env)) return { recorded: false, reason: "disabled" };
  try {
    const deal = await db.deal.findUnique({
      where: { id: input.dealId },
      select: {
        organizationId: true,
        contactId: true,
        stageId: true,
        ownerId: true,
        dealRole: true,
        status: true,
        closedAt: true,
        stage: { select: { pipelineId: true } },
      },
    });
    if (!deal) return { recorded: false, reason: "deal_not_found" };
    // Reaberto ou refeito antes da gravação: a linha seria de outro desfecho.
    if (deal.status !== input.outcome) return { recorded: false, reason: "status_mismatch" };

    // Sem closedAt (importação histórica cria negócio fechado sem data de propósito):
    // gravar "agora" criaria pico falso e linhas repetidas a cada gravação.
    if (!deal.closedAt) return { recorded: false, reason: "no_closed_at" };
    const outcomeAt = deal.closedAt;
    const lookbackDays = dealOutcomeLookbackDays(env);
    const orgId = deal.organizationId;

    let contactSource: string | null = null;
    let conv: Awaited<ReturnType<typeof loadConversation>> = null;
    let reason: "open" | "closed_in_window" | "none" = "none";
    if (deal.contactId) {
      const contact = await db.contact.findUnique({
        where: { id: deal.contactId },
        select: { source: true },
      });
      // Texto livre pode ter nome, e-mail ou telefone: só grava o código normalizado e só se o
      // valor cru se repete em pelo menos SOURCE_MIN_CONTACTS contatos da org (origem de campanha,
      // integração ou canal, nunca algo próprio de uma pessoa). Índice (organizationId, source).
      const code = normalizeContactSource(contact?.source);
      if (code && contact?.source) {
        const same = await db.contact.findMany({
          where: { organizationId: orgId, source: contact.source },
          select: { id: true },
          take: SOURCE_MIN_CONTACTS,
        });
        if (same.length >= SOURCE_MIN_CONTACTS) contactSource = code;
      }
      const cutoff = new Date(outcomeAt.getTime() - lookbackDays * 86_400_000);
      const candidates = await db.conversation.findMany({
        where: {
          organizationId: orgId,
          contactId: deal.contactId,
          createdAt: { lte: outcomeAt },
          OR: [
            { status: { not: "RESOLVED" } },
            { closedAt: { gte: cutoff } },
            { closedAt: null, updatedAt: { gte: cutoff } },
          ],
        },
        orderBy: { updatedAt: "desc" },
        take: 20,
        select: { id: true, status: true, closedAt: true, updatedAt: true },
      });
      const picked = pickOutcomeConversation(candidates, outcomeAt, lookbackDays);
      reason = picked.reason;
      if (picked.conversation) conv = await loadConversation(db, orgId, picked.conversation.id);
    }

    let firstKind: AttendantKind = "none";
    let lastKind: AttendantKind = "none";
    let firstId: string | null = null;
    let lastId: string | null = null;
    let firstIdSource: AttendantIdSource = null;
    let lastIdSource: AttendantIdSource = null;
    let firstAt: Date | null = null;
    let lastAt: Date | null = null;
    const counts = { ai: 0, human: 0, bot: 0 };

    if (conv) {
      const where = outboundChatWhere(orgId, conv.id, outcomeAt);
      const sel = { id: true, authorType: true, aiAgentUserId: true, createdAt: true } as const;
      // Em série: cada gravação segura no máximo 1 conexão por vez (pools de worker são pequenos).
      const first = await db.message.findFirst({ where, orderBy: { createdAt: "asc" }, select: sel });
      const last = await db.message.findFirst({ where, orderBy: { createdAt: "desc" }, select: sel });
      const groups = await db.message.groupBy({
        by: ["authorType", "aiAgentUserId"],
        where,
        _count: { _all: true },
      });
      firstKind = attendantKindOf(first);
      lastKind = attendantKindOf(last);
      firstAt = first?.createdAt ?? null;
      lastAt = last?.createdAt ?? null;
      for (const g of groups) {
        const k = attendantKindOf(g);
        if (k !== "none") counts[k] += (g._count as { _all: number })._all;
      }
      if (firstKind === "ai") firstId = first?.aiAgentUserId ?? null;
      if (lastKind === "ai") lastId = last?.aiAgentUserId ?? null;
      // A mensagem não guarda o usuário que enviou. A autoria vem do evento MESSAGE_SENT
      // DAQUELA mensagem (entityId = message.id). Se o evento não é humano (ex.: envio pela
      // API da Meta, gravado pelo job como SISTEMA), não há vínculo confiável: id nulo.
      const humanOf = async (msg: { id: string } | null) => {
        if (!msg) return null;
        const ev = await db.activityEvent.findFirst({
          where: {
            organizationId: orgId,
            conversationId: conv.id,
            type: "MESSAGE_SENT",
            entityType: "MESSAGE",
            entityId: msg.id,
            actorType: "HUMAN",
            actorUserId: { not: null },
            // Limite inferior: poda partições antigas de activity_events.
            occurredAt: { gte: conv.createdAt },
          },
          select: { actorUserId: true },
        });
        return ev?.actorUserId ?? null;
      };
      if (firstKind === "human") {
        firstId = await humanOf(first);
        if (firstId) firstIdSource = "event";
      }
      if (lastKind === "human") {
        lastId = await humanOf(last);
        if (lastId) {
          lastIdSource = "event";
        } else if (conv.assignedToId) {
          // Fallback explícito (nunca silencioso): o responsável atual pode não ser quem enviou
          // (nem pessoa: a automação "enviar como responsável" grava como humano, sem evento).
          // Só vale se o responsável é pessoa; agente de IA como responsável deixa o id nulo.
          const assignee = await db.user.findFirst({
            where: { id: conv.assignedToId, type: "HUMAN" },
            select: { id: true },
          });
          if (assignee) {
            lastId = assignee.id;
            lastIdSource = "assignee";
          }
        }
      }
    }

    const res = await db.dealConversationOutcome.createMany({
      data: [
        {
          organizationId: orgId,
          dealId: input.dealId,
          contactId: deal.contactId,
          conversationId: conv?.id ?? null,
          pipelineId: deal.stage?.pipelineId ?? null,
          stageId: deal.stageId,
          dealRole: deal.dealRole,
          outcome: input.outcome,
          outcomeAt,
          source: input.source ?? "status_changed",
          contactSource,
          dealOwnerId: deal.ownerId,
          lookbackDays,
          linkReason: reason,
          conversationChannel: conv?.channel ?? null,
          channelId: conv?.channelId ?? null,
          departmentId: conv?.departmentId ?? null,
          conversationStatus: conv?.status ?? null,
          conversationAssignedToId: conv?.assignedToId ?? null,
          conversationCreatedAt: conv?.createdAt ?? null,
          conversationClosedAt: conv?.closedAt ?? null,
          firstInboundAt: conv?.firstInboundAt ?? null,
          firstAttendantKind: firstKind,
          firstAttendantId: firstId,
          firstAttendantIdSource: firstIdSource,
          firstAttendantAt: firstAt,
          lastAttendantKind: lastKind,
          lastAttendantId: lastId,
          lastAttendantIdSource: lastIdSource,
          lastAttendantAt: lastAt,
          aiOutCount: counts.ai,
          humanOutCount: counts.human,
          botOutCount: counts.bot,
          attendanceKind: attendanceKindOf(counts, firstKind, lastKind),
        },
      ],
      skipDuplicates: true,
    });
    if (res.count === 0) return { recorded: false, reason: "duplicate" };
    return { recorded: true, conversationId: conv?.id ?? null };
  } catch (err) {
    log.warn(
      { dealId: input.dealId, err: err instanceof Error ? err.message.slice(0, 200) : "erro" },
      "[deal-outcome] falha ao gravar atribuição do desfecho (ignorada)",
    );
    return { recorded: false, reason: "error" };
  }
}

async function loadConversation(db: Db, organizationId: string, id: string) {
  return db.conversation.findFirst({
    where: { id, organizationId },
    select: {
      id: true,
      channel: true,
      channelId: true,
      departmentId: true,
      status: true,
      assignedToId: true,
      createdAt: true,
      closedAt: true,
      firstInboundAt: true,
    },
  });
}

// ── Gancho do evento STATUS_CHANGED ─────────────────────────────────────────

const MAX_PENDING = 5_000;
/** 1 gravação por vez e leituras em série: no máximo 1 conexão do pool por processo. */
const CONCURRENCY = 1;
let running = 0;
const queue: RecordDealOutcomeInput[] = [];
let dropped = 0;

function pump(): void {
  while (running < CONCURRENCY && queue.length > 0) {
    const next = queue.shift()!;
    running++;
    void recordDealOutcome(next).finally(() => {
      running--;
      pump();
    });
  }
}

/** Fila em memória com concorrência baixa: lote grande não esgota o pool. */
export function enqueueDealOutcome(input: RecordDealOutcomeInput): void {
  if (!dealOutcomeAttributionEnabled()) return;
  if (queue.length >= MAX_PENDING) {
    dropped++;
    if (dropped === 1 || dropped % 1000 === 0) {
      log.warn({ dropped }, "[deal-outcome] fila cheia: atribuições descartadas (telemetria)");
    }
    return;
  }
  queue.push(input);
  pump();
}

/**
 * Gancho no ponto em que o status muda de fato (updateDeal, move_stage da automação,
 * negócio criado já em etapa final). Só age quando vira WON/LOST. Nunca lança.
 * Duplicar com o gancho do evento é seguro: unique (dealId, outcome, outcomeAt).
 */
export function noteDealStatusForOutcome(
  dealId: string,
  fromStatus: string | null | undefined,
  toStatus: string | null | undefined,
  source: string,
): void {
  try {
    if (toStatus !== "WON" && toStatus !== "LOST") return;
    // Origem desconhecida (null/undefined): não dá para afirmar que houve transição.
    if (!fromStatus || fromStatus === toStatus) return;
    enqueueDealOutcome({ dealId, outcome: toStatus, source });
  } catch {
    /* telemetria: nunca afeta o negócio */
  }
}

/** Sem dica explícita, o ator do contexto decide: só pessoa (ou sem ator) é decisão individual. */
function sourceFromActor(actorType: string | null | undefined): string {
  if (actorType === "INTEGRATION") return "integration";
  if (actorType === "AUTOMATION") return "automation";
  if (actorType === "AI") return "ai";
  return "status_changed";
}

/**
 * Chamado quando um evento de negócio é registrado. Só age em STATUS_CHANGED
 * com destino WON/LOST e origem diferente. `source`: "bulk" (sourceHint, rota/jobs em lote),
 * "automation" (meta.automationId ou ator AUTOMATION), "integration" (ator INTEGRATION, ex.: token Bearer),
 * "ai" (ator AI) ou "status_changed" (decisão individual). Nunca lança.
 */
export function noteDealEventForOutcome(
  dealId: string,
  type: string,
  meta: Record<string, unknown> | undefined,
  sourceHint?: string,
  actorType?: string | null,
): void {
  try {
    if (type !== "STATUS_CHANGED" || !meta) return;
    const to = meta.to;
    if ((to !== "WON" && to !== "LOST") || meta.from === to) return;
    // Lote, automação, integração e IA não são decisão individual: o relatório separa por `source`.
    const source =
      sourceHint ??
      (typeof meta.automationId === "string" && meta.automationId ? "automation" : sourceFromActor(actorType));
    enqueueDealOutcome({ dealId, outcome: to, source });
  } catch {
    /* telemetria: nunca afeta o negócio */
  }
}

/** Só para testes. */
export function resetDealOutcomeQueueForTest(): void {
  queue.length = 0;
  running = 0;
  dropped = 0;
}
