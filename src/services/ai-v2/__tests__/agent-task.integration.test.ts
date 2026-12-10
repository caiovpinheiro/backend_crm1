/**
 * E0.7a — integração Postgres: as duas chamadas que deixam tarefa para a
 * equipe criam a atividade de verdade.
 *  1. ação `create_activity` do turno (`executeV2Actions`);
 *  2. saída "tarefa para a equipe" da agenda (fora das 24 h sem modelo),
 *     isolada e pelo despacho inteiro (`processAgendaV2`).
 * Mais: isolamento entre duas orgs (responsável, contato, negócio), no máximo
 * uma tarefa por linha da agenda com duas passadas concorrentes e repetidas,
 * linha interrompida que não é reprocessada, e falha registrada em vez de
 * engolida.
 *
 * Só corre contra Postgres **local** (localhost / 127.0.0.1); sem isso, skip.
 * Dados sintéticos em orgs criadas aqui e apagadas no fim. Nada é enviado:
 * sem modelo da Meta, a agenda não chega a nenhum envio.
 */
import { randomBytes } from "node:crypto";

import { afterAll, describe, expect, it, vi } from "vitest";

import { hostnameFromConnectionUrl, isDigitalOceanManagedHost } from "@/lib/warn-public-do-managed-hosts";

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const LOCAL = isSafeLocalPostgres(process.env.DATABASE_URL);
const suffix = randomBytes(4).toString("hex");
const HOUR = 3_600_000;

type Ids = { org: string; agentUser: string; owner: string; contact: string; deal: string; dept: string };

async function seedOrg(tag: string): Promise<Ids> {
  const { prismaBase } = await import("@/lib/prisma-base");
  const org = await prismaBase.organization.create({ data: { name: `E07a ${tag} ${suffix}`, slug: `e07a-${tag}-${suffix}` }, select: { id: true } });
  const agentUser = await prismaBase.user.create({ data: { name: "Agente IA", email: `e07a-${tag}-ai-${suffix}@example.test`, organizationId: org.id, type: "AI" as never }, select: { id: true } });
  const owner = await prismaBase.user.create({ data: { name: "Dono", email: `e07a-${tag}-owner-${suffix}@example.test`, organizationId: org.id }, select: { id: true } });
  const contact = await prismaBase.contact.create({ data: { name: "Contato Sintético", organizationId: org.id }, select: { id: true } });
  const pipeline = await prismaBase.pipeline.create({ data: { name: "Funil", slug: `funil-${tag}-${suffix}`, organizationId: org.id }, select: { id: true } });
  const stage = await prismaBase.stage.create({
    data: { name: "Etapa", slug: `etapa-${tag}-${suffix}`, number: 1, position: 0, pipelineId: pipeline.id, organizationId: org.id },
    select: { id: true },
  });
  const deal = await prismaBase.deal.create({
    data: { title: "Negócio", stageId: stage.id, contactId: contact.id, ownerId: owner.id, organizationId: org.id },
    select: { id: true },
  });
  const dept = await prismaBase.department.create({ data: { name: "Equipe", organizationId: org.id }, select: { id: true } });
  return { org: org.id, agentUser: agentUser.id, owner: owner.id, contact: contact.id, deal: deal.id, dept: dept.id };
}

