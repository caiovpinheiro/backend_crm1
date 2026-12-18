import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { requirePermission } from "@/lib/authz";
import { getLogger } from "@/lib/logger";
import { listAutomationVersions } from "@/services/automation-versions";

const log = getLogger("api/automations/[id]/versions");

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = "force-dynamic";

function parseIntParam(v: string | null, fallback: number) {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
}

/** GET /api/automations/:id/versions?page=1&perPage=20 — mais recente primeiro, sem o conteúdo. */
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
          ? await listAutomationVersions(organizationId, id, {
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
      return NextResponse.json({ message: "Erro ao buscar as versões da automação." }, { status: 500 });
    }
  });
}
