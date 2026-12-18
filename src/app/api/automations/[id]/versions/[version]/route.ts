import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { requirePermission } from "@/lib/authz";
import { getLogger } from "@/lib/logger";
import { getAutomationVersion } from "@/services/automation-versions";

const log = getLogger("api/automations/[id]/versions/[version]");

type RouteContext = { params: Promise<{ id: string; version: string }> };

export const dynamic = "force-dynamic";

/** GET /api/automations/:id/versions/:numero — a versão com o conteúdo completo. */
export async function GET(_request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:view");
    if (denied) return denied;
    try {
      const { id, version } = await context.params;
      const organizationId = session.user.organizationId;
      // Até 9 dígitos: cabe no INTEGER do banco.
      const result =
        id && organizationId && /^[1-9]\d{0,8}$/.test(version)
          ? await getAutomationVersion(organizationId, id, Number(version))
          : null;
      if (!result) {
        return NextResponse.json({ message: "Versão não encontrada." }, { status: 404 });
      }
      return NextResponse.json(result, { headers: { "Cache-Control": "no-store, max-age=0" } });
    } catch (e) {
      log.error({ err: e }, "GET falhou");
      return NextResponse.json({ message: "Erro ao buscar a versão da automação." }, { status: 500 });
    }
  });
}
