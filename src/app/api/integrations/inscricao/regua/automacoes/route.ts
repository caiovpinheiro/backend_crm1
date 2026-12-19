import { NextResponse } from "next/server";

import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { reguaErrorResponse } from "@/lib/inscricao-regua-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { createAutomation } from "@/services/automations";
import {
  assertFirstMessageChannel,
  assertReguaChannelsExist,
  buildReguaSteps,
  buildReguaTriggerConfig,
  findReguaAutomation,
  listReguaAutomationOptions,
  MAX_REGUA_IDS,
  parseReguaAutomationBody,
  REGUA_ERROR_MESSAGES,
  REGUA_AUDIT_SOURCE,
  REGUA_TRIGGER_TYPE,
  summarizeAutomation,
  type ReguaAutomationSummary,
} from "@/services/inscricao-regua";

type GetItem =
  | ({ id: string; found: true } & ReguaAutomationSummary)
  | { id: string; found: false; error: { code: string; message: string } };

/**
 * GET /api/integrations/inscricao/regua/automacoes?ids=a,b
 * GET /api/integrations/inscricao/regua/automacoes?lista=1 → { lista: [{ automationId, number, nome, ativa, triggerType, tagName }] }
 *
 * Situação das automações da régua: nome, ativa, gatilho, passos resumidos
 * (modelo, componentes, canal) e o último envio com sucesso do passo de
 * modelo. `ids` aceita CUID ou número da automação na org. Permissão
 * `automation:view`.
 */
export async function GET(request: Request) {
  return withIntegrationsApi(request, "automation:view", async (user) => {
    const params = new URL(request.url).searchParams;
    // ?lista=1 → todas as automações da org (id, nome, ativa, gatilho), para seletores por nome
    if (params.get("lista") === "1") {
      return NextResponse.json({ lista: await listReguaAutomationOptions(user.organizationId) });
    }
    const raw = params.get("ids") ?? "";
    const ids = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
    if (ids.length === 0) {
      return NextResponse.json({ message: "Informe ids (separados por vírgula)." }, { status: 400 });
    }
    if (ids.length > MAX_REGUA_IDS || ids.some((id) => id.length > 64)) {
      return NextResponse.json(
        { message: `No máximo ${MAX_REGUA_IDS} ids por chamada, cada um com até 64 caracteres.` },
        { status: 400 },
      );
    }

    const automacoes: GetItem[] = [];
    for (const id of ids) {
      const row = await findReguaAutomation(user.organizationId, id);
      if (!row) {
        automacoes.push({
          id,
          found: false,
          error: { code: "NOT_FOUND", message: REGUA_ERROR_MESSAGES.NOT_FOUND },
        });
        continue;
      }
      automacoes.push({ id, found: true, ...(await summarizeAutomation(user.organizationId, row)) });
    }
    return NextResponse.json({ automacoes });
  });
}

/**
 * POST /api/integrations/inscricao/regua/automacoes
 *
 * Cria a automação da régua: `tag_added` (tagName) → `send_whatsapp_template`
 * → `finish`. Nasce desligada, a não ser que `ativa: true` — aí passa pela
 * checagem de canal do toggle e exige também `automation:publish`.
 * Permissão `automation:create`.
 */
export async function POST(request: Request) {
  return withIntegrationsApi(request, "automation:create", async (user) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const parsed = parseReguaAutomationBody(body);
    if (!parsed.ok) return NextResponse.json({ message: parsed.message }, { status: 400 });
    const input = parsed.value;

    const steps = buildReguaSteps(input);
    const triggerConfig = buildReguaTriggerConfig(input.tagName);
    const ativa = input.ativa ?? false;
    if (ativa) {
      const denied = await requirePermissionForUser(user, "automation:publish");
      if (denied) return denied;
    }

    try {
      await assertReguaChannelsExist(user.organizationId, input.canal);
      if (ativa) {
        await assertFirstMessageChannel(user.organizationId, {
          triggerType: REGUA_TRIGGER_TYPE,
          triggerConfig,
          steps,
        });
      }
      const created = await createAutomation({
        name: input.nome,
        description: input.descricao,
        triggerType: REGUA_TRIGGER_TYPE,
        triggerConfig,
        active: ativa,
        steps,
      }, { source: REGUA_AUDIT_SOURCE });
      const row = await findReguaAutomation(user.organizationId, created.id);
      if (!row) throw new Error("automação criada não encontrada na releitura");
      return NextResponse.json(
        { automacao: await summarizeAutomation(user.organizationId, row) },
        { status: 201 },
      );
    } catch (err) {
      return reguaErrorResponse(err);
    }
  });
}
