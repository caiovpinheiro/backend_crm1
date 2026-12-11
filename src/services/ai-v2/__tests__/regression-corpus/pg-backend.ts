/**
 * Banco Postgres da camada 2 do corpus (E1.0): integração com componentes
 * reais.
 *
 * Recebe as mesmas linhas que o banco em memória da camada 1 (`SeedSpec`) e
 * as grava num Postgres **local e temporário**, só com as colunas que existem
 * no schema e na ordem das chaves estrangeiras. Cada caso ganha uma
 * organização própria com ids únicos, então casos não se enxergam e a
 * execução pode repetir no mesmo banco.
 *
 * Só roda com `CORPUS_PG_URL` apontando para localhost (ver
 * `corpus-camada2.integration.test.ts`). Nunca em banco remoto.
 */

import { randomBytes } from "node:crypto";

import type { CorpusBackend, CorpusIds, SeedSpec } from "./harness";

type Row = Record<string, unknown>;

/** Cliente Prisma sem escopo de organização (semente cruza modelos e organizações). */
type Db = Record<string, {
  create: (args: { data: Row }) => Promise<unknown>;
  findUnique: (args: { where: Row }) => Promise<Row | null>;
  deleteMany: (args: { where: Row }) => Promise<unknown>;
}>;

const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const dateOr = (v: unknown, fallback: Date): Date => (v instanceof Date ? v : fallback);

