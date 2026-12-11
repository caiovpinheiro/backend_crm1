/**
 * CSAT: acesso ao banco. Tudo por `prismaBase` com `organizationId` EXPLÍCITO
 * em cada consulta (worker sem contexto de requisição; o isolamento entre orgs
 * é do `where`, nunca de contexto). Nenhuma leitura de texto de cliente além da
 * última entrada, lida só para casar opt-out e nunca gravada.
 */

import { NON_CHAT_MESSAGE_TYPES } from "@/lib/conversation-last-message";
import { CSAT_CONFIG_KEY, type CsatConfig } from "@/lib/csat/config";
import { prismaBase } from "@/lib/prisma-base";
import { checkContactProactiveOptOut } from "@/lib/proactive-send-guard";
import { attendantKindOf, type AttendantKind } from "@/services/deal-outcome/classify";

import { attendedByOf, countAttendants, isSampled, sampleBucketOf, type AttendedByOrNone, type CsatStatus } from "./eligibility";

export type CsatCandidate = { id: string; closedAt: Date };

export type CsatConversationFacts = {
  id: string;
  organizationId: string;
  contactId: string;
  channel: string;
  channelId: string | null;
  departmentId: string | null;
  tabulationId: string | null;
  waJid: string | null;
  status: string;
  closedAt: Date;
  lastInboundAt: Date | null;
  /** Há entrada do cliente na conversa. */
  hasInbound: boolean;
  lastInboundText: string | null;
  attendedBy: AttendedByOrNone;
  aiAgentId: string | null;
  themeId: string | null;
  humanUserId: string | null;
  closedBySource: string | null;
};

export type CsatReservation = {
  organizationId: string;
  conversationId: string;
  contactId: string;
  channelId: string | null;
  departmentId: string | null;
  tabulationId: string | null;
  themeId: string | null;
  closedAt: Date;
  closedBySource: string | null;
  attendedBy: string;
  aiAgentId: string | null;
  humanUserId: string | null;
  hadHandoff: boolean;
  sampleBucket: number;
  sampleRate: number;
  questionVersion: number;
  status: CsatStatus;
};

export type CsatStore = {
  /** Uma leitura cross-tenant das chaves `csat.config`. Sem linha = nada a fazer. */
  listConfigRows(): Promise<Array<{ organizationId: string; value: string }>>;
  listCandidates(args: { organizationId: string; config: CsatConfig; from: Date; to: Date; now: Date; limit: number }): Promise<CsatCandidate[]>;
  loadFacts(organizationId: string, conversationId: string): Promise<CsatConversationFacts | null>;
  contactOptedOut(organizationId: string, contactId: string): Promise<boolean>;
  lastSentAt(organizationId: string, contactId: string): Promise<Date | null>;
  /** INSERT … ON CONFLICT DO NOTHING: true só para quem reservou. */
  reserve(row: CsatReservation): Promise<boolean>;
  markSent(organizationId: string, conversationId: string, messageId: string, sentAt: Date): Promise<void>;
  /** Fecha uma reserva que não chegou a enviar (`failed` ou `skipped_proactive_stop`). */
  markFinal(organizationId: string, conversationId: string, status: CsatStatus): Promise<void>;
  /** `sent` mais velho que a janela vira `expired`; `reserved` abandonado vira `failed` (nunca reenvia atrasado). */
  sweep(organizationId: string, now: Date, answerWindowHours: number): Promise<{ expired: number; failed: number }>;
};

/** Teto de ids lidos da faixa (só id e closedAt) antes do sorteio. */
export const CANDIDATE_SCAN_CAP = 20_000;

const RESERVED_STALE_MS = 10 * 60_000;

const outboundWhere = (organizationId: string, conversationId: string, closedAt: Date) => ({
  organizationId,
  conversationId,
  direction: "out",
  isPrivate: false,
  sendStatus: { not: "failed" },
  createdAt: { lte: closedAt },
  messageType: { notIn: [...NON_CHAT_MESSAGE_TYPES, "reaction"] },
  NOT: { messageType: { startsWith: "event" } },
});

