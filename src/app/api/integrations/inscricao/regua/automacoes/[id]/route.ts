import { NextResponse } from "next/server";

import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { reguaErrorResponse } from "@/lib/inscricao-regua-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { updateAutomation } from "@/services/automations";
import {
  assertFirstMessageChannel,
  assertReguaChannelsExist,
  buildReguaSteps,
  buildReguaTriggerConfig,
  findReguaAutomation,
  isReguaShape,
  parseReguaAutomationBody,
  REGUA_AUDIT_SOURCE,
  REGUA_TRIGGER_TYPE,
  ReguaError,
  summarizeAutomation,
} from "@/services/inscricao-regua";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * PUT /api/integrations/inscricao/regua/automacoes/:id
 *
 * Regrava a automação da régua com o mesmo corpo do POST. `ativa` ausente
 * mantém o estado atual. Automação que não tem o formato da régua só é
 * regravada com `substituirPassos: true` (evita apagar um fluxo maior).
 * Se ela fica ativa, passa pela checagem de canal. Permissão `automation:edit`;
 * se `ativa` muda o estado atual, também `automation:publish`.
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
    const parsed = parseReguaAutomationBody(body);
    if (!parsed.ok) return NextResponse.json({ message: parsed.message }, { status: 400 });
    const input = parsed.value;

    try {
      const existing = await findReguaAutomation(user.organizationId, id);
      if (!existing) throw new ReguaError("NOT_FOUND", 404);
      if (!isReguaShape(existing) && !input.substituirPassos) {
        throw new ReguaError("FORMATO_NAO_REGUA", 409, {
          triggerType: existing.triggerType,
          passos: existing.steps.map((s) => s.type),
        });
      }

      const steps = buildReguaSteps(input, existing.steps);
      const triggerConfig = buildReguaTriggerConfig(input.tagName, existing);
      const ativa = input.ativa ?? existing.active;
      if (ativa !== existing.active) {
        const denied = await requirePermissionForUser(user, "automation:publish");
        if (denied) return denied;
      }

      await assertReguaChannelsExist(user.organizationId, input.canal);
      if (ativa) {
        await assertFirstMessageChannel(user.organizationId, {
          triggerType: REGUA_TRIGGER_TYPE,
          triggerConfig,
          steps,
        });
      }

      await updateAutomation(existing.id, {
        name: input.nome,
        ...(input.descricao !== undefined ? { description: input.descricao } : {}),
        triggerType: REGUA_TRIGGER_TYPE,
        triggerConfig,
        ...(input.ativa !== undefined ? { active: input.ativa } : {}),
        steps,
      }, { source: REGUA_AUDIT_SOURCE });
      const row = await findReguaAutomation(user.organizationId, existing.id);
      if (!row) throw new ReguaError("NOT_FOUND", 404);
      return NextResponse.json({ automacao: await summarizeAutomation(user.organizationId, row) });
    } catch (err) {
      return reguaErrorResponse(err);
    }
  });
}
