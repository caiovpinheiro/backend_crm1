import { NextResponse } from "next/server";

import { invalidateWhatsappTemplateCatalog } from "@/lib/cache/keys";
import { requireTemplateSubmit } from "@/lib/inscricao-regua-http";
import { withIntegrationsApi } from "@/lib/integrations-api";
import { buildAssistedTemplatePayload } from "@/lib/meta-whatsapp/assisted-template-payload";
import { isMetaGraphError } from "@/lib/meta-whatsapp/client";
import { resolveMetaTemplatesClient } from "@/lib/meta-whatsapp/resolve-templates-client";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/integrations/inscricao/regua/modelos");

/** Páginas de 500 na Graph; a WABA da régua cabe folgada em poucas. */
const PAGE_LIMIT = 500;
const MAX_PAGES = 10;

export type ReguaModelo = {
  id: string | null;
  name: string;
  status: string | null;
  language: string | null;
  category: string | null;
  parameter_format: string | null;
  components: unknown[];
  rejected_reason: string | null;
  quality_score: unknown;
  last_updated_time: string | null;
};

function toModelo(row: Record<string, unknown>): ReguaModelo {
  const s = (k: string) => (typeof row[k] === "string" ? (row[k] as string) : null);
  return {
    id: s("id"),
    name: s("name") ?? "",
    status: s("status"),
    language: s("language"),
    category: s("category"),
    parameter_format: s("parameter_format"),
    components: Array.isArray(row.components) ? row.components : [],
    rejected_reason: s("rejected_reason"),
    quality_score: row.quality_score ?? null,
    last_updated_time: s("last_updated_time"),
  };
}

function metaErrorResponse(e: unknown, fallback: string): NextResponse {
  if (isMetaGraphError(e)) {
    return NextResponse.json(
      { message: e.toPersistedString(), code: e.code, subcode: e.subcode, fbtraceId: e.fbtraceId },
      { status: 502 },
    );
  }
  return NextResponse.json({ message: e instanceof Error ? e.message : fallback }, { status: 502 });
}

/**
 * GET /api/integrations/inscricao/regua/modelos?channelId=
 *
 * Modelos da WABA do canal (todas as páginas): nome, status, idioma,
 * categoria, componentes e motivo da recusa. Sem `channelId`, usa o canal
 * Cloud API conectado mais recente da org. Permissão `template:view`.
 */
export async function GET(request: Request) {
  return withIntegrationsApi(request, "template:view", async (user) => {
    const channelId = new URL(request.url).searchParams.get("channelId");
    const resolved = await resolveMetaTemplatesClient({
      organizationId: user.organizationId,
      isSuperAdmin: user.isSuperAdmin,
      channelId,
    });
    if (!resolved.ok) return resolved.response;

    try {
      const modelos: ReguaModelo[] = [];
      let after: string | undefined;
      let truncado = false;
      for (let page = 0; page < MAX_PAGES; page++) {
        const data = (await resolved.client.listMessageTemplates({ limit: PAGE_LIMIT, after })) as {
          data?: unknown;
          paging?: { next?: unknown; cursors?: { after?: unknown } };
        } | null;
        const rows = Array.isArray(data?.data) ? (data!.data as Record<string, unknown>[]) : [];
        modelos.push(...rows.map(toModelo));
        const next = data?.paging?.next ? data.paging.cursors?.after : undefined;
        if (typeof next !== "string" || !next) break;
        after = next;
        if (page === MAX_PAGES - 1) truncado = true;
      }
      return NextResponse.json({ channelId: resolved.channelId, total: modelos.length, truncado, modelos });
    } catch (e) {
      log.error({ err: e }, "GET falhou");
      return metaErrorResponse(e, "Erro ao listar modelos na Meta.");
    }
  });
}

/**
 * POST /api/integrations/inscricao/regua/modelos
 *
 * Cria o modelo na WABA do canal e manda para a aprovação da Meta. Corpo
 * assistido da tela: `{ name, category, language?, body, bodyExamples?,
 * headerFormat?: "NONE"|"TEXT", headerText?, headerExamples?, footer?,
 * buttons?, parameterFormat?, channelId? }`. Exige ADMIN/MANAGER ou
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
    const built = buildAssistedTemplatePayload(body);
    if (!built.ok) return NextResponse.json({ message: built.message }, { status: 400 });

    const rawChannel = (body as { channelId?: unknown }).channelId;
    const resolved = await resolveMetaTemplatesClient({
      organizationId: user.organizationId,
      isSuperAdmin: user.isSuperAdmin,
      channelId: typeof rawChannel === "string" && rawChannel.trim() ? rawChannel.trim() : null,
    });
    if (!resolved.ok) return resolved.response;

    try {
      const data = await resolved.client.createMessageTemplate(built.payload);
      // Modelo novo entra no catálogo da WABA: derruba o cache do inbox.
      await invalidateWhatsappTemplateCatalog(user.organizationId, resolved.client.wabaId);
      return NextResponse.json(
        { channelId: resolved.channelId, name: built.payload.name, modelo: data },
        { status: 201 },
      );
    } catch (e) {
      log.error({ err: e }, "POST falhou");
      return metaErrorResponse(e, "Erro ao criar modelo na Meta.");
    }
  });
}
