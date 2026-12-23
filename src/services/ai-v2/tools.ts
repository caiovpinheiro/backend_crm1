/**
 * Tools de consulta do motor v2.
 * Nenhum domínio de cliente.
 *
 * Reutiliza services da v1 quando possível (RAG, modelos internos) e
 * implementa buscas locais para produtos e CRM. Todas as funções são
 * puros de entrada/saída para facilitar testes.
 */

import { maskFieldValue } from "@/lib/ai-v2/field-mask";
import type { V2FieldMask } from "@/lib/ai-v2/types";
import { prisma } from "@/lib/prisma";
import { moneyFormat, orgMoney } from "@/lib/money";
import { getOrgIdOrThrow } from "@/lib/request-context";
import { retrieveAgentKnowledge } from "@/services/ai/retrieval";
import {
  retrieveRelevantMessageModels,
  type RetrievedMessageModel,
} from "@/services/ai/message-models-retrieval";

import { formatCourseDuration, formatCourseLevel, formatCourseMode } from "@/services/product-messages";

import { pickPolicyPrice, pickPolicyPriceFull, policyFinalPrice } from "./product-card";
import { gatewayPriceFacts, inGatewayPriceScope, resolveGatewayPrice, revealCurrent, revealNext, type GatewayPrice, type PriceFacts, type PriceOptionFact } from "@/services/ai-gateway/price";

