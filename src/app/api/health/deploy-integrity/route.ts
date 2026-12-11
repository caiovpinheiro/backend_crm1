import { NextResponse } from "next/server";

import { canSeeHealthDetail } from "@/lib/health-check";
import { getFleetStatus } from "@/lib/deploy-integrity/fleet-status";
import { startRuntimeHeartbeat } from "@/lib/deploy-integrity/heartbeat";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/health/deploy-integrity[?expected=<sha>][&env=prod|dev]
 *
 * Versão esperada × versão executada por serviço (manifesto
 * `deploy/services.json` + sinal de vida no Redis). Só leitura.
 *
 * `env` limita a cobrança aos serviços obrigatórios daquele ambiente (o DEV
 * não tem todos os serviços da produção). Sem `env`, cobra o manifesto inteiro.
 *
 * Acesso: `HEALTH_TOKEN` (`X-Health-Token` ou `Authorization: Bearer`, o mesmo
 * do detalhe de /api/health) ou sessão de super-admin. Sem credencial, 401.
 * Fica sob /api/health porque o middleware já libera esse prefixo para chamada
 * sem cookie (o workflow de publicação usa o token). A resposta traz SHAs,
 * nomes de serviço, filas e horários; nunca valor de variável de ambiente.
 *
 * Código de saída para quem consulta por HTTP:
 *   200 relatório gerado (leia `ok` e `services[].state`)
 *   401 sem credencial
 *   503 não foi possível ler o sinal de vida
 */
const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

export async function GET(request: Request) {
  if (!(await canSeeHealthDetail(request))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  // A própria API também declara o sinal de vida (lazy, idempotente).
  startRuntimeHeartbeat();
  const expected = new URL(request.url).searchParams.get("expected");
  const envParam = new URL(request.url).searchParams.get("env");
  const env = envParam === "prod" || envParam === "dev" ? envParam : null;
  const result = await getFleetStatus({ expectedParam: expected, deployEnv: env });
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 503, headers: NO_STORE });
  }
  return NextResponse.json(
    { ...result.report, generatedAt: new Date().toISOString() },
    { status: 200, headers: NO_STORE },
  );
}
