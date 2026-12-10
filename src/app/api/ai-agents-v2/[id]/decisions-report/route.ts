import { NextResponse } from "next/server";

import { requireAuth, requirePermission, runInSessionContext } from "@/lib/auth-helpers";
import { getDecisionReport } from "@/services/ai-v2/decision-report";
import { parseReportDay } from "@/services/ai-v2/lineage-report";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/ai-agents-v2/[id]/decisions-report");

/**
 * Registro de decisão do agente por versão publicada (E1.4).
 * `?from=AAAA-MM-DD&to=AAAA-MM-DD`; padrão: últimos 7 dias. A organização
 * vem da sessão; agente de outra organização devolve 404.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;
  return runInSessionContext(r.session, async () => {
    try {
      const url = new URL(request.url);
      const to = parseReportDay(url.searchParams.get("to"), true) ?? new Date(Date.now() + 60_000);
      const from = parseReportDay(url.searchParams.get("from"), false) ?? new Date(to.getTime() - 7 * 86_400_000);
      const data = await getDecisionReport({ organizationId: r.session.user.organizationId!, agentId: id, from, to });
      if (!data) return NextResponse.json({ message: "Agente não encontrado." }, { status: 404 });
      return NextResponse.json(data);
    } catch (err) {
      log.error({ err }, "[GET /api/ai-agents-v2/[id]/decisions-report]");
      return NextResponse.json({ message: err instanceof Error ? err.message : "Erro ao carregar o relatório." }, { status: 500 });
    }
  });
}
