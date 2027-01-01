/**
 * Preço aplicável ao cliente, SÓ no caminho do gateway (o motor atual não passa por aqui). Cada valor devolvido leva `source`.
 *
 * Ordem de prioridade (determinística):
 *   1. approved     item do negócio aberto com desconto aprovado (inerte hoje: ver `classifyDealItem`)
 *   2. adjusted     item cujo par preço/desconto não é o padrão e não bate com nenhuma cota do produto (ajuste individual)
 *   3. team_option  item cujo par bate com uma cota do produto (cota escolhida pela equipe para este cliente)
 *   4. strategy     oferta inicial configurada no agente (`productPolicy.priceChannel`, `priceStartOptions`, `priceStart`: ver `initialOption`)
 *   5. single       produto com uma cota só
 *   6. table        produto sem cotas: preço de tabela
 *   7. sem valor    várias cotas e nenhuma oferta inicial / conflito / falha de leitura: não informa valor
 * Item no padrão (preço de tabela, desconto 0) é só "valor registrado", não condição: é ignorado.
 * A estratégia (oferta inicial, alternativas, limite de desconto) vem da configuração do agente; nada fixo aqui.
 * Nunca cai na primeira cota, nunca usa o "preço final" gravado no negócio.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { prisma } from "@/lib/prisma";
import { pickStrictPrice, policyFinalPrice } from "../ai-v2/product-card";
import type { PriceOption } from "../deal-product-price-sync";

export type PriceSource = "approved" | "adjusted" | "team_option" | "strategy" | "single" | "table";
/** "individual" só existe para quem monta o mapa de itens à mão (testes antigos): o carregador não o produz. */
export type GatewayPrice = {
  unitPrice: number; discount: number; installments?: number;
  /** "presented" = compromisso já assumido com o cliente (vale pelo valor gravado). */
  source: PriceSource | "presented" | "individual";
  /** Nome da opção quando a condição vigente é um compromisso. */
  option?: string | null;
  /** Compromisso divergente do cadastro/da condição do negócio: a equipe precisa saber. */
  notifyTeam?: boolean;
};
/**
 * Estratégia de preço do agente (config.productPolicy). Tudo opcional: ausente = só a oferta inicial, sem limite.
 * `start`: como a oferta inicial é escolhida em cada produto ("named", padrão = pelo nome; "lowest" = a de menor valor entre as que o agente pode usar).
 * `startOptions`: outros nomes de oferta inicial, na ordem, para produtos que não têm a opção de `priceChannel`.
 */
export type PriceStrategy = { alternatives?: string[]; maxDiscountPercent?: number | null; start?: "named" | "lowest"; startOptions?: string[] };
type Scope = {
  individual: Map<string, GatewayPrice | "conflict">;
  /** Sem valor confirmado e registrados para a equipe (item pedido ou enviado). */
  missing: Map<string, string>;
  /** Sem valor confirmado achados em consultas, ainda não registrados. */
  unconfirmed: Map<string, string>;
  strategy: PriceStrategy;
  /** Compromissos de preço por produto (em ordem): estado da negociação desta conversa. String = formato antigo (só o nome). */
  presented: Map<string, Array<Commitment | string>>;
  /** Tudo que as ferramentas revelaram ao modelo neste turno, com valor. */
  revealed: RevealedPrice[];
};
const als = new AsyncLocalStorage<Scope>();
const ALL = "*";
const EPS = 0.005;
const same = (a: number, b: number) => Math.abs(a - b) < EPS;

/** Dentro do caminho do gateway? (fora dele, quem chama segue o caminho antigo) */
export const inGatewayPriceScope = (): boolean => als.getStore() !== undefined;

/** Item de negócio como o carregador o lê. `approved` = desconto aprovado por alguém com alçada (hoje sempre falso: ver `classifyDealItem`). */
export type DealItemInput = { productId: string; unitPrice: unknown; discount: unknown; approved?: boolean };
export type ProductPriceInput = { price: unknown; pricingOptions: unknown };
/** Ajudantes do sincronizador de preço do produto: a mesma noção de "bate com uma cota" da tela de itens do negócio. */
export type PriceHelpers = {
  readPriceOptions: (basePrice: unknown, pricingOptions: unknown) => PriceOption[];
  isRegisteredPrice: (options: PriceOption[], unitPrice: number, discount: number) => boolean;
};