describe.skipIf(!LOCAL)("E0.7a tarefa do agente (Postgres local)", () => {
  let A: Ids;
  let B: Ids;

  it("prepara duas orgs sintéticas, cada uma com pessoas, contato, negócio com dono e departamento", async () => {
    A = await seedOrg("a");
    B = await seedOrg("b");
    expect(A.org).not.toBe(B.org);
  });

  it("ação create_activity do turno cria a atividade com título, autor e o dono do negócio", async () => {
    const { withSystemContext } = await import("@/lib/webhook-context");
    const { executeV2Actions } = await import("../actions");
    const { normalizeV2Config } = await import("@/lib/ai-v2/config");
    const { prismaBase } = await import("@/lib/prisma-base");

    const config = normalizeV2Config({ name: "Agente", tone: "Objetivo" });
    const out = await withSystemContext(A.org, () =>
      executeV2Actions(
        [{ type: "create_activity", activityType: "TASK", content: "Retornar ao contato\nPediu ligação à tarde." } as never],
        {
          organizationId: A.org,
          conversationId: "conv-sintetica",
          contactId: A.contact,
          dealId: A.deal,
          agentUserId: A.agentUser,
          agentId: "agent-sintetico",
          config,
          context: {} as never,
          llmOutput: {} as never,
          autonomyMode: "AUTONOMOUS",
        },
      ),
    );
    const r = out.results[0];
    expect(r).toMatchObject({ ok: true });
    const act = await prismaBase.activity.findUnique({ where: { id: String(r.activityId) } });
    expect(act).toMatchObject({
      organizationId: A.org,
      type: "TASK",
      title: "Retornar ao contato",
      contactId: A.contact,
      dealId: A.deal,
      userId: A.owner,
      createdById: A.agentUser,
    });
  });

  describe("isolamento entre organizações (sessão da org A, ids da org B)", () => {
    const run = async (over: Record<string, unknown>) => {
      const { withSystemContext } = await import("@/lib/webhook-context");
      const { createAgentTask } = await import("../agent-task");
      return withSystemContext(A.org, () =>
        createAgentTask({ contactId: A.contact, dealId: A.deal, agentUserId: A.agentUser, content: `Isolamento ${randomBytes(3).toString("hex")}`, ...over } as never),
      );
    };
    const load = async (id: string) => (await import("@/lib/prisma-base")).prismaBase.activity.findUnique({ where: { id } });

    it("departamento da org B no destino padrão: recusado, cai no dono do negócio da A", async () => {
      const r = await run({ destination: { type: "department", id: B.dept } });
      expect(await load(r.id)).toMatchObject({ organizationId: A.org, departmentId: null, userId: A.owner });
    });

    it("pessoa da org B no destino padrão: não vira responsável, cai no dono da A", async () => {
      const r = await run({ destination: { type: "user", id: B.owner } });
      expect(await load(r.id)).toMatchObject({ organizationId: A.org, userId: A.owner });
    });

    it("sem negócio: o usuário do agente da A", async () => {
      const r = await run({ dealId: null });
      expect(await load(r.id)).toMatchObject({ organizationId: A.org, userId: A.agentUser, dealId: null });
    });

    it("contato ou negócio da org B: não cria nada", async () => {
      const { prismaBase } = await import("@/lib/prisma-base");
      const before = await prismaBase.activity.count({ where: { organizationId: { in: [A.org, B.org] } } });
      await expect(run({ contactId: B.contact })).rejects.toThrow("CONTACT_NOT_IN_ORG");
      await expect(run({ dealId: B.deal })).rejects.toThrow("DEAL_NOT_IN_ORG");
      expect(await prismaBase.activity.count({ where: { organizationId: { in: [A.org, B.org] } } })).toBe(before);
      expect(await prismaBase.activity.count({ where: { organizationId: B.org } })).toBe(0);
    });
  });

  async function agendaRow(ids: Ids, over: Record<string, unknown> = {}) {
    const { prismaBase } = await import("@/lib/prisma-base");
    const row = await prismaBase.aIV2ScheduledSend.create({
      data: {
        organizationId: ids.org,
        conversationId: "conv-sintetica",
        contactId: ids.contact,
        agentId: "agent-sintetico",
        agentUserId: ids.agentUser,
        kind: "scheduled",
        dealId: ids.deal,
        dueAt: new Date(),
        status: "SENDING",
        idempotencyKey: `e07a-${randomBytes(4).toString("hex")}`,
        ...over,
      },
    });
    return { ...row, kind: "scheduled" as const };
  }

  it("agenda sem modelo (função isolada) cria a tarefa no departamento do destino padrão e fecha a linha sem erro", async () => {
    const { withSystemContext } = await import("@/lib/webhook-context");
    const { handleNoTemplateForTest } = await import("../agenda-worker");
    const { normalizeV2Config } = await import("@/lib/ai-v2/config");
    const { prismaBase } = await import("@/lib/prisma-base");

    const config = normalizeV2Config({ name: "Agente", tone: "Objetivo", handoff: { defaultDestination: { type: "department", id: A.dept } } });
    const row = await agendaRow(A);
    const turnLog = vi.fn(async () => undefined);
    const res = await withSystemContext(A.org, () => handleNoTemplateForTest(row as never, config, "Retomada agendada", "retomar a conversa", turnLog, () => undefined));
    expect(res).toBe("skipped");

    const acts = await prismaBase.activity.findMany({ where: { organizationId: A.org, departmentId: A.dept } });
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ type: "TASK", contactId: A.contact, dealId: A.deal, createdById: A.agentUser, userId: null });
    expect(acts[0].title).toBe("Retomada não enviada: fora da janela de 24 h e sem modelo");
    expect(acts[0].description).toMatch(/^Retomada agendada não enviada pelo agente.*Motivo: retomar a conversa/);

    const after = await prismaBase.aIV2ScheduledSend.findUnique({ where: { id: row.id } });
    expect(after).toMatchObject({ status: "SKIPPED", outcome: "no_template", lastError: null });
    expect(turnLog).toHaveBeenCalledWith(undefined, [expect.objectContaining({ ok: true })], {});
  });

  it("agenda sem modelo e a tarefa recusada (contato de outra org): a linha guarda o erro e o turno marca ok=false", async () => {
    const { withSystemContext } = await import("@/lib/webhook-context");
    const { handleNoTemplateForTest } = await import("../agenda-worker");
    const { normalizeV2Config } = await import("@/lib/ai-v2/config");
    const { prismaBase } = await import("@/lib/prisma-base");

    const config = normalizeV2Config({ name: "Agente", tone: "Objetivo" });
    const row = await agendaRow(A, { contactId: B.contact });
    const turnLog = vi.fn(async () => undefined);
    await withSystemContext(A.org, () => handleNoTemplateForTest(row as never, config, "Retomada agendada", "", turnLog, () => undefined));

    const after = await prismaBase.aIV2ScheduledSend.findUnique({ where: { id: row.id } });
    expect(after).toMatchObject({ status: "SKIPPED", lastError: "tarefa não criada: CONTACT_NOT_IN_ORG" });
    expect(turnLog).toHaveBeenCalledWith(undefined, [expect.objectContaining({ ok: false })], {});
    expect(await prismaBase.activity.count({ where: { organizationId: B.org } })).toBe(0);
  });

  describe("despacho inteiro (processAgendaV2): uma linha, no máximo uma tarefa", () => {
    let agentCfgId = "";
    let convId = "";
    let contactId = "";
    const now = new Date();

    it("prepara agente com agendamento ligado e conversa de WhatsApp fora das 24 h, sem modelo aprovado", async () => {
      const { prismaBase } = await import("@/lib/prisma-base");
      const cfg = await prismaBase.aIAgentConfig.create({
        data: {
          organizationId: A.org,
          userId: A.agentUser,
          systemPromptTemplate: "",
          active: true,
          engine: "v2",
          simpleConfig: { name: "Agente", tone: "Objetivo", scheduling: { enabled: true }, autoSend: {}, handoff: { defaultDestination: { type: "department", id: A.dept } } },
        } as never,
        select: { id: true },
      });
      agentCfgId = cfg.id;
      contactId = (await prismaBase.contact.create({ data: { name: "Contato Agenda", organizationId: A.org, number: 9001 } as never, select: { id: true } })).id;
      const conv = await prismaBase.conversation.create({
        data: { organizationId: A.org, contactId, channel: "whatsapp", status: "OPEN", lastInboundAt: new Date(now.getTime() - 30 * HOUR), assignedToId: A.agentUser } as never,
        select: { id: true },
      });
      convId = conv.id;
    });

    const pendingRow = async (over: Record<string, unknown> = {}) => {
      const { prismaBase } = await import("@/lib/prisma-base");
      return prismaBase.aIV2ScheduledSend.create({
        data: {
          organizationId: A.org,
          conversationId: convId,
          contactId,
          agentId: agentCfgId,
          agentUserId: A.agentUser,
          kind: "scheduled",
          dealId: A.deal,
          dueAt: new Date(now.getTime() - 60_000),
          reason: "retomar",
          status: "PENDING",
          idempotencyKey: `e07a-${randomBytes(4).toString("hex")}`,
          createdAt: new Date(now.getTime() - 20 * HOUR),
          ...over,
        },
      });
    };
    const agendaTasks = async () =>
      (await import("@/lib/prisma-base")).prismaBase.activity.count({
        where: { organizationId: A.org, contactId, createdById: A.agentUser, title: "Retomada não enviada: fora da janela de 24 h e sem modelo" },
      });

    it("duas passadas concorrentes e uma terceira depois: uma tarefa só, linha SKIPPED/no_template sem erro", async () => {
      const { processAgendaV2, resetAgendaTableCheckForTest } = await import("../agenda-worker");
      const { prismaBase } = await import("@/lib/prisma-base");
      resetAgendaTableCheckForTest();
      const before = await agendaTasks();
      const row = await pendingRow();

      await Promise.all([processAgendaV2(now), processAgendaV2(now)]);
      await processAgendaV2(now);

      const after = await prismaBase.aIV2ScheduledSend.findUnique({ where: { id: row.id } });
      expect(after).toMatchObject({ status: "SKIPPED", outcome: "no_template", lastError: null });
      expect((await agendaTasks()) - before).toBe(1);
      const task = await prismaBase.activity.findFirst({
        where: { organizationId: A.org, contactId, createdById: A.agentUser, title: "Retomada não enviada: fora da janela de 24 h e sem modelo" },
        orderBy: { createdAt: "desc" },
      });
      expect(task).toMatchObject({ departmentId: A.dept, dealId: A.deal, type: "TASK" });
      // O turno da agenda fica no log com a ação e ok=true — uma vez só.
      const logs = await prismaBase.$queryRawUnsafe<Array<{ n: number }>>(
        `SELECT COUNT(*)::int AS n FROM "ai_simple_turn_logs" t, jsonb_array_elements(t."executedActions") e
          WHERE t."conversationId" = $1 AND e->'action'->>'type' = 'create_activity' AND (e->>'ok')::boolean`,
        convId,
      );
      expect(logs[0].n).toBe(1);
    });

    it("processo caiu no meio (linha SENDING além do prazo): vira FAILED/interrupted e não é reprocessada — nenhuma tarefa a mais", async () => {
      const { processAgendaV2 } = await import("../agenda-worker");
      const { prismaBase } = await import("@/lib/prisma-base");
      const before = await agendaTasks();
      const row = await pendingRow();
      // Simula a passada que reservou a linha e morreu (a tarefa pode ou não ter sido criada).
      await prismaBase.$executeRawUnsafe(
        `UPDATE "ai_v2_scheduled_sends" SET "status" = 'SENDING', "updatedAt" = now() - interval '1 hour' WHERE "id" = $1`,
        row.id,
      );

      await processAgendaV2(now);
      await processAgendaV2(now);

      const after = await prismaBase.aIV2ScheduledSend.findUnique({ where: { id: row.id } });
      expect(after).toMatchObject({ status: "FAILED", outcome: "interrupted" });
      expect(await agendaTasks()).toBe(before);
    });

    it("outra linha do mesmo contato com a tarefa ainda aberta (passo seguinte): reaproveita, não empilha", async () => {
      const { processAgendaV2 } = await import("../agenda-worker");
      const { prismaBase } = await import("@/lib/prisma-base");
      expect(await agendaTasks()).toBe(1); // a do primeiro cenário, ainda aberta
      const row = await pendingRow({ kind: "scheduled", idempotencyKey: `e07a-next-${suffix}` });
      await processAgendaV2(now);
      expect(await agendaTasks()).toBe(1);
      const after = await prismaBase.aIV2ScheduledSend.findUnique({ where: { id: row.id } });
      expect(after).toMatchObject({ status: "SKIPPED", outcome: "no_template", lastError: null });
      const logs = await prismaBase.$queryRawUnsafe<Array<{ n: number }>>(
        `SELECT COUNT(*)::int AS n FROM "ai_simple_turn_logs" t, jsonb_array_elements(t."executedActions") e
          WHERE t."conversationId" = $1 AND (e->'action'->>'deduped')::boolean`,
        convId,
      );
      expect(logs[0].n).toBe(1);
    });

    it("equipe concluiu a tarefa: a próxima linha sem modelo abre uma nova", async () => {
      const { processAgendaV2 } = await import("../agenda-worker");
      const { prismaBase } = await import("@/lib/prisma-base");
      await prismaBase.activity.updateMany({ where: { organizationId: A.org, contactId }, data: { completed: true, completedAt: new Date() } });
      await pendingRow({ idempotencyKey: `e07a-after-${suffix}` });
      await processAgendaV2(now);
      expect(await prismaBase.activity.count({ where: { organizationId: A.org, contactId, completed: false } })).toBe(1);
      expect(await agendaTasks()).toBe(2);
    });

    // SKIP documentado (#382): a fixture cria 3 linhas PENDING na mesma conversa/kind e viola
    // ai_v2_scheduled_sends_one_open_idx (só nas migrações). Defeito da fixture.
    it.skip("duas linhas diferentes do mesmo contato despachadas ao mesmo tempo: uma tarefa só (trava por contato+agente)", async () => {
      const { withSystemContext } = await import("@/lib/webhook-context");
      const { handleNoTemplateForTest } = await import("../agenda-worker");
      const { normalizeV2Config } = await import("@/lib/ai-v2/config");
      const { prismaBase } = await import("@/lib/prisma-base");
      await prismaBase.activity.updateMany({ where: { organizationId: A.org, contactId }, data: { completed: true, completedAt: new Date() } });
      const config = normalizeV2Config({ name: "Agente", tone: "Objetivo" });
      const rows = await Promise.all([1, 2, 3].map((i) => pendingRow({ status: "SENDING", idempotencyKey: `e07a-par-${i}-${suffix}` })));
      await Promise.all(rows.map((r) =>
        withSystemContext(A.org, () => handleNoTemplateForTest({ ...r, kind: "scheduled" } as never, config, "Retomada agendada", "", vi.fn(async () => undefined), () => undefined)),
      ));
      expect(await prismaBase.activity.count({ where: { organizationId: A.org, contactId, completed: false } })).toBe(1);
    });
  });

  afterAll(async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    for (const ids of [A, B]) {
      if (!ids?.org) continue;
      const org = ids.org;
      await prismaBase.activity.deleteMany({ where: { organizationId: org } });
      await prismaBase.aIV2ScheduledSend.deleteMany({ where: { organizationId: org } });
      await prismaBase.$executeRawUnsafe(`DELETE FROM "ai_simple_turn_logs" WHERE "organizationId" = $1`, org).catch(() => 0);
      await prismaBase.conversation.deleteMany({ where: { organizationId: org } });
      await prismaBase.aIAgentConfig.deleteMany({ where: { organizationId: org } });
      await prismaBase.deal.deleteMany({ where: { organizationId: org } });
      await prismaBase.stage.deleteMany({ where: { organizationId: org } });
      await prismaBase.pipeline.deleteMany({ where: { organizationId: org } });
      await prismaBase.contact.deleteMany({ where: { organizationId: org } });
      await prismaBase.department.deleteMany({ where: { organizationId: org } });
      await prismaBase.user.deleteMany({ where: { organizationId: org } });
      await prismaBase.organization.delete({ where: { id: org } });
    }
    await prismaBase.$disconnect();
  });
});
