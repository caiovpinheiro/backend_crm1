import { NextResponse } from "next/server";

import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { reguaErrorResponse } from "@/lib/inscricao-regua-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import {
  PROPAGATION_ACTIVATE_MS,
  PROPAGATION_DEACTIVATE_MS,
  setReguaAutomationActive,
} from "@/services/inscricao-regua";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * POST /api/integrations/inscricao/regua/automacoes/:id/estado  `{ ativa }`
 *
 * Deixa a automação no estado pedido (define, não inverte: repetir não
 * muda nada). Ativar valida gatilho e canal; desativar nunca é bloqueado.
 * Mesmas permissões do toggle da tela: `automation:edit` e `automation:publish`.
 */
export async function POST(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "automation:edit", async (user) => {
    const denied = await requirePermissionForUser(user, "automation:publish");
    if (denied) return denied;
    const { id } = await context.params;
    if (!id || id.length > 64) {
      return NextResponse.json({ message: "ID inválido." }, { status: 400 });
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const ativa = (body as { ativa?: unknown } | null)?.ativa;
    if (typeof ativa !== "boolean") {
      return NextResponse.json({ message: "ativa deve ser true ou false." }, { status: 400 });
    }

    try {
      const result = await setReguaAutomationActive(user.organizationId, id, ativa);
      return NextResponse.json({
        ok: true,
        ...result,
        propagacaoMaxMs: ativa ? PROPAGATION_ACTIVATE_MS : PROPAGATION_DEACTIVATE_MS,
      });
    } catch (err) {
      return reguaErrorResponse(err);
    }
  });
}
