import { NextResponse } from "next/server";

import { authenticateApiRequest, runWithApiUserContext } from "@/lib/api-auth";
import { requireConversationAccess } from "@/lib/conversation-access";
import { getContactChannelSession, getConversationSession } from "@/lib/channel-session";
import { getConversationLite } from "@/services/conversations";
import { sendProductsToConversation } from "@/services/conversation-products";
import { outboundPrecheckResponse } from "@/lib/outbound-precheck-response";
import { declareApiIndividualReply } from "@/lib/proactive-send-guard";
import { markMessageProductSent } from "@/services/product-sent-trigger";
import {
  isProductSendFormat,
  type ProductSendFormat,
} from "@/lib/product-whatsapp-send-mode";

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(request: Request, context: RouteContext) {
  const authResult = await authenticateApiRequest(request);
  if (!authResult.ok) return authResult.response;

  return runWithApiUserContext(authResult.user, async () => {
    const { id } = await context.params;
    const denied = await requireConversationAccess({ user: authResult.user }, id);
    if (denied) return denied;

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }
    const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const rawIds = rec.productIds;
    const productIds = Array.isArray(rawIds)
      ? rawIds.filter((v): v is string => typeof v === "string")
      : typeof rec.productId === "string"
        ? [rec.productId]
        : [];

    const formatRaw = rec.format;
    let requestedFormat: ProductSendFormat | "auto" | null = null;
    if (formatRaw === "auto" || formatRaw == null || formatRaw === "") {
      requestedFormat = formatRaw === "auto" ? "auto" : null;
    } else if (isProductSendFormat(formatRaw)) {
      requestedFormat = formatRaw;
    } else {
      return NextResponse.json(
        { message: "format inválido. Use auto, legacy, catalog_product ou catalog_product_list." },
        { status: 400 },
      );
    }

    const conv = await getConversationLite(id);
    if (!conv) {
      return NextResponse.json({ message: "Conversa não encontrada." }, { status: 404 });
    }

    // Bloqueio por contato (decisão central, a mesma da última etapa): pessoa na
    // tela e token. 409 CONTACT_OPTED_OUT; consulta que falha = 423.
    if (conv.contactId) {
      // Envio individual por token a ESTA conversa: pode ser resposta (conferida no banco na decisão).
      if (authResult.viaToken) declareApiIndividualReply(conv.id);
      const gate = await outboundPrecheckResponse({
        destination: { contactId: conv.contactId, conversationId: conv.id },
        organizationId: authResult.user.organizationId,
        channelId: conv.channelId ?? null,
      });
      if (gate) return gate;
    }

    if (!authResult.viaToken && conv.channelRef?.provider === "META_CLOUD_API") {
      const requestedChannelId =
        typeof rec.channelId === "string" && rec.channelId.trim() ? rec.channelId.trim() : null;
      const hasChannelOverride = !!requestedChannelId && requestedChannelId !== conv.channelId;
      const targetSession =
        hasChannelOverride && conv.contactId
          ? await getContactChannelSession(conv.contactId, requestedChannelId)
          : await getConversationSession(conv);
      if (!targetSession.active) {
        return NextResponse.json(
          {
            message: "Sessão de 24h encerrada neste canal. Envie um template.",
            code: "SESSION_CLOSED",
          },
          { status: 409 },
        );
      }
    }

    const result = await sendProductsToConversation({
      conversationId: id,
      actor: {
        id: authResult.user.id,
        name: authResult.user.name,
        email: authResult.user.email,
        role: authResult.user.role,
        organizationId: authResult.user.organizationId ?? null,
        isSuperAdmin: authResult.user.isSuperAdmin,
      },
      productIds,
      requestedFormat,
      body: typeof rec.body === "string" ? rec.body : null,
      header: typeof rec.header === "string" ? rec.header : null,
      footer: typeof rec.footer === "string" ? rec.footer : null,
      channelId: typeof rec.channelId === "string" ? rec.channelId : null,
    });

    if (!result.ok) {
      return NextResponse.json({ message: result.message }, { status: result.status });
    }
    if (result.used === "catalog") {
      // Um disparo por produto enviado. O carrossel é uma única mensagem:
      // todos os produtos apontam para o mesmo messageId (a coluna guarda o
      // último; o gatilho dispara uma vez para cada produto).
      const dealId =
        typeof rec.dealId === "string" && rec.dealId ? rec.dealId : undefined;
      const sentMessageId = result.message.id;
      const sentConversationId = result.conversationId;
      const contactId = conv.contactId;
      void (async () => {
        for (const productId of result.sentProductIds) {
          await markMessageProductSent({
            messageId: sentMessageId,
            productId,
            dealId,
            conversationId: sentConversationId,
            contactId,
          });
        }
      })();
    }
    const status = result.used === "catalog" ? 201 : 200;
    return NextResponse.json(result, { status });
  });
}