/**
 * Classifica UM item do negócio. `null` = valor registrado (padrão: preço de tabela, desconto 0), não é condição: ignorado.
 * - `approved`: só com `item.approved`. As colunas de aprovação do item (`discount_status` etc.) existem no banco mas não estão no modelo
 *   Prisma, nenhum código as grava e não há valor que signifique "aprovado" definido: o carregador não as lê e esta classe fica inerte.
 * - `team_option`: o par bate com uma cota do produto (mesma regra de `isRegisteredPrice` da rota de itens do negócio).
 * - `adjusted`: qualquer outro par (preço ou desconto editados por quem tem permissão).
 */
export function classifyDealItem(item: { unitPrice: number; discount: number; approved?: boolean }, product: { price: unknown; pricingOptions: unknown }, h: PriceHelpers): Exclude<PriceSource, "strategy" | "single" | "table"> | null {
  const base = Number(product.price);
  const isDefault = Number.isFinite(base) && same(item.unitPrice, base) && same(item.discount, 0);
  if (item.approved) return "approved";
  if (isDefault) return null;
  return h.isRegisteredPrice(h.readPriceOptions(product.price, product.pricingOptions), item.unitPrice, item.discount) ? "team_option" : "adjusted";
}

/** Mapa produto -> condição individual. Um único valor final por produto vale; valores diferentes = conflito. Itens "valor registrado" não entram. */
export function buildIndividualPrices(items: Array<DealItemInput & { product?: ProductPriceInput | null }>, h: PriceHelpers): Map<string, GatewayPrice | "conflict"> {
  const out = new Map<string, GatewayPrice | "conflict">();
  for (const i of items) {
    const unitPrice = Number(i.unitPrice), discount = Number(i.discount);
    if (!Number.isFinite(unitPrice) || !Number.isFinite(discount) || unitPrice <= 0) { out.set(i.productId, "conflict"); continue; }
    // Sem o cadastro do produto não há como saber se o par é padrão ou cota: trata como ajuste (nunca como padrão ignorado).
    const source = i.product ? classifyDealItem({ unitPrice, discount, approved: i.approved }, i.product, h) : i.approved ? "approved" : "adjusted";
    if (source === null) continue;
    const prev = out.get(i.productId), cur: GatewayPrice = { unitPrice, discount, source };
    if (prev === undefined) out.set(i.productId, cur);
    else if (prev === "conflict" || policyFinalPrice(prev.unitPrice, prev.discount) !== policyFinalPrice(unitPrice, discount)) out.set(i.productId, "conflict");
    // Mesmo valor final em dois itens: vale a origem de maior prioridade.
    else if (RANK[source] < RANK[prev.source as PriceSource]) out.set(i.productId, cur);
  }
  return out;
}
const RANK: Record<PriceSource, number> = { approved: 0, adjusted: 1, team_option: 2, strategy: 3, single: 4, table: 5 };

/** Itens dos negócios ABERTOS do contato (com as cotas do produto de cada um). */
export async function loadIndividualPrices(orgId: string, contactId: string): Promise<Scope["individual"]> {
  const items = await prisma.dealProduct.findMany({
    where: { organizationId: orgId, deal: { contactId, status: "OPEN" } },
    select: { productId: true, unitPrice: true, discount: true, product: { select: { price: true, courseConfig: { select: { pricingOptions: true } } } } },
  }).catch(() => null);
  // Falha ao ler os itens do negócio: não dá para saber se há condição individual; nenhum produto tem preço confirmado neste turno.
  if (items === null) return new Map([[ALL, "conflict" as const]]);
  // Importado aqui porque o módulo do sincronizador puxa serviços pesados; as funções usadas são as da rota de itens do negócio.
  const sync = await import("@/services/deal-product-price-sync");
  return buildIndividualPrices(items.map((i) => ({ productId: i.productId, unitPrice: i.unitPrice, discount: i.discount, product: i.product ? { price: i.product.price, pricingOptions: i.product.courseConfig?.pricingOptions } : null })), sync);
}

/**
 * Compromisso de preço: o que o cliente já ouviu ou recebeu vale pelo VALOR gravado, não pelo nome da opção.
 * Nunca piora, nunca some, nunca é concedido sem ter sido dito (quem grava é o turno, só o que saiu na mensagem enviada).
 */
