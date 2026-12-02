/**
 * Valores das variáveis `{{produto.*}}` do negócio, para o modelo interno do
 * inbox preencher no envio. Mesmas chaves da mensagem do produto
 * (`nome`, `sku`, `preco`, `preco_promocional`, `duracao`, `campo.<x>`…),
 * calculadas do último produto adicionado ao negócio.
 *
 * Sem produto no negócio: `{ values: {} }`.
 */
import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { getDealById } from "@/services/deals";
import { productVariablesForDeal } from "@/services/product-messages";

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_request: Request, context: RouteContext) {
  return withOrgContext(async () => {
    const { id } = await context.params;
    const deal = await getDealById(id);
    if (!deal) {
      return NextResponse.json({ message: "Negócio não encontrado." }, { status: 404 });
    }
    const values = (await productVariablesForDeal(deal.id)) ?? {};
    return NextResponse.json({ values });
  });
}
