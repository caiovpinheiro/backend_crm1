/**
 * Planejamento da régua — integração Postgres: a passada leve (só o que mudou
 * há pouco) escolhe as mesmas conversas que a completa (62 dias), e o que só a
 * completa enxerga continua sendo pego por ela.
 *
 * Só corre contra Postgres **local** (localhost / 127.0.0.1); sem isso, skip.
 * Dados sintéticos numa org criada aqui e apagada no fim. Nada é enviado: o
 * teste só planeja (`planFollowUpsV2`).
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hostnameFromConnectionUrl, isDigitalOceanManagedHost } from "@/lib/warn-public-do-managed-hosts";

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const LOCAL = isSafeLocalPostgres(process.env.DATABASE_URL);
const suffix = randomBytes(4).toString("hex");
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.now();
const ago = (ms: number) => new Date(T0 - ms);

describe.skipIf(!LOCAL)("régua: passada leve x completa (Postgres local)", () => {
  let org = "";
  let agentUser = "";
  let otherAi = "";
  let stageIn = "";
  let stageOut = "";
  let n = 0;
  const conv: Record<string, string> = {};
  const deal: Record<string, string> = {};
  const nameOf = (id: string) => Object.keys(conv).find((k) => conv[k] === id) ?? id;

  /** Conversa parada há 3 h: o agente falou por último e nada mudou depois. */
  async function seed(name: string, over: { stageId?: string; assignedToId?: string | null; inboundAfter?: boolean; lastOutBy?: string | null } = {}) {
    const { prismaBase } = await import("@/lib/prisma-base");
    n += 1;
    const contact = await prismaBase.contact.create({ data: { name: `Contato ${n}`, organizationId: org, number: 9100 + n } as never, select: { id: true } });
    const c = await prismaBase.conversation.create({
      data: {
        organizationId: org, number: n, contactId: contact.id, channel: "whatsapp", status: "OPEN",
        lastInboundAt: ago(over.inboundAfter ? 2 * HOUR : 4 * HOUR),
        assignedToId: over.assignedToId === undefined ? agentUser : over.assignedToId,
      } as never,
      select: { id: true },
    });
    const d = await prismaBase.deal.create({ data: { title: `Negócio ${n}`, number: n, stageId: over.stageId ?? stageIn, contactId: contact.id, organizationId: org } as never, select: { id: true } });
    await prismaBase.message.create({
      data: { organizationId: org, conversationId: c.id, content: "Oi", direction: "out", messageType: "text", authorType: "bot", aiAgentUserId: over.lastOutBy === undefined ? agentUser : over.lastOutBy, createdAt: ago(3 * HOUR) } as never,
    });
    await prismaBase.$executeRawUnsafe(`UPDATE "conversations" SET "createdAt" = $2, "updatedAt" = $2 WHERE "id" = $1`, c.id, ago(3 * HOUR));
    await prismaBase.$executeRawUnsafe(`UPDATE "deals" SET "updatedAt" = $2 WHERE "id" = $1`, d.id, ago(3 * HOUR));
    conv[name] = c.id;
    deal[name] = d.id;
  }

  const clearRows = async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    await prismaBase.aIV2ScheduledSend.deleteMany({ where: { organizationId: org } });
  };
  /** Conversas da org com passo aberto, pelo nome. */
  const planned = async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    const rows = await prismaBase.aIV2ScheduledSend.findMany({ where: { organizationId: org, status: "PENDING" }, select: { conversationId: true } });
    return rows.map((r) => nameOf(r.conversationId)).sort();
  };

  beforeAll(async () => {
    if (!LOCAL) return;
    const { prismaBase } = await import("@/lib/prisma-base");
    org = (await prismaBase.organization.create({ data: { name: `Régua ${suffix}`, slug: `regua-${suffix}` }, select: { id: true } })).id;
    const ai = (k: string) => prismaBase.user.create({ data: { name: k, email: `regua-${k}-${suffix}@example.test`, organizationId: org, type: "AI" as never }, select: { id: true } });
    agentUser = (await ai("agente")).id;
    otherAi = (await ai("outro")).id;
    const pipeline = await prismaBase.pipeline.create({ data: { name: "Funil", slug: `funil-${suffix}`, organizationId: org }, select: { id: true } });
    const stage = async (name: string, number: number) =>
      (await prismaBase.stage.create({ data: { name, slug: `${name}-${suffix}`, number, position: number, pipelineId: pipeline.id, organizationId: org }, select: { id: true } })).id;
    stageIn = await stage("com-regua", 1);
    stageOut = await stage("sem-regua", 2);
    await prismaBase.aIAgentConfig.create({
      data: {
        organizationId: org, userId: agentUser, systemPromptTemplate: "", active: true, engine: "simple",
        simpleConfig: {
          name: "Agente", tone: "Objetivo",
          followUpSequences: [{ id: "seq-1", name: "Retomada", enabled: true, dealStages: [stageIn], steps: [{ after: 24 * 60, mode: "fixed", message: "Oi!" }] }],
        },
      } as never,
    });
    await seed("parada");
    await seed("mensagem-nova");
    await seed("voltou-da-outra-ia", { assignedToId: otherAi });
    await seed("entrou-na-etapa", { stageId: stageOut });
    await seed("fora-da-etapa", { stageId: stageOut });
    await seed("cliente-respondeu", { inboundAfter: true });
    await seed("pessoa-falou-por-ultimo", { lastOutBy: null });
  });

  it("completa na 1ª passada: pega as paradas que cabem na régua e só elas", async () => {
    const { planFollowUpsV2, resetAgendaPlanStateForTest } = await import("../agenda-worker");
    resetAgendaPlanStateForTest();
    await planFollowUpsV2(ago(0));
    expect(await planned()).toEqual(["mensagem-nova", "parada"]);
  });

  it("leve: vê mensagem nova do agente, troca de responsável e mudança de etapa — as mesmas que a completa, menos a que não mudou", async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    const { planFollowUpsV2, resetAgendaPlanStateForTest } = await import("../agenda-worker");
    await clearRows();
    await planFollowUpsV2(new Date(T0 + 1 * MIN));
    expect(await planned()).toEqual([]); // nada mudou há pouco

    await prismaBase.message.create({
      data: { organizationId: org, conversationId: conv["mensagem-nova"], content: "Oi de novo", direction: "out", messageType: "text", authorType: "bot", aiAgentUserId: agentUser } as never,
    });
    await prismaBase.conversation.update({ where: { id: conv["voltou-da-outra-ia"] }, data: { assignedToId: agentUser } });
    await prismaBase.deal.update({ where: { id: deal["entrou-na-etapa"] }, data: { stageId: stageIn } });
    // Também mudaram há pouco, mas não cabem na régua: a leve aplica os mesmos critérios.
    for (const k of ["fora-da-etapa", "cliente-respondeu", "pessoa-falou-por-ultimo"]) {
      await prismaBase.conversation.update({ where: { id: conv[k] }, data: { updatedAt: new Date() } });
    }

    await planFollowUpsV2(new Date(T0 + 2 * MIN));
    const light = await planned();
    expect(light).toEqual(["entrou-na-etapa", "mensagem-nova", "voltou-da-outra-ia"]);

    await clearRows();
    resetAgendaPlanStateForTest();
    await planFollowUpsV2(new Date(T0 + 3 * MIN));
    expect(await planned()).toEqual([...light, "parada"].sort());
  });

  it("passo que saiu de aberto há pouco volta à leve, para o passo seguinte", async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    const { planFollowUpsV2 } = await import("../agenda-worker");
    // Estado de 'parada': o passo aberto foi encerrado por outra âncora; a conversa em si não mudou.
    await prismaBase.aIV2ScheduledSend.updateMany({ where: { conversationId: conv.parada, status: "PENDING" }, data: { status: "SKIPPED", anchorMessageId: "ancora-antiga", idempotencyKey: `antiga-${suffix}` } });
    await planFollowUpsV2(new Date(T0 + 4 * MIN));
    expect(await planned()).toContain("parada");
  });

  afterAll(async () => {
    if (!org) return;
    const { prismaBase } = await import("@/lib/prisma-base");
    const where = { where: { organizationId: org } };
    await prismaBase.aIV2ScheduledSend.deleteMany(where);
    await prismaBase.message.deleteMany(where);
    await prismaBase.conversation.deleteMany(where);
    await prismaBase.aIAgentConfig.deleteMany(where);
    await prismaBase.deal.deleteMany(where);
    await prismaBase.stage.deleteMany(where);
    await prismaBase.pipeline.deleteMany(where);
    await prismaBase.contact.deleteMany(where);
    await prismaBase.user.deleteMany(where);
    await prismaBase.organization.delete({ where: { id: org } });
  });
});
