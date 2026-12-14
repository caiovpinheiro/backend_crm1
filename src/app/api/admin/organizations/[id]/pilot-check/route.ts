import { NextResponse } from "next/server";

import { logAudit } from "@/lib/audit/log";
import { requireSuperAdmin } from "@/lib/auth-helpers";
import { verifyPilotOrganization } from "@/services/platform/pilot-org";

export const runtime = "nodejs";

/**
 * Piloto externo — verificação SÓ LEITURA de credenciais e acessos da
 * empresa (super-admin). Roda no processo da API para ler as variáveis
 * reais do ambiente.
 *
 * `GET ?phase=setup|delivery&teamDomains=a.com,b.com&teamEmails=x@y.com`
 * Resposta: `{ status: ok|warn|fail, checks[], users[] }`. `delivery` trata
 * qualquer acesso remanescente da equipe como falha.
 */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const r = await requireSuperAdmin();
  if (!r.ok) return r.response;
  const { id } = await ctx.params;
  const url = new URL(request.url);
  const phase = url.searchParams.get("phase") === "delivery" ? "delivery" : "setup";
  const split = (v: string | null) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

  const report = await verifyPilotOrganization(id, {
    phase,
    teamDomains: split(url.searchParams.get("teamDomains")),
    teamEmails: split(url.searchParams.get("teamEmails")),
  });
  if (!report) return NextResponse.json({ message: "Empresa não encontrada." }, { status: 404 });

  await logAudit({
    entity: "organization",
    action: "pilot_check",
    entityId: id,
    organizationId: id,
    actorId: r.session.user.id,
    metadata: { phase, status: report.status },
  });
  return NextResponse.json(report, { headers: { "Cache-Control": "no-store" } });
}
