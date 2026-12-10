import { NextResponse } from "next/server";

import { withIntegrationsApi } from "@/lib/integrations-api";
import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { listProdutosDoNegocio, ProdutoNegocioError } from "@/services/inscricao-produtos";

type RouteContext = { params: Promise<{ dealId: string }> };

/**
 * GET /api/integrations/inscricao/negocios/:dealId/produtos
 *
 * Produtos do negócio com a configuração de curso (nível, modalidade, grau,
 * semestre), na ordem em que foram adicionados. Somente leitura. Permissões
 * `deal:view` + `product:view`. `:dealId` é o CUID ou o número público.
 */
export async function GET(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "deal:view", async (user) => {
    const denied = await requirePermissionForUser(user, "product:view");
    if (denied) return denied;

    const { dealId } = await context.params;
    try {
      return NextResponse.json(await listProdutosDoNegocio(user.organizationId, dealId));
    } catch (err) {
      if (err instanceof ProdutoNegocioError) {
        return NextResponse.json({ message: err.message, code: err.code }, { status: err.httpStatus });
      }
      throw err;
    }
  });
}
