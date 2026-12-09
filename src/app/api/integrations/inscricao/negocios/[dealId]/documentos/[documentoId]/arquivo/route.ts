import { NextResponse } from "next/server";

import { anexoErrorResponse } from "@/lib/inscricao-anexos-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { readDocumento } from "@/services/inscricao-documentos";

type RouteContext = { params: Promise<{ dealId: string; documentoId: string }> };

/**
 * GET /api/integrations/inscricao/negocios/:dealId/documentos/:documentoId/arquivo
 *
 * Bytes de um documento listado em `/documentos`. 404 se não for de um campo
 * de documento do negócio/contato na org do token; 413 acima de 15 MB. Lê do
 * storage da org: nenhuma URL externa é seguida. Cada download grava um AuditLog.
 */
export async function GET(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "deal:view", async (user) => {
    const denied = await requirePermissionForUser(user, "contact:view");
    if (denied) return denied;

    const { dealId, documentoId } = await context.params;
    try {
      const file = await readDocumento(user.organizationId, dealId, documentoId);
      return new NextResponse(new Uint8Array(file.buffer), {
        status: 200,
        headers: {
          "Content-Type": file.mimeType,
          "Content-Length": String(file.buffer.length),
          "Content-Disposition": "attachment",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (err) {
      return anexoErrorResponse(err);
    }
  });
}
