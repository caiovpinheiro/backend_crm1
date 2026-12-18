import { NextResponse } from "next/server";

import { reguaErrorResponse } from "@/lib/inscricao-regua-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { createAutomation } from "@/services/automations";
import { assertReguaChannelsExist, findReguaAutomation, REGUA_AUDIT_SOURCE } from "@/services/inscricao-regua";
import { buildReguaUnica, parseReguaUnicaBody, summarizeUnica } from "@/services/inscricao-regua-unica";

/**
 * POST /api/integrations/inscricao/regua/unica
 *
 * Cria a régua ÚNICA: uma automação `tag_added`, um passo de modelo por rota e
 * um `finish` compartilhado. Formato `condicao` (`formato: "condicao"` +
 * `gatilho: { tagName }`): tag gatilho → passo Condição (um ramo por rota, na
 * ordem do corpo) → modelo. Sem `formato`: um caminho por tag (`tagRoutes`).
 * Nasce SEMPRE desligada (`active: false`); ligar é pelo
 * `/automacoes/:id/estado` ou ligando uma rota. Permissão `automation:create`.
 */
export async function POST(request: Request) {
  return withIntegrationsApi(request, "automation:create", async (user) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const parsed = parseReguaUnicaBody(body);
    if (!parsed.ok) return NextResponse.json({ message: parsed.message }, { status: 400 });
    const input = parsed.value;

    try {
      await assertReguaChannelsExist(user.organizationId, input.canal);
      // Os ids dos passos são gerados aqui e já valem em `nextStepId` / `tagRoutes`.
      const { steps, triggerConfig } = buildReguaUnica(input);
      const created = await createAutomation({
        name: input.nome,
        description: input.descricao,
        triggerType: "tag_added",
        triggerConfig,
        active: false,
        steps,
      }, { source: REGUA_AUDIT_SOURCE });
      const row = await findReguaAutomation(user.organizationId, created.id);
      if (!row) throw new Error("automação criada não encontrada na releitura");
      return NextResponse.json({ automacao: await summarizeUnica(user.organizationId, row) }, { status: 201 });
    } catch (err) {
      return reguaErrorResponse(err);
    }
  });
}
