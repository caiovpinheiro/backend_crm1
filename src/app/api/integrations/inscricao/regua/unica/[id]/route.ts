import { NextResponse } from "next/server";

import { reguaErrorResponse } from "@/lib/inscricao-regua-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { updateAutomation } from "@/services/automations";
import { assertReguaChannelsExist, findReguaAutomation, REGUA_AUDIT_SOURCE, REGUA_TRIGGER_TYPE, ReguaError } from "@/services/inscricao-regua";
import {
  assertUnicaChannels,
  buildReguaUnica,
  isUnicaShape,
  parseReguaUnicaBody,
  summarizeUnica,
} from "@/services/inscricao-regua-unica";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * GET /api/integrations/inscricao/regua/unica/:id
 *
 * Situação da régua única: rotas (chave, tag, ligada, modelo, canal) e o
 * último envio com sucesso de cada uma. `:id` aceita CUID ou número. Permissão
 * `automation:view`.
 */
export async function GET(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "automation:view", async (user) => {
    const { id } = await context.params;
    if (!id || id.length > 64) {
      return NextResponse.json({ message: "ID inválido." }, { status: 400 });
    }
    try {
      const row = await findReguaAutomation(user.organizationId, id);
      if (!row) throw new ReguaError("NOT_FOUND", 404);
      return NextResponse.json({ automacao: await summarizeUnica(user.organizationId, row) });
    } catch (err) {
      return reguaErrorResponse(err);
    }
  });
}

/**
 * PUT /api/integrations/inscricao/regua/unica/:id
 *
 * Regrava a lista de rotas (as ausentes do corpo saem com o passo). Rota sem
 * `ligada` mantém o estado atual; rota nova nasce desligada. Nunca muda
 * `active`. Reaproveita os ids dos passos pela `chave` (e o da Condição).
 * Com `formato: "condicao"` numa automação gerenciada em `tagRoutes`, CONVERTE
 * (mantém ids dos modelos e o estado de cada rota; sem `substituirPassos`). Automação sem
 * `reguaUnica` só é regravada com `substituirPassos: true`. Se está ativa,
 * passa pela checagem de canal. Permissão `automation:edit`.
 */
export async function PUT(request: Request, context: RouteContext) {
  return withIntegrationsApi(request, "automation:edit", async (user) => {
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
    const parsed = parseReguaUnicaBody(body);
    if (!parsed.ok) return NextResponse.json({ message: parsed.message }, { status: 400 });
    const input = parsed.value;

    try {
      const existing = await findReguaAutomation(user.organizationId, id);
      if (!existing) throw new ReguaError("NOT_FOUND", 404);
      if (!isUnicaShape(existing) && !input.substituirPassos) {
        throw new ReguaError("FORMATO_NAO_UNICA", 409, {
          triggerType: existing.triggerType,
          passos: existing.steps.map((s) => s.type),
        });
      }

      const { steps, triggerConfig } = buildReguaUnica(input, existing);

      await assertReguaChannelsExist(user.organizationId, input.canal);
      if (existing.active) {
        await assertUnicaChannels(user.organizationId, { triggerType: REGUA_TRIGGER_TYPE, triggerConfig, steps });
      }

      await updateAutomation(existing.id, {
        name: input.nome,
        ...(input.descricao !== undefined ? { description: input.descricao } : {}),
        triggerType: REGUA_TRIGGER_TYPE,
        triggerConfig,
        steps,
      }, { source: REGUA_AUDIT_SOURCE });
      const row = await findReguaAutomation(user.organizationId, existing.id);
      if (!row) throw new ReguaError("NOT_FOUND", 404);
      return NextResponse.json({ automacao: await summarizeUnica(user.organizationId, row) });
    } catch (err) {
      return reguaErrorResponse(err);
    }
  });
}
