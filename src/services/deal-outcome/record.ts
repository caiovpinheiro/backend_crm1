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
      contactSource = contact?.source ?? null;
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
    let firstAt: Date | null = null;
    let lastAt: Date | null = null;
    const counts = { ai: 0, human: 0, bot: 0 };

    if (conv) {
      const where = outboundChatWhere(orgId, conv.id, outcomeAt);
      const sel = { authorType: true, aiAgentUserId: true, createdAt: true } as const;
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
      if (firstKind === "human" || lastKind === "human") {
        // Pessoa que enviou: autoria do evento MESSAGE_SENT (a mensagem não guarda o usuário).
        const evWhere = {
          organizationId: orgId,
          conversationId: conv.id,
          type: "MESSAGE_SENT",
          actorType: "HUMAN" as const,
          actorUserId: { not: null },
          occurredAt: { lte: outcomeAt },
        };
        const evSel = { actorUserId: true } as const;
        const evFirst =
          firstKind === "human"
            ? await db.activityEvent.findFirst({ where: evWhere, orderBy: { occurredAt: "asc" }, select: evSel })
            : null;
        const evLast =
          lastKind === "human"
            ? await db.activityEvent.findFirst({ where: evWhere, orderBy: { occurredAt: "desc" }, select: evSel })
            : null;
        if (firstKind === "human") firstId = evFirst?.actorUserId ?? null;
        if (lastKind === "human") lastId = evLast?.actorUserId ?? conv.assignedToId ?? null;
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
          firstAttendantAt: firstAt,
          lastAttendantKind: lastKind,
          lastAttendantId: lastId,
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

/**
 * Chamado quando um evento de negócio é registrado. Só age em STATUS_CHANGED
 * com destino WON/LOST e origem diferente. Nunca lança.
 */
export function noteDealEventForOutcome(
  dealId: string,
  type: string,
  meta: Record<string, unknown> | undefined,
): void {
  try {
    if (type !== "STATUS_CHANGED" || !meta) return;
    const to = meta.to;
    if ((to !== "WON" && to !== "LOST") || meta.from === to) return;
    enqueueDealOutcome({ dealId, outcome: to });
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
