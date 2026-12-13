import { Prisma } from "@prisma/client";

import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { getOrgIdOrNull } from "@/lib/request-context";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { createDealEventsMany } from "@/services/deals";

const log = getLogger("deal-product-price-sync");

/**
 * Preço do produto ↔ itens dos negócios (`DealProduct`).
 *
 * O item copia `unitPrice`/`discount` quando o produto entra no card. Quando o
 * produto muda de valor, os itens de negócios ABERTOS que ainda estão com o
 * valor antigo daquela cota passam para o novo. Ganhos e perdidos nunca mudam
 * (consulta histórica); item com valor diferente do antigo foi ajustado de
 * propósito e também fica como está.
 *
 * Spec: docs/superpowers/specs/2026-11-23-preco-produto-cards-design.md
 */

/** Uma cota de preço. `discount: null` = produto sem cotas (desconto do item é livre). */
export type PriceOption = { price: number; discount: number | null; channel: string | null };
export type PricePair = { price: number; discount: number | null };
export type PriceChange = { from: PricePair; to: PricePair };

const EPS = 0.005;
const same = (a: number, b: number) => Math.abs(a - b) < EPS;
const samePair = (a: PricePair, b: PricePair) =>
  same(a.price, b.price) && same(a.discount ?? 0, b.discount ?? 0);

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Cotas efetivas do produto: `pricingOptions` do curso, ou o preço base. */
export function readPriceOptions(basePrice: unknown, pricingOptions: unknown): PriceOption[] {
  const base = num(basePrice);
  if (Array.isArray(pricingOptions) && pricingOptions.length > 0) {
    return pricingOptions.map((raw) => {
      const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const d = o.discountPercent;
      const channel = typeof o.channel === "string" && o.channel.trim() ? o.channel.trim() : null;
      return {
        price: num(o.price) || base,
        discount: d === null || d === undefined || d === "" ? 0 : num(d),
        channel,
      };
    });
  }
  return [{ price: base, discount: null, channel: null }];
}

