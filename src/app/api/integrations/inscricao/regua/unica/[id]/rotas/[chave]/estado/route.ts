import { NextResponse } from "next/server";

import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { reguaErrorResponse } from "@/lib/inscricao-regua-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { PROPAGATION_ACTIVATE_MS, PROPAGATION_DEACTIVATE_MS } from "@/services/inscricao-regua";
import { setReguaRotaLigada } from "@/services/inscricao-regua-unica";

type RouteContext = { params: Promise<{ id: string; chave: string }> };

/**
 * POST /api/integrations/inscricao/regua/unica/:id/rotas/:chave/estado  `{ ligada }`
 *
 * Liga/desliga UMA rota da régua única (define, não inverte: repetir devolve
 * `mudou: false`). Ligar numa automação desativada também a ativa (valida
 * gatilho e canal); desligar a última rota ligada desativa a automação.
 * Permissões `automation:edit` e `automation:publish`.
 */
export async function POST(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "automation:edit", async (user) => {
    const denied = await requirePermissionForUser(user, "automation:publish");
    if (denied) return denied;
    const { id, chave } = await context.params;
    if (!id || id.length > 64 || !chave || chave.length > 64) {
      return NextResponse.json({ message: "ID inválido." }, { status: 400 });
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const ligada = (body as { ligada?: unknown } | null)?.ligada;
    if (typeof ligada !== "boolean") {
      return NextResponse.json({ message: "ligada deve ser true ou false." }, { status: 400 });
    }

    try {
      const result = await setReguaRotaLigada(user.organizationId, id, chave, ligada);
      return NextResponse.json({
        ...result,
        propagacaoMaxMs: ligada ? PROPAGATION_ACTIVATE_MS : PROPAGATION_DEACTIVATE_MS,
      });
    } catch (err) {
      return reguaErrorResponse(err);
    }
  });
}
