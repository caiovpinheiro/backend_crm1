import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { requirePermission } from "@/lib/authz";
import { getLogger } from "@/lib/logger";
import { listAutomationHistory } from "@/services/automation-history";

const log = getLogger("api/automations/[id]/history");

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = "force-dynamic";

function parseIntParam(v: string | null, fallback: number) {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * GET /api/automations/:id/history?page=1&perPage=20
 *
 * Quem mudou a automação, quando e o que mudou (mais recente primeiro).
 * `:id` é o CUID ou o número. Execuções ficam em `/logs`; a conferência da
 * configuração, em `/audit`.
 */
export async function GET(request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:view");
    if (denied) return denied;
    try {
      const { id } = await context.params;
      const organizationId = session.user.organizationId;
      const { searchParams } = new URL(request.url);
      const result =
        id && organizationId
          ? await listAutomationHistory(organizationId, id, {
              page: parseIntParam(searchParams.get("page"), 1),
              perPage: parseIntParam(searchParams.get("perPage"), 20),
            })
          : null;
      if (!result) {
        return NextResponse.json({ message: "Automação não encontrada." }, { status: 404 });
      }
      return NextResponse.json(result, { headers: { "Cache-Control": "no-store, max-age=0" } });
    } catch (e) {
      log.error({ err: e }, "GET falhou");
      return NextResponse.json(
        { message: "Erro ao buscar o histórico da automação." },
        { status: 500 },
      );
    }
  });
}