function uniqueChannel(list: PriceOption[], channel: string | null): PriceOption | null {
  if (!channel) return null;
  const hits = list.filter((o) => o.channel === channel);
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Mudanças de valor entre as cotas antes/depois do salvamento.
 * Casa pelo canal (quando único nas duas listas), senão pela posição.
 * Um par antigo que ainda existe como cota atual não é propagado.
 */
export function diffPriceChanges(before: PriceOption[], after: PriceOption[]): PriceChange[] {
  const changes: PriceChange[] = [];
  before.forEach((old, i) => {
    const byChannel =
      uniqueChannel(before, old.channel) && uniqueChannel(after, old.channel);
    const next = byChannel ? uniqueChannel(after, old.channel) : (after[i] ?? null);
    if (!next) return;
    const from: PricePair = { price: old.price, discount: old.discount };
    const to: PricePair = { price: next.price, discount: next.discount };
    if (samePair(from, to)) return;
    if (after.some((o) => samePair(o, from))) return;
    if (changes.some((c) => samePair(c.from, from))) return;
    changes.push({ from, to });
  });
  return changes;
}

/**
 * O par (preço, desconto) é o de uma cota cadastrada? Sem cotas, vale o preço
 * base sem desconto.
 */
export function isRegisteredPrice(
  options: PriceOption[],
  unitPrice: number,
  discount: number,
): boolean {
  return options.some(
    (o) => same(o.price, unitPrice) && same(o.discount ?? 0, discount),
  );
}

/**
 * Correção única de itens já defasados: se o par do item não é de nenhuma
 * cota atual e o desconto bate com exatamente uma cota, devolve o par dessa
 * cota. Produto sem cotas (desconto livre) não é corrigido: não há como saber
 * o preço antigo.
 */
export function planStaleFix(
  options: PriceOption[],
  unitPrice: number,
  discount: number,
): PricePair | null {
  if (options.some((o) => o.discount === null)) return null;
  if (isRegisteredPrice(options, unitPrice, discount)) return null;
  const hits = options.filter((o) => same(o.discount ?? 0, discount));
  if (hits.length !== 1) return null;
  return { price: hits[0].price, discount: hits[0].discount };
}

/** Recalcula `deals.value` (soma dos itens) dos negócios informados, numa query só. */
export async function recalcDealValues(dealIds: string[]): Promise<void> {
  if (dealIds.length === 0) return;
  const org = getOrgIdOrNull();
  for (let i = 0; i < dealIds.length; i += 500) {
    const chunk = dealIds.slice(i, i + 500);
    await prisma.$executeRaw`
      UPDATE "deals" d
      SET "value" = COALESCE((
        SELECT SUM(dp."quantity" * dp."unitPrice" * (100 - dp."discount") / 100)
        FROM "deal_products" dp
        WHERE dp."dealId" = d."id" AND dp."organizationId" = d."organizationId"
      ), 0)::numeric(12, 2),
      "updatedAt" = NOW()
      WHERE d."id" IN (${Prisma.join(chunk)})
        AND (${org}::text IS NULL OR d."organizationId" = ${org})
    `;
  }
}

/**
 * Aplica as mudanças aos itens de negócios ABERTOS do produto. Todos os itens
 * são selecionados antes de qualquer escrita, para uma mudança A→B não pegar
 * de novo um item numa mudança B→C do mesmo salvamento.
 */
export async function syncOpenDealPrices(args: {
  productId: string;
  productName: string;
  changes: PriceChange[];
  userId: string | null;
}): Promise<{ items: number; deals: number }> {
  if (args.changes.length === 0) return { items: 0, deals: 0 };

  const plan: Array<{ change: PriceChange; rows: Array<{ id: string; dealId: string; discount: number }> }> = [];
  for (const change of args.changes) {
    const rows = await prisma.dealProduct.findMany({
      where: {
        productId: args.productId,
        deal: { status: "OPEN" },
        unitPrice: new Prisma.Decimal(change.from.price.toFixed(2)),
        ...(change.from.discount !== null
          ? { discount: new Prisma.Decimal(change.from.discount.toFixed(2)) }
          : {}),
      },
      select: { id: true, dealId: true, discount: true },
    });
    plan.push({ change, rows: rows.map((r) => ({ ...r, discount: Number(r.discount) })) });
  }

  const dealIds = new Set<string>();
  const events: Parameters<typeof createDealEventsMany>[0] = [];
  let items = 0;
  for (const { change, rows } of plan) {
    if (rows.length === 0) continue;
    await prisma.dealProduct.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: {
        unitPrice: change.to.price,
        ...(change.to.discount !== null ? { discount: change.to.discount } : {}),
      },
    });
    items += rows.length;
    for (const r of rows) {
      dealIds.add(r.dealId);
      events.push({
        dealId: r.dealId,
        userId: args.userId,
        type: "PRODUCT_UPDATED",
        meta: {
          productName: args.productName,
          reason: "price_sync",
          fromUnitPrice: change.from.price,
          unitPrice: change.to.price,
          fromDiscount: r.discount,
          discount: change.to.discount ?? r.discount,
        },
      });
    }
  }

  await recalcDealValues([...dealIds]);
  await createDealEventsMany(events);
  return { items, deals: dealIds.size };
}

const dec = (n: number) => new Prisma.Decimal(n.toFixed(2));

/**
 * Guarda as mudanças de um salvamento do produto (mesmo `createdAt` para
 * todas), para a reabertura de um negócio reaplicar o que perdeu fechado.
 */
export async function recordPriceChanges(args: {
  productId: string;
  changes: PriceChange[];
}): Promise<void> {
  if (args.changes.length === 0) return;
  const createdAt = new Date();
  await prisma.productPriceChange.createMany({
    data: args.changes.map((c) =>
      withOrgFromCtx({
        productId: args.productId,
        fromPrice: dec(c.from.price),
        fromDiscount: c.from.discount === null ? null : dec(c.from.discount),
        toPrice: dec(c.to.price),
        toDiscount: c.to.discount === null ? null : dec(c.to.discount),
        createdAt,
      }),
    ),
  });
}

/** Mudanças de um mesmo salvamento, em ordem cronológica. */
export type PriceChangeBatch = PriceChange[];

/**
 * Valor que o item teria se o negócio tivesse ficado aberto: cada salvamento
 * aplica no máximo uma mudança (a que casa com o valor do item naquele
 * momento), como `syncOpenDealPrices` faz. `null` = nada muda.
 */
export function replayPriceChanges(
  item: { price: number; discount: number },
  batches: PriceChangeBatch[],
): { price: number; discount: number } | null {
  let cur = { ...item };
  for (const batch of batches) {
    const hit = batch.find(
      (c) =>
        same(c.from.price, cur.price) &&
        (c.from.discount === null || same(c.from.discount, cur.discount)),
    );
    if (hit) cur = { price: hit.to.price, discount: hit.to.discount ?? cur.discount };
  }
  return samePair(cur, item) ? null : cur;
}

