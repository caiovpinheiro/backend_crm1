import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { listMetaTemplatesClients } from "@/lib/meta-whatsapp/resolve-templates-client";
import {
  FlowLinkError,
  getFlowDefinitionById,
  importFlowFromMeta,
  linkFlowDefinitionToMeta,
  resolveMetaFlowIdFromInput,
} from "@/services/whatsapp-flow-definitions";

function requireAdminOrManager(session: { user?: { role?: string } }): NextResponse | null {
  const r = session.user?.role;
  if (r !== "ADMIN" && r !== "MANAGER") {
    return NextResponse.json({ message: "Apenas administrador ou gestor." }, { status: 403 });
  }
  return null;
}

export async function POST(request: Request) {
  return withOrgContext(async (session) => {
    const denied = requireAdminOrManager(session);
    if (denied) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }

    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    // `metaFlowId` aceita ID do flow OU ID de um template com botão de Flow.
    const inputId = typeof b.metaFlowId === "string" ? b.metaFlowId.replace(/\s+/g, "") : "";
    const channelId = typeof b.channelId === "string" ? b.channelId.trim() : "";
    // Opcional: liga o flow da Meta a esta definição em rascunho (sem
    // `metaFlowId`) em vez de criar uma nova.
    const definitionId = typeof b.definitionId === "string" ? b.definitionId.trim() : "";
    if (!inputId) {
      return NextResponse.json({ message: "metaFlowId é obrigatório." }, { status: 400 });
    }
    if (!/^\d+$/.test(inputId)) {
      return NextResponse.json(
        { message: "Informe o ID numérico do flow ou do template (Meta)." },
        { status: 400 },
      );
    }

    const resolved = await listMetaTemplatesClients({
      organizationId: session.user.organizationId,
      isSuperAdmin: session.user.isSuperAdmin,
    });
    if (!resolved.ok) return resolved.response;

    // Canal indicado primeiro; depois as demais WABAs da org.
    const sources = [...resolved.sources].sort(
      (a, b2) => Number(b2.channelId === channelId) - Number(a.channelId === channelId),
    );

    try {
      let match: { flowId: string; client: (typeof sources)[number]["client"] } | null = null;
      const triedWaba = new Set<string>();
      for (const s of sources) {
        const waba = s.client.wabaId;
        if (waba && triedWaba.has(waba)) continue;
        if (waba) triedWaba.add(waba);
        const r = await resolveMetaFlowIdFromInput(s.client, inputId);
        if (r) {
          match = { flowId: r.flowId, client: s.client };
          break;
        }
      }
      if (!match) {
        return NextResponse.json(
          {
            message: `ID ${inputId} não encontrado como flow nem como template nas contas WhatsApp Business conectadas.`,
          },
          { status: 404 },
        );
      }

      if (definitionId) {
        const linked = await linkFlowDefinitionToMeta(
          session.user.organizationId!,
          definitionId,
          match.flowId,
          match.client,
        );
        const row = await getFlowDefinitionById(linked.id);
        return NextResponse.json({ id: linked.id, created: false, linked: linked.linked, flow: row });
      }

      const result = await importFlowFromMeta(
        session.user.organizationId!,
        match.flowId,
        match.client,
      );
      const row = await getFlowDefinitionById(result.id);
      return NextResponse.json({
        id: result.id,
        created: result.created,
        flow: row,
      });
    } catch (e) {
      if (e instanceof FlowLinkError) {
        return NextResponse.json({ message: e.message }, { status: e.status });
      }
      return NextResponse.json(
        { message: e instanceof Error ? e.message : "Erro ao importar flow." },
        { status: 400 },
      );
    }
  });
}