export function postgresBackend(db: Db): CorpusBackend & { cleanup(): Promise<void>; organizations: string[] } {
  const runTag = randomBytes(3).toString("hex");
  let counter = 0;
  let ids: CorpusIds | null = null;
  const organizations: string[] = [];

  const messageData = (row: Row): Row => ({
    id: str(row.id),
    organizationId: str(row.organizationId),
    conversationId: str(row.conversationId),
    content: str(row.content),
    direction: str(row.direction, "in"),
    messageType: str(row.messageType, "text"),
    authorType: str(row.authorType, "human"),
    isPrivate: row.isPrivate === true,
    senderName: typeof row.senderName === "string" ? row.senderName : null,
    aiAgentUserId: typeof row.aiAgentUserId === "string" ? row.aiAgentUserId : null,
    createdAt: dateOr(row.createdAt, new Date()),
  });

  return {
    kind: "postgres",
    organizations,
    newIds(caseId) {
      counter += 1;
      const s = `${caseId}-${runTag}-${counter}`;
      ids = {
        org: `org-${s}`,
        conversation: `conv-${s}`,
        previousConversation: `conv-anterior-${s}`,
        contact: `contato-${s}`,
        agent: `agente-${s}`,
        agentUser: `usuario-${s}`,
        pipeline: `funil-${s}`,
        stage: `etapa-${s}`,
        state: `estado-${s}`,
      };
      organizations.push(ids.org);
      return ids;
    },

    async load(spec: SeedSpec) {
      if (!ids) throw new Error("postgresBackend: newIds antes de load");
      const org = ids.org;
      await db.organization.create({ data: { id: org, name: `Organização do corpus ${org}`, slug: org } });

      // Agentes: o do caso e os que aparecem como dono anterior do estado
      // (conversa recebida de outro agente).
      const agentRows = spec.aIAgentConfig ?? [];
      const otherAgents = (spec.aISimpleConversationState ?? [])
        .map((r) => str(r.agentId))
        .filter((id) => id && !agentRows.some((a) => a.id === id));
      for (const id of otherAgents) agentRows.push({ id, userId: `usuario-${id}-${org}`, active: true, engine: "simple", simpleConfig: { name: "Outro agente" } });
      for (const a of agentRows) {
        const userId = str(a.userId);
        await db.user.create({ data: { id: userId, name: `Agente ${userId}`, email: `${userId}@corpus.invalid`, type: "AI", organizationId: org } });
        await db.aIAgentConfig.create({
          data: { id: str(a.id), organizationId: org, userId, systemPromptTemplate: "", engine: str(a.engine, "simple"), active: a.active !== false, simpleConfig: (a.simpleConfig ?? null) as never },
        });
      }

      for (const c of spec.contact ?? []) {
        await db.contact.create({ data: { id: str(c.id), organizationId: org, name: str(c.name, "Cliente Exemplo"), phone: typeof c.phone === "string" ? c.phone : null } });
      }
      for (const p of spec.pipeline ?? []) {
        await db.pipeline.create({ data: { id: str(p.id), organizationId: org, name: "Funil do corpus", slug: `funil-${org}`, isDefault: p.isDefault === true, createdAt: dateOr(p.createdAt, new Date()) } });
      }
      for (const st of spec.stage ?? []) {
        await db.stage.create({ data: { id: str(st.id), organizationId: org, pipelineId: str(st.pipelineId), name: "Entrada", slug: `entrada-${org}`, number: 1, position: Number(st.position ?? 0) } });
      }
      // `number` é sequencial por organização; a semente usa `prismaBase`, que não numera sozinho.
      for (const [idx, cv] of (spec.conversation ?? []).entries()) {
        await db.conversation.create({
          data: {
            id: str(cv.id),
            number: idx + 1,
            organizationId: org,
            contactId: str(cv.contactId),
            channel: str(cv.channel, "meta"),
            status: str(cv.status, "OPEN"),
            assignedToId: typeof cv.assignedToId === "string" ? cv.assignedToId : null,
            closedAt: cv.closedAt instanceof Date ? cv.closedAt : null,
            createdAt: dateOr(cv.createdAt, new Date()),
          },
        });
      }
      for (const m of spec.message ?? []) await db.message.create({ data: messageData(m) });
      for (const s of spec.aISimpleConversationState ?? []) {
        await db.aISimpleConversationState.create({
          data: {
            id: str(s.id),
            organizationId: org,
            conversationId: str(s.conversationId),
            agentId: str(s.agentId),
            stage: str(s.stage, "idle"),
            owner: str(s.owner, "agente"),
            mode: (s.mode as string | null) ?? null,
            themeId: (s.themeId as string | null) ?? null,
            humanActive: s.humanActive === true,
            postCloseWindowEndAt: s.postCloseWindowEndAt instanceof Date ? s.postCloseWindowEndAt : null,
            closeReason: (s.closeReason as string | null) ?? null,
            versionId: (s.versionId as string | null) ?? null,
            selectedDealId: (s.selectedDealId as string | null) ?? null,
            entryConfirmationPending: s.entryConfirmationPending === true,
            identificationAttempts: Number(s.identificationAttempts ?? 0),
            counters: (s.counters ?? {}) as never,
            collectedVariables: (s.collectedVariables ?? {}) as never,
          },
        });
      }
      for (const l of spec.aISimpleTurnLog ?? []) {
        await db.aISimpleTurnLog.create({
          data: {
            organizationId: org,
            conversationId: str(l.conversationId),
            agentId: str(l.agentId),
            inboundText: "",
            prompt: "",
            inputTokens: Number(l.inputTokens ?? 0),
            outputTokens: Number(l.outputTokens ?? 0),
            createdAt: dateOr(l.createdAt, new Date()),
          },
        });
      }
    },

    async addMessage(row) {
      await db.message.create({ data: messageData(row) });
    },

    async stateRow() {
      if (!ids) return undefined;
      return (await db.aISimpleConversationState.findUnique({ where: { conversationId: ids.conversation } })) ?? undefined;
    },

    takeWrites: () => null,

    /** Apaga o que os casos criaram (melhor esforço; o banco é temporário). */
    async cleanup() {
      const order = ["aISimpleTurnLog", "aISimpleConversationState", "message", "conversation", "stage", "pipeline", "contact", "aIAgentConfig", "user"];
      for (const org of organizations) {
        for (const model of order) {
          await db[model].deleteMany({ where: { organizationId: org } }).catch(() => undefined);
        }
        await db.organization.deleteMany({ where: { id: org } }).catch(() => undefined);
      }
    },
  };
}
