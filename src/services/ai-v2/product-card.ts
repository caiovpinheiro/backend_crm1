/**
 * Cartão de produto que o agente envia: o mesmo texto que a equipe manda ao
 * encaminhar um produto (modelo de mensagem de produto da organização), com
 * a imagem cadastrada. O preço segue a opção de preço escolhida na
 * configuração do agente; sem ela, a opção principal do produto. Nenhum domínio de cliente.
 * No gateway (`resolveGatewayPrice` devolve valor) o cartão nunca mostra promoção inexistente nem linha de variável vazia.
 */

import { resolveGatewayPrice } from "@/services/ai-gateway/price";
import { moneyFormat, orgMoney } from "@/lib/money";
import { prisma } from "@/lib/prisma";
import type { ProductMessageButton } from "@/services/product-message-buttons";

/** Limite da legenda de imagem no WhatsApp. Acima disso o texto vai em mensagem própria. */
export const PRODUCT_CARD_CAPTION_MAX = 1024;

export type V2ProductCard = {
  productId: string;
  name: string;
  text: string;
  image: { url: string; mimeType: string | null; name: string | null } | null;
  /**
   * Botões do modelo de mensagem de produto (os mesmos do envio manual:
   * `renderProductMessageForProduct`, "Ver grade curricular" só com grade
   * cadastrada). Vazio quando o texto não veio do modelo.
   */
  buttons: ProductMessageButton[];
};

function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Preço que o agente usa para um produto. Com uma opção de preço escolhida
 * (pelo nome do canal) e cadastrada no produto, vale o preço e o desconto
 * dela. Sem canal escolhido, ou com um canal que o produto não tem (a
 * campanha renomeou a opção), vale a opção principal do produto — a 1ª, a
 * que a tela do produto mostra em "Desconto" e "Valor com desconto" e que o
 * card do negócio copia ao adicionar o produto. Antes caía no preço de tabela
 * sem desconto e o cartão do agente dizia "por R$ 189,50" enquanto o da
 * equipe dizia "por R$ 123,17" (27/11). Produto sem opção: o de tabela.
 */
export function pickPolicyPrice(
  basePrice: number,
  pricingOptions: unknown,
  priceChannel: string | null | undefined,
): { unitPrice: number; discount: number } {
  const { unitPrice, discount } = pickPolicyPriceFull(basePrice, pricingOptions, priceChannel);
  return { unitPrice, discount };
}

/** Mesma escolha de `pickPolicyPrice`, devolvendo também o número de parcelas da opção (usado só pelo gateway). */
export function pickPolicyPriceFull(
  basePrice: number,
  pricingOptions: unknown,
  priceChannel: string | null | undefined,
): { unitPrice: number; discount: number; installments?: number } {
  const options = Array.isArray(pricingOptions)
    ? pricingOptions.map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>) : {}))
    : [];
  const toPrice = (o: Record<string, unknown>) => {
    const price = Number(o.price);
    const discount = Number(o.discountPercent);
    return {
      unitPrice: Number.isFinite(price) && price > 0 ? price : basePrice,
      discount: Number.isFinite(discount) ? Math.min(100, Math.max(0, discount)) : 0,
      ...(Number(o.installments) > 1 ? { installments: Math.trunc(Number(o.installments)) } : {}),
    };
  };
  const wanted = fold(priceChannel ?? "");
  if (wanted) {
    const hit = options.find((o) => typeof o.channel === "string" && fold(o.channel) === wanted);
    if (hit) return toPrice(hit);
  }
  if (options.length > 0) return toPrice(options[0]);
  return { unitPrice: basePrice, discount: 0 };
}

/**
 * Escolha ESTRITA da opção de preço (só o gateway usa): canal configurado existe -> essa; canal configurado ausente no produto -> null;
 * sem canal e mais de uma opção -> null; uma opção só -> ela; sem opções -> tabela. Nunca a primeira opção.
 */
