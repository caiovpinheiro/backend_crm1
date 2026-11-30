import { NextResponse } from "next/server";

import { authenticateApiRequest, runWithApiUserContext } from "@/lib/api-auth";
import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { deleteOrgSetting, getOrgSetting, setOrgSetting } from "@/lib/org-settings";
import {
  DEFAULT_PRODUCT_LIST_SECTION_TITLE,
  isProductWhatsAppSendMode,
  parseProductWhatsAppSendMode,
  PRODUCT_LIST_SECTION_TITLE_MAX,
  PRODUCT_WHATSAPP_LIST_SECTION_TITLE_KEY,
  PRODUCT_WHATSAPP_SEND_MODE_KEY,
  PRODUCT_WHATSAPP_SEND_MODES,
  resolveProductListSectionTitle,
} from "@/lib/product-whatsapp-send-mode";

async function readSettings() {
  const [modeRaw, titleRaw] = await Promise.all([
    getOrgSetting(PRODUCT_WHATSAPP_SEND_MODE_KEY),
    getOrgSetting(PRODUCT_WHATSAPP_LIST_SECTION_TITLE_KEY),
  ]);
  return {
    sendMode: parseProductWhatsAppSendMode(modeRaw),
    modes: PRODUCT_WHATSAPP_SEND_MODES,
    listSectionTitle: resolveProductListSectionTitle(titleRaw),
    listSectionTitleDefault: DEFAULT_PRODUCT_LIST_SECTION_TITLE,
    listSectionTitleMax: PRODUCT_LIST_SECTION_TITLE_MAX,
  };
}

export async function GET(request: Request) {
  const authResult = await authenticateApiRequest(request);
  if (!authResult.ok) return authResult.response;

  return runWithApiUserContext(authResult.user, async () => {
    return NextResponse.json(await readSettings());
  });
}

/**
 * Atualização parcial: grava só as chaves presentes no corpo.
 *   - `sendMode`: modo de envio (obrigatório ser um dos `modes` se vier).
 *   - `listSectionTitle`: título da seção na lista de catálogo. Vazio ou
 *     `null` volta ao padrão ("Produtos").
 */
export async function PUT(request: Request) {
  const authResult = await authenticateApiRequest(request);
  if (!authResult.ok) return authResult.response;

  return runWithApiUserContext(authResult.user, async () => {
    const denied = await requirePermissionForUser(authResult.user, "product:edit");
    if (denied) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const hasMode = "sendMode" in rec;
    const hasTitle = "listSectionTitle" in rec;
    if (!hasMode && !hasTitle) {
      return NextResponse.json(
        { message: "Informe sendMode e/ou listSectionTitle." },
        { status: 400 },
      );
    }

    if (hasMode && !isProductWhatsAppSendMode(rec.sendMode)) {
      return NextResponse.json(
        {
          message: `sendMode inválido. Use: ${PRODUCT_WHATSAPP_SEND_MODES.join(", ")}.`,
        },
        { status: 400 },
      );
    }
    if (hasTitle && rec.listSectionTitle != null && typeof rec.listSectionTitle !== "string") {
      return NextResponse.json(
        { message: "listSectionTitle deve ser texto." },
        { status: 400 },
      );
    }

    if (hasMode) {
      await setOrgSetting(PRODUCT_WHATSAPP_SEND_MODE_KEY, rec.sendMode as string);
    }
    if (hasTitle) {
      const raw = typeof rec.listSectionTitle === "string" ? rec.listSectionTitle.trim() : "";
      if (raw) {
        await setOrgSetting(
          PRODUCT_WHATSAPP_LIST_SECTION_TITLE_KEY,
          resolveProductListSectionTitle(raw),
        );
      } else {
        await deleteOrgSetting(PRODUCT_WHATSAPP_LIST_SECTION_TITLE_KEY);
      }
    }
    return NextResponse.json(await readSettings());
  });
}
