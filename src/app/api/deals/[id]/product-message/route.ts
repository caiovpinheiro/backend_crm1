/**
 * Envia a mensagem padrão do produto com botões de resposta (WhatsApp Meta).
 *
 * Quando não dá para mandar com botões (nenhum botão sobrou, ou o canal não é
 * Meta Cloud API) responde 200 `sent:false` com o texto/imagem para o frontend
 * cair no composer. Sessão de 24h fechada → 409 SESSION_CLOSED.
 *
 * `preview: true` só devolve texto/imagem/botões (janela de revisão do card).
 * `text` é o texto revisado pelo consultor (1–1024 caracteres); os botões são
 * sempre os do template — o corpo da requisição não consegue alterá-los.
 */

import { NextResponse } from "next/server";

import { authenticateApiRequest, runWithApiUserContext } from "@/lib/api-auth";
import { CONTACT_OPTED_OUT_CODE } from "@/lib/contact-optout";
import { getContactChannelSession, getConversationSession } from "@/lib/channel-session";
import { pickDealSendConversation } from "@/lib/deal-send-conversation";
import { prisma } from "@/lib/prisma";
import {
  checkContactProactiveOptOut,
  PROACTIVE_SENDS_STOPPED_CODE,
} from "@/lib/proactive-send-guard";
import { withRateLimit } from "@/lib/rate-limit";
import { getConversationLite } from "@/services/conversations";
import {
  sendInteractiveButtonsToConversation,
  type OutboundActor,
} from "@/services/outbound-messaging";
import { buildButtonReplyId } from "@/services/product-message-buttons";
import { markMessageProductSent } from "@/services/product-sent-trigger";
import { renderProductMessageForProduct } from "@/services/product-messages";
import {
  ensureWhatsAppConversationForContact,
  resolveDefaultWhatsAppChannel,
} from "@/services/whatsapp-conversation";

type Ctx = { params: Promise<{ id: string }> };

/** Limite do corpo de mensagem interativa da Meta. */
const MAX_INTERACTIVE_BODY = 1024;

const SESSION_CLOSED_BODY = {
  message: "Sessão de 24h encerrada neste canal. Envie um template.",
  code: "SESSION_CLOSED",
} as const;

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/**
 * Com mais de um ticket aberto, o produto sai pelo que tem a janela de 24h
 * aberta (o da última mensagem do cliente), não pelo atualizado por último.
 * Comercial Cruzeiro #105680: o cliente respondeu no Comercial, o ticket do
 * Comercial 2 (calado desde 10/11) tinha `updatedAt` mais novo e o envio
 * voltava "Sessão de 24h encerrada". Nenhuma janela aberta: ordem original.
 */
async function preferOpenSession(
  contactId: string,
  active: { id: string; channelId: string | null }[],
): Promise<{ id: string; channelId: string | null }[]> {
  if (active.length < 2) return active;
  const sessions = await Promise.all(
    active.map((c) =>
      c.channelId
        ? getContactChannelSession(contactId, c.channelId, { conversationId: c.id }).catch(
            () => null,
          )
        : null,
    ),
  );
  let best = -1;
  let bestAt = 0;
  sessions.forEach((s, i) => {
    if (!s?.active || !s.lastInboundAt) return;
    const at = s.lastInboundAt.getTime();
    if (best < 0 || at > bestAt) {
      best = i;
      bestAt = at;
    }
  });
  if (best <= 0) return active;
  return [active[best], ...active.filter((_, i) => i !== best)];
}

