import { NextResponse } from "next/server";

import { requireSuperAdmin } from "@/lib/auth-helpers";
import { runUnverifiedSignupCleanup } from "@/services/platform/unverified-signup-cleanup";

export const runtime = "nodejs";

/**
 * Cadastros públicos nunca confirmados (Etapa 2.1), só super-admin.
 * `GET`: prévia (nada é apagado).
 * `POST { "apply": true }`: apaga as candidatas, reconferindo cada uma com
 * trava na linha; cada exclusão vai para `audit_logs`. Sem `apply: true`
 * explícito o POST também é só prévia.
 */
export async function GET() {
  const r = await requireSuperAdmin();
  if (!r.ok) return r.response;
  const res = await runUnverifiedSignupCleanup({ apply: false });
  return NextResponse.json(res, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const r = await requireSuperAdmin();
  if (!r.ok) return r.response;
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  const res = await runUnverifiedSignupCleanup({
    apply: body.apply === true,
    actorId: r.session.user.id,
  });
  return NextResponse.json(res, { headers: { "Cache-Control": "no-store" } });
}
