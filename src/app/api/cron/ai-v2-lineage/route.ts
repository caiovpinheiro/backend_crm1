/**
 * GET /api/cron/ai-v2-lineage   relatório de linhagem das últimas 24 h (E1.1)
 *
 * Só lê. Para cada organização com agente do motor v2, conta os turnos que
 * não casam com uma versão publicada ou estão sem rótulo de produção/teste
 * e grava um aviso no log por achado. Agendamento: diário, a decidir no deploy.
 * Autenticação: `Authorization: Bearer ${CRON_SECRET}` (ver `requireCronSecret`).
 */

import { NextResponse } from "next/server";

import { requireCronSecret } from "@/lib/auth/cron-secret";
import { runDailyLineageCheck } from "@/services/ai-v2/lineage-report";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/cron/ai-v2-lineage");

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

export async function GET(request: Request) {
  const denied = requireCronSecret(request);
  if (denied) return denied;
  try {
    const result = await runDailyLineageCheck();
    return NextResponse.json({
      ok: true,
      organizations: result.organizations,
      findings: result.findings,
      byOrganization: result.byOrganization.map((o) => ({ organizationId: o.organizationId, findings: o.findings.length, totals: o.totals })),
    });
  } catch (e) {
    log.error({ err: e }, "[cron/ai-v2-lineage] falhou");
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : "Erro no relatório de linhagem." }, { status: 500 });
  }
}
