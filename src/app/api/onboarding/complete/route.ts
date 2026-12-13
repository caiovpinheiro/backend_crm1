import { NextResponse } from "next/server";

import { requireAdmin } from "@/lib/auth-helpers";
import { completeOnboarding } from "@/services/onboarding";

export async function POST() {
  // Configuração da organização: só ADMIN (mesmo gate de /api/invites e
  // /api/users). Antes bastava estar logado — um MEMBER renomeava a org,
  // criava canal e convidava MANAGER (Etapa 1, bloqueador B2).
  const r = await requireAdmin();
  if (!r.ok) return r.response;
  const orgId = r.session.user.organizationId;
  if (!orgId) {
    return NextResponse.json({ message: "Sem organização." }, { status: 400 });
  }
  await completeOnboarding(orgId);
  return NextResponse.json({ ok: true });
}
