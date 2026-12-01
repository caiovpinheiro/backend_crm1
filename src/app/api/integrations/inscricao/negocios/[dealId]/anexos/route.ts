import { NextResponse } from "next/server";

import { anexoErrorResponse } from "@/lib/inscricao-anexos-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import {
  ANEXO_DIAS_PADRAO,
  ANEXO_LIMITE_PADRAO,
  listAnexos,
  parseIntParam,
} from "@/services/inscricao-anexos";

type RouteContext = { params: Promise<{ dealId: string }> };

/**
 * GET /api/integrations/inscricao/negocios/:dealId/anexos?dias=7&limite=10
 *
 * Fotos e PDFs que o contato do negócio mandou (só mensagens recebidas),
 * mais novos primeiro. Somente leitura. Permissões `deal:view` +
 * `conversation:view`. `:dealId` é o CUID ou o número público.
 */
export async function GET(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "deal:view", async (user) => {
    const denied = await requirePermissionForUser(user, "conversation:view");
    if (denied) return denied;

    const { dealId } = await context.params;
    const qs = new URL(request.url).searchParams;
    const dias = parseIntParam(qs.get("dias"), ANEXO_DIAS_PADRAO, 1, 30);
    const limite = parseIntParam(qs.get("limite"), ANEXO_LIMITE_PADRAO, 1, 20);
    if (dias === null || limite === null) {
      return NextResponse.json(
        { message: "Parâmetros inválidos: dias de 1 a 30, limite de 1 a 20." },
        { status: 400 },
      );
    }
    try {
      return NextResponse.json(await listAnexos(user.organizationId, dealId, { dias, limite }));
    } catch (err) {
      return anexoErrorResponse(err);
    }
  });
}
