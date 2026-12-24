import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";
import { requireAuth, requirePermission, runInSessionContext } from "@/lib/auth-helpers";
import { ensureWhatsappFlowHiddenAtColumn } from "@/lib/meta-whatsapp/ensure-hidden-at";
import { listOrgModels } from "@/services/ai-v2/model-catalog";
import { flowDraftSendAllowed, flowSendableStatusWhere } from "@/services/whatsapp-flow-definitions";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/ai-agents-v2/catalogs");

export async function GET() {
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;

  const organizationId = r.session.user.organizationId!;
  const p = prisma as any;

  try {
    await ensureWhatsappFlowHiddenAtColumn();
    const allowDraftFlows = await flowDraftSendAllowed(organizationId);
    const [
      departments,
      distributionRules,
      users,
      aiAgents,
      messageTemplates,
      publishedFlowRows,
      knowledgeDocs,
      channels,
      pipelines,
      customFields,
      products,
      whatsappTemplates,
      contacts,
      tags,
      tabulationRows,
      roleRows,
      memberRows,
      roleAssignmentRows,
      lossReasonRows,
      orgModels,
    ] = await Promise.all([
      p.department.findMany({ where: { organizationId }, select: { id: true, name: true } }),
      p.distributionRule.findMany({ where: { organizationId }, select: { id: true, name: true } }),
      p.user.findMany({
        where: { organizationId, isErased: false, type: "HUMAN" },
        select: { id: true, name: true, type: true },
        orderBy: { name: "asc" },
      }),
      p.aIAgentConfig.findMany({
        where: { organizationId, engine: "simple" },
        include: { user: { select: { name: true } } },
        orderBy: { user: { name: "asc" } },
      }),
      p.messageTemplate.findMany({
        where: { organizationId },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
      // Mesma consulta das mensagens prontas, no contexto da request.
      // Um import() solto perdia a org e o erro virava lista vazia.
      // Rascunho já na Meta entra com `whatsapp.flows.allowDraftSend` ligada.
      p.whatsappFlowDefinition.findMany({
        where: {
          organizationId,
          hiddenAt: null,
          ...flowSendableStatusWhere(allowDraftFlows),
        },
        select: { id: true, name: true, metaFlowId: true },
        orderBy: { name: "asc" },
      }),
      p.aIAgentKnowledgeDoc.findMany({
        where: { organizationId },
        select: { id: true, title: true },
        orderBy: { title: "asc" },
      }),
      p.channel.findMany({
        where: { organizationId },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
      p.pipeline.findMany({
        where: { organizationId },
        include: { stages: { select: { id: true, name: true, isLost: true }, orderBy: { position: "asc" } } },
        orderBy: { name: "asc" },
      }),
      p.customField.findMany({
        where: { organizationId },
        select: { id: true, name: true, entity: true },
        orderBy: { name: "asc" },
      }),
      p.product.findMany({
        where: { organizationId, isActive: true },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
      p.whatsAppTemplateConfig.findMany({
        where: { organizationId },
        select: { id: true, metaTemplateName: true, label: true },
        orderBy: { metaTemplateName: "asc" },
      }),
      p.contact.findMany({
        where: { organizationId },
        select: { id: true, name: true, phone: true, email: true },
        orderBy: { name: "asc" },
        take: 200,
      }),
      // Etiquetas são extras ("O que ele pode fazer"): falha aqui não derruba o catálogo.
      Promise.resolve(
        p.tag?.findMany?.({
          where: { organizationId },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }) ?? [],
      ).catch(() => []),
      // Tabulações ("Começo e fim › Tabulação"): folhas ativas com o caminho
      // completo — as mesmas que o agente vê. Extras, mesma tolerância.
      import("@/services/tabulations")
        .then(({ listActiveTabulationLeaves }) => runInSessionContext(r.session, () => listActiveTabulationLeaves({ organizationId })))
        .catch(() => []),
      // Papéis e membros de departamento: extras do repasse por leads.
      // Ausência do model no mock/cliente antigo não derruba o catálogo.
      Promise.resolve(
        p.role?.findMany?.({
          where: { organizationId },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }) ?? [],
      ).catch(() => []),
      Promise.resolve(
        p.departmentMember?.findMany?.({
          where: { organizationId },
          select: { departmentId: true, userId: true },
        }) ?? [],
      ).catch(() => []),
      // Cargo de verdade (user_role_assignments). User.role=MEMBER não basta:
      // quase todo mundo fica MEMBER e o papel exibido é a atribuição.
      Promise.resolve(
        p.userRoleAssignment?.findMany?.({
          where: { organizationId },
          select: { userId: true, roleId: true },
        }) ?? [],
      ).catch(() => []),
      Promise.resolve(
        p.lossReason?.findMany?.({
          where: { organizationId, isActive: true },
          select: { id: true, label: true },
          orderBy: { position: "asc" },
        }) ?? [],
      ).catch(() => []),
      // Lista fixa + descobertos em "Atualizar modelos" (sem banco: só os fixos).
      listOrgModels(organizationId),
    ]);

    const tabulations = (tabulationRows as Array<{ id: string; path: string; departmentName: string }>).map((t) => ({
      id: t.id,
      name: `${t.departmentName} › ${t.path}`,
    }));

    const aiAgentCatalog = aiAgents.map((a: any) => ({ id: a.id, name: a.user?.name ?? "" }));
    const whatsappTemplateCatalog = whatsappTemplates.map((t: any) => ({
      id: t.id,
      name: t.metaTemplateName || t.label || "Template",
    }));

    return NextResponse.json({
      departments,
      distributionRules,
      users,
      aiAgents: aiAgentCatalog,
      messageTemplates,
      knowledgeDocs: knowledgeDocs.map((d: { id: string; title: string | null }) => ({
        id: d.id,
        name: d.title?.trim() || "Material sem nome",
      })),
      channels,
      pipelines,
      tags,
      tabulations,
      contactCustomFields: customFields.filter(
        (f: any) => typeof f.entity === "string" && f.entity.toLowerCase() === "contact",
      ),
      dealCustomFields: customFields.filter(
        (f: any) => typeof f.entity === "string" && f.entity.toLowerCase() === "deal",
      ),
      products,
      whatsappTemplates: whatsappTemplateCatalog,
      messageFlows: (publishedFlowRows as Array<{ id: string; name: string; metaFlowId: string | null }>)
        .filter((f) => Boolean(f.metaFlowId?.trim()))
        .map((f) => ({ id: f.id, name: f.name })),
      models: orgModels,
      contacts: contacts.map((c: any) => ({
        id: c.id,
        name: c.name || c.phone || c.email || c.id,
        phone: c.phone,
        email: c.email,
      })),
      roles: roleRows ?? [],
      departmentMembers: memberRows ?? [],
      roleAssignments: roleAssignmentRows ?? [],
      lossReasons: (lossReasonRows ?? []).map((r: { id: string; label: string }) => ({
        id: r.id,
        name: r.label,
      })),
    });
  } catch (err) {
    log.error({ err }, "[GET /api/ai-agents-v2/catalogs] falhou");
    return NextResponse.json(
      { message: err instanceof Error ? err.message : "Erro ao carregar catálogos." },
      { status: 500 },
    );
  }
}