export type Commitment = {
  /** Nome da opção na hora (null = tabela/sem nome). */
  option: string | null;
  finalPrice: number;
  listPrice: number;
  discountPercent: number;
  /** ISO. */
  at: string;
};
/** Estado da negociação desta conversa que quem chama (turno do gateway) carrega e persiste. `string` = formato antigo (só o nome): na leitura o valor vem do cadastro atual. */
export type NegotiationState = { presented?: Record<string /* productId */, Array<Commitment | string>> };
/** O que as ferramentas REVELARAM ao modelo neste turno, com valor. `via`: consulta (facts), próxima alternativa (next) ou cartão (card). */
export type RevealedPrice = { productId: string; commitment: Commitment; via: "facts" | "next" | "card" };

/** Estratégia a partir da política de produto do agente (campos opcionais; ausente = só a oferta inicial, sem limite). */
export const strategyFromPolicy = (productPolicy: { priceAlternatives?: string[]; priceMaxDiscountPercent?: number | null; priceStart?: "named" | "lowest"; priceStartOptions?: string[] } | undefined | null): PriceStrategy => ({ alternatives: productPolicy?.priceAlternatives, maxDiscountPercent: productPolicy?.priceMaxDiscountPercent, ...(productPolicy?.priceStart === "lowest" ? { start: "lowest" as const } : {}), ...(productPolicy?.priceStartOptions?.length ? { startOptions: productPolicy.priceStartOptions } : {}) });
/** Objetivo do agente (texto livre da configuração) ou undefined. O turno do gateway o põe nas instruções. */
export const objectiveOf = (config: { objective?: string } | undefined | null): string | undefined => config?.objective?.trim() || undefined;

export function runWithGatewayPrices<T>(individual: Scope["individual"], fn: () => Promise<T>, strategy: PriceStrategy = {}, negotiation: NegotiationState = {}): Promise<T> {
  const presented = new Map<string, Array<Commitment | string>>(Object.entries(negotiation.presented ?? {}).map(([k, v]) => [k, Array.isArray(v) ? [...v] : []]));
  return als.run({ individual, missing: new Map(), unconfirmed: new Map(), strategy, presented, revealed: [] }, fn);
}
/** Tudo que as ferramentas revelaram ao modelo neste turno (com valor). O turno grava como compromisso só o que saiu na mensagem enviada. */
export const revealedThisTurn = (): RevealedPrice[] => [...(als.getStore()?.revealed ?? [])];
const nowIso = () => new Date().toISOString();
const asCommitment = (option: string | null, f: PriceOptionFact): Commitment => ({ option, finalPrice: f.finalPrice, listPrice: f.listPrice, discountPercent: f.discountPercent, at: nowIso() });
function reveal(productId: string, commitment: Commitment, via: RevealedPrice["via"]): void {
  const s = als.getStore(); if (!s) return;
  if (s.revealed.some((r) => r.productId === productId && r.via === via && r.commitment.finalPrice === commitment.finalPrice && r.commitment.option === commitment.option)) return;
  s.revealed.push({ productId, commitment, via });
}
/** Revela a condição vigente (valor mostrado ao modelo ou ao cliente). Compromisso já existente não é revelado de novo. */
export function revealCurrent(productId: string, p: GatewayPrice, channel: string | null | undefined, via: "facts" | "card"): void {
  if (p.source === "presented") return;
  const option = p.source === "strategy" ? (p.option ?? channel ?? "").trim() || null : null;
  reveal(productId, asCommitment(option, { finalPrice: policyFinalPrice(p.unitPrice, p.discount), listPrice: p.unitPrice, discountPercent: p.discount }), via);
}
/** Produtos que ficaram sem valor confirmado e viram nota para a equipe neste turno (id -> nome): só item pedido ou enviado. */
export const missingPrices = (): Map<string, string> => als.getStore()?.missing ?? new Map();
/** Produtos que as consultas devolveram sem valor confirmado, ainda NÃO registrados para a equipe (id -> nome). */
export const unconfirmedPrices = (): Map<string, string> => als.getStore()?.unconfirmed ?? new Map();
/** Registra para a equipe só estes produtos (os que o cliente pediu ou que foram enviados). Só vale para quem está em `unconfirmedPrices()`. */
export function markPriceMissing(productIds: Iterable<string>): void {
  const s = als.getStore(); if (!s) return;
  for (const id of productIds) { const name = s.unconfirmed.get(id); if (name !== undefined) { s.missing.set(id, name); s.unconfirmed.delete(id); } }
}