const CLOSED_SOURCES = new Set(["user", "ai", "idle", "automation"]);

export const prismaCsatStore: CsatStore = {
  async listConfigRows() {
    return prismaBase.organizationSetting.findMany({
      where: { key: CSAT_CONFIG_KEY },
      select: { organizationId: true, value: true },
    });
  },

  async listCandidates({ organizationId, config, from, to, now, limit }) {
    const rows = await prismaBase.conversation.findMany({
      where: {
        organizationId,
        status: "RESOLVED",
        closedAt: { gte: from, lte: to },
        channel: { in: [...config.channels] },
        ...(config.channelIds.length ? { channelId: { in: config.channelIds } } : {}),
        ...(config.departmentIds.length ? { departmentId: { in: config.departmentIds } } : {}),
        // Modo de teste do agente fica fora.
        OR: [{ aiTestModeUntil: null }, { aiTestModeUntil: { lte: now } }],
        csats: { none: {} },
        // Sem entrada do cliente nunca gera linha: não ocupa vaga do corte nem repete o loadFacts a cada tick.
        lastInboundAt: { not: null },
      },
      orderBy: { closedAt: "asc" },
      // Só ids: o sorteio roda ANTES do corte, para a fila andar mesmo com encerramento em massa.
      take: CANDIDATE_SCAN_CAP,
      select: { id: true, closedAt: true },
    });
    return rows
      .filter((r) => isSampled(sampleBucketOf(r.id), config.sampleRate))
      .slice(0, limit)
      .flatMap((r) => (r.closedAt ? [{ id: r.id, closedAt: r.closedAt }] : []));
  },

  async loadFacts(organizationId, conversationId) {
    const conv = await prismaBase.conversation.findFirst({
      where: { id: conversationId, organizationId },
      select: {
        id: true,
        organizationId: true,
        contactId: true,
        channel: true,
        channelId: true,
        departmentId: true,
        tabulationId: true,
        waJid: true,
        status: true,
        closedAt: true,
        createdAt: true,
        lastInboundAt: true,
      },
    });
    if (!conv || !conv.closedAt) return null;

    const lastIn = await prismaBase.message.findFirst({
      where: { organizationId, conversationId, direction: "in", isPrivate: false },
      orderBy: { createdAt: "desc" },
      select: { content: true, messageType: true },
    });

    const where = outboundWhere(organizationId, conversationId, conv.closedAt);
    const groups = await prismaBase.message.groupBy({
      by: ["authorType", "aiAgentUserId"],
      where,
      _count: { _all: true },
    });
    // Última saída de IA ou de pessoa (desenho 3.3): automação, aviso e agendada não contam.
    const last = await prismaBase.message.findFirst({
      where: { ...where, OR: [{ authorType: "human" }, { aiAgentUserId: { not: null } }] },
      orderBy: { createdAt: "desc" },
      select: { id: true, authorType: true, aiAgentUserId: true },
    });
    const counts = countAttendants(
      groups.map((g) => ({ authorType: g.authorType, aiAgentUserId: g.aiAgentUserId, count: (g._count as { _all: number })._all })),
    );
    const lastKind: AttendantKind = attendantKindOf(last);
    const attendedBy = attendedByOf(counts, lastKind);

    let aiAgentId: string | null = null;
    let themeId: string | null = null;
    if (attendedBy === "ia" || attendedBy === "ia_pessoa" || attendedBy === "pessoa_ia") {
      const st = await prismaBase.aISimpleConversationState.findFirst({
        where: { organizationId, conversationId },
        select: { agentId: true, themeId: true },
      });
      aiAgentId = st?.agentId ?? null;
      themeId = st?.themeId ?? null;
    }

    let humanUserId: string | null = null;
    if (attendedBy !== "nenhum" && attendedBy !== "ia") {
      const lastHuman = await prismaBase.message.findFirst({
        where: { ...where, authorType: "human", aiAgentUserId: null },
        orderBy: { createdAt: "desc" },
        select: { id: true },
      });
      if (lastHuman) {
        const ev = await prismaBase.activityEvent.findFirst({
          where: {
            organizationId,
            conversationId,
            type: "MESSAGE_SENT",
            entityType: "MESSAGE",
            entityId: lastHuman.id,
            actorType: "HUMAN",
            actorUserId: { not: null },
            occurredAt: { gte: conv.createdAt },
          },
          select: { actorUserId: true },
        });
        humanUserId = ev?.actorUserId ?? null;
      }
    }

    let closedBySource: string | null = null;
    const closedEv = await prismaBase.activityEvent.findFirst({
      where: { organizationId, conversationId, type: "CONVERSATION_CLOSED", occurredAt: { gte: conv.createdAt } },
      orderBy: { occurredAt: "desc" },
      select: { meta: true },
    });
    if (closedEv) {
      const src = (closedEv.meta as { source?: unknown } | null)?.source;
      closedBySource = typeof src === "string" && CLOSED_SOURCES.has(src) ? src : "unknown";
    }

    return {
      id: conv.id,
      organizationId: conv.organizationId,
      contactId: conv.contactId,
      channel: conv.channel,
      channelId: conv.channelId,
      departmentId: conv.departmentId,
      tabulationId: conv.tabulationId,
      waJid: conv.waJid,
      status: conv.status,
      closedAt: conv.closedAt,
      lastInboundAt: conv.lastInboundAt,
      hasInbound: !!lastIn,
      lastInboundText: lastIn?.content ?? null,
      attendedBy,
      aiAgentId,
      themeId,
      humanUserId,
      closedBySource,
    };
  },

  async contactOptedOut(organizationId, contactId) {
    const row = await prismaBase.conversationCsat.findFirst({
      where: { organizationId, contactId, status: "opted_out" },
      select: { id: true },
    });
    if (row) return true;
    // Pedido gravado no contato (vale para todas as proativas, inclusive a pesquisa).
    // Mesma consulta e mesmas chaves de desligamento dos outros pontos
    // (`enforce: false` na organização e CONTACT_OPTOUT_ENFORCE_DISABLED). Falha
    // de leitura não vira "liberado": lança, como antes, e a pesquisa não sai.
    const decision = await checkContactProactiveOptOut({ organizationId, contactId, origin: "csat" });
    if (decision.allowed) return false;
    if (decision.reason === "read_failed") throw new Error("contact_optout_read_failed");
    return true;
  },

  async lastSentAt(organizationId, contactId) {
    const row = await prismaBase.conversationCsat.findFirst({
      where: { organizationId, contactId, sentAt: { not: null } },
      orderBy: { sentAt: "desc" },
      select: { sentAt: true },
    });
    return row?.sentAt ?? null;
  },

  async reserve(row) {
    const r = await prismaBase.conversationCsat.createMany({ data: [row], skipDuplicates: true });
    return r.count === 1;
  },

  async markSent(organizationId, conversationId, messageId, sentAt) {
    await prismaBase.conversationCsat.updateMany({
      where: { organizationId, conversationId, status: "reserved" },
      data: { status: "sent", messageId, sentAt },
    });
  },

  async markFinal(organizationId, conversationId, status) {
    await prismaBase.conversationCsat.updateMany({
      where: { organizationId, conversationId, status: "reserved" },
      data: { status },
    });
  },

  async sweep(organizationId, now, answerWindowHours) {
    const expired = await prismaBase.conversationCsat.updateMany({
      where: { organizationId, status: "sent", sentAt: { lt: new Date(now.getTime() - answerWindowHours * 3_600_000) } },
      data: { status: "expired" },
    });
    const failed = await prismaBase.conversationCsat.updateMany({
      where: { organizationId, status: "reserved", createdAt: { lt: new Date(now.getTime() - RESERVED_STALE_MS) } },
      data: { status: "failed" },
    });
    return { expired: expired.count, failed: failed.count };
  },
};
