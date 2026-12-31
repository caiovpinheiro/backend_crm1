import { prisma } from "@/lib/prisma";
import { getLogger } from "@/lib/logger";
import { createDealEvent } from "@/services/deals";
import { recalcDealValues } from "@/services/deal-product-price-sync";
import { markMessageProductSent } from "@/services/product-sent-trigger";

const log = getLogger("ai-v2-card-deal-product");

/** O que mudou nos itens do negócio (para o registro do turno e para os testes). */
export type CardDealLink = { added: boolean; removed: string[] };

/**
 * Cartão enviado pelo agente passa a valer como o envio manual do produto
 * (`productPolicy.linkDealProduct`): o item enviado fica no negócio e o gatilho
 * "Produto enviado" dispara, para as automações do negócio (campos que outras
 * integrações leem) rodarem como rodam quando uma pessoa envia o produto.
 *
 * - O item entra pelo valor de tabela, sem desconto: é o "valor registrado" da
 *   tela de itens do negócio, que não conta como condição individual de preço.
 * - Curso é matrícula única: se o cartão é de um curso, os outros cursos do
 *   negócio saem (o último cartão enviado é o curso do negócio). Itens que não
 *   são curso ficam como estão.
 * - Nunca lança: o cartão já saiu; falha aqui só fica no log.
 */
export async function linkSentCardToDeal(opts: {
  organizationId: string;
  dealId: string;
  productId: string;
  contactId: string;
  conversationId: string;
  agentUserId: string;
  /** Mensagem do cartão, quando o envio devolve o id (cartão com botões ou em texto). */
  messageId?: string | null;
}): Promise<CardDealLink | null> {
  try {
    const { organizationId, dealId, productId, contactId } = opts;
    const [deal, product] = await Promise.all([
      prisma.deal.findFirst({ where: { id: dealId, contactId, organizationId }, select: { id: true } }),
      prisma.product.findFirst({ where: { id: productId, organizationId }, select: { id: true, name: true, price: true, kind: true } }),
    ]);
    if (!deal || !product) return null;

    const items = (await prisma.dealProduct.findMany({
      where: { dealId: deal.id, organizationId },
      select: { id: true, productId: true, product: { select: { name: true, kind: true } } },
    })) as Array<{ id: string; productId: string; product: { name: string; kind: string } | null }>;

    const others = product.kind === "COURSE" ? items.filter((i) => i.productId !== product.id && i.product?.kind === "COURSE") : [];
    const has = items.some((i) => i.productId === product.id);
    if (others.length > 0) await prisma.dealProduct.deleteMany({ where: { id: { in: others.map((i) => i.id) }, dealId: deal.id, organizationId } });
    if (!has) await prisma.dealProduct.create({ data: { organizationId, dealId: deal.id, productId: product.id, quantity: 1, unitPrice: product.price, discount: 0 } });
    if (others.length > 0 || !has) {
      await recalcDealValues([deal.id]);
      for (const o of others) createDealEvent(deal.id, opts.agentUserId, "PRODUCT_REMOVED", { productName: o.product?.name ?? "?" }).catch(() => {});
      if (!has) createDealEvent(deal.id, opts.agentUserId, "PRODUCT_ADDED", { productName: product.name, quantity: 1, unitPrice: Number(product.price), discount: 0 }).catch(() => {});
    }

    await markMessageProductSent({ messageId: opts.messageId ?? null, productId: product.id, conversationId: opts.conversationId, contactId, dealId: deal.id });
    return { added: !has, removed: others.map((o) => o.productId) };
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : err, dealId: opts.dealId, productId: opts.productId }, "[linkSentCardToDeal] falhou");
    return null;
  }
}