function normalizeSearch(s: string | null | undefined): string {
  if (!s) return "";
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Palavras de ligação: não distinguem produto ("de", "em", "e"). */
const SEARCH_STOPWORDS = new Set(["de", "da", "do", "das", "dos", "em", "e", "a", "o", "as", "os", "para", "com", "no", "na", "um", "uma"]);

function scoreTextMatch(haystack: string, query: string): number {
  const q = normalizeSearch(query);
  const h = normalizeSearch(haystack);
  if (!q || !h) return 0;
  if (h.includes(q)) return 100;
  const qWords = q.split(/\s+/).filter((w) => w.length >= 2 && !SEARCH_STOPWORDS.has(w));
  if (qWords.length === 0) return 0;
  // Palavra curta do nome ("E", "DE", "EM") casava dentro de qualquer termo
  // ("gEstao", "pEssoas"): todo produto com " E " no nome empatava e o
  // certo ficava fora do limite. Parcial só entre palavras de 4+ letras.
  const hWords = new Set(h.split(/\s+/).filter((w) => w && !SEARCH_STOPWORDS.has(w)));
  let whole = 0;
  const hits = qWords.filter((w) => {
    if (hWords.has(w)) { whole++; return true; }
    for (const hw of hWords) {
      if (hw.length >= 4 && w.length >= 4 && (hw.includes(w) || w.includes(hw))) return true;
      // Sigla de 3 letras no começo do termo ("ADM" → "administração").
      if (hw.length === 3 && w.startsWith(hw)) return true;
    }
    return false;
  }).length;
  if (hits === 0) return 0;
  return 20 + (hits / qWords.length) * 40 + (whole === qWords.length ? 10 : 0);
}

/**
 * Palavras comuns que, sozinhas, não indicam produto: um produto ativo chamado
 * "teste" casava com "[CPF de teste]" e o cartão dele saía junto do formulário.
 */
const COMMON_NOISE_WORDS = new Set([
  "teste", "testes", "exemplo", "modelo", "padrao", "produto", "produtos", "servico", "servicos", "valor", "valores",
  "preco", "pagamento", "documento", "contato", "cadastro", "formulario", "mensagem",
]);

/** Palavra ignorada do vocabulário (sem acento, minúscula); "*" no fim casa o prefixo. */
function ignoreMatcher(words: string[] | undefined): (w: string) => boolean {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  for (const raw of words ?? []) {
    const t = normalizeSearch(raw.replace(/\*+$/, ""));
    if (!t) continue;
    if (raw.trim().endsWith("*")) prefixes.push(t);
    else exact.add(t);
  }
  return (w) => exact.has(w) || prefixes.some((p) => w.startsWith(p));
}

/**
 * Produtos cujo nome a mensagem cita ("quero Pedagogia"): uma palavra
 * distintiva do nome (5+ letras, fora de `ignoreWords`) aparece inteira
 * na mensagem. `ignoreWords` = palavras do nome que não distinguem um produto
 * de outro (vocabulário do agente; "*" no fim casa o prefixo). Mais de `max` produtos = ambíguo, nenhum. Volta no formato
 * do search_products.
 */
export async function findV2ProductsNamedIn(args: {
  message: string;
  allowedIds?: string[];
  priceChannel?: string;
  max?: number;
  ignoreWords?: string[];
}): Promise<Awaited<ReturnType<typeof searchV2Products>>["products"]> {
  const ignored = ignoreMatcher(args.ignoreWords);
  const words = new Set(normalizeSearch(args.message).split(" ").filter((w) => w.length >= 5));
  if (words.size === 0) return [];
  const orgId = getOrgIdOrThrow();
  const allowedIds = Array.isArray(args.allowedIds) && args.allowedIds.length > 0 ? args.allowedIds : null;
  const rows: Array<{ id: string; name: string }> = await prisma.product.findMany({
    where: { organizationId: orgId, isActive: true, ...(allowedIds ? { id: { in: allowedIds } } : {}) },
    select: { id: true, name: true },
    take: 2000,
  });
  // Todas as palavras distintivas do nome têm de estar na mensagem:
  // "quero Administração" casa "Administração", não "Administração Pública".
  const distinctive = (name: string) => [...new Set(normalizeSearch(name).split(" ").filter((w) => w.length >= 5 && !ignored(w)))];
  const scored = rows
    .map((r) => ({ r, d: distinctive(r.name) }))
    .filter(({ d }) => d.length > 0 && d.every((w) => words.has(w)) && !d.every((w) => COMMON_NOISE_WORDS.has(w)));
  // Um nome contido em outro também citado ("Gestão" e "Gestão Comercial"): fica o mais específico.
  const matched = scored
    .filter(({ d }) => !scored.some((o) => o.d.length > d.length && d.every((w) => o.d.includes(w))))
    .map(({ r }) => r);
  const max = args.max ?? 3;
  if (matched.length === 0 || matched.length > max) return [];
  const found = await searchV2Products({
    query: matched[0].name,
    allowedIds: matched.map((m) => m.id),
    priceChannel: args.priceChannel,
    limit: max,
  });
  // A busca pontua pelo nome do primeiro; os outros citados entram também.
  const byId = new Map(found.products.map((p) => [p.id, p]));
  const rest = matched.filter((m) => !byId.has(m.id));
  for (const m of rest) {
    const one = await searchV2Products({ query: m.name, allowedIds: [m.id], priceChannel: args.priceChannel, limit: 1 });
    for (const p of one.products) byId.set(p.id, p);
  }
  return matched.map((m) => byId.get(m.id)).filter((p): p is NonNullable<typeof p> => !!p);
}

/**
 * Fatos de preço com origem que a consulta do gateway devolve em cada produto (`priceFacts`). Fora do gateway não existe.
 * Mesmos nomes de `PriceFacts` (ver price.ts), mais o valor formatado. Negociação progressiva: traz a condição vigente (`finalPrice`, `source`),
 * as já apresentadas e `hasMore`/`needsTeam`; a próxima alternativa (`next`) só sai por `requestNextPriceOption`.
 */
function formatPriceFacts(f: PriceFacts, fmt: { format: (n: number) => string }) {
  const o = (x: PriceOptionFact) => ({ finalPrice: x.finalPrice, finalPriceFormatted: fmt.format(x.finalPrice), listPrice: x.listPrice, listPriceFormatted: fmt.format(x.listPrice), discountPercent: x.discountPercent, ...(x.installments ? { installments: x.installments } : {}) });
  return {
    ...o(f), source: f.source, ...(f.option ? { option: f.option } : {}),
    alreadyPresented: f.alreadyPresented.map((a) => ({ option: a.option, ...o(a), stillAuthorized: a.stillAuthorized })),
    ...(f.next ? { next: { option: f.next.option, ...o(f.next) } } : {}),
    hasMore: f.hasMore, needsTeam: f.needsTeam, ...(f.notifyTeam ? { notifyTeam: true } : {}),
  };
}

/**
 * Pedido explícito da PRÓXIMA alternativa de preço de um produto (só no gateway; fora dele devolve null). No máximo uma por pedido, na ordem
 * configurada, dentro do limite e nunca mais cara que a condição vigente. Quando há `next`, a opção fica revelada
 * (`revealedThisTurn()` em price.ts, via "next") e vale já como vigente nas consultas, no cartão e em "a partir de quanto" do turno (só vira compromisso se sair na mensagem enviada). Sem `next` e `needsTeam`: nada a oferecer, só registro/equipe.
 * Quem chama (turno do gateway) expõe isto ao modelo como ação e persiste o que foi apresentado.
 */
export async function requestNextPriceOption(args: { productId: string; allowedIds?: string[]; priceChannel?: string }) {
  if (!inGatewayPriceScope()) return null;
  const orgId = getOrgIdOrThrow();
  if (args.allowedIds?.length && !args.allowedIds.includes(args.productId)) return { found: false as const };
  const p = await prisma.product.findFirst({ where: { id: args.productId, organizationId: orgId, isActive: true }, select: { id: true, name: true, price: true, courseConfig: { select: { pricingOptions: true } } } });
  if (!p) return { found: false as const };
  const facts = gatewayPriceFacts({ productId: p.id, name: p.name, base: Number(p.price) || 0, options: p.courseConfig?.pricingOptions, channel: args.priceChannel?.trim() || "", record: false, next: true });
  if (!facts) return { found: true as const, priceFacts: null, note: "No confirmed price for this customer: do not state any amount for this item." };
  if (facts.next) revealNext(p.id, facts.next);
  return { found: true as const, priceFacts: formatPriceFacts(facts, moneyFormat(await orgMoney(orgId))) };
}

export async function searchV2Products(args: {
  query: string;
  type?: "PRODUCT" | "SERVICE";
  allowedIds?: string[];
  limit?: number;
  /**
   * Opção de preço (canal) que o agente usa. Com ela, `price` é o valor
   * dessa opção já com o desconto — o mesmo do cartão do produto — e o de
   * tabela vai em `listPrice`. Sem ela, nada muda.
   */
  priceChannel?: string;
}): Promise<{
  query: string;
  total: number;
  products: Array<{
    id: string;
    name: string;
    sku: string | null;
    type: string;
    unit: string | null;
    price: number | null;
    priceFormatted: string | null;
    /**
     * Dados do cadastro de curso do produto (nível, grau, modalidade,
     * duração), os mesmos do cartão. Só o que está preenchido.
     */
    course?: { level?: string; degree?: string; mode?: string; duration?: string };
    listPrice?: number;
    listPriceFormatted?: string;
    discountPercent?: number;
    /** Só no gateway: fatos de preço com origem e alternativas autorizadas. */
    priceFacts?: ReturnType<typeof formatPriceFacts>;
    description: string | null;
    customFields: Array<{ name: string; label: string; value: string }>;
  }>;
}> {
  const orgId = getOrgIdOrThrow();
  const term = args.query.trim();
  const take = Math.min(Math.max(args.limit ?? 5, 1), 20);

  const allowedIds = Array.isArray(args.allowedIds) && args.allowedIds.length > 0 ? args.allowedIds : null;
  const where: Record<string, unknown> = {
    organizationId: orgId,
    isActive: true,
  };
  if (args.type) where.type = args.type;
  if (allowedIds) where.id = { in: allowedIds };

  const priceChannel = args.priceChannel?.trim() || "";
  const candidates = await prisma.product.findMany({
    where,
    orderBy: { name: "asc" },
    include: {
      customValues: {
        include: {
          customField: { select: { id: true, name: true, label: true, type: true } },
        },
      },
      // Cadastro de curso: sem ele na busca, o agente dizia não ter a duração
      // enquanto o cartão enviado no mesmo turno a mostrava.
      courseConfig: { select: { level: true, grau: true, mode: true, semester: true, pricingOptions: true } },
    },
  });

  const scored = candidates
    .map((p) => {
      const cfText = p.customValues
        .map((v) => `${v.customField.name} ${v.customField.label} ${v.value}`)
        .join(" ");
      // Nome igual à busca vem primeiro; a palavra inteira no nome vem antes
      // de quem só a contém ("Pedagogia" antes de "Psicopedagogia"). Antes
      // todos empatavam, a ordem alfabética cortava o curso pedido no limite
      // e o modelo repetia a busca até o teto.
      const nameNorm = normalizeSearch(p.name);
      const termNorm = normalizeSearch(term);
      const nameBonus = termNorm && nameNorm === termNorm
        ? 200
        : termNorm && ` ${nameNorm} `.includes(` ${termNorm} `)
          ? 50
          : 0;
      const score =
        nameBonus +
        scoreTextMatch(p.name, term) +
        scoreTextMatch(p.sku ?? "", term) +
        scoreTextMatch(p.description ?? "", term) +
        scoreTextMatch(cfText, term) * 0.5;
      return { product: p, score };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, take);

  const fmtMoney = moneyFormat(await orgMoney(getOrgIdOrThrow()));

  return {
    query: term,
    total: scored.length,
    products: scored.map(({ product: p }) => {
      const base = p.price ? Number(p.price) : null;
      const cc = (p as { courseConfig?: { level?: string | null; grau?: string | null; mode?: string | null; semester?: number | null; pricingOptions?: unknown } | null }).courseConfig ?? null;
      const options = cc?.pricingOptions;
      // Mesmo preço do cartão: opção do canal, senão a principal do produto.
      // Gateway: fatos com origem (`priceFacts`); a falta de valor só fica guardada (a equipe é avisada só do item pedido ou enviado).
      const facts = gatewayPriceFacts({ productId: p.id, name: p.name, base: base ?? 0, options, channel: priceChannel, record: false });
      const gw = facts === undefined || facts === null ? facts : { unitPrice: facts.listPrice, discount: facts.discountPercent, ...(facts.installments ? { installments: facts.installments } : {}) };
      const noPrice = gw === null;
      const picked = noPrice ? null : gw ?? (base !== null ? pickPolicyPrice(base, options, priceChannel) : null);
      const final = noPrice ? null : picked ? policyFinalPrice(picked.unitPrice, picked.discount) : base;
      const course = cc
        ? {
            level: formatCourseLevel(cc.level),
            degree: cc.grau?.trim() ?? "",
            mode: formatCourseMode(cc.mode),
            duration: noPrice ? "" : formatCourseDuration({
              level: cc.level,
              semester: cc.semester,
              pricingOptions: options,
              unitPrice: picked?.unitPrice ?? base ?? 0,
              discount: picked?.discount ?? 0,
              catalogPrice: base ?? 0,
            }),
          }
        : null;
      const courseFilled = course ? Object.fromEntries(Object.entries(course).filter(([, v]) => v)) : {};
      return {
        id: p.id,
        name: p.name,
        sku: p.sku,
        type: p.type,
        unit: p.unit,
        price: final,
        priceFormatted: final !== null ? fmtMoney.format(final) : null,
        ...(noPrice ? { priceStatus: "no_confirmed_price_for_this_customer", note: "No confirmed price for this customer: do not state any amount for this item. The team was told." } : {}),
        ...(Object.keys(courseFilled).length > 0 ? { course: courseFilled } : {}),
        ...(picked && picked.discount > 0
          ? { listPrice: picked.unitPrice, listPriceFormatted: fmtMoney.format(picked.unitPrice), discountPercent: picked.discount }
          : {}),
        ...(facts ? { priceFacts: formatPriceFacts(facts, fmtMoney) } : {}),
        description: p.description,
        customFields: p.customValues
          .filter((v) => v.value && v.value.trim())
          .map((v) => ({
            name: v.customField.name,
            label: v.customField.label,
            value: v.value,
          })),
      };
    }),
  };
}

/**
 * Itens do catálogo em ordem de preço final (o mesmo do cartão). A busca por texto ordena por semelhança e corta no
 * limite: por ela não dá para saber qual é o menor ou o maior preço.
 */
export async function listV2ProductsByPrice(args: { order: "lowest" | "highest"; filter?: string; allowedIds?: string[]; priceChannel?: string; limit?: number }) {
  const orgId = getOrgIdOrThrow();
  const allowedIds = args.allowedIds?.length ? args.allowedIds : null;
  const rows = await prisma.product.findMany({
    where: { organizationId: orgId, isActive: true, ...(allowedIds ? { id: { in: allowedIds } } : {}) },
    include: { customValues: { select: { value: true } }, courseConfig: { select: { level: true, grau: true, mode: true, pricingOptions: true } } },
  });
  const plain = (t: string) => t.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const words = plain(args.filter ?? "").split(" ").filter((w) => w.length >= 2 && !SEARCH_STOPWORDS.has(w));
  const fmt = moneyFormat(await orgMoney(orgId));
  const semPreco: string[] = [];
  const gwById = new Map<string, GatewayPrice>();
  const items = rows.flatMap((p) => {
    const c = p.courseConfig, details = [c ? formatCourseLevel(c.level) : "", c?.grau ?? "", c ? formatCourseMode(c.mode) : "", ...p.customValues.map((v) => v.value)].filter(Boolean);
    const gw = resolveGatewayPrice(p.id, p.name, Number(p.price) || 0, c?.pricingOptions, args.priceChannel, false);
    if (gw === null) { semPreco.push(p.name); return []; }
    if (gw) gwById.set(p.id, gw);
    const { unitPrice, discount, installments } = gw ?? pickPolicyPriceFull(Number(p.price) || 0, c?.pricingOptions, args.priceChannel);
    const price = policyFinalPrice(unitPrice, discount), total = installments ? Math.round(price * installments * 100) / 100 : null, text = ` ${plain([p.name, p.sku ?? "", p.description ?? "", ...details].join(" "))} `;
    return price > 0 && words.every((w) => text.includes(` ${w}`)) ? [{ id: p.id, name: p.name, price, priceFormatted: fmt.format(price), ...(total ? { installments, total, totalFormatted: fmt.format(total) } : {}), details: details.join(" · ").slice(0, 200) }] : [];
  }).sort((a, b) => (args.order === "lowest" ? a.price - b.price : b.price - a.price) || a.name.localeCompare(b.name));
  // Parcela menor não é preço menor: com número de parcelas diferente, quem vence no total pode ser outro.
  const byTotal = items.filter((i) => i.total).sort((a, b) => (args.order === "lowest" ? a.total! - b.total! : b.total! - a.total!))[0];
  const split = byTotal && items[0].total && byTotal.total !== items[0].total;
  // Gateway: os valores listados foram revelados (só os devolvidos), pela mesma condição vigente da consulta e do cartão.
  const shown = items.slice(0, Math.min(Math.max(args.limit ?? 5, 1), 10));
  for (const i of shown) { const g = gwById.get(i.id); if (g) revealCurrent(i.id, g, args.priceChannel, "facts"); }
  return { order: args.order, matching: items.length, ...(semPreco.length ? { withoutConfirmedPrice: semPreco.length, note_no_price: "Some items have no confirmed price for this customer and are not ranked; never state an amount for them." } : {}), products: items.slice(0, Math.min(Math.max(args.limit ?? 5, 1), 10)), ...(split ? { firstByTotal: byTotal, note: "price is per installment; products is ordered by installment and firstByTotal wins on the total. Tell the customer both, with installments and totals." } : {}) };
}

/**
 * Busca no contato e no negócio DA CONVERSA — nunca no CRM inteiro.
 *
 * Antes aceitava `scope: "organization"` e devolvia nome, telefone, e-mail e
 * todos os campos personalizados de até 200 contatos: qualquer cliente
 * podia pedir ao agente os dados de outra pessoa. Também ignorava as
 * permissões de campo do agente. Agora só volta o que a config libera
 * (`readableKeys`, no formato "contact.<chave>" / "deal.<chave>").
 *
 * (A relação em Contact/Deal é `customFields`; o código usava
 * `customValues`, que só existe em Product — toda chamada falhava.)
 */
export async function searchV2CrmRecords(args: {
  query: string;
  contactId?: string;
  dealId?: string;
  limit?: number;
  readableKeys?: string[];
  /** Máscara por chave ("contact.<campo>"): o resultado não traz o valor inteiro. */
  masks?: Record<string, V2FieldMask>;
}): Promise<{
  query: string;
  contacts: Array<Record<string, unknown>>;
  deals: Array<Record<string, unknown>>;
}> {
  const orgId = getOrgIdOrThrow();
  const m = (key: string, value: unknown) =>
    value === null || value === undefined ? value : maskFieldValue(String(value), args.masks?.[key]);
  const term = args.query.trim();
  const limit = Math.min(Math.max(args.limit ?? 5, 1), 10);
  const readable = new Set(args.readableKeys ?? []);
  if (!args.contactId && !args.dealId) return { query: term, contacts: [], deals: [] };
  // Chave liberada deste valor: pelo id do campo ou pelo nome/rótulo (a
  // configuração pode guardar o nome; só o id era aceito e o valor sumia).
  const squash = (x: string) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
  const keyOf = (entity: "contact" | "deal", v: any): string | null => {
    const byId = `${entity}.${v.customFieldId}`;
    if (readable.has(byId)) return byId;
    const names = new Set([v.customField?.name, v.customField?.label].filter(Boolean).map((x: string) => squash(x)));
    for (const k of readable) {
      if (k.startsWith(`${entity}.`) && names.has(squash(k.slice(entity.length + 1)))) return k;
    }
    return null;
  };

  const contacts: any[] = args.contactId
    ? await (prisma as any).contact.findMany({
        where: { organizationId: orgId, id: args.contactId },
        take: 1,
        include: { customFields: { include: { customField: { select: { name: true, label: true } } } } },
      })
    : [];

  const matchedContacts = contacts.map((c: any) => {
    const fields = (c.customFields ?? []).filter(
      (v: any) => v.value && String(v.value).trim() && keyOf("contact", v),
    );
    return {
      id: c.id,
      name: c.name,
      ...(readable.has("contact.phone") ? { phone: m("contact.phone", c.phone) } : {}),
      ...(readable.has("contact.email") ? { email: m("contact.email", c.email) } : {}),
      customFields: fields.map((v: any) => ({ label: v.customField.label ?? v.customField.name, value: m(keyOf("contact", v)!, v.value) })),
    };
  });

  const deals: any[] = await (prisma as any).deal.findMany({
    where: {
      organizationId: orgId,
      status: { not: "LOST" },
      ...(args.contactId ? { contactId: args.contactId } : { id: args.dealId }),
    },
    take: 5,
    include: {
      stage: { select: { id: true, name: true } },
      customFields: { include: { customField: { select: { name: true, label: true } } } },
    },
  });

  const matchedDeals = deals
    .map((d: any) => {
      const fields = (d.customFields ?? []).filter(
        (v: any) => v.value && String(v.value).trim() && keyOf("deal", v),
      );
      const cfText = fields.map((v: any) => `${v.customField.name} ${v.value}`).join(" ");
      const score =
        scoreTextMatch(d.title, term) +
        scoreTextMatch(cfText, term) +
        scoreTextMatch(d.stage?.name ?? "", term);
      return {
        id: d.id,
        title: d.title,
        status: d.status,
        value: d.value ? Number(d.value) : null,
        stage: d.stage,
        customFields: fields.map((v: any) => ({ label: v.customField.label ?? v.customField.name, value: m(keyOf("deal", v)!, v.value) })),
        score,
      };
    })
    // Negócio da conversa entra sempre; entre vários, os que casam primeiro.
    .sort((a: any, b: any) => b.score - a.score)
    .slice(0, limit);

  return {
    query: term,
    contacts: matchedContacts,
    deals: matchedDeals.map(({ score: _s, ...rest }: any) => rest),
  };
}

export async function searchV2Knowledge(args: {
  agentId: string;
  apiKey: string;
  query: string;
  allowedDocIds?: string[];
  limit?: number;
  /** "O que ele sabe › Similaridade mínima": trecho abaixo disto não vai ao modelo. */
  minSimilarity?: number;
}): Promise<{
  query: string;
  chunks: Array<{ docId: string; docTitle: string; content: string; distance: number }>;
}> {
  const { chunks } = await retrieveAgentKnowledge(
    args.agentId,
    args.query,
    args.apiKey,
    args.limit ?? 4,
    new Date(),
    args.allowedDocIds,
  );
  const allowedSet = Array.isArray(args.allowedDocIds)
    ? new Set(args.allowedDocIds)
    : null;
  const min = typeof args.minSimilarity === "number" && args.minSimilarity > 0 ? args.minSimilarity : 0;
  const filtered = chunks.filter((c) => (!allowedSet || allowedSet.has(c.docId)) && 1 - c.distance >= min);
  return {
    query: args.query.trim(),
    chunks: filtered.map((c) => ({
      docId: c.docId,
      docTitle: c.docTitle,
      content: c.content,
      distance: c.distance,
    })),
  };
}

export type V2MessageModelSummary = { id: string; name: string; mediaKinds: string[]; content?: string };

function mediaKindOf(mime: string | null, name: string | null): string {
  const t = (mime ?? "").toLowerCase();
  const n = (name ?? "").toLowerCase();
  if (t.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/.test(n)) return "imagem";
  if (t.startsWith("video/") || /\.(mp4|mov|3gp)$/.test(n)) return "vídeo";
  if (t.startsWith("audio/") || /\.(mp3|ogg|opus|m4a|aac)$/.test(n)) return "áudio";
  return "documento";
}

/**
 * Mensagens prontas liberadas para o agente/assunto, com o tipo de mídia
 * anexada. Vai para o prompt: sem isso o modelo só descobria que uma
 * mensagem pronta existia (e tinha vídeo/imagem) se chamasse a busca.
 */
export async function describeV2MessageModels(ids: string[]): Promise<V2MessageModelSummary[]> {
  if (ids.length === 0) return [];
  const { mediaFromTemplateRow } = await import("@/services/ai/message-models-retrieval");
  const { isStorageUrlOfOrg } = await import("@/lib/storage/read-for-send");
  const orgId = getOrgIdOrThrow();
  const rows = await (prisma as any).messageTemplate.findMany({
    where: { organizationId: orgId, id: { in: ids.slice(0, 50) } },
    select: { id: true, name: true, content: true, mediaUrl: true, mediaType: true, mediaName: true, attachments: true },
  });
  return (rows as Array<{ id: string; name: string; content: string | null; mediaUrl: string | null; mediaType: string | null; mediaName: string | null; attachments: unknown }>).map((r) => ({
    id: r.id,
    name: r.name,
    content: (r.content ?? "").slice(0, 1500),
    // Arquivo de outra organização não sai: anunciado, o modelo prometia
    // "vou te enviar o vídeo" e nada chegava.
    mediaKinds: mediaFromTemplateRow(r).filter((m) => isStorageUrlOfOrg(m.url, orgId)).map((m) => mediaKindOf(m.mimeType, m.name)),
  }));
}

/**
 * Trechos dos materiais liberados que contêm um dos textos exatos (links
 * citados na resposta). A busca por significado traz 5 trechos; o trecho
 * com o link nem sempre está entre eles, e o link certo era barrado como
 * "sem fonte". Uma consulta só, por substring.
 */
export async function knowledgeChunksContaining(args: {
  agentId: string;
  needles: string[];
  allowedDocIds?: string[];
  limit?: number;
}): Promise<Array<{ docId: string; docTitle: string; content: string }>> {
  const needles = [...new Set(args.needles.map((n) => n.trim()).filter((n) => n.length >= 8))].slice(0, 5);
  if (needles.length === 0) return [];
  if (Array.isArray(args.allowedDocIds) && args.allowedDocIds.length === 0) return [];
  const orgId = getOrgIdOrThrow();
  const values: unknown[] = [args.agentId, orgId, args.limit ?? 5];
  const likes = needles.map((n) => {
    values.push(`%${n.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    return `c.content ILIKE $${values.length} ESCAPE '\\'`;
  });
  let allowedClause = "";
  if (Array.isArray(args.allowedDocIds)) {
    const ids = args.allowedDocIds.slice(0, 200);
    const placeholders = ids.map((id) => {
      values.push(id);
      return `$${values.length}`;
    });
    allowedClause = ` AND d.id IN (${placeholders.join(", ")})`;
  }
  const rows = await (prisma as unknown as { $queryRawUnsafe: <T>(q: string, ...v: unknown[]) => Promise<T> }).$queryRawUnsafe<
    Array<{ docId: string; title: string; content: string }>
  >(
    `SELECT c."docId" AS "docId", d.title, c.content
       FROM "ai_agent_knowledge_chunks" c
       JOIN "ai_agent_knowledge_docs" d ON d.id = c."docId"
      WHERE d."agentId" = $1 AND d.status = 'READY'
        AND d."organizationId" = $2 AND c."organizationId" = $2
        AND (${likes.join(" OR ")})${allowedClause}
      LIMIT $3`,
    ...values,
  );
  return rows.map((r) => ({ docId: r.docId, docTitle: r.title, content: r.content }));
}

export async function listV2MessageModels(args: {
  query: string;
  allowedIds?: string[];
  limit?: number;
}): Promise<{
  query: string;
  models: RetrievedMessageModel[];
}> {
  const models = await retrieveRelevantMessageModels(args.query, args.limit ?? 3);
  const allowed = args.allowedIds && args.allowedIds.length > 0 ? new Set(args.allowedIds) : null;
  const filtered = allowed ? models.filter((m) => allowed.has(m.id)) : models;
  return {
    query: args.query.trim(),
    models: filtered,
  };
}

const productNamesCache = new Map<string, { at: number; names: string[] }>();
const PRODUCT_NAMES_TTL_MS = 60_000;

/**
 * Nomes dos produtos ativos (os permitidos, ou todos da organização sem lista),
 * para a conferência de nome de oferta. Cache curto por organização e lista:
 * não há consulta nova a cada turno.
 */
export async function listV2ProductNames(args: { allowedIds?: string[] } = {}): Promise<string[]> {
  const orgId = getOrgIdOrThrow();
  const allowedIds = Array.isArray(args.allowedIds) && args.allowedIds.length > 0 ? [...args.allowedIds].sort() : null;
  const key = `${orgId}|${allowedIds ? allowedIds.join(",") : "*"}`;
  const hit = productNamesCache.get(key);
  if (hit && Date.now() - hit.at < PRODUCT_NAMES_TTL_MS) return hit.names;
  const rows: Array<{ name: string }> = await prisma.product.findMany({
    where: { organizationId: orgId, isActive: true, ...(allowedIds ? { id: { in: allowedIds } } : {}) },
    select: { name: true },
    take: 2000,
  });
  const names = rows.map((r) => r.name).filter((n) => n && n.trim());
  if (productNamesCache.size > 200) productNamesCache.clear();
  productNamesCache.set(key, { at: Date.now(), names });
  return names;
}
