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
 *  - Vários negócios de uma vez (ganhar/perder em massa) gravam em bloco, com as
 *    mesmas linhas do um a um e número fixo de comandos (`recordDealOutcomesBatch`).
 *  - Liga por padrão (telemetria sem efeito ao cliente); DEAL_OUTCOME_ATTRIBUTION=0 desliga.
 *
 * Pontos de gancho (idempotentes entre si):
 *  - `createDealEvent` / `createDealEventsMany` (services/deals.ts) com `STATUS_CHANGED`
 *    para WON/LOST (kanban, PUT /status, lote, jobs, mark_deal_won/lost);
 *  - `updateDeal` com troca de etapa que sincroniza status (IA v2, importação),
 *    `createDeal` já em etapa final e os passos `move_stage`/`update_field` da automação
 *    (não gravam STATUS_CHANGED). `source` indica o caminho.
 */

import { Prisma } from "@prisma/client";

import { getLogger } from "@/lib/logger";
import { NON_CHAT_MESSAGE_TYPES } from "@/lib/conversation-last-message";
import { prismaBase } from "@/lib/prisma-base";
import { queryRawForOrg } from "@/lib/raw-sql/org-scoped";

import {
  attendanceKindOf,
  attendantKindOf,
  pickOutcomeConversation,
  type AttendantKind,
  type LinkReason,
  type OutMessageAuthor,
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
/** De onde veio o id humano: event (evento MESSAGE_SENT da própria mensagem), assignee (responsável atual, só se for pessoa) ou null. */
type AttendantIdSource = "event" | "assignee" | null;

/** Conversas candidatas olhadas por negócio, da mais recente para a mais antiga. */
const MAX_CANDIDATES = 20;

const DEAL_SELECT = {
  organizationId: true,
  contactId: true,
  stageId: true,
  ownerId: true,
  dealRole: true,
  status: true,
  closedAt: true,
  stage: { select: { pipelineId: true } },
} as const;
// Tipos escritos à mão: derivá-los do Prisma (`GetPayload`) muda a ordem em que o tsc
// avalia os tipos e mexe em erros já congelados no `tsc-baseline.json`.
type OutcomeDeal = {
  organizationId: string;
  contactId: string | null;
  stageId: string;
  ownerId: string | null;
  dealRole: string;
  status: string;
  closedAt: Date | null;
  stage: { pipelineId: string } | null;
};

const CONVERSATION_SELECT = {
  id: true,
  channel: true,
  channelId: true,
  departmentId: true,
  status: true,
  assignedToId: true,
  createdAt: true,
  closedAt: true,
  firstInboundAt: true,
} as const;
type OutcomeConversation = {
  id: string;
  channel: string;
  channelId: string | null;
  departmentId: string | null;
  status: string;
  assignedToId: string | null;
  createdAt: Date;
  closedAt: Date | null;
  firstInboundAt: Date | null;
};

/** Quem atendeu: o que a linha guarda sobre as mensagens de saída da conversa. */
type Attendance = {
  firstKind: AttendantKind;
  lastKind: AttendantKind;
  firstId: string | null;
  lastId: string | null;
  firstIdSource: AttendantIdSource;
  lastIdSource: AttendantIdSource;
  firstAt: Date | null;
  lastAt: Date | null;
  counts: { ai: number; human: number; bot: number };
};

/** A linha gravada, igual no um a um e no lote. */
function outcomeRow(args: {
  input: RecordDealOutcomeInput;
  deal: OutcomeDeal;
  outcomeAt: Date;
  lookbackDays: number;
  reason: LinkReason;
  conv: OutcomeConversation | null;
  att: Attendance;
}): Prisma.DealConversationOutcomeCreateManyInput {
  const { input, deal, conv, att } = args;
  return {
    organizationId: deal.organizationId,
    dealId: input.dealId,
    contactId: deal.contactId,
    conversationId: conv?.id ?? null,
    pipelineId: deal.stage?.pipelineId ?? null,
    stageId: deal.stageId,
    dealRole: deal.dealRole,
    outcome: input.outcome,
    outcomeAt: args.outcomeAt,
    source: input.source ?? "status_changed",
    dealOwnerId: deal.ownerId,
    lookbackDays: args.lookbackDays,
    linkReason: args.reason,
    conversationChannel: conv?.channel ?? null,
    channelId: conv?.channelId ?? null,
    departmentId: conv?.departmentId ?? null,
    conversationStatus: conv?.status ?? null,
    conversationAssignedToId: conv?.assignedToId ?? null,
    conversationCreatedAt: conv?.createdAt ?? null,
    conversationClosedAt: conv?.closedAt ?? null,
    firstInboundAt: conv?.firstInboundAt ?? null,
    firstAttendantKind: att.firstKind,
    firstAttendantId: att.firstId,
    firstAttendantIdSource: att.firstIdSource,
    firstAttendantAt: att.firstAt,
    lastAttendantKind: att.lastKind,
    lastAttendantId: att.lastId,
    lastAttendantIdSource: att.lastIdSource,
    lastAttendantAt: att.lastAt,
    aiOutCount: att.counts.ai,
    humanOutCount: att.counts.human,
    botOutCount: att.counts.bot,
    attendanceKind: attendanceKindOf(att.counts, att.firstKind, att.lastKind),
  };
}

/** Tipos de mensagem que não são saída de chat (além dos que começam com `event`). */
const NON_OUTBOUND_TYPES = [...NON_CHAT_MESSAGE_TYPES, "reaction"];

/** Saída de chat visível: não privada, não nota/evento/reação, não falha. Igual em `loadOutboundByDeal`. */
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
    messageType: { notIn: NON_OUTBOUND_TYPES },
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
      select: DEAL_SELECT,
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

    let conv: OutcomeConversation | null = null;
    let reason: LinkReason = "none";
    if (deal.contactId) {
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
        take: MAX_CANDIDATES,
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
        outcomeRow({
          input,
          deal,
          outcomeAt,
          lookbackDays,
          reason,
          conv,
          att: { firstKind, lastKind, firstId, lastId, firstIdSource, lastIdSource, firstAt, lastAt, counts },
        }),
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

async function loadConversation(db: Db, organizationId: string, id: string): Promise<OutcomeConversation | null> {
  return db.conversation.findFirst({ where: { id, organizationId }, select: CONVERSATION_SELECT });
}

// ── Lote ────────────────────────────────────────────────────────────────────

type OutboundGroup = OutMessageAuthor & {
  dealId: string;
  total: number;
  firstId: string;
  firstAt: Date;
  lastId: string;
  lastAt: Date;
};

/**
 * Saídas de cada conversa até o fechamento do seu negócio, por autoria: a contagem
 * e a primeira e a última mensagem. Mesmo recorte de `outboundChatWhere`.
 */
async function loadOutboundByDeal(
  db: Db,
  organizationId: string,
  links: { dealId: string; conversationId: string; outcomeAt: Date }[],
): Promise<Map<string, OutboundGroup[]>> {
  const values = links.map(
    (l) => Prisma.sql`(${l.dealId}::text, ${l.conversationId}::text, ${l.outcomeAt.toISOString()}::text::timestamp(3))`,
  );
  // raw-sql-revisado: filtro `organizationId` no WHERE; o limite de horário muda por negócio e o Prisma faria três leituras por conversa.
  const rows = await queryRawForOrg<OutboundGroup[]>(
    db,
    organizationId,
    Prisma.sql`
      SELECT v."dealId", m."authorType"::text AS "authorType", m."aiAgentUserId",
             COUNT(*)::int AS total,
             (ARRAY_AGG(m.id ORDER BY m."createdAt"))[1] AS "firstId",
             MIN(m."createdAt") AS "firstAt",
             (ARRAY_AGG(m.id ORDER BY m."createdAt" DESC))[1] AS "lastId",
             MAX(m."createdAt") AS "lastAt"
      FROM (VALUES ${Prisma.join(values)}) AS v("dealId", "conversationId", "outcomeAt")
      JOIN messages m ON m."conversationId" = v."conversationId" AND m."createdAt" <= v."outcomeAt"
      WHERE m."organizationId" = ${organizationId}
        AND m.direction = 'out'
        AND m."isPrivate" = false
        AND m."sendStatus" <> 'failed'
        AND m."messageType" NOT IN (${Prisma.join(NON_OUTBOUND_TYPES)})
        AND m."messageType" NOT LIKE 'event%'
      GROUP BY v."dealId", m."authorType", m."aiAgentUserId"
    `,
  );
  const byDeal = new Map<string, OutboundGroup[]>();
  for (const r of rows) byDeal.set(r.dealId, [...(byDeal.get(r.dealId) ?? []), r]);
  return byDeal;
}

/** Usuário do evento MESSAGE_SENT de cada mensagem — a mesma busca de `humanOf`, uma leitura para todas. */
async function loadMessageAuthors(
  db: Db,
  organizationId: string,
  messages: Map<string, { conversationId: string; since: Date }>,
): Promise<Map<string, string>> {
  if (messages.size === 0) return new Map();
  const values = [...messages].map(
    ([id, m]) => Prisma.sql`(${id}::text, ${m.conversationId}::text, ${m.since.toISOString()}::text::timestamp(3))`,
  );
  // raw-sql-revisado: filtro `organizationId` no WHERE; o limite de horário por conversa poda as partições de activity_events.
  const rows = await queryRawForOrg<{ messageId: string; actorUserId: string }[]>(
    db,
    organizationId,
    Prisma.sql`
      SELECT v."messageId", e."actorUserId"
      FROM (VALUES ${Prisma.join(values)}) AS v("messageId", "conversationId", since)
      JOIN LATERAL (
        SELECT ae."actorUserId"
        FROM activity_events ae
        WHERE ae."organizationId" = ${organizationId}
          AND ae."conversationId" = v."conversationId"
          AND ae.type = 'MESSAGE_SENT'
          AND ae."entityType" = 'MESSAGE'
          AND ae."entityId" = v."messageId"
          AND ae."actorType" = 'HUMAN'
          AND ae."actorUserId" IS NOT NULL
          AND ae."occurredAt" >= v.since
        LIMIT 1
      ) e ON TRUE
    `,
  );
  return new Map(rows.map((r) => [r.messageId, r.actorUserId]));
}

/** Um bloco de negócios da MESMA organização. Lança em falha: nada foi gravado. */
async function recordOrgOutcomes(
  db: Db,
  orgId: string,
  items: { input: RecordDealOutcomeInput; deal: OutcomeDeal; outcomeAt: Date }[],
  lookbackDays: number,
): Promise<void> {
  const cutoffOf = (outcomeAt: Date) => new Date(outcomeAt.getTime() - lookbackDays * 86_400_000);
  const contactIds = [...new Set(items.flatMap((i) => (i.deal.contactId ? [i.deal.contactId] : [])))];
  const times = items.map((i) => i.outcomeAt.getTime());
  const cutoff = cutoffOf(new Date(Math.min(...times)));

  // Recorte do bloco inteiro (janela mais larga); o de cada negócio é aplicado logo abaixo.
  const conversations =
    contactIds.length > 0
      ? await db.conversation.findMany({
          where: {
            organizationId: orgId,
            contactId: { in: contactIds },
            createdAt: { lte: new Date(Math.max(...times)) },
            OR: [
              { status: { not: "RESOLVED" } },
              { closedAt: { gte: cutoff } },
              { closedAt: null, updatedAt: { gte: cutoff } },
            ],
          },
          orderBy: { updatedAt: "desc" },
          select: { ...CONVERSATION_SELECT, contactId: true, updatedAt: true },
        })
      : [];
  const byContact = new Map<string, typeof conversations>();
  for (const c of conversations) {
    const list = byContact.get(c.contactId);
    if (list) list.push(c);
    else byContact.set(c.contactId, [c]);
  }

  const linked = items.map((item) => {
    const own = cutoffOf(item.outcomeAt);
    const candidates = (item.deal.contactId ? (byContact.get(item.deal.contactId) ?? []) : [])
      .filter(
        (c) =>
          c.createdAt <= item.outcomeAt &&
          (c.status !== "RESOLVED" || (c.closedAt ?? c.updatedAt) >= own),
      )
      .slice(0, MAX_CANDIDATES);
    const { conversation, reason } = pickOutcomeConversation(candidates, item.outcomeAt, lookbackDays);
    const conv = conversation ? (candidates.find((c) => c.id === conversation.id) ?? null) : null;
    return { ...item, conv, reason };
  });

  const withConv = linked.flatMap((l) =>
    l.conv ? [{ dealId: l.input.dealId, conversationId: l.conv.id, outcomeAt: l.outcomeAt }] : [],
  );
  const outbound =
    withConv.length > 0
      ? await loadOutboundByDeal(db, orgId, [...new Map(withConv.map((l) => [l.dealId, l])).values()])
      : new Map<string, OutboundGroup[]>();

  const edges = linked.map((l) => {
    const groups = outbound.get(l.input.dealId) ?? [];
    const first = groups.reduce<OutboundGroup | null>((a, g) => (!a || g.firstAt < a.firstAt ? g : a), null);
    const last = groups.reduce<OutboundGroup | null>((a, g) => (!a || g.lastAt > a.lastAt ? g : a), null);
    return { ...l, groups, first, last, firstKind: attendantKindOf(first), lastKind: attendantKindOf(last) };
  });

  const humanMessages = new Map<string, { conversationId: string; since: Date }>();
  for (const e of edges) {
    if (!e.conv) continue;
    const at = { conversationId: e.conv.id, since: e.conv.createdAt };
    if (e.first && e.firstKind === "human") humanMessages.set(e.first.firstId, at);
    if (e.last && e.lastKind === "human") humanMessages.set(e.last.lastId, at);
  }
  const authors = await loadMessageAuthors(db, orgId, humanMessages);

  // Mesmo fallback explícito do um a um: responsável atual, só se for pessoa.
  const assigneeIds = edges.flatMap((e) =>
    e.lastKind === "human" && e.last && !authors.has(e.last.lastId) && e.conv?.assignedToId
      ? [e.conv.assignedToId]
      : [],
  );
  const people = new Set(
    assigneeIds.length > 0
      ? (
          await db.user.findMany({
            where: { id: { in: [...new Set(assigneeIds)] }, type: "HUMAN" },
            select: { id: true },
          })
        ).map((u) => u.id)
      : [],
  );

  const data = edges.map((e) => {
    const counts = { ai: 0, human: 0, bot: 0 };
    for (const g of e.groups) {
      const k = attendantKindOf(g);
      if (k !== "none") counts[k] += g.total;
    }
    const firstAuthor = e.first && e.firstKind === "human" ? (authors.get(e.first.firstId) ?? null) : null;
    const lastAuthor = e.last && e.lastKind === "human" ? (authors.get(e.last.lastId) ?? null) : null;
    const assignee =
      e.lastKind === "human" && !lastAuthor && e.conv?.assignedToId && people.has(e.conv.assignedToId)
        ? e.conv.assignedToId
        : null;
    return outcomeRow({
      input: e.input,
      deal: e.deal,
      outcomeAt: e.outcomeAt,
      lookbackDays,
      reason: e.reason,
      conv: e.conv,
      att: {
        firstKind: e.firstKind,
        lastKind: e.lastKind,
        firstId: e.firstKind === "ai" ? (e.first?.aiAgentUserId ?? null) : firstAuthor,
        lastId: e.lastKind === "ai" ? (e.last?.aiAgentUserId ?? null) : (lastAuthor ?? assignee),
        firstIdSource: firstAuthor ? "event" : null,
        lastIdSource: lastAuthor ? "event" : assignee ? "assignee" : null,
        firstAt: e.first?.firstAt ?? null,
        lastAt: e.last?.lastAt ?? null,
        counts,
      },
    });
  });
  // Pedido repetido no bloco: fica a primeira linha, como no um a um.
  await db.dealConversationOutcome.createMany({ data, skipDuplicates: true });
}

/**
 * Versão em lote de `recordDealOutcome`: as mesmas linhas, com número fixo de
 * comandos por organização do bloco. Leituras em série (1 conexão por vez).
 * Falhou, refaz um a um: um negócio com defeito não leva os outros. Nunca lança.
 */
export async function recordDealOutcomesBatch(
  inputs: RecordDealOutcomeInput[],
  db: Db = prismaBase,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (inputs.length === 0 || !dealOutcomeAttributionEnabled(env)) return;
  try {
    const lookbackDays = dealOutcomeLookbackDays(env);
    // A fila junta negócios de várias organizações; cada uma é gravada à parte.
    const deals = await db.deal.findMany({
      where: { id: { in: [...new Set(inputs.map((i) => i.dealId))] } },
      select: { id: true, ...DEAL_SELECT },
    });
    const byId = new Map(deals.map((d) => [d.id, d]));
    const byOrg = new Map<string, { input: RecordDealOutcomeInput; deal: OutcomeDeal; outcomeAt: Date }[]>();
    for (const input of inputs) {
      const deal = byId.get(input.dealId);
      // Mesmas recusas do um a um: sumiu, desfecho de outra virada ou sem closedAt.
      if (!deal || deal.status !== input.outcome || !deal.closedAt) continue;
      const item = { input, deal, outcomeAt: deal.closedAt };
      const list = byOrg.get(deal.organizationId);
      if (list) list.push(item);
      else byOrg.set(deal.organizationId, [item]);
    }
    for (const [orgId, items] of byOrg) await recordOrgOutcomes(db, orgId, items, lookbackDays);
  } catch (err) {
    log.warn(
      { deals: inputs.length, err: err instanceof Error ? err.message.slice(0, 200) : "erro" },
      "[deal-outcome] bloco falhou — refazendo negócio a negócio",
    );
    for (const input of inputs) await recordDealOutcome(input, db, env);
  }
}

// ── Gancho do evento STATUS_CHANGED ─────────────────────────────────────────

const MAX_PENDING = 5_000;
/** 1 gravação por vez e leituras em série: no máximo 1 conexão do pool por processo. */
const CONCURRENCY = 1;
/** Negócios gravados juntos quando a fila tem mais de um. */
const BATCH_SIZE = 50;
let running = 0;
const queue: RecordDealOutcomeInput[] = [];
let dropped = 0;

function pump(): void {
  while (running < CONCURRENCY && queue.length > 0) {
    const next = queue.splice(0, BATCH_SIZE);
    running++;
    const work = next.length === 1 ? recordDealOutcome(next[0]!) : recordDealOutcomesBatch(next);
    void work.finally(() => {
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
  // Depois do laço de quem enfileira: um lote vira um bloco, e não um negócio mais o resto.
  queueMicrotask(pump);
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
