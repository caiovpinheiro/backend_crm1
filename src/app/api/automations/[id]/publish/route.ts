import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { requirePermission } from "@/lib/authz";
import { draftErrorResponse, readRevision } from "@/lib/automation-draft-http";
import { publishAutomationDraft } from "@/services/automation-drafts";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * POST /api/automations/:id/publish `{ expectedRevision, overwriteLive? }` —
 * põe o rascunho no ar como versão nova. Não liga nem desliga a automação.
 */
export async function POST(request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:publish");
    if (denied) return denied;
    try {
      const { id } = await context.params;
      const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      const expectedRevision = readRevision(body?.expectedRevision);
      if (expectedRevision === null) {
        return NextResponse.json({ message: "expectedRevision é obrigatório." }, { status: 400 });
      }
      const overwriteLive = typeof body?.overwriteLive === "string" ? body.overwriteLive : undefined;
      const organizationId = session.user.organizationId;
      const result =
        id && organizationId
          ? await publishAutomationDraft(organizationId, id, { expectedRevision, overwriteLive })
          : null;
      return result
        ? NextResponse.json(result)
        : NextResponse.json({ message: "Automação não encontrada." }, { status: 404 });
    } catch (e) {
      return draftErrorResponse(e, "Erro ao publicar a automação.");
    }
  });
}
