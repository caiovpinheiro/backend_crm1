import { NextResponse } from "next/server";

import { anexoErrorResponse } from "@/lib/inscricao-anexos-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { listDocumentos } from "@/services/inscricao-documentos";

type RouteContext = { params: Promise<{ dealId: string }> };

/**
 * GET /api/integrations/inscricao/negocios/:dealId/documentos
 *
 * Fotos e PDFs gravados nos campos de documento (DOCUMENT) do negócio e do
 * contato dele, ex.: o boletim do ENEM anexado no formulário do WhatsApp.
 * Somente leitura. Permissões `deal:view` + `contact:view`.
 */
export async function GET(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "deal:view", async (user) => {
    const denied = await requirePermissionForUser(user, "contact:view");
    if (denied) return denied;

    const { dealId } = await context.params;
    try {
      return NextResponse.json(await listDocumentos(user.organizationId, dealId));
    } catch (err) {
      return anexoErrorResponse(err);
    }
  });
}
