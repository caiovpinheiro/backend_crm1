import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import {
  CONVERSATION_ACCESS_SELECT,
  requireConversationAccessAndLoad,
} from "@/lib/conversation-access";
import { prisma } from "@/lib/prisma";
import { resolveMetaTemplatesClient } from "@/lib/meta-whatsapp/resolve-templates-client";
import { extractTemplateComponents } from "@/lib/whatsapp-template-components";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/meta/whatsapp/call-permission-templates");

type TemplateRow = {
  name?: string;
  status?: string;
  sub_category?: string;
  category?: string;
  language?: string;
  id?: string;
  components?: unknown[];
};

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** O template traz o componente de pedido de ligação (`CALL_PERMISSION_REQUEST`)? */
function hasCallPermissionComponent(components: unknown): boolean {
  if (!Array.isArray(components)) return false;
  return components.some((c) => {
    const type = c && typeof c === "object" ? str((c as { type?: unknown }).type) : "";
    return type.toUpperCase().includes("CALL_PERMISSION");
  });
}

/**
 * Templates aprovados candidatos a pedido de permissão de ligação: subcategoria
 * da Meta, componente `CALL_PERMISSION_REQUEST` (a Meta nem sempre devolve a
 * subcategoria — o `ligacao1` da Comercial Cruzeiro sumia daqui) ou nome.
 */
function isCallPermissionCandidate(t: TemplateRow): boolean {
  const status = str(t.status).toUpperCase();
  if (status !== "APPROVED") return false;
  const name = str(t.name).toLowerCase();
  const sub = str(t.sub_category).toUpperCase();
  if (sub.includes("CALL_PERMISSION")) return true;
  if (hasCallPermissionComponent(t.components)) return true;
  if (/call_permission|callpermission/i.test(name)) return true;
  return false;
}

/** Teto de páginas da WABA (500 por página) — WABA com muitos templates. */
const MAX_TEMPLATE_PAGES = 20;

function nextCursor(raw: unknown): string | undefined {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const paging = o?.paging as Record<string, unknown> | undefined;
  if (!paging?.next) return undefined;
  const after = (paging.cursors as Record<string, unknown> | undefined)?.after;
  return typeof after === "string" && after ? after : undefined;
}

/**
 * GET: lista nomes de templates APPROVED usáveis para opt-in de chamada (seleção no inbox).
 *
 * `?conversationId=` usa a WABA do canal da conversa (o envio sai por ele);
 * `?channelId=` escolhe o canal direto. Sem nenhum dos dois, cai no último
 * canal Cloud API conectado da organização — errado quando a org tem mais de
 * uma WABA (ex.: DNA Work Candidaturas × Empresas).
 */
export async function GET(request: Request) {
  return withOrgContext(async (session) => {
    try {
      const url = new URL(request.url);
      const conversationId = url.searchParams.get("conversationId")?.trim() ?? "";
      let channelId = url.searchParams.get("channelId")?.trim() || null;

      if (conversationId) {
        const access = await requireConversationAccessAndLoad(session, conversationId, (where) =>
          prisma.conversation.findFirst({ where, select: CONVERSATION_ACCESS_SELECT }),
        );
        if (access.response) return access.response;
        channelId = access.conversation.channelId ?? channelId;
      }

      const resolved = await resolveMetaTemplatesClient({
        organizationId: session.user.organizationId,
        isSuperAdmin: session.user.isSuperAdmin,
        channelId,
      });
      if (!resolved.ok) return resolved.response;

      // Todas as páginas: antes só lia os 200 primeiros e o template de
      // ligação de uma WABA grande ficava de fora (o "/" lia tudo e achava).
      const rows: TemplateRow[] = [];
      let after: string | undefined;
      for (let page = 0; page < MAX_TEMPLATE_PAGES; page++) {
        const raw = (await resolved.client.listMessageTemplates({ limit: 500, after })) as {
          data?: TemplateRow[];
        };
        if (Array.isArray(raw?.data)) rows.push(...raw.data);
        after = nextCursor(raw);
        if (!after) break;
      }
      const items = rows
        .filter((r) => isCallPermissionCandidate(r))
        .map((r) => {
          const parts = extractTemplateComponents(r.components);
          return {
            id: str(r.id) || null,
            name: str(r.name),
            language: str(r.language) || "pt_BR",
            sub_category: str(r.sub_category) || null,
            bodyText: parts.bodyText,
            headerText: parts.headerText,
            footerText: parts.footerText,
            buttons: parts.buttons,
          };
        })
        .filter((x) => x.name);

      items.sort((a, b) => a.name.localeCompare(b.name));

      return NextResponse.json({ items });
    } catch (e: unknown) {
      log.error({ err: e }, "[call-permission-templates] GET falhou");
      const msg = e instanceof Error ? e.message : "Erro ao listar templates.";
      return NextResponse.json({ message: msg }, { status: 502 });
    }
  });
}
