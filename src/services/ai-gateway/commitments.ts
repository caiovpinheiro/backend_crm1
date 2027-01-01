/**
 * Compromissos de preço do turno: o que as ferramentas revelaram ao modelo e o que, de fato, foi dito ao cliente.
 * Regra (adendo da espec, itens 4 e 5): só vira compromisso o item cujo valor final aparece na MENSAGEM enviada
 * (mesmo leitor de valores do verificador) ou cujo cartão foi enviado. Alternativa pedida e não dita não é gravada.
 *
 * A lista do que foi revelado vem de `revealedThisTurn()` do price.ts quando ele existe; sem ela, é derivada do resultado das ferramentas do turno.
 */
import { createHash } from "node:crypto";
import { moneyPattern, parseAmount, type OrgMoney } from "@/lib/money";
import * as priceModule from "./price";
import { sameCommitment, type Commitment } from "./conv-state";
import { rewriteMismatchedDaypartWish } from "@/lib/daypart-wish";

const DAYPART_REF = new Date("2026-01-01T18:00:00Z"); // 15h em São Paulo: período da tarde

export type Revealed = { productId: string; commitment: Commitment; via: "facts" | "next" | "card" };
/** `replay`: resultado de uma consulta repetida no turno, devolvido de novo pelo governador; é o de quando a consulta foi feita, não o de agora. */
type UsedLike = { toolName: string; args: unknown; result: unknown; replay?: boolean };

const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const asObj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Valores em dinheiro que um texto cita, só em contexto de dinheiro: símbolo, código ou nome da moeda da organização junto do número.
 * Não conta ano, quantidade, prazo nem percentual soltos. Aceita espaço como separador de milhar. "N x valor" (parcelas) vale como o TOTAL
 * (N vezes o valor); o valor da parcela sozinho não conta. Sem regra de idioma: o que o leitor não alcança (por extenso) vai pela declaração do modelo.
 */
export function amountsIn(text: string, money: OrgMoney): number[] {
  const out: number[] = [];
  const t = text.replace(/(?<![\d.,])(\d{1,3})[ \u00a0](\d{3})(?!\d)/g, "$1$2");
  for (const m of t.matchAll(moneyPattern(money))) {
    const n = parseAmount(m[1] ?? m[2] ?? "");
    if (n === null) continue;
    const before = t.slice(Math.max(0, (m.index ?? 0) - 16), m.index ?? 0);
    const inst = /(\d{1,3})\s*[x×]\s*\p{L}{0,4}\s*$/iu.exec(before);
    out.push(inst ? round2(Number(inst[1]) * n) : n);
  }
  return out;
}

function fromFacts(f: unknown, at: string, option: string | null): Commitment | null {
  const o = asObj(f);
  return o && num(o.finalPrice) ? { option, finalPrice: o.finalPrice, listPrice: num(o.listPrice) ? o.listPrice : o.finalPrice, discountPercent: num(o.discountPercent) ? o.discountPercent : 0, at } : null;
}

/** Derivado do resultado das ferramentas, na ordem em que o modelo as viu. Consulta repetida (`replay`) é resultado antigo: não define a condição do cartão (o cartão do turno grava a própria, em price.ts; ali, cartão de condição já apresentada não é gravado de novo, então um turno refeito do zero depois de liberar a alternativa ficaria sem registro: hoje não acontece, porque alternativa liberada leva a reescrita). */
export function deriveRevealed(used: UsedLike[], at = new Date().toISOString()): Revealed[] {
  const out: Revealed[] = [];
  const latest = new Map<string, Commitment>();
  for (const u of used) {
    const r = asObj(u.result);
    if (!r) continue;
    if (u.toolName === "search_products" && Array.isArray(r.products)) {
      for (const p of r.products) { const po = asObj(p); const c = po ? fromFacts(po.priceFacts, at, null) : null; if (po && typeof po.id === "string" && c) { out.push({ productId: po.id, commitment: c, via: "facts" }); if (!u.replay) latest.set(po.id, c); } }
    } else if (u.toolName === "request_next_price_option") {
      const pid = String(asObj(u.args)?.productId ?? ""), pf = asObj(r.priceFacts), nx = pf ? asObj(pf.next) : null;
      const c = nx && typeof nx.option === "string" ? fromFacts(nx, at, nx.option) : null;
      if (pid && c) { out.push({ productId: pid, commitment: c, via: "next" }); latest.set(pid, c); }
    } else if (u.toolName === "send_offer" && r.ok === true) {
      const pid = String(asObj(u.args)?.productId ?? ""), c = latest.get(pid);
      if (pid && c) out.push({ productId: pid, commitment: c, via: "card" });
    }
  }
  return out;
}

/**
 * O que as ferramentas revelaram neste turno: `revealedThisTurn()` do price.ts mais o derivado do resultado das ferramentas
 * (cobre o que veio do registro durável num reprocessamento, que não passou pela memória do turno). Sem duplicar.
 */
