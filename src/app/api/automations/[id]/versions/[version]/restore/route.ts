import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { requirePermission } from "@/lib/authz";
import { draftErrorResponse } from "@/lib/automation-draft-http";
import { restoreAutomationVersion } from "@/services/automation-drafts";

type RouteContext = { params: Promise<{ id: string; version: string }> };

/** POST /api/automations/:id/versions/:numero/restore — o conteúdo volta ao ar como versão nova. */
export async function POST(_request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:publish");
    if (denied) return denied;
    try {
      const { id, version } = await context.params;
      const organizationId = session.user.organizationId;
      // Até 9 dígitos: cabe no INTEGER do banco.
      const result =
        id && organizationId && /^[1-9]\d{0,8}$/.test(version)
          ? await restoreAutomationVersion(organizationId, id, Number(version))
          : null;
      return result
        ? NextResponse.json(result)
        : NextResponse.json({ message: "Versão não encontrada." }, { status: 404 });
    } catch (e) {
      return draftErrorResponse(e, "Erro ao voltar a versão da automação.");
    }
  });
}
