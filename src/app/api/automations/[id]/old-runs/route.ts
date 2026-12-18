import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { requirePermission } from "@/lib/authz";
import { getLogger } from "@/lib/logger";
import { endOldAutomationRuns } from "@/services/automation-context";
import { recordOldRunsEnded } from "@/services/automation-history";
import { countOldRuns } from "@/services/automation-pinned-run";
import { findAutomationId } from "@/services/automation-versions";

const log = getLogger("api/automations/[id]/old-runs");

type RouteContext = { params: Promise<{ id: string }> };

export const dynamic = "force-dynamic";

const notFound = () => NextResponse.json({ message: "Automação não encontrada." }, { status: 404 });

/** GET /api/automations/:id/old-runs — quantas execuções ainda estão numa versão antiga. */
export async function GET(_request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:view");
    if (denied) return denied;
    try {
      const { id } = await context.params;
      const organizationId = session.user.organizationId;
      const automation = id && organizationId ? await findAutomationId(organizationId, id) : null;
      if (!automation) return notFound();
      return NextResponse.json(
        { count: await countOldRuns(automation.id) },
        { headers: { "Cache-Control": "no-store, max-age=0" } },
      );
    } catch (e) {
      log.error({ err: e }, "GET falhou");
      return NextResponse.json({ message: "Erro ao contar as execuções na versão antiga." }, { status: 500 });
    }
  });
}

/** DELETE /api/automations/:id/old-runs — encerra essas execuções. */
export async function DELETE(_request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    const denied = await requirePermission(session.user, "automation:edit");
    if (denied) return denied;
    try {
      const { id } = await context.params;
      const organizationId = session.user.organizationId;
      const automation = id && organizationId ? await findAutomationId(organizationId, id) : null;
      if (!automation || !organizationId) return notFound();
      const ended = await endOldAutomationRuns(automation.id);
      if (ended > 0) await recordOldRunsEnded({ id: automation.id, organizationId }, ended);
      return NextResponse.json({ ended });
    } catch (e) {
      log.error({ err: e }, "DELETE falhou");
      return NextResponse.json({ message: "Erro ao encerrar as execuções na versão antiga." }, { status: 500 });
    }
  });
}
