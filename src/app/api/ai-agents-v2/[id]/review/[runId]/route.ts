import { NextResponse } from "next/server";

import { requireAuth, requirePermission, runInSessionContext } from "@/lib/auth-helpers";
import { currentReviewConfig, getConfigReview, markProtectedSuggestions } from "@/services/ai-v2/config-review";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/ai-agents-v2/[id]/review/[runId]");

/** Uma revisão: resumo e sugestões. */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; runId: string }> }) {
  const { id, runId } = await params;
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;
  return runInSessionContext(r.session, async () => {
    try {
      const orgId = r.session.user.organizationId!;
      const [run, config] = await Promise.all([getConfigReview(orgId, id, runId), currentReviewConfig(orgId, id)]);
      if (!run) return NextResponse.json({ message: "Revisão não encontrada." }, { status: 404 });
      // Campos protegidos que a sugestão tocaria, pela configuração de hoje (E0.7d).
      return NextResponse.json({ run: markProtectedSuggestions(run, config) });
    } catch (err) {
      log.error({ err }, "[GET /api/ai-agents-v2/[id]/review/[runId]]");
      return NextResponse.json({ message: err instanceof Error ? err.message : "Erro ao carregar a revisão." }, { status: 500 });
    }
  });
}