/** Negócio reaberto e quando tinha sido fechado (`null` = sem data). */
export type ReopenedDeal = { dealId: string; closedAt: Date | null };

/**
 * Negócio que volta de Perdido/Ganho para aberto: reaplica nos itens as
 * mudanças de valor do produto feitas enquanto ele estava fechado (a
 * propagação ao salvar o produto só alcança negócios abertos). Item ajustado
 * à mão para um valor que nenhuma mudança cita fica como está.
 */
export async function repriceReopenedDeals(
  reopened: ReopenedDeal[],
  userId: string | null = null,
): Promise<{ items: number; deals: number }> {
  if (reopened.length === 0) return { items: 0, deals: 0 };
  const closedAtByDeal = new Map(reopened.map((r) => [r.dealId, r.closedAt]));
  const items = await prisma.dealProduct.findMany({
    where: { dealId: { in: [...closedAtByDeal.keys()] }, deal: { status: "OPEN" } },
    select: {
      id: true,
      dealId: true,
      productId: true,
      unitPrice: true,
      discount: true,
      createdAt: true,
      product: { select: { name: true } },
    },
  });
  if (items.length === 0) return { items: 0, deals: 0 };

  // Mudanças só depois do fechamento (ou da entrada do item, se mais nova).
  const sinceOf = (it: (typeof items)[number]) => {
    const closedAt = closedAtByDeal.get(it.dealId) ?? null;
    return closedAt && closedAt > it.createdAt ? closedAt : it.createdAt;
  };
  const minSince = new Date(Math.min(...items.map((it) => sinceOf(it).getTime())));
  const rows = await prisma.productPriceChange.findMany({
    where: { productId: { in: [...new Set(items.map((i) => i.productId))] }, createdAt: { gt: minSince } },
    orderBy: { createdAt: "asc" },
    select: {
      productId: true,
      fromPrice: true,
      fromDiscount: true,
      toPrice: true,
      toDiscount: true,
      createdAt: true,
    },
  });
  if (rows.length === 0) return { items: 0, deals: 0 };

  const dealIds = new Set<string>();
  const events: Parameters<typeof createDealEventsMany>[0] = [];
  for (const it of items) {
    const since = sinceOf(it).getTime();
    const batches: PriceChangeBatch[] = [];
    let lastAt = -1;
    for (const r of rows) {
      if (r.productId !== it.productId || r.createdAt.getTime() <= since) continue;
      if (r.createdAt.getTime() !== lastAt) {
        batches.push([]);
        lastAt = r.createdAt.getTime();
      }
      batches[batches.length - 1].push({
        from: { price: Number(r.fromPrice), discount: r.fromDiscount === null ? null : Number(r.fromDiscount) },
        to: { price: Number(r.toPrice), discount: r.toDiscount === null ? null : Number(r.toDiscount) },
      });
    }
    const from = { price: Number(it.unitPrice), discount: Number(it.discount) };
    const next = replayPriceChanges(from, batches);
    if (!next) continue;
    // Só grava se o item ainda está como lido (consultor pode ter mexido).
    const { count } = await prisma.dealProduct.updateMany({
      where: { id: it.id, unitPrice: dec(from.price), discount: dec(from.discount) },
      data: { unitPrice: next.price, discount: next.discount },
    });
    if (count === 0) continue;
    dealIds.add(it.dealId);
    events.push({
      dealId: it.dealId,
      userId,
      type: "PRODUCT_UPDATED",
      meta: {
        productName: it.product.name,
        reason: "price_sync_reopen",
        fromUnitPrice: from.price,
        unitPrice: next.price,
        fromDiscount: from.discount,
        discount: next.discount,
      },
    });
  }

  await recalcDealValues([...dealIds]);
  await createDealEventsMany(events);
  return { items: events.length, deals: dealIds.size };
}

/** Pós-commit, sem derrubar a reabertura se falhar. */
export function repriceReopenedDealsInBackground(reopened: ReopenedDeal[]): void {
  if (reopened.length === 0) return;
  void repriceReopenedDeals(reopened).catch((err) => {
    log.error(
      { err, dealIds: reopened.map((r) => r.dealId) },
      "falha ao reaplicar preço do produto no negócio reaberto",
    );
  });
}
