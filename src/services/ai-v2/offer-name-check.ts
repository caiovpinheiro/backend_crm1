/**
 * Conferência de nome de oferta (`offerNameCheck`).
 *
 * Quando a resposta cita um nome de oferta (curso, pós, plano…) logo depois
 * de um termo de oferta da organização (`vocabulary.offerTerms`) e esse nome
 * não existe no catálogo permitido, nas fontes, no que o cliente escreveu nem
 * em `offerNameIgnore`, a frase entra na conferência como afirmação sem fonte.
 *
 * O motor não traz lista de termos: sem `offerTerms` a checagem é inerte, mesmo
 * com `offerNameCheck: "flag"`.
 */

import { foldTerm } from "@/lib/ai-v2/vocabulary";

type Token = { text: string; folded: string; gap: string; capital: boolean };

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}'’]*/gu;
/** Ligações aceitas entre o termo e o nome ("<termo> de Gestão Beta"). */
const INTRO_CONNECTORS = new Set(["de", "da", "do", "das", "dos", "em", "na", "no", "nas", "nos", "para"]);
/** Ligações dentro do nome ("Engenharia de Software"). */
const INNER_CONNECTORS = new Set(["de", "da", "do", "das", "dos"]);
const LIST_CONNECTORS = new Set(["e", "ou"]);
const MIN_WORDS = 2;
const MAX_WORDS = 5;

/** Minúsculas, sem acento, só letras e números separados por um espaço. */
export function foldOfferName(s: string | null | undefined): string {
  return foldTerm(s).replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function tokenize(sentence: string): Token[] {
  const out: Token[] = [];
  let last = 0;
  for (const m of sentence.matchAll(TOKEN_RE)) {
    const idx = m.index ?? 0;
    out.push({
      text: m[0],
      folded: foldOfferName(m[0]),
      gap: sentence.slice(last, idx),
      capital: /^\p{Lu}/u.test(m[0]),
    });
    last = idx + m[0].length;
  }
  return out;
}

/** Pontuação entre duas palavras (fora espaço) quebra a sequência. */
const breaks = (gap: string) => /[^\s]/.test(gap);

function termWords(term: string): { words: string[]; prefix: boolean } | null {
  const prefix = term.trim().endsWith("*");
  const words = foldOfferName(term.replace(/\*+$/, "")).split(" ").filter(Boolean);
  return words.length ? { words, prefix } : null;
}

/** Posição logo após o termo de oferta que começa em `i`, ou -1. */
function termEndAt(tokens: Token[], i: number, terms: Array<{ words: string[]; prefix: boolean }>): number {
  let best = -1;
  for (const t of terms) {
    const n = t.words.length;
    if (i + n > tokens.length) continue;
    let ok = true;
    for (let k = 0; k < n; k++) {
      if (k > 0 && breaks(tokens[i + k].gap)) { ok = false; break; }
      const w = tokens[i + k].folded;
      const last = k === n - 1;
      if (!(w === t.words[k] || (last && t.prefix && w.startsWith(t.words[k])))) { ok = false; break; }
    }
    if (ok) best = Math.max(best, i + n);
  }
  return best;
}

/** Sequência com inicial maiúscula a partir de `start`: [fim, palavras] ou null. */
function capitalRun(tokens: Token[], start: number): { end: number; words: number } | null {
  if (start >= tokens.length || !tokens[start].capital) return null;
  let end = start + 1;
  let words = 1;
  while (end < tokens.length && !breaks(tokens[end].gap)) {
    const t = tokens[end];
    if (t.capital) { end++; words++; continue; }
    if (INNER_CONNECTORS.has(t.folded) && end + 1 < tokens.length && !breaks(tokens[end + 1].gap) && tokens[end + 1].capital) { end++; continue; }
    break;
  }
  return { end, words };
}

const sentencesOf = (reply: string) => reply.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());

const padded = (s: string) => ` ${s} `;