export async function POST(request: Request, ctx: Ctx) {
  const authResult = await authenticateApiRequest(request);
  if (!authResult.ok) return authResult.response;

  const rl = await withRateLimit({
    route: "/api/deals/:id/product-message",
    profile: "api.default",
    scope: "org",
    id: authResult.user.organizationId,
  });
  if (!rl.ok) return rl.response;

  return runWithApiUserContext(authResult.user, async () => {
    const { id: dealId } = await ctx.params;
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const productId = typeof body.productId === "string" ? body.productId.trim() : "";
    if (!productId) {
      return NextResponse.json({ message: "productId é obrigatório." }, { status: 400 });
    }

    const deal = await prisma.deal.findUnique({
      where: { id: dealId },
      select: { id: true, contactId: true },
    });
    if (!deal) return NextResponse.json({ message: "Deal não encontrado." }, { status: 404 });

    const item = await prisma.dealProduct.findFirst({
      where: { dealId: deal.id, productId },
      select: { id: true },
    });
    if (!item) {
      return NextResponse.json({ message: "Produto não pertence ao negócio." }, { status: 404 });
    }
    if (!deal.contactId) {
      return NextResponse.json(
        { message: "Negócio sem contato vinculado: não há para quem enviar." },
        { status: 400 },
      );
    }

    const rendered = await renderProductMessageForProduct({
      productId,
      unitPrice: num(body.unitPrice),
      discount: num(body.discount),
      quantity: num(body.quantity),
    });
    const fallback = {
      text: rendered?.text ?? null,
      imageUrl: rendered?.imageUrl ?? null,
      imageMime: rendered?.imageMime ?? null,
      imageName: rendered?.imageName ?? null,
    };
    const buttons = (rendered?.buttons ?? []).map((b) => ({
      id: buildButtonReplyId(b.id, productId, dealId),
      title: b.label,
    }));

    // Prévia para a janela de revisão: o mesmo texto/imagem/botões que sairiam,
    // sem enviar nem abrir conversa.
    if (body.preview === true) {
      return NextResponse.json({
        preview: true,
        ...fallback,
        buttons: (rendered?.buttons ?? []).map((b) => ({ label: b.label })),
      });
    }

    if (!rendered?.text || buttons.length === 0) {
      return NextResponse.json({ sent: false, reason: "NO_BUTTONS", ...fallback });
    }

    // Opt-out do contato (registro no contato): envio por token é proativo e o
    // escopo da API externa não leva o contactId. Mesmo código e motivo de
    // `deals/:id/messages`: 409 CONTACT_OPTED_OUT; falha de leitura = 423.
    // Antes de abrir conversa, para não deixar ticket vazio.
    if (authResult.viaToken) {
      const optOut = await checkContactProactiveOptOut({
        organizationId: authResult.user.organizationId,
        contactId: deal.contactId,
        origin: "api_external",
      });
      if (!optOut.allowed) {
        if (optOut.reason === "read_failed") {
          return NextResponse.json(
            {
              message: "Envios proativos estão parados nesta organização. Tente de novo depois.",
              code: PROACTIVE_SENDS_STOPPED_CODE,
            },
            { status: 423 },
          );
        }
        return NextResponse.json(
          { message: "O contato pediu para não receber mensagens proativas.", code: CONTACT_OPTED_OUT_CODE },
          { status: 409 },
        );
      }
    }

    // Texto revisado pelo consultor. Os botões NUNCA vêm do corpo da requisição:
    // são sempre os do template, montados acima.
    let messageText = rendered.text;
    if (typeof body.text === "string") {
      const edited = body.text.trim();
      if (!edited) {
        return NextResponse.json(
          { message: "Escreva o texto da mensagem antes de enviar." },
          { status: 400 },
        );
      }
      if (edited.length > MAX_INTERACTIVE_BODY) {
        return NextResponse.json(
          {
            message: `A mensagem passa de ${MAX_INTERACTIVE_BODY} caracteres, o limite do WhatsApp para mensagem com botões.`,
            code: "BODY_TOO_LONG",
          },
          { status: 400 },
        );
      }
      messageText = edited;
    } else if (messageText.length > MAX_INTERACTIVE_BODY) {
      // Corpo acima do limite da Meta: não tenta enviar (falharia); o frontend cai no composer.
      return NextResponse.json({ sent: false, reason: "BODY_TOO_LONG", ...fallback });
    }

    const requestedChannelId =
      typeof body.channelId === "string" && body.channelId.trim() ? body.channelId.trim() : null;
    const active = requestedChannelId
      ? []
      : await prisma.conversation.findMany({
          where: {
            contactId: deal.contactId,
            channel: "whatsapp",
            status: { not: "RESOLVED" },
            channelId: { not: null },
          },
          orderBy: { updatedAt: "desc" },
          select: { id: true, channelId: true },
          take: 5,
        });
    const choice = pickDealSendConversation({
      channelId: requestedChannelId,
      active: await preferOpenSession(deal.contactId, active),
    });
    // Sem ticket reaproveitável: confere a janela de 24h ANTES de abrir um ticket,
    // senão um 409 deixaria um ticket OPEN vazio e sem responsável.
    if (choice.action !== "reuse" && !authResult.viaToken) {
      // Mesmo canal que `ensureWhatsAppConversationForContact` vai usar: o pedido,
      // se for Meta Cloud API; senão o padrão da org.
      const preferred = choice.channelId
        ? await prisma.channel.findFirst({
            where: { id: choice.channelId, type: "WHATSAPP", provider: "META_CLOUD_API" },
            select: { id: true },
          })
        : null;
      const targetChannelId = preferred?.id ?? (await resolveDefaultWhatsAppChannel())?.id ?? null;
      if (targetChannelId) {
        const session = await getContactChannelSession(deal.contactId, targetChannelId);
        if (!session.active) {
          return NextResponse.json(SESSION_CLOSED_BODY, { status: 409 });
        }
      }
    }
    const ensured =
      choice.action === "reuse"
        ? { status: "already_ok" as const, conversationId: choice.conversationId }
        : await ensureWhatsAppConversationForContact(
            deal.contactId,
            choice.channelId ? { channelId: choice.channelId } : undefined,
          );
    if (!("conversationId" in ensured)) {
      return NextResponse.json(
        { message: "Não foi possível abrir conversa para o contato." },
        { status: 400 },
      );
    }
    const conversationId = ensured.conversationId;

    const conv = await getConversationLite(conversationId);
    if (!conv) {
      return NextResponse.json({ message: "Conversa não encontrada." }, { status: 404 });
    }
    if (conv.channelRef?.provider !== "META_CLOUD_API") {
      return NextResponse.json({ sent: false, reason: "CHANNEL_UNSUPPORTED", ...fallback });
    }
    if (!authResult.viaToken) {
      const session = await getConversationSession(conv);
      if (!session.active) {
        return NextResponse.json(SESSION_CLOSED_BODY, { status: 409 });
      }
    }

    const actor: OutboundActor = {
      id: authResult.user.id,
      name: authResult.user.name,
      email: authResult.user.email,
      role: authResult.user.role,
      organizationId: authResult.user.organizationId,
      isSuperAdmin: authResult.user.isSuperAdmin,
    };
    const result = await sendInteractiveButtonsToConversation({
      conversationId,
      actor,
      body: messageText,
      buttons,
      headerImageUrl: rendered.imageUrl ?? null,
      channelId: requestedChannelId,
    });
    if (!result.ok) {
      return NextResponse.json({ message: result.message }, { status: result.status });
    }
    void markMessageProductSent({
      messageId: result.message.id,
      productId,
      dealId: deal.id,
      conversationId: result.conversationId,
      contactId: deal.contactId,
      failed: result.sendStatus === "failed",
    });
    return NextResponse.json({ sent: true, messageId: result.message.id });
  });
}
