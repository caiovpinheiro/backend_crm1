import { prisma } from "@/lib/prisma";
import { getLogger } from "@/lib/logger";
import { createDealEvent } from "@/services/deals";
import { recalcDealValues } from "@/services/deal-product-price-sync";
import { markMessageProductSent } from "@/services/product-sent-trigger";

const log = getLogger("ai-v2-card-deal-product");

/** O que mudou nos itens do negócio (para o registro do turno e para os testes). */
export type CardDealLink = { added: boolean; removed: string[]; kept: string[]; skipped?: "sem_preco_de_tabela" };

const same = (a: unknown, b: unknown) => Math.abs(Number(a) - Number(b)) < 0.005;

/**
 * Cartão enviado pelo agente passa a valer como o envio manual do produto
 * (`productPolicy.linkDealProduct`): o item enviado fica no negócio e o gatilho
 * "Produto enviado" dispara, para as automações do negócio (campos que outras
 * integrações leem) rodarem como rodam quando uma pessoa envia o produto.
 *
 * - Só negócio ABERTO: ganho e perdido nunca mudam.
 * - O item entra pelo valor de tabela, sem desconto: é o "valor registrado" da
 *   tela de itens do negócio, que não conta como condição individual de preço.
 *   Produto sem valor de tabela (0) não entra: um item a zero deixaria o
 *   produto sem preço confirmado no turno seguinte. O gatilho dispara assim mesmo.
 * - Curso é matrícula única: se o cartão é de um curso, os outros cursos do
 *   negócio que estão no valor registrado saem (o último cartão enviado é o
 *   curso do negócio). Item com preço ou desconto diferente do registrado foi
 *   negociado por alguém e fica. Itens que não são curso ficam como estão.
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
      prisma.deal.findFirst({ where: { id: dealId, contactId, organizationId, status: "OPEN" }, select: { id: true } }),
      prisma.product.findFirst({ where: { id: productId, organizationId }, select: { id: true, name: true, price: true, kind: true } }),
    ]);
    if (!deal || !product) return null;

    type Item = { id: string; productId: string; unitPrice: unknown; discount: unknown; product: { name: string; kind: string; price: unknown } | null };
    const change = await prisma.$transaction(async (tx) => {
      const items = (await tx.dealProduct.findMany({
        where: { dealId: deal.id, organizationId },
        select: { id: true, productId: true, unitPrice: true, discount: true, product: { select: { name: true, kind: true, price: true } } },
      })) as Item[];
      const rivals = product.kind === "COURSE" ? items.filter((i) => i.productId !== product.id && i.product?.kind === "COURSE") : [];
      const registered = (i: Item) => same(i.unitPrice, i.product?.price) && same(i.discount, 0);
      const out = rivals.filter(registered), kept = rivals.filter((i) => !registered(i));
      const has = items.some((i) => i.productId === product.id);
      const priced = Number(product.price) > 0;
      if (out.length > 0) await tx.dealProduct.deleteMany({ where: { id: { in: out.map((i) => i.id) }, dealId: deal.id, organizationId } });
      if (!has && priced) await tx.dealProduct.create({ data: { organizationId, dealId: deal.id, productId: product.id, quantity: 1, unitPrice: product.price, discount: 0 } });
      return { out, kept, added: !has && priced, skipped: !has && !priced };
    });

    if (change.out.length > 0 || change.added) {
      await recalcDealValues([deal.id]);
      for (const o of change.out) createDealEvent(deal.id, opts.agentUserId, "PRODUCT_REMOVED", { productName: o.product?.name ?? "?", unitPrice: Number(o.unitPrice), discount: Number(o.discount) }).catch(() => {});
      if (change.added) createDealEvent(deal.id, opts.agentUserId, "PRODUCT_ADDED", { productName: product.name, quantity: 1, unitPrice: Number(product.price), discount: 0 }).catch(() => {});
    }
    if (change.skipped) log.warn({ dealId: deal.id, productId: product.id }, "[linkSentCardToDeal] produto sem valor de tabela: item não criado");

    await markMessageProductSent({ messageId: opts.messageId ?? null, productId: product.id, conversationId: opts.conversationId, contactId, dealId: deal.id });
    return { added: change.added, removed: change.out.map((o) => o.productId), kept: change.kept.map((o) => o.productId), ...(change.skipped ? { skipped: "sem_preco_de_tabela" as const } : {}) };
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : err, dealId: opts.dealId, productId: opts.productId }, "[linkSentCardToDeal] falhou");
    return null;
  }
}
