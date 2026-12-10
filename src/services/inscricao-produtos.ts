/**
 * Produtos de um negócio para o serviço de inscrição (somente leitura).
 *
 * O card manda o curso como texto livre ("Educação Física"), que pode bater
 * com mais de um curso da loja (licenciatura, bacharelado, semipresencial…).
 * O produto do negócio diz exatamente qual: nome, SKU, nível, modalidade e
 * grau (`CourseConfig.grau`). Estas funções só LEEM `DealProduct`, `Product`
 * e `CourseConfig` da organização do token; nenhum caminho de escrita.
 */
import { prisma } from "@/lib/prisma";

export type ProdutoDoNegocio = {
  /** id do item no negócio (DealProduct) */
  id: string;
  produtoId: string;
  nome: string;
  sku: string | null;
  /** PHYSICAL | SERVICE | COURSE | JOB_OPENING */
  tipo: string;
  ativo: boolean;
  quantidade: number;
  adicionadoEm: string;
  /** só para produto com configuração de curso; senão `null` */
  curso: {
    /** GRADUATION | POSTGRADUATE | null */
    nivel: string | null;
    /** EAD | IN_PERSON | HYBRID */
    modalidade: string;
    /** texto livre do cadastro (ex.: Bacharelado, Licenciatura) */
    grau: string | null;
    semestre: number | null;
  } | null;
};

export class ProdutoNegocioError extends Error {
  readonly httpStatus = 404;
  readonly code = "NOT_FOUND";
}

/** Negócio (CUID ou número público) da org → produtos, na ordem em que foram adicionados. */
export async function listProdutosDoNegocio(
  orgId: string,
  idOrNumber: string,
): Promise<{ dealId: string; produtos: ProdutoDoNegocio[] }> {
  const isNumeric = /^\d+$/.test(idOrNumber);
  const deal = (await prisma.deal.findFirst({
    where: isNumeric
      ? { organizationId: orgId, number: parseInt(idOrNumber, 10) }
      : { organizationId: orgId, id: idOrNumber },
    select: { id: true },
  })) as { id: string } | null;
  if (!deal) throw new ProdutoNegocioError("Negócio não encontrado.");

  const itens = (await prisma.dealProduct.findMany({
    where: { organizationId: orgId, dealId: deal.id },
    select: { id: true, productId: true, quantity: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  })) as { id: string; productId: string; quantity: unknown; createdAt: Date }[];
  if (itens.length === 0) return { dealId: deal.id, produtos: [] };

  const ids = [...new Set(itens.map((i) => i.productId))];
  const produtos = (await prisma.product.findMany({
    where: { organizationId: orgId, id: { in: ids } },
    select: { id: true, name: true, sku: true, kind: true, isActive: true },
  })) as { id: string; name: string; sku: string | null; kind: string; isActive: boolean }[];
  const configs = (await prisma.courseConfig.findMany({
    where: { organizationId: orgId, productId: { in: ids } },
    select: { productId: true, level: true, mode: true, grau: true, semester: true },
  })) as { productId: string; level: string | null; mode: string; grau: string | null; semester: number | null }[];

  const porId = new Map(produtos.map((p) => [p.id, p]));
  const cfgPorId = new Map(configs.map((c) => [c.productId, c]));
  const lista: ProdutoDoNegocio[] = [];
  for (const item of [...itens].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const p = porId.get(item.productId);
    if (!p) continue;
    const c = cfgPorId.get(p.id);
    lista.push({
      id: item.id,
      produtoId: p.id,
      nome: p.name,
      sku: p.sku?.trim() || null,
      tipo: p.kind,
      ativo: p.isActive,
      quantidade: Number(item.quantity),
      adicionadoEm: item.createdAt.toISOString(),
      curso: c
        ? { nivel: c.level ?? null, modalidade: c.mode, grau: c.grau?.trim() || null, semestre: c.semester ?? null }
        : null,
    });
  }
  return { dealId: deal.id, produtos: lista };
}
