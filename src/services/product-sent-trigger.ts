import { prisma } from "@/lib/prisma";
import { getLogger } from "@/lib/logger";
import { fireTrigger } from "@/services/automation-triggers";
import { consumeProductCouponsOnSend } from "@/services/product-coupons";

const log = getLogger("product-sent-trigger");

/**
 * Marca a mensagem de saída com o produto enviado e dispara `product_sent`.
 * Nunca lança: falha aqui não pode derrubar o envio já concluído.
 * `productId` só vale se o produto existe na org (prisma com escopo de org).
 */
export async function markMessageProductSent(opts: {
  /** Sem id (cartão do agente que saiu como legenda de imagem), só o gatilho dispara: não há mensagem para marcar. */
  messageId: string | null;
  productId: string | null | undefined;
  conversationId: string;
  contactId: string | null;
  dealId?: string | null;
  failed?: boolean;
}): Promise<void> {
  try {
    const { messageId, productId, conversationId, contactId, dealId, failed } =
      opts;
    if (!productId || failed) return;

    const product = await prisma.product.findFirst({
      where: { id: productId },
      select: { id: true, name: true },
    });
    if (!product) return;

    // `channelId` da própria mensagem: com ele no payload o executor trata o
    // disparo como preso ao canal (`resolveOutboundChannelId`) e o follow-up
    // sai pelo número da conversa, não pelo canal fixo do passo.
    const marked = messageId
      ? await prisma.message.update({
          where: { id: messageId },
          data: { productId: product.id },
          select: { channelId: true },
        })
      : null;
    const channelId = marked?.channelId ?? null;

    // Produto enviado = cupons do produto usados uma vez (só os LIMITED com
    // saldo). Falha aqui não impede o gatilho `product_sent`.
    try {
      await consumeProductCouponsOnSend(product.id);
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : err, productId: product.id },
        "[markMessageProductSent] falha ao consumir cupons",
      );
    }

    let validDealId: string | undefined;
    if (dealId && contactId) {
      const deal = await prisma.deal.findFirst({
        where: { id: dealId, contactId },
        select: { id: true },
      });
      if (deal) validDealId = deal.id;
    }

    await fireTrigger("product_sent", {
      contactId: contactId ?? undefined,
      dealId: validDealId,
      data: {
        productId: product.id,
        productName: product.name,
        ...(messageId ? { messageId } : {}),
        conversationId,
        ...(channelId ? { channelId } : {}),
      },
    });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : err, messageId: opts.messageId },
      "[markMessageProductSent] failed",
    );
  }
}