export function pickStrictPrice(
  basePrice: number,
  pricingOptions: unknown,
  priceChannel: string | null | undefined,
): { unitPrice: number; discount: number; installments?: number; source: "channel" | "table" } | null {
  const options = Array.isArray(pricingOptions) ? pricingOptions.map((o) => (o && typeof o === "object" ? (o as Record<string, unknown>) : {})) : [];
  if (options.length === 0) return basePrice > 0 ? { unitPrice: basePrice, discount: 0, source: "table" } : null;
  const wanted = fold(priceChannel ?? "");
  const hits = options.length === 1 && !wanted ? [options[0]] : wanted ? options.filter((o) => typeof o.channel === "string" && fold(o.channel) === wanted) : [];
  if (hits.length === 0) return null;
  // Nome de opção repetido (mesmo com acento ou caixa diferente): só vale se todas dão o mesmo valor final.
  const finals = new Set(hits.map((h) => { const p = pickPolicyPrice(basePrice, [h], null); return policyFinalPrice(p.unitPrice, p.discount); }));
  if (finals.size > 1) return null;
  const hit = hits[0];
  const { unitPrice, discount, installments } = pickPolicyPriceFull(basePrice, [hit], null);
  return { unitPrice, discount, ...(installments ? { installments } : {}), source: "channel" };
}

/**
 * Valor final com desconto, arredondado como o cartão do produto
 * (`toFixed(2)` em product-messages): 189,50 com 35% dá R$ 123,17 nos dois.
 * `Math.round` dava 123,18 no texto do modelo e 123,17 no cartão.
 */
export function policyFinalPrice(unitPrice: number, discount: number): number {
  return Number((unitPrice * (1 - discount / 100)).toFixed(2));
}

/** Monta o cartão de um produto ativo da organização. `null` quando o produto não existe. */
export async function buildV2ProductCard(args: {
  organizationId: string;
  productId: string;
  priceChannel?: string | null;
}): Promise<V2ProductCard | null> {
  const product = await prisma.product.findFirst({
    where: { id: args.productId, organizationId: args.organizationId, isActive: true },
    select: {
      id: true,
      name: true,
      price: true,
      description: true,
      imageUrl: true,
      imageMime: true,
      imageName: true,
      courseConfig: { select: { pricingOptions: true } },
      customValues: { include: { customField: { select: { label: true, name: true } } } },
    },
  });
  if (!product) return null;

  const base = Number(product.price) || 0;
  // Gateway: preço aplicável ao cliente (sem preço = sem cartão). Fora do gateway segue o caminho de sempre.
  const gw = resolveGatewayPrice(product.id, product.name, base, product.courseConfig?.pricingOptions, args.priceChannel, true, undefined, "card");
  if (gw === null) return null;
  const { unitPrice, discount } = gw ?? pickPolicyPrice(base, product.courseConfig?.pricingOptions, args.priceChannel);

  // Texto do modelo de mensagem de produto da organização, quando existe.
  let text: string | null = null;
  let buttons: ProductMessageButton[] = [];
  try {
    const { renderProductMessageForProduct } = await import("@/services/product-messages");
    // Gateway: nunca promoção inexistente ("de X por X") nem linha de variável vazia; o preço único sai uma vez, no lugar da linha omitida.
    const gatewayRender = gw !== undefined ? { gateway: { priceLine: moneyFormat(await orgMoney(args.organizationId)).format(policyFinalPrice(unitPrice, discount)) } } : {};
    const rendered = await renderProductMessageForProduct({ productId: product.id, unitPrice, discount, ...gatewayRender });
    text = rendered.text;
    buttons = rendered.text?.trim() ? rendered.buttons ?? [] : [];
  } catch {
    text = null;
    buttons = [];
  }
  if (!text?.trim()) {
    const finalPrice = policyFinalPrice(unitPrice, discount);
    const cfText = (product.customValues ?? [])
      .filter((v) => v.value && v.value.trim())
      .map((v) => `${v.customField.label ?? v.customField.name}: ${v.value}`)
      .join("\n");
    text = [product.name, finalPrice > 0 ? moneyFormat(await orgMoney(args.organizationId)).format(finalPrice) : "", product.description ?? "", cfText].filter(Boolean).join("\n");
  }

  const imageUrl = product.imageUrl?.trim() || "";
  return {
    productId: product.id,
    name: product.name,
    text: text.trim(),
    image: imageUrl ? { url: imageUrl, mimeType: product.imageMime ?? null, name: product.imageName ?? null } : null,
    buttons,
  };
}
