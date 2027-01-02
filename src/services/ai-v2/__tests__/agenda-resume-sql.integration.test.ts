/**
 * Retomada com contexto — integração Postgres: as consultas novas do worker
 * (âncora de automação, bloqueios, reconferência, varreduras) rodam de verdade.
 *
 * Só corre contra Postgres **local**; sem isso, skip. Dados sintéticos numa
 * org criada aqui e apagada no fim. Envio, registro e modelo simulados.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { hostnameFromConnectionUrl, isDigitalOceanManagedHost } from "@/lib/warn-public-do-managed-hosts";

const mocks = vi.hoisted(() => ({
  sendText: vi.fn(async (_a: Record<string, unknown>) => ({ sent: true })),
  generate: vi.fn(async (_a: Record<string, unknown>) => ({ text: JSON.stringify({ enviar: true, motivo: "novo", mensagem: "Posso te explicar o passo seguinte?" }) })),
}));
vi.mock("../actions", () => ({ sendV2TextMessage: mocks.sendText, sendV2WhatsappTemplate: vi.fn(), v2HumanBehavior: () => ({ simulateTyping: false }) }));
vi.mock("../log", () => ({ logV2Turn: vi.fn(async () => undefined) }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "chave-de-teste" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: mocks.generate }));

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const LOCAL = isSafeLocalPostgres(process.env.DATABASE_URL);
const suffix = randomBytes(4).toString("hex");
const HOUR = 3_600_000;
const T0 = Date.now();
const ago = (ms: number) => new Date(T0 - ms);

describe.skipIf(!LOCAL)("retomada com contexto: consultas no Postgres local", () => {
  let org = "";
  let agentUser = "";
  let conversationId = "";
  let contactId = "";
  let stageB = "";
  let dealId = "";
  let documentId = "";

  const rows = async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    return prismaBase.aIV2ScheduledSend.findMany({ where: { organizationId: org }, orderBy: { createdAt: "asc" } });
  };

  beforeAll(async () => {
    if (!LOCAL) return;
    const { prismaBase } = await import("@/lib/prisma-base");
    org = (await prismaBase.organization.create({ data: { name: `Retomada ${suffix}`, slug: `retomada-${suffix}` }, select: { id: true } })).id;
    agentUser = (await prismaBase.user.create({ data: { name: "Agente", email: `agente-${suffix}@example.test`, organizationId: org, type: "AI" as never }, select: { id: true } })).id;
    const pipeline = await prismaBase.pipeline.create({ data: { name: "Funil", slug: `funil-${suffix}`, organizationId: org }, select: { id: true } });
    const stage = async (name: string, number: number) =>
      (await prismaBase.stage.create({ data: { name, slug: `${name}-${suffix}`, number, position: number, pipelineId: pipeline.id, organizationId: org }, select: { id: true } })).id;
    const stageA = await stage("primeira", 1);
    stageB = await stage("segunda", 2);
    await prismaBase.aIAgentConfig.create({
      data: {
        organizationId: org, userId: agentUser, systemPromptTemplate: "", active: true, engine: "simple",
        simpleConfig: {
          name: "Agente", tone: "Objetivo", autonomyMode: "auto",
          resume: { enabled: true, signals: [{ id: "s1", tag: "inexistente", meaning: "aguardando", followUp: "hold" }] },
          followUpSequences: [{ id: "seq-1", name: "Retomada", enabled: true, dealStages: [stageA], steps: [{ after: 30, mode: "generated" }] }],
        },
      } as never,
    });
    contactId = (await prismaBase.contact.create({ data: { name: "Contato", organizationId: org, number: 9300 } as never, select: { id: true } })).id;
    conversationId = (await prismaBase.conversation.create({
      data: { organizationId: org, number: 1, contactId, channel: "whatsapp", status: "OPEN", lastInboundAt: ago(3 * HOUR), assignedToId: agentUser } as never,
      select: { id: true },
    })).id;
    dealId = (await prismaBase.deal.create({ data: { title: "Negócio", number: 1, stageId: stageA, contactId, organizationId: org } as never, select: { id: true } })).id;
    const message = (data: Record<string, unknown>) => prismaBase.message.create({ data: { organizationId: org, conversationId, messageType: "text", ...data } as never, select: { id: true } });
    await message({ content: "quero saber da oferta", direction: "in", authorType: "human", createdAt: ago(3 * HOUR) });
    await message({ content: "Aqui está a oferta.", direction: "out", authorType: "bot", aiAgentUserId: agentUser, createdAt: ago(2.5 * HOUR) });
    documentId = (await message({ content: "documento", direction: "out", authorType: "bot", messageType: "document", createdAt: ago(2 * HOUR) })).id;
  });

  it("1.3/H ancora na automação, reconfere e envia; registra o code na linha", async () => {
    const { processAgendaV2, resetAgendaPlanStateForTest } = await import("../agenda-worker");
    resetAgendaPlanStateForTest();
    await processAgendaV2(new Date());
    // O teste roda a qualquer hora: sem janela de envio configurada, o passo vence já.
    await processAgendaV2(new Date(Date.now() + 1000));
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ anchorMessageId: documentId, status: "SENT", sentVia: "text", reason: "no_engagement" });
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });

  it("T2/G, E e K: varreduras de etapa, equipe e dúvida concluída", async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    const { processAgendaV2 } = await import("../agenda-worker");
    await prismaBase.aIV2ScheduledSend.deleteMany({ where: { organizationId: org } });
    const agent = await prismaBase.aIAgentConfig.findFirstOrThrow({ where: { organizationId: org }, select: { id: true } });
    const pending = (kind: string, key: string) => prismaBase.aIV2ScheduledSend.create({
      data: {
        organizationId: org, conversationId, contactId, agentId: agent.id, agentUserId: agentUser, kind, sequenceId: kind === "followup" ? "seq-1" : null,
        stepIndex: kind === "followup" ? 0 : null, dealId, dealStageIdAtCreate: "outra", dueAt: new Date(Date.now() + HOUR), status: "PENDING", idempotencyKey: `${key}-${suffix}`,
      } as never,
    });
    await pending("followup", "fu");
    await pending("scheduled", "sch");
    await prismaBase.deal.update({ where: { id: dealId }, data: { stageId: stageB } });
    const person = await prismaBase.user.create({ data: { name: "Pessoa", email: `pessoa-${suffix}@example.test`, organizationId: org }, select: { id: true } });
    await prismaBase.conversation.update({ where: { id: conversationId }, data: { assignedToId: person.id } });
    const task = await prismaBase.activity.create({
      data: { organizationId: org, type: "TASK" as never, title: "Dúvida sem resposta: pergunta", completed: true, completedAt: new Date(), contactId, createdById: agentUser, userId: person.id } as never,
      select: { id: true },
    });
    await prismaBase.activityComment.create({ data: { organizationId: org, activityId: task.id, authorId: person.id, content: "resposta" } });
    await prismaBase.aISimpleConversationState.create({
      data: { organizationId: org, conversationId, agentId: agent.id, collectedVariables: { gateway: { openQuestions: [task.id] } } } as never,
    });
    await processAgendaV2(new Date());
    const byKind = Object.fromEntries((await rows()).map((r) => [r.kind, r]));
    expect(byKind.followup).toMatchObject({ status: "CANCELLED", outcome: "stage_changed" });
    expect(byKind.scheduled).toMatchObject({ status: "CANCELLED", outcome: "with_team" });
    expect(byKind.event).toMatchObject({ idempotencyKey: `evt:question:${task.id}` });
    // A tarefa do retorno combinado foi criada de verdade.
    expect(await prismaBase.activity.count({ where: { organizationId: org, title: { startsWith: "Retorno combinado para" } } })).toBe(1);
  });

  afterAll(async () => {
    if (!org) return;
    const { prismaBase } = await import("@/lib/prisma-base");
    // A org inteira sai em cascata; o que não tem cascata sai antes.
    const where = { where: { organizationId: org } };
    await prismaBase.aIV2ScheduledSend.deleteMany(where);
    await prismaBase.activityComment.deleteMany(where).catch(() => undefined);
    await prismaBase.activity.deleteMany(where).catch(() => undefined);
    await prismaBase.message.deleteMany(where);
    await prismaBase.conversation.deleteMany(where);
    await prismaBase.aIAgentConfig.deleteMany(where);
    await prismaBase.deal.deleteMany(where);
    await prismaBase.stage.deleteMany(where);
    await prismaBase.pipeline.deleteMany(where);
    await prismaBase.contact.deleteMany(where);
    await prismaBase.organization.delete({ where: { id: org } }).catch(() => undefined);
  });
});