export interface OfferNameCheckInput {
  reply: string;
  /** `vocabulary.offerTerms`. Vazio = nada marca. */
  offerTerms: string[];
  /** Nomes do catálogo permitido. */
  catalogNames: string[];
  /** Fontes de fato (materiais, consultas, cartões, cadastro…). */
  sources: string[];
  /** Mensagens do cliente. */
  clientTexts: string[];
  /** `offerNameIgnore`. */
  ignore?: string[];
}

/** Nomes de oferta citados na resposta que nenhuma fonte sustenta (como escritos na resposta). */
export function unsupportedOfferNames(input: OfferNameCheckInput): string[] {
  const terms = input.offerTerms.map(termWords).filter((t): t is NonNullable<typeof t> => !!t);
  if (terms.length === 0 || !input.reply.trim()) return [];
  const catalog = input.catalogNames.map(foldOfferName).filter(Boolean);
  const ignore = (input.ignore ?? []).map(foldOfferName).filter(Boolean);
  const factText = padded(input.sources.map(foldOfferName).join(" | "));
  const clientText = padded(input.clientTexts.map(foldOfferName).join(" | "));

  const inCatalog = (c: string) => catalog.some((n) => n === c || padded(n).includes(padded(c)) || padded(c).includes(padded(n)));
  const ignored = (c: string) => ignore.some((n) => n === c || padded(c).includes(padded(n)));
  const known = (c: string) => inCatalog(c) || ignored(c) || factText.includes(padded(c)) || clientText.includes(padded(c));

  const out: string[] = [];
  for (const sentence of sentencesOf(input.reply)) {
    const tokens = tokenize(sentence);
    const candidates: Array<{ text: string; start: number; end: number }> = [];
    for (let i = 0; i < tokens.length; i++) {
      let p = termEndAt(tokens, i, terms);
      if (p < 0) continue;
      if (p < tokens.length && !breaks(tokens[p].gap) && INTRO_CONNECTORS.has(tokens[p].folded)) p++;
      // Nome (ou lista de nomes: "A B e C D", "A B, C D") logo após o termo.
      for (let first = true; ; first = false) {
        if (p >= tokens.length || (first && breaks(tokens[p].gap))) break;
        const run = capitalRun(tokens, p);
        if (!run) break;
        if (run.words >= MIN_WORDS && run.words <= MAX_WORDS) {
          candidates.push({ text: tokens.slice(p, run.end).map((t, k) => (k === 0 ? "" : t.gap) + t.text).join(""), start: p, end: run.end });
        }
        const next = run.end;
        if (next < tokens.length && LIST_CONNECTORS.has(tokens[next].folded) && !breaks(tokens[next].gap) && next + 1 < tokens.length && tokens[next + 1].capital) { p = next + 1; continue; }
        if (next < tokens.length && /^\s*,\s*$/.test(tokens[next].gap) && tokens[next].capital) { p = next; continue; }
        break;
      }
    }
    if (candidates.length === 0) continue;
    // Outra instituição na frase: sequência com inicial maiúscula, fora do
    // catálogo, que existe numa fonte ("a pós da Instituição Ômega em Ergonomia Zeta").
    const runs: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      if (i > 0 && !breaks(tokens[i].gap) && tokens[i - 1].capital && tokens[i].capital) continue;
      const run = capitalRun(tokens, i);
      if (!run) continue;
      // A sequência inteira e cada parte entre ligações ("Ergonomia Zeta da Instituição Ômega").
      let part: string[] = [];
      for (const t of [...tokens.slice(i, run.end), null]) {
        if (t && !INNER_CONNECTORS.has(t.folded)) { part.push(t.text); continue; }
        if (part.length >= MIN_WORDS) runs.push(foldOfferName(part.join(" ")));
        part = [];
      }
      if (run.words >= MIN_WORDS) runs.push(foldOfferName(tokens.slice(i, run.end).map((t) => t.text).join(" ")));
    }
    for (const c of candidates) {
      const folded = foldOfferName(c.text);
      if (known(folded)) continue;
      const otherInstitution = runs.some((r) => r !== folded && !inCatalog(r) && factText.includes(padded(r)));
      if (otherInstitution) continue;
      if (!out.includes(c.text)) out.push(c.text);
    }
  }
  return out;
}