export function revealedNow(used: UsedLike[]): Revealed[] {
  let own: Revealed[] = [];
  const fn = (priceModule as unknown as { revealedThisTurn?: () => Revealed[] }).revealedThisTurn;
  if (typeof fn === "function") { try { own = fn(); } catch { own = []; } }
  const out = [...own];
  for (const d of deriveRevealed(used)) if (!out.some((r) => r.productId === d.productId && r.via === d.via && r.commitment.finalPrice === d.commitment.finalPrice)) out.push(d);
  return out;
}

const optKey = (x: string | null | undefined) => (x ?? "").trim().toLowerCase();
export type Declared = Array<{ produto: string; opcao: string | null }>;

/**
 * Compromissos realmente ditos. Vira compromisso SÓ: o valor final lido na mensagem enviada (leitor endurecido, em contexto de dinheiro) OU o cartão enviado.
 * A declaração do modelo (`condicoes_ditas`) NUNCA concede: é só um sinal. Item declarado E revelado cujo valor não foi lido e sem cartão vai em `declaredUnread`
 * (a equipe é avisada); item declarado que a consulta não revelou vai em `ignored`. O valor vem SEMPRE da consulta. Um por produto: o de menor valor entre os ditos.
 */
export function spokenDetail(revealed: Revealed[], text: string, money: OrgMoney, cardProductIds: Set<string>, declared: Declared = []): { commitments: Array<{ productId: string; commitment: Commitment }>; ignored: string[]; declaredUnread: string[] } {
  const said = amountsIn(text, money);
  const match = (d: Declared[number], r: Revealed) => d.produto === r.productId && optKey(d.opcao) === optKey(r.commitment.option);
  const best = new Map<string, Commitment>();
  const isSpoken = (r: Revealed) => (r.via === "card" && cardProductIds.has(r.productId)) || (r.via !== "card" && said.some((n) => Math.abs(n - r.commitment.finalPrice) < 0.005));
  for (const r of revealed) {
    if (!isSpoken(r)) continue;
    const cur = best.get(r.productId);
    if (!cur || r.commitment.finalPrice < cur.finalPrice) best.set(r.productId, r.commitment);
  }
  const ignored = declared.filter((d) => !revealed.some((r) => match(d, r))).map((d) => `${d.produto}${d.opcao ? `/${d.opcao}` : ""}`);
  const declaredUnread = [...new Set(declared.filter((d) => revealed.some((r) => match(d, r)) && !revealed.some((r) => match(d, r) && isSpoken(r))).map((d) => d.produto))];
  return { commitments: [...best].map(([productId, commitment]) => ({ productId, commitment })), ignored, declaredUnread };
}
export function spokenCommitments(revealed: Revealed[], text: string, money: OrgMoney, cardProductIds: Set<string>, declared: Declared = []): Array<{ productId: string; commitment: Commitment }> {
  return spokenDetail(revealed, text, money, cardProductIds, declared).commitments;
}

/**
 * Impressão (hash) de uma mensagem para reconhecê-la depois, sem guardar o texto. O envio ajusta o texto depois que o gateway o calcula
 * (formatação para o canal; saudação do período do dia corrigida pelo relógio), por isso a impressão ignora pontuação, acento, caixa e espaço
 * e trata qualquer saudação/desejo de período (dia, tarde, noite) como o mesmo termo. Os valores do texto não mudam com esses ajustes.
 */
export function textKey(t: string): string {
  // Mesma troca de saudação que o envio faz (lib/daypart-wish), num horário de referência: o texto antes e depois do envio dá a mesma impressão.
  const n = rewriteMismatchedDaypartWish(t ?? "", DAYPART_REF).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/\b(otim[ao]|boa|bom) (noite|dia|tarde)\b/g, " periodo ")
    .replace(/[^\p{L}\p{N}]/gu, "");
  return createHash("sha256").update(n).digest("hex").slice(0, 32);
}

/** Junta compromissos novos ao que já havia, sem duplicar. */
export function mergePresented(cur: Record<string, Array<Commitment | string>> | undefined, add: Array<{ productId: string; commitment: Commitment }>): Record<string, Array<Commitment | string>> {
  const out: Record<string, Array<Commitment | string>> = Object.fromEntries(Object.entries(cur ?? {}).map(([k, v]) => [k, [...v]]));
  for (const { productId, commitment } of add) {
    const l = out[productId] ?? [];
    if (!l.some((x) => sameCommitment(x, commitment))) out[productId] = [...l, commitment];
  }
  return out;
}

/**
 * O que entrar no `presented` do price.ts. Com o P1 novo (`revealedThisTurn` existe) vai o formato com valor; antes dele, só os nomes das opções.
 */
export function presentedForPrice(presented: Record<string, Array<Commitment | string>> | undefined): never {
  const withValues = typeof (priceModule as unknown as { revealedThisTurn?: unknown }).revealedThisTurn === "function";
  if (!presented) return undefined as never;
  if (withValues) return presented as never;
  return Object.fromEntries(Object.entries(presented).map(([k, v]) => [k, v.flatMap((x) => (typeof x === "string" ? [x] : x.option ? [x.option] : []))])) as never;
}
