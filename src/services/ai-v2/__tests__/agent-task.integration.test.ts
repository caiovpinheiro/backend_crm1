/**
 * E0.7a — integração Postgres: as duas chamadas que deixam tarefa para a
 * equipe criam a atividade de verdade.
 *  1. ação `create_activity` do turno (`executeV2Actions`);
 *  2. saída "tarefa para a equipe" da agenda (fora das 24 h sem modelo).
 * E a falha da agenda fica registrada na linha, em vez de ser engolida.
 *
 * Só corre contra Postgres **local** (localhost / 127.0.0.1); sem isso, skip.
 * Dados sintéticos em uma org criada aqui e apagada no fim. Nada é enviado.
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

describe.skipIf(!LOCAL)("E0.7a tarefa do agente (Postgres local)", () => {
  const ids = { org: "", agentUser: "", owner: "", contact: "", deal: "", dept: "", pipeline: "", stage: "" };

  it("prepara org, pessoas, contato, negócio com dono e departamento (sintéticos)", async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    const org = await prismaBase.organization.create({ data: { name: `E07a ${suffix}`, slug: `e07a-${suffix}` }, select: { id: true } });
    ids.org = org.id;
    const agentUser = await prismaBase.user.create({ data: { name: "Agente IA", email: `e07a-ai-${suffix}@example.test`, organizationId: org.id }, select: { id: true } });
    const owner = await prismaBase.user.create({ data: { name: "Dono", email: `e07a-owner-${suffix}@example.test`, organizationId: org.id }, select: { id: true } });
    ids.agentUser = agentUser.id;
    ids.owner = owner.id;
    const contact = await prismaBase.contact.create({ data: { name: "Contato Sintético", organizationId: org.id }, select: { id: true } });
    ids.contact = contact.id;
    const pipeline = await prismaBase.pipeline.create({ data: { name: "Funil", slug: `funil-${suffix}`, organizationId: org.id }, select: { id: true } });
    ids.pipeline = pipeline.id;
    const stage = await prismaBase.stage.create({
      data: { name: "Etapa", slug: `etapa-${suffix}`, number: 1, position: 0, pipelineId: pipeline.id, organizationId: org.id },
      select: { id: true },
    });
    ids.stage = stage.id;
    const deal = await prismaBase.deal.create({
      data: { title: "Negócio", stageId: stage.id, contactId: contact.id, ownerId: owner.id, organizationId: org.id },
      select: { id: true },
    });
    ids.deal = deal.id;
    const dept = await prismaBase.department.create({ data: { name: "Equipe", organizationId: org.id }, select: { id: true } });
    ids.dept = dept.id;
  });

  it("ação create_activity do turno cria a atividade com título, autor e o dono do negócio", async () => {
    const { withSystemContext } = await import("@/lib/webhook-context");
    const { executeV2Actions } = await import("../actions");
    const { normalizeV2Config } = await import("@/lib/ai-v2/config");
    const { prismaBase } = await import("@/lib/prisma-base");

    const config = normalizeV2Config({ name: "Agente", tone: "Objetivo" });
    const out = await withSystemContext(ids.org, () =>
      executeV2Actions(
        [{ type: "create_activity", activityType: "TASK", content: "Retornar ao contato\nPediu ligação à tarde." } as never],
        {
          organizationId: ids.org,
          conversationId: "conv-sintetica",
          contactId: ids.contact,
          dealId: ids.deal,
          agentUserId: ids.agentUser,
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
      organizationId: ids.org,
      type: "TASK",
      title: "Retornar ao contato",
      contactId: ids.contact,
      dealId: ids.deal,
      userId: ids.owner,
      createdById: ids.agentUser,
    });
  });

  async function agendaRow(contactId: string) {
    const { prismaBase } = await import("@/lib/prisma-base");
    const row = await prismaBase.aIV2ScheduledSend.create({
      data: {
        organizationId: ids.org,
        conversationId: "conv-sintetica",
        contactId,
        agentId: "agent-sintetico",
        agentUserId: ids.agentUser,
        kind: "scheduled",
        dealId: ids.deal,
        dueAt: new Date(),
        status: "SENDING",
        idempotencyKey: `e07a-${randomBytes(4).toString("hex")}`,
      },
    });
    return { ...row, kind: "scheduled" as const };
  }

  it("agenda sem modelo cria a tarefa no departamento do destino padrão e fecha a linha sem erro", async () => {
    const { withSystemContext } = await import("@/lib/webhook-context");
    const { handleNoTemplateForTest } = await import("../agenda-worker");
    const { normalizeV2Config } = await import("@/lib/ai-v2/config");
    const { prismaBase } = await import("@/lib/prisma-base");

    const config = normalizeV2Config({ name: "Agente", tone: "Objetivo", handoff: { defaultDestination: { type: "department", id: ids.dept } } });
    const row = await agendaRow(ids.contact);
    const turnLog = vi.fn(async () => undefined);
    const res = await withSystemContext(ids.org, () => handleNoTemplateForTest(row as never, config, "Retomada agendada", "retomar a conversa", turnLog, () => undefined));
    expect(res).toBe("skipped");

    const acts = await prismaBase.activity.findMany({ where: { organizationId: ids.org, departmentId: ids.dept } });
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ type: "TASK", contactId: ids.contact, dealId: ids.deal, createdById: ids.agentUser, userId: null });
    expect(acts[0].title).toContain("Retomada agendada não enviada");
    expect(acts[0].description).toContain("Motivo: retomar a conversa");

    const after = await prismaBase.aIV2ScheduledSend.findUnique({ where: { id: row.id } });
    expect(after).toMatchObject({ status: "SKIPPED", outcome: "no_template", lastError: null });
    expect(turnLog).toHaveBeenCalledWith(undefined, [expect.objectContaining({ ok: true })], {});
  });

  it("agenda sem modelo e a tarefa falha no banco: a linha guarda o erro e o turno marca ok=false", async () => {
    const { withSystemContext } = await import("@/lib/webhook-context");
    const { handleNoTemplateForTest } = await import("../agenda-worker");
    const { normalizeV2Config } = await import("@/lib/ai-v2/config");
    const { prismaBase } = await import("@/lib/prisma-base");

    const config = normalizeV2Config({ name: "Agente", tone: "Objetivo" });
    const row = await agendaRow("contato-inexistente"); // FK de contato falha
    const turnLog = vi.fn(async () => undefined);
    await withSystemContext(ids.org, () => handleNoTemplateForTest(row as never, config, "Retomada agendada", "", turnLog, () => undefined));

    const after = await prismaBase.aIV2ScheduledSend.findUnique({ where: { id: row.id } });
    expect(after?.status).toBe("SKIPPED");
    expect(after?.lastError).toMatch(/^tarefa não criada: /);
    expect(turnLog).toHaveBeenCalledWith(undefined, [expect.objectContaining({ ok: false })], {});
  });

  afterAll(async () => {
    if (!ids.org) return;
    const { prismaBase } = await import("@/lib/prisma-base");
    await prismaBase.activity.deleteMany({ where: { organizationId: ids.org } });
    await prismaBase.aIV2ScheduledSend.deleteMany({ where: { organizationId: ids.org } });
    await prismaBase.deal.deleteMany({ where: { organizationId: ids.org } });
    await prismaBase.stage.deleteMany({ where: { organizationId: ids.org } });
    await prismaBase.pipeline.deleteMany({ where: { organizationId: ids.org } });
    await prismaBase.contact.deleteMany({ where: { organizationId: ids.org } });
    await prismaBase.department.deleteMany({ where: { organizationId: ids.org } });
    await prismaBase.user.deleteMany({ where: { organizationId: ids.org } });
    await prismaBase.organization.delete({ where: { id: ids.org } });
    await prismaBase.$disconnect();
  });
});
