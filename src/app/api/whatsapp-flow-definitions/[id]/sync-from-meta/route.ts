import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { listMetaTemplatesClients } from "@/lib/meta-whatsapp/resolve-templates-client";
import {
  getFlowDefinitionById,
  syncFlowFieldsFromMeta,
} from "@/services/whatsapp-flow-definitions";

function requireAdminOrManager(session: { user?: { role?: string } }): NextResponse | null {
  const r = session.user?.role;
  if (r !== "ADMIN" && r !== "MANAGER") {
    return NextResponse.json({ message: "Apenas administrador ou gestor." }, { status: 403 });
  }
  return null;
}

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(_request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = requireAdminOrManager(session);
    if (denied) return denied;

    const { id } = await context.params;
    if (!id) return NextResponse.json({ message: "ID inválido." }, { status: 400 });

    const resolved = await listMetaTemplatesClients({
      organizationId: session.user.organizationId,
      isSuperAdmin: session.user.isSuperAdmin,
    });
    if (!resolved.ok) return resolved.response;

    try {
      const flow = await getFlowDefinitionById(id);
      if (!flow) return NextResponse.json({ message: "Não encontrado." }, { status: 404 });
      // O flow pode estar na WABA de qualquer número da org: usa a primeira
      // que enxerga o metaFlowId.
      const metaFlowId = flow.metaFlowId?.trim() ?? "";
      let client = resolved.sources[0]!.client;
      if (metaFlowId && resolved.sources.length > 1) {
        for (const s of resolved.sources) {
          try {
            await s.client.getFlowById(metaFlowId, "id,status");
            client = s.client;
            break;
          } catch {
            // não é desta WABA
          }
        }
      }
      await syncFlowFieldsFromMeta(flow.id, client);
      const row = await getFlowDefinitionById(flow.id);
      return NextResponse.json(row);
    } catch (e) {
      return NextResponse.json(
        { message: e instanceof Error ? e.message : "Erro ao sincronizar." },
        { status: 400 },
      );
    }
  });
}
