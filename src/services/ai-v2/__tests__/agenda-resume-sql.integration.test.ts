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

/** Uma organização sintética com agente, conversa, negócio na régua e a conversa parada numa automação. */
async function seedOrg(tag: string, opts: { resume: boolean; inboundHoursAgo?: number | null; humanAfterInbound?: boolean }) {
  const { prismaBase } = await import("@/lib/prisma-base");
  const id = `${tag}-${randomBytes(4).toString("hex")}`;
  const org = (await prismaBase.organization.create({ data: { name: id, slug: id }, select: { id: true } })).id;
  const user = async (name: string, type?: string) =>
    (await prismaBase.user.create({ data: { name, email: `${name}-${id}@example.test`, organizationId: org, ...(type ? { type: type as never } : {}) }, select: { id: true } })).id;
  const agentUser = await user("Agente", "AI");
  const person = await user("Pessoa");
  const pipeline = await prismaBase.pipeline.create({ data: { name: "Funil", slug: `funil-${id}`, organizationId: org }, select: { id: true } });
  const stageId = (await prismaBase.stage.create({ data: { name: "primeira", slug: `primeira-${id}`, number: 1, position: 1, pipelineId: pipeline.id, organizationId: org }, select: { id: true } })).id;
  const agentId = (await prismaBase.aIAgentConfig.create({
    data: {
      organizationId: org, userId: agentUser, systemPromptTemplate: "", active: true, engine: "simple",
      simpleConfig: { name: "Agente", tone: "Objetivo", autonomyMode: "auto", resume: { enabled: opts.resume }, followUpSequences: [{ id: "seq-1", name: "Retomada", enabled: true, dealStages: [stageId], steps: [{ after: 30, mode: "generated" }] }] },
    } as never,
    select: { id: true },
  })).id;
  const contactId = (await prismaBase.contact.create({ data: { name: "Contato", organizationId: org, number: 1 } as never, select: { id: true } })).id;
  const hours = opts.inboundHoursAgo === undefined ? 3 : opts.inboundHoursAgo;
  const conversationId = (await prismaBase.conversation.create({
    data: { organizationId: org, number: 1, contactId, channel: "whatsapp", status: "OPEN", lastInboundAt: hours === null ? null : ago(hours * HOUR), assignedToId: agentUser } as never,
    select: { id: true },
  })).id;
  const dealId = (await prismaBase.deal.create({ data: { title: "Negócio", number: 1, stageId, contactId, organizationId: org } as never, select: { id: true } })).id;
  const message = async (data: Record<string, unknown>) =>
    (await prismaBase.message.create({ data: { organizationId: org, conversationId, messageType: "text", ...data } as never, select: { id: true } })).id;
  if (hours !== null) await message({ content: "quero saber da oferta", direction: "in", authorType: "human", createdAt: ago(hours * HOUR) });
  await message({ content: "Aqui está a oferta.", direction: "out", authorType: "bot", aiAgentUserId: agentUser, createdAt: ago(((hours ?? 3) - 0.2) * HOUR) });
  if (opts.humanAfterInbound) await message({ content: "sou da equipe", direction: "out", authorType: "human", createdAt: ago(((hours ?? 3) - 0.4) * HOUR) });
  const automationId = await message({ content: "documento", direction: "out", authorType: "bot", messageType: "document", createdAt: ago(Math.max((hours ?? 3) - 25 > 0 ? 1 : (hours ?? 3) - 1, 0.5) * HOUR) });
  const task = async (title: string, completed: boolean, answer: string | null, completedAt = new Date()) => {
    const t = (await prismaBase.activity.create({
      data: { organizationId: org, type: "TASK" as never, title, completed, ...(completed ? { completedAt } : {}), contactId, createdById: agentUser, userId: person } as never,
      select: { id: true },
    })).id;
    if (answer) await prismaBase.activityComment.create({ data: { organizationId: org, activityId: t, authorId: person, content: answer } });
    return t;
  };
  const openQuestions = (ids: string[]) => prismaBase.aISimpleConversationState.create({
    data: { organizationId: org, conversationId, agentId, collectedVariables: { gateway: { openQuestions: ids } } } as never,
  });
  const row = (kind: string, key: string, data: Record<string, unknown> = {}) => prismaBase.aIV2ScheduledSend.create({
    data: { organizationId: org, conversationId, contactId, agentId, agentUserId: agentUser, kind, dealId, dueAt: new Date(Date.now() + HOUR), status: "PENDING", idempotencyKey: `${key}-${id}`, ...data } as never,
    select: { id: true },
  });
  const rows = () => prismaBase.aIV2ScheduledSend.findMany({ where: { organizationId: org }, orderBy: { createdAt: "asc" } });
  const drop = async () => {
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
  };
  return { org, agentUser, person, agentId, contactId, conversationId, dealId, stageId, automationId, message, task, openQuestions, row, rows, drop };
}

