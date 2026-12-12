/**
 * Banco em memória só para o que `stop-request` lê: mensagens da conversa, os quatro sinais de
 * comunicação proativa e a configuração dos agentes. Reproduz a semântica das consultas do código
 * (organização em todo filtro, `createdAt < t`, ordem decrescente) e permite injetar falha.
 */
export type FMessage = {
  id: string;
  organizationId: string;
  conversationId: string;
  direction: "in" | "out";
  createdAt: Date;
  isPrivate: boolean;
  authorType: "human" | "bot" | "system";
  messageType: string;
  sendStatus: string;
  externalId: string | null;
};

type Row = Record<string, unknown>;

export function createStopRequestFake() {
  const s = {
    messages: [] as FMessage[],
    aiSends: [] as Row[],
    scheduled: [] as Row[],
    csat: [] as Row[],
    recipients: [] as Row[],
    agents: [] as Array<{ organizationId: string; simpleConfig: unknown; draftConfig: unknown }>,
    fail: new Set<"message" | "agents" | "aiSends" | "scheduled" | "csat" | "recipients">(),
    reads: { message: 0, agents: 0, aiSends: 0, scheduled: 0, csat: 0, recipients: 0 },
  };
  const boom = (k: keyof typeof s.reads) => {
    s.reads[k]++;
    if (s.fail.has(k)) throw Object.assign(new Error(`falha injetada: ${k}`), { code: "P2021" });
  };
  const eq = (rows: Row[], where: Row) => rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null;

  const model = {
    message: {
      async findFirst(a: { where: Record<string, unknown> }) {
        boom("message");
        const w = a.where as {
          organizationId: string; conversationId: string; createdAt: { lt: Date }; isPrivate: boolean;
          authorType: { not: string }; messageType: { notIn: string[] };
        };
        const rows = s.messages
          .filter(
            (m) =>
              m.organizationId === w.organizationId && m.conversationId === w.conversationId &&
              m.createdAt.getTime() < w.createdAt.lt.getTime() && m.isPrivate === w.isPrivate &&
              m.authorType !== w.authorType.not && !w.messageType.notIn.includes(m.messageType),
          )
          .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime() || (x.id < y.id ? 1 : -1));
        return rows[0] ?? null;
      },
    },
    aIV2ScheduledSend: { async findFirst(a: { where: Row }) { boom("aiSends"); return eq(s.aiSends, a.where); } },
    scheduledMessage: { async findFirst(a: { where: Row }) { boom("scheduled"); return eq(s.scheduled, a.where); } },
    conversationCsat: { async findFirst(a: { where: Row }) { boom("csat"); return eq(s.csat, a.where); } },
    campaignRecipient: { async findFirst(a: { where: Row }) { boom("recipients"); return eq(s.recipients, a.where); } },
    aIAgentConfig: {
      async findMany(a: { where: { organizationId: string } }) {
        boom("agents");
        return s.agents.filter((r) => r.organizationId === a.where.organizationId);
      },
    },
  };
  return { s, model };
}

export type StopRequestFake = ReturnType<typeof createStopRequestFake>;
