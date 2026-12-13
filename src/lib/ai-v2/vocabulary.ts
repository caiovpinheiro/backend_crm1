/**
 * Vocabulário do negócio, lido da configuração do agente.
 *
 * O motor não conhece ramo nenhum: palavra de produto, de condição comercial
 * ou de etapa do processo vem daqui. Sem configuração, todas as listas são
 * vazias e o motor usa só o padrão neutro de cada mecanismo.
 */

import type { V2AgentConfig, V2Vocabulary } from "./types";

const EMPTY: V2Vocabulary = {
  productIgnoreWords: [],
  productCategories: [],
  priceTerms: [],
  conditionTerms: [],
  verifiableTerms: [],
  cardEquivalents: [],
  processSteps: [],
  offerTerms: [],
  offerNameIgnore: [],
  advancedLevelTerms: [],
  completedMarkers: [],
};

const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : [];

/** Vocabulário do agente, sempre com todas as listas (vazias quando não configuradas). */
export function vocabularyOf(config: Pick<V2AgentConfig, "vocabulary"> | null | undefined): V2Vocabulary {
  const v = config?.vocabulary;
  if (!v) return EMPTY;
  return {
    productIgnoreWords: list(v.productIgnoreWords),
    productCategories: (Array.isArray(v.productCategories) ? v.productCategories : [])
      .filter((c) => c && typeof c.name === "string" && c.name.trim())
      .map((c) => ({ name: c.name.trim(), terms: list(c.terms) }))
      .filter((c) => c.terms.length > 0),
    priceTerms: list(v.priceTerms),
    conditionTerms: list(v.conditionTerms),
    verifiableTerms: list(v.verifiableTerms),
    cardEquivalents: (Array.isArray(v.cardEquivalents) ? v.cardEquivalents : []).map(list).filter((g) => g.length >= 2),
    processSteps: list(v.processSteps),
    offerTerms: list(v.offerTerms),
    offerNameIgnore: list(v.offerNameIgnore),
    advancedLevelTerms: list(v.advancedLevelTerms),
    completedMarkers: list(v.completedMarkers),
  };
}

/** Minúsculas, sem acento. */
export function foldTerm(s: string | null | undefined): string {
  return (s ?? "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Padrão (sem âncoras) de um termo já dobrado: espaços viram `\s+`; "*" no
 * fim casa o resto da palavra. Vazio = null.
 */
function termPattern(term: string): string | null {
  const t = foldTerm(term).trim();
  if (!t) return null;
  const prefix = t.endsWith("*");
  const body = (prefix ? t.slice(0, -1) : t).trim();
  if (!body) return null;
  const core = body.split(/\s+/).map(escape).join("\\s+");
  return prefix ? `${core}[\\p{L}\\p{N}]*` : core;
}

/**
 * Regex que acha qualquer dos termos como palavra inteira, para usar em texto
 * já dobrado com `foldTerm`. Sem termo válido = null.
 */
export function termsRegex(terms: string[], flags = "u"): RegExp | null {
  const parts = terms.map(termPattern).filter((p): p is string => !!p);
  if (parts.length === 0) return null;
  // Mais longos primeiro ("pos-graduacao" antes de "pos"). Hífen separa
  // palavras, como espaço: "pos" casa "pos-grad"; termo com hífen também vale.
  parts.sort((a, b) => b.length - a.length);
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join("|")})(?![\\p{L}\\p{N}])`, flags.includes("u") ? flags : `${flags}u`);
}

/** O texto cita algum dos termos (palavra inteira, sem acento nem maiúscula)? */
export function textHasTerm(text: string | null | undefined, terms: string[]): boolean {
  if (!text || terms.length === 0) return false;
  const re = termsRegex(terms);
  return re ? re.test(foldTerm(text)) : false;
}

/** Termos para mostrar num texto (sem o "*" de prefixo). */
export function displayTerms(terms: string[]): string[] {
  return [...new Set(terms.map((t) => t.replace(/\*+$/, "").trim()).filter(Boolean))];
}

/**
 * Categoria de um texto pela lista do vocabulário: a primeira (em ordem de
 * prioridade) cujo termo aparece. Sem categoria = null.
 */
export function categoryOf(text: string | null | undefined, categories: V2Vocabulary["productCategories"]): string | null {
  if (!text) return null;
  const folded = foldTerm(text);
  for (const c of categories) {
    const re = termsRegex(c.terms);
    if (re && re.test(folded)) return c.name;
  }
  return null;
}

/** Categorias citadas no texto, na ordem de prioridade do vocabulário. */
export function categoriesIn(text: string | null | undefined, categories: V2Vocabulary["productCategories"]): string[] {
  if (!text) return [];
  const folded = foldTerm(text);
  return categories.filter((c) => termsRegex(c.terms)?.test(folded)).map((c) => c.name);
}