describe.skipIf(!LOCAL)("retomada com contexto: correções no Postgres local", () => {
  const seeded: Array<Awaited<ReturnType<typeof seedOrg>>> = [];
  const seed = async (...args: Parameters<typeof seedOrg>) => {
    const s = await seedOrg(...args);
    seeded.push(s);
    return s;
  };
  const run = async () => {
    const { processAgendaV2, resetAgendaPlanStateForTest } = await import("../agenda-worker");
    resetAgendaPlanStateForTest();
    await processAgendaV2(new Date());
  };
  const cleanup = async () => {
    for (const s of seeded.splice(0)) await s.drop();
  };
  afterAll(cleanup);

  it("[H] a âncora de automação não vale: mais de 24 h, equipe falou, pessoa nunca escreveu", async () => {
    await cleanup();
    const ok = await seed("ancora-ok", { resume: true });
    const old = await seed("ancora-velha", { resume: true, inboundHoursAgo: 30 });
    const human = await seed("ancora-equipe", { resume: true, humanAfterInbound: true });
    const never = await seed("ancora-sem-pessoa", { resume: true, inboundHoursAgo: null });
    await run();
    const anchored = async (s: Awaited<ReturnType<typeof seedOrg>>) => (await s.rows()).filter((r) => r.anchorMessageId === s.automationId).length;
    expect(await anchored(ok)).toBe(1);
    expect(await anchored(old)).toBe(0);
    expect(await anchored(human)).toBe(0);
    expect(await anchored(never)).toBe(0);
  });

  it("fila de distribuição pendente: o lembrete não sai e o evento, que não vira mensagem, vira tarefa", async () => {
    await cleanup();
    const s = await seed("fila-pendente", { resume: true });
    const { prismaBase } = await import("@/lib/prisma-base");
    await prismaBase.conversation.update({ where: { id: s.conversationId }, data: { assignedToId: null } });
    await prismaBase.distributionPending.create({ data: { organizationId: s.org, conversationId: s.conversationId, contactId: s.contactId, triggerSource: "teste" } });
    const followup = await s.row("followup", "lembrete", { sequenceId: "seq-1", stepIndex: 0, dealStageIdAtCreate: s.stageId, dueAt: ago(60_000) });
    // Canal sem envio possível: o evento não vira mensagem por motivo próprio, não pela fila.
    const event = await s.row("event", "evento", { dueAt: ago(60_000), reason: "motivo do evento" });
    await prismaBase.conversation.update({ where: { id: s.conversationId }, data: { channel: "outro" } });
    mocks.sendText.mockClear();
    await run();
    const all = await s.rows();
    expect(all.find((r) => r.id === followup.id)).toMatchObject({ status: "CANCELLED", outcome: "with_team" });
    expect(all.find((r) => r.id === event.id)).toMatchObject({ status: "CANCELLED", outcome: "channel" });
    expect(all.filter((r) => r.kind === "followup" && r.status === "PENDING")).toHaveLength(0);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(await prismaBase.activity.count({ where: { organizationId: s.org } })).toBe(1);
    await prismaBase.distributionPending.deleteMany({ where: { organizationId: s.org } });
  });

  it("isolamento: a varredura de uma organização não lê nem altera linhas da outra", async () => {
    await cleanup();
    const a = await seed("org-a", { resume: true });
    const b = await seed("org-b", { resume: false });
    const { prismaBase } = await import("@/lib/prisma-base");
    // Mesmo cenário nas duas: pessoa responsável, linhas pendentes de etapa antiga e uma dúvida já respondida.
    const questions = new Map<string, string>();
    for (const s of [a, b]) {
      await prismaBase.conversation.update({ where: { id: s.conversationId }, data: { assignedToId: s.person } });
      await s.row("scheduled", "sch", { dealStageIdAtCreate: s.stageId });
      questions.set(s.org, await s.task("Dúvida sem resposta: pergunta", true, "resposta"));
    }
    // Estado de B aponta para a própria tarefa e para a de A: nada de B nem para B pode sair disso.
    await a.openQuestions([questions.get(a.org)!]);
    await b.openQuestions([questions.get(b.org)!, questions.get(a.org)!]);
    const before = JSON.stringify(await b.rows());
    const tasksBefore = await prismaBase.activity.count({ where: { organizationId: b.org } });
    await run();
    expect(JSON.stringify(await b.rows())).toBe(before);
    expect(await prismaBase.activity.count({ where: { organizationId: b.org } })).toBe(tasksBefore);
    const mine = await a.rows();
    expect(mine.every((r) => r.organizationId === a.org && r.conversationId === a.conversationId)).toBe(true);
    expect(mine.map((r) => r.kind).sort()).toEqual(["event", "scheduled"]);
  });

  it("D3 duas dúvidas respondidas entre duas passadas viram um evento com as duas respostas", async () => {
    await cleanup();
    const s = await seed("duas", { resume: true });
    const first = await s.task("Dúvida sem resposta: primeira", true, "resposta um", ago(2 * 60_000));
    const second = await s.task("Dúvida sem resposta: segunda", true, "resposta dois", ago(60_000));
    await s.openQuestions([first, second]);
    // Pessoa da equipe responsável manteria a linha como tarefa; aqui o evento é só gravado (horário futuro).
    const { prismaBase } = await import("@/lib/prisma-base");
    await prismaBase.aIAgentConfig.update({
      where: { id: s.agentId },
      data: { simpleConfig: { name: "Agente", tone: "Objetivo", resume: { enabled: true }, autoSend: { sendWindow: [{ day: (new Date().getUTCDay() + 3) % 7, start: "09:00", end: "10:00" }] } } as never },
    });
    await run();
    const open = (await s.rows()).filter((r) => r.kind === "event" && r.status === "PENDING");
    expect(open).toHaveLength(1);
    expect(open[0].resumeContext).toBe("Resposta da equipe: resposta um\nResposta da equipe: resposta dois");
    const { loadUndeliveredAnswers } = await import("../agenda-event");
    const { withSystemContext } = await import("@/lib/webhook-context");
    const answers = await withSystemContext(s.org, () => loadUndeliveredAnswers({ conversationId: s.conversationId, agentUserId: s.agentUser }));
    expect(answers.join()).toContain("resposta dois");
  });

  it("N2 com mais de 50 tarefas já tratadas, a resposta nova ainda é lida", async () => {
    await cleanup();
    const s = await seed("fila", { resume: true });
    const ids: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const id = await s.task(`Dúvida sem resposta: antiga ${i}`, true, "ok", ago(10 * 60_000));
      ids.push(id);
      await s.row("event", "tratada", { status: "SENT", idempotencyKey: `evt:question:${id}` });
    }
    const fresh = await s.task("Dúvida sem resposta: nova", true, "resposta nova");
    await s.openQuestions([...ids, fresh]);
    await run();
    expect((await s.rows()).some((r) => r.idempotencyKey === `evt:question:${fresh}`)).toBe(true);
  });

  it("D4, D5 e D13: consultas novas rodam no banco", async () => {
    await cleanup();
    const on = await seed("interrompido", { resume: true });
    const off = await seed("desligado", { resume: false });
    const { prismaBase } = await import("@/lib/prisma-base");
    const stuck = await on.row("event", "preso", { status: "SENDING", reason: "motivo do evento" });
    await prismaBase.$executeRawUnsafe(`UPDATE "ai_v2_scheduled_sends" SET "updatedAt" = now() - interval '1 hour' WHERE "id" = $1`, stuck.id);
    const leftover = await off.row("followup", "sobra", { sequenceId: "seq-1", stepIndex: 0, anchorMessageId: off.automationId, anchorAt: ago(HOUR), dueAt: ago(60_000) });
    const title = "Retomada não enviada: precisa de atendimento";
    const open = await prismaBase.activity.create({
      data: { organizationId: on.org, type: "TASK" as never, title, description: "motivo antigo", contactId: on.contactId, createdById: on.agentUser, userId: on.person } as never,
      select: { id: true },
    });
    await run();
    expect((await on.rows()).find((r) => r.id === stuck.id)).toMatchObject({ status: "FAILED", outcome: "interrupted" });
    const task = await prismaBase.activity.findUniqueOrThrow({ where: { id: open.id }, select: { description: true } });
    expect(task.description).toContain("motivo antigo");
    expect(task.description).toContain("motivo do evento");
    expect((await off.rows()).find((r) => r.id === leftover.id)).toMatchObject({ status: "CANCELLED", outcome: "agent_off" });
  });
});
