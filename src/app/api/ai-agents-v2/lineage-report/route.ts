import { NextResponse } from "next/server";

import { requireAuth, requirePermission, runInSessionContext } from "@/lib/auth-helpers";
import { getLineageReport, parseReportDay } from "@/services/ai-v2/lineage-report";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/ai-agents-v2/lineage-report");

/**
 * Linhagem dos turnos da organização (E1.1): por dia e por agente, quantos
 * casam com a versão publicada carregada e o rótulo de produção ou teste.
 * `?from=AAAA-MM-DD&to=AAAA-MM-DD&agentId=`; padrão: últimos 7 dias.
 */
export async function GET(request: Request) {
  const r = await requireAuth();
  if (!r.ok) return r.response;
  const denied = await requirePermission(r.session.user, "settings:ai");
  if (denied) return denied;
  return runInSessionContext(r.session, async () => {
    try {
      const url = new URL(request.url);
      const to = parseReportDay(url.searchParams.get("to"), true) ?? new Date(Date.now() + 60_000);
      const from = parseReportDay(url.searchParams.get("from"), false) ?? new Date(to.getTime() - 7 * 86_400_000);
      const agentId = url.searchParams.get("agentId") ?? undefined;
      const data = await getLineageReport({ organizationId: r.session.user.organizationId!, from, to, agentId });
      return NextResponse.json(data);
    } catch (err) {
      log.error({ err }, "[GET /api/ai-agents-v2/lineage-report]");
      return NextResponse.json({ message: err instanceof Error ? err.message : "Erro ao carregar o relatório." }, { status: 500 });
    }
  });
}
