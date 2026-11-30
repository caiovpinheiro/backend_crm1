import { NextResponse } from "next/server";

import { invalidateWhatsappTemplateCatalog } from "@/lib/cache/keys";
import { requireTemplateSubmit } from "@/lib/inscricao-regua-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { cloneMessageTemplatesBetweenClients } from "@/lib/meta-whatsapp/clone-message-templates";
import { resolveMetaTemplatesClient } from "@/lib/meta-whatsapp/resolve-templates-client";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/integrations/inscricao/regua/modelos/clonar");

const MAX_SKIP_NAMES = 500;

/**
 * POST /api/integrations/inscricao/regua/modelos/clonar
 * `{ sourceChannelId, targetChannelId, skipNames? }`
 *
 * Copia os modelos da WABA do canal de origem para a do destino (mesma
 * lógica de `/api/meta/whatsapp/message-templates/clone`). Cada modelo
 * criado no destino entra em revisão na Meta. Exige ADMIN/MANAGER ou
 * `template:submit_meta`.
 */
export async function POST(request: Request) {
  return withIntegrationsApi(request, "template:view", async (user) => {
    const denied = await requireTemplateSubmit(user);
    if (denied) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    const sourceChannelId = typeof b.sourceChannelId === "string" ? b.sourceChannelId.trim() : "";
    const targetChannelId = typeof b.targetChannelId === "string" ? b.targetChannelId.trim() : "";
    if (!sourceChannelId || !targetChannelId) {
      return NextResponse.json({ message: "Informe sourceChannelId e targetChannelId." }, { status: 400 });
    }
    if (sourceChannelId === targetChannelId) {
      return NextResponse.json({ message: "Origem e destino devem ser canais diferentes." }, { status: 400 });
    }
    if (b.skipNames !== undefined && !Array.isArray(b.skipNames)) {
      return NextResponse.json({ message: "skipNames deve ser um array de nomes." }, { status: 400 });
    }
    const skipNames = Array.isArray(b.skipNames)
      ? b.skipNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
      : undefined;
    if (skipNames && skipNames.length > MAX_SKIP_NAMES) {
      return NextResponse.json({ message: `skipNames aceita no máximo ${MAX_SKIP_NAMES} nomes.` }, { status: 400 });
    }

    const org = { organizationId: user.organizationId, isSuperAdmin: user.isSuperAdmin };
    const source = await resolveMetaTemplatesClient({ ...org, channelId: sourceChannelId });
    if (!source.ok) return source.response;
    const target = await resolveMetaTemplatesClient({ ...org, channelId: targetChannelId });
    if (!target.ok) return target.response;

    if (source.client.wabaId && source.client.wabaId === target.client.wabaId) {
      return NextResponse.json(
        {
          message:
            "Os dois canais apontam para a mesma WABA — os modelos já são compartilhados; clone desnecessário.",
        },
        { status: 400 },
      );
    }

    try {
      const report = await cloneMessageTemplatesBetweenClients({
        source: source.client,
        target: target.client,
        skipNames,
      });
      if (report.created.length > 0) {
        await invalidateWhatsappTemplateCatalog(user.organizationId, report.targetWabaId);
      }
      return NextResponse.json({
        sourceChannelId: source.channelId,
        targetChannelId: target.channelId,
        ...report,
      });
    } catch (e) {
      log.error({ err: e }, "clonar falhou");
      return NextResponse.json(
        { message: e instanceof Error ? e.message : "Erro ao clonar modelos na Meta." },
        { status: 502 },
      );
    }
  });
}