/**
 * Limite efetivo: o mais restritivo entre o do agente e o do produto. null = sem limite (só quando NENHUM limite foi configurado).
 * Limite configurado mas ilegível (texto, NaN, negativo) FALHA FECHADO: vale 0 (nenhum desconto novo é apresentado).
 */
export const effectiveDiscountLimit = (...limits: unknown[]): number | null => {
  const l = limits.filter((x) => x !== undefined && x !== null).map((x) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : 0));
  return l.length ? Math.min(...l) : null;
};
const overLimit = (discount: number, limit: number | null) => limit !== null && discount > limit + 1e-9;

const names = (xs: unknown): string[] => (Array.isArray(xs) ? xs.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
/**
 * Nome da oferta inicial DESTE produto, pela estratégia do agente (vale para qualquer produto: só olha as opções cadastradas nele).
 * - "named" (padrão): o primeiro nome configurado que existe no produto (`channel`, depois `startOptions`, na ordem).
 * - "lowest": entre os nomes que o agente pode usar (iniciais + alternativas) e que existem no produto dentro do limite, o de MENOR valor final;
 *   empate fica com o primeiro da ordem configurada. Opção fora dessas listas nunca entra, por mais barata que seja.
 * Nenhum nome configurado existe no produto: devolve `channel` como veio (o comportamento de sempre: uma opção só, tabela ou sem valor).
 */
function initialOption(strategy: PriceStrategy, base: number, options: unknown, channel: string | null | undefined, limit: number | null): string | null | undefined {
  const starts = [...names([channel]), ...names(strategy.startOptions)];
  const fact = (name: string) => { const p = pickStrictPrice(base, options, name); return p && p.source === "channel" ? { name, final: policyFinalPrice(p.unitPrice, p.discount), discount: p.discount } : null; };
  if (strategy.start === "lowest") {
    const seen = new Set<string>();
    let best: { name: string; final: number } | null = null;
    for (const n of [...starts, ...names(strategy.alternatives)]) {
      if (seen.has(key(n))) continue;
      seen.add(key(n));
      const f = fact(n);
      if (!f || !(f.final > 0) || overLimit(f.discount, limit)) continue;
      if (!best || f.final < best.final - 1e-9) best = f;
    }
    return best ? best.name : channel;
  }
  return starts.find((n) => fact(n) !== null) ?? channel;
}

/** Oferta inicial/única/tabela do produto, já filtrada pelo limite. `channel` = nome já resolvido por `initialOption`. */
function strategyPrice(base: number, options: unknown, channel: string | null | undefined, limit: number | null): GatewayPrice | null {
  const r = pickStrictPrice(base, options, channel);
  if (!r) return null;
  const named = r.source !== "table" && !!(channel ?? "").trim();
  const source: PriceSource = r.source === "table" ? "table" : named ? "strategy" : "single";
  if (overLimit(r.discount, limit)) return null;
  return { unitPrice: r.unitPrice, discount: r.discount, ...(r.installments ? { installments: r.installments } : {}), source, ...(named ? { option: (channel as string).trim() } : {}) };
}

export type PriceOptionFact = { finalPrice: number; listPrice: number; discountPercent: number; installments?: number };
type Resolved = PriceOptionFact & { option: string | null; stillAuthorized: boolean };
type Args = { productId: string; name: string; base: number; options: unknown; channel: string | null | undefined; record?: boolean; productMaxDiscountPercent?: number | null };

/**
 * ÚNICO PONTO DE VERDADE da condição vigente (consulta, cartão e "a partir de quanto" leem por aqui).
 * Vigente = a de MENOR valor final entre a condição do negócio (approved/adjusted/team_option) e os compromissos assumidos; empate favorece a do negócio.
 * Sem nenhuma das duas: a oferta inicial da estratégia (`strategy`/`single`/`table`), já filtrada pelo limite.
 * Compromisso vale pelo valor GRAVADO: opção renomeada/removida/com desconto reduzido não altera o que foi dito (e marca `notifyTeam`);
 * se o cadastro (ainda autorizado) passou a dar valor MELHOR, vale o melhor. Condição do negócio pior que um compromisso: vale o compromisso + `notifyTeam`.
 */
function evaluate(s: Scope, a: Args, record: boolean): { price: GatewayPrice | null; commitments: Resolved[]; notify: boolean; limit: number | null; initial: string | null | undefined } {
  const limit = effectiveDiscountLimit(s.strategy.maxDiscountPercent, a.productMaxDiscountPercent);
  const opt = (name: string): PriceOptionFact | null => { const p = pickStrictPrice(a.base, a.options, name); return p && p.source === "channel" ? { finalPrice: policyFinalPrice(p.unitPrice, p.discount), listPrice: p.unitPrice, discountPercent: p.discount, ...(p.installments ? { installments: p.installments } : {}) } : null; };
  const authorized = new Set([...names(s.strategy.alternatives), ...names(s.strategy.startOptions)].map(key));
  const initial = initialOption(s.strategy, a.base, a.options, a.channel, limit);
  const initialKey = key(initial ?? "");
  let notify = false;
  const commitments: Resolved[] = [];
  for (const raw of s.presented.get(a.productId) ?? []) {
    let rec: Commitment | null = null;
    if (typeof raw === "string") { const o = opt(raw); if (o) rec = { option: raw, ...o, at: "" }; }
    else if (raw && Number.isFinite(raw.finalPrice) && raw.finalPrice > 0 && Number.isFinite(raw.listPrice) && raw.listPrice > 0 && Number.isFinite(raw.discountPercent)) rec = raw;
    if (!rec) { notify = true; continue; }
    const cur = rec.option ? opt(rec.option) : null;
    const auth = rec.option === null || (cur !== null && (initialKey === key(rec.option) || authorized.has(key(rec.option))) && !overLimit(cur.discountPercent, limit));
    if (rec.option !== null && (!auth || cur === null || cur.finalPrice > rec.finalPrice + 1e-9)) notify = true;
    const better = cur !== null && auth && cur.finalPrice < rec.finalPrice - 1e-9;
    const f: PriceOptionFact = better ? cur : { finalPrice: rec.finalPrice, listPrice: rec.listPrice >= rec.finalPrice ? rec.listPrice : rec.finalPrice, discountPercent: rec.discountPercent, ...(cur?.installments ? { installments: cur.installments } : {}) };
    commitments.push({ option: rec.option, ...f, stillAuthorized: auth });
  }
  const ind = s.individual.get(ALL) ?? s.individual.get(a.productId);
  const conflicted = ind === "conflict";
  const team = ind && ind !== "conflict" && policyFinalPrice(ind.unitPrice, ind.discount) > 0 ? ind : null;
  const best = commitments.reduce<Resolved | null>((m, c) => (m === null || c.finalPrice < m.finalPrice ? c : m), null);
  let price: GatewayPrice | null = null;
  if (best && (!team || best.finalPrice < policyFinalPrice(team.unitPrice, team.discount))) {
    if (team) notify = true;
    price = { unitPrice: best.listPrice, discount: best.discountPercent, ...(best.installments ? { installments: best.installments } : {}), source: "presented", option: best.option };
    // Valor final preservado ao centavo mesmo se o par lista/desconto gravado não o reproduz.
    if (policyFinalPrice(price.unitPrice, price.discount) !== best.finalPrice) { price.unitPrice = best.finalPrice; price.discount = 0; }
    if (conflicted) notify = true;
  } else if (team) price = team;
  else if (!conflicted) price = strategyPrice(a.base, a.options, initial, limit);
  if (price && !(policyFinalPrice(price.unitPrice, price.discount) > 0)) price = null;
  if (!price) (record ? s.missing : s.unconfirmed).set(a.productId, a.name);
  else if (notify) price = { ...price, notifyTeam: true };
  return { price, commitments, notify, limit, initial };
}

/**
 * undefined = fora do gateway (quem chama segue o caminho antigo); null = sem preço confirmado para este cliente.
 * `record`: true = registra a falta para a equipe agora (item enviado); false = só guarda em `unconfirmedPrices()`.
 * `productMaxDiscountPercent`: limite do cadastro do produto (hoje ninguém o lê: o campo não está no modelo Prisma). Vale o mais restritivo.
 * É a condição vigente (ver `evaluate`). Usada pelo cartão (que revela o valor enviado) e por "a partir de quanto".
 */
export function resolveGatewayPrice(productId: string, name: string, base: number, options: unknown, channel: string | null | undefined, record = true, productMaxDiscountPercent?: number | null, via?: "card" | "facts"): GatewayPrice | null | undefined {
  const s = als.getStore(); if (!s) return undefined;
  const { price } = evaluate(s, { productId, name, base, options, channel, productMaxDiscountPercent }, record);
  if (price && via) revealCurrent(productId, price, channel, via);
  return price;
}

/**
 * Fatos de preço com origem, o que a consulta do gateway devolve ao modelo (campo `priceFacts` de cada produto). NEGOCIAÇÃO PROGRESSIVA:
 * - valor e `source` = condição vigente (ver `evaluate`); `option` quando é compromisso.
 * - `alreadyPresented` = compromissos assumidos, em ordem, pelo valor em vigor. `stillAuthorized: false` = saiu das autorizadas; `notifyTeam` = divergência a avisar.
 * - `next` = NO MÁXIMO UMA alternativa: a próxima da ordem configurada ainda não apresentada, dentro do limite e que não seja mais cara que a vigente.
 *   SÓ com `next: true` (pedido explícito).
 * - `hasMore` = existe alternativa autorizada ainda não apresentada (sem dizer qual nem o valor).
 * - `needsTeam` = o pedido explícito de melhor condição (`next: true`) não tem o que oferecer: só registro do pedido / intervenção humana, sem promessa.
 *   Em consulta comum é sempre falso (não ter alternativas configuradas não é pedido de equipe).
 * A consulta revela a vigente (`revealedThisTurn`, via "facts"); só o turno decide, pela mensagem enviada, o que vira compromisso.
 */
export type PriceFacts = PriceOptionFact & {
  source: PriceSource | "presented" | "individual";
  option?: string;
  alreadyPresented: Array<PriceOptionFact & { option: string | null; stillAuthorized: boolean }>;
  next?: PriceOptionFact & { option: string };
  hasMore: boolean;
  needsTeam: boolean;
  notifyTeam?: boolean;
};
export function gatewayPriceFacts(args: Args & { next?: boolean; reveal?: boolean }): PriceFacts | null | undefined {
  const s = als.getStore();
  if (!s) return undefined;
  const { price, commitments, limit, initial } = evaluate(s, args, args.record ?? true);
  if (!price) return null;
  if (args.reveal !== false) revealCurrent(args.productId, price, args.channel, "facts");
  const finalPrice = policyFinalPrice(price.unitPrice, price.discount);
  const opt = (name: string): PriceOptionFact | null => { const p = pickStrictPrice(args.base, args.options, name); return p && p.source === "channel" ? { finalPrice: policyFinalPrice(p.unitPrice, p.discount), listPrice: p.unitPrice, discountPercent: p.discount, ...(p.installments ? { installments: p.installments } : {}) } : null; };
  const seen = new Set<string>([key(initial ?? ""), ...commitments.map((c) => key(c.option ?? ""))]);
  const candidates: Array<PriceOptionFact & { option: string }> = [];
  for (const alt of s.strategy.alternatives ?? []) {
    if (typeof alt !== "string" || !alt.trim() || seen.has(key(alt))) continue;
    seen.add(key(alt));
    const o = opt(alt);
    if (!o || !(o.finalPrice > 0) || overLimit(o.discountPercent, limit)) continue;
    if (o.finalPrice > finalPrice || (o.finalPrice === finalPrice && o.discountPercent === price.discount)) continue;
    candidates.push({ option: alt.trim(), ...o });
  }
  return {
    finalPrice, listPrice: price.unitPrice, discountPercent: price.discount, source: price.source, ...(price.source === "presented" && price.option ? { option: price.option } : {}),
    ...(price.installments ? { installments: price.installments } : {}),
    alreadyPresented: commitments.map((c) => ({ option: c.option, finalPrice: c.finalPrice, listPrice: c.listPrice, discountPercent: c.discountPercent, ...(c.installments ? { installments: c.installments } : {}), stillAuthorized: c.stillAuthorized })),
    ...(args.next && candidates.length ? { next: candidates[0] } : {}),
    hasMore: candidates.length > 0, needsTeam: !!args.next && candidates.length === 0, ...(price.notifyTeam ? { notifyTeam: true } : {}),
  };
}

/**
 * A alternativa `next` foi entregue ao modelo (pedido explícito): fica revelada (`via: "next"`) e já vale como vigente nas consultas, no cartão e em
 * "a partir de quanto" do MESMO turno. Só vira compromisso gravado se o turno confirmar que o valor saiu na mensagem enviada.
 */
export function revealNext(productId: string, next: PriceOptionFact & { option: string }): void {
  const s = als.getStore(); if (!s) return;
  const c = asCommitment(next.option, next);
  s.presented.set(productId, [...(s.presented.get(productId) ?? []), c]);
  reveal(productId, c, "next");
}
const key = (t: string) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
