/**
 * Preço aplicável ao cliente, SÓ no caminho do gateway (o motor atual não passa por aqui).
 * Regra: condição individual do negócio aberto > opção do canal configurado > opção única > preço de tabela > sem preço.
 * Nunca cai na primeira opção, nunca usa o "preço final" gravado no negócio. A política (qual canal) vem da configuração do agente.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { prisma } from "@/lib/prisma";
import { pickStrictPrice, policyFinalPrice } from "../ai-v2/product-card";

export type GatewayPrice = { unitPrice: number; discount: number; installments?: number; source: "individual" | "channel" | "table" };
type Scope = { individual: Map<string, GatewayPrice | "conflict">; missing: Map<string, string> };
const als = new AsyncLocalStorage<Scope>();
const ALL = "*";

/** Itens dos negócios ABERTOS do contato: um único valor final por produto vale; valores diferentes = conflito. */
export async function loadIndividualPrices(orgId: string, contactId: string): Promise<Scope["individual"]> {
  const items = await prisma.dealProduct.findMany({ where: { organizationId: orgId, deal: { contactId, status: "OPEN" } }, select: { productId: true, unitPrice: true, discount: true } }).catch(() => null);
  const out = new Map<string, GatewayPrice | "conflict">();
  // Falha ao ler os itens do negócio: não dá para saber se há condição individual; nenhum produto tem preço confirmado neste turno.
  if (items === null) { out.set(ALL, "conflict"); return out; }
  for (const i of items) {
    const unitPrice = Number(i.unitPrice), discount = Number(i.discount);
    if (!Number.isFinite(unitPrice) || !Number.isFinite(discount) || unitPrice <= 0) { out.set(i.productId, "conflict"); continue; }
    const prev = out.get(i.productId), cur: GatewayPrice = { unitPrice, discount, source: "individual" };
    if (prev === undefined) out.set(i.productId, cur);
    else if (prev === "conflict" || policyFinalPrice(prev.unitPrice, prev.discount) !== policyFinalPrice(unitPrice, discount)) out.set(i.productId, "conflict");
  }
  return out;
}

export function runWithGatewayPrices<T>(individual: Scope["individual"], fn: () => Promise<T>): Promise<T> {
  return als.run({ individual, missing: new Map() }, fn);
}
/** Produtos que ficaram sem valor confirmado neste turno (id -> nome). */
export const missingPrices = (): Map<string, string> => als.getStore()?.missing ?? new Map();

/** undefined = fora do gateway (quem chama segue o caminho antigo); null = sem preço confirmado para este cliente. */
export function resolveGatewayPrice(productId: string, name: string, base: number, options: unknown, channel: string | null | undefined, record = true): GatewayPrice | null | undefined {
  const s = als.getStore(); if (!s) return undefined;
  const ind = s.individual.get(ALL) ?? s.individual.get(productId);
  const r: GatewayPrice | null = ind === "conflict" ? null : ind ?? pickStrictPrice(base, options, channel);
  if (!r || !(policyFinalPrice(r.unitPrice, r.discount) > 0)) { if (record) s.missing.set(productId, name); return null; }
  return r;
}
