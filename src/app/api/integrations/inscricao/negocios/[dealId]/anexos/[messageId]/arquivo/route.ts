import { NextResponse } from "next/server";

import { anexoErrorResponse } from "@/lib/inscricao-anexos-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { readAnexo } from "@/services/inscricao-anexos";

type RouteContext = { params: Promise<{ dealId: string; messageId: string }> };

/**
 * GET /api/integrations/inscricao/negocios/:dealId/anexos/:messageId/arquivo
 *
 * Bytes do anexo recebido. Só se a mensagem é recebida, de uma conversa do
 * contato do negócio, na org do token, com MIME permitido (404 senão); 413
 * acima de 15 MB. Lê do storage da org (`readStoredFile`): nenhuma URL
 * externa é seguida. Cada download grava um AuditLog.
 */
export async function GET(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "deal:view", async (user) => {
    const denied = await requirePermissionForUser(user, "conversation:view");
    if (denied) return denied;

    const { dealId, messageId } = await context.params;
    try {
      const file = await readAnexo(user.organizationId, dealId, messageId);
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
