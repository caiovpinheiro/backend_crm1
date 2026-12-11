/**
 * Chamada ao LLM para o motor v2.
 * Gera JSON estruturado e valida com Zod; faz 1 retry se inválido.
 * Nenhum domínio de cliente.
 */

import { z } from "zod";
import { tool, type ToolSet } from "ai";
import { greetingFirstNameOnly } from "@/lib/ai-v2/contact-privacy";
import { generateWithTools } from "@/services/ai/provider";
import { stripSystemCacheBreak, SYSTEM_CACHE_BREAK } from "@/services/ai/prompt-cache";
import { getAgentApiKey, getAgentChatKey } from "@/services/ai/agent-key";
import { v2AuxModel, v2FastAuxModel } from "@/lib/ai-v2/models";
import { GROUNDING_FALLBACK_DEFAULT, answersBeforeHandoff, groundingAnswersWithoutHandoff, hasHandoffDestination, noSourceReplyMessage, promisesTeam, agentPromisesHandoff, statesProcedure } from "./no-source";
import { businessHoursText } from "./rules";
import { getOrgIdOrNull, getRequestContext, runWithContext } from "@/lib/request-context";
import { behaviorToTemperature } from "@/lib/ai-v2/response-behavior";
import { messageModelModeFor, messageModelPromptRule } from "@/lib/ai-v2/message-model-mode";
import { sharedContentWords } from "./sent-materials";
import { renderMessage } from "@/lib/ai-v2/message-render";
import {
  ToolCallGovernor,
  normalizeToolCallLimits,
  replayPayload,
  denialPayload,
  type ToolCallLimits,
} from "@/services/ai/tool-governor";
import { vocabularyOf, foldTerm, termsRegex, textHasTerm, displayTerms, categoryOf, categoriesIn } from "@/lib/ai-v2/vocabulary";
import type { V2Vocabulary } from "@/lib/ai-v2/types";
import type {
  V2Action,
  V2AgentConfig,
  V2LLMOutput,
  V2CRMContext,
} from "@/lib/ai-v2/types";
import {
  findV2ProductsNamedIn,
  listV2ProductNames,
  searchV2Products,
  searchV2CrmRecords,
  searchV2Knowledge,
  listV2MessageModels,
  knowledgeChunksContaining,
} from "./tools";
import { knowledgeDocTitleMapByIds } from "@/services/ai/knowledge-docs";
import { describeV2MessageModels, type V2MessageModelSummary } from "./tools";
import { knowledgeDocIdsFor } from "./themes";
import { unsupportedOfferNames } from "./offer-name-check";
import { asksBackOwnData, canonSource, echoesClientText, clientNamesBoundToFacts, hasSearchableQuestion, admittedMissingInstructions, isNearDuplicateReply, repeatFallback, knowledgeChunkTexts, lookupResultTexts, moneyDerivations, percentDerivations, unsupportedFacts, unsupportedFigures, unsupportedHedges, unsupportedMenuPaths, unsupportedQuotedTerms } from "./ground-reply";
import { noteV2Fact, peekV2Fact, sliceWholeChars, traceStep } from "./trace";
import { classifyLlmError, noteAuxDegraded, noteTurnDegraded, noteTurnError, toolErrorCode } from "./turn-error";
import { SensitiveVault } from "./sensitive";
import { boldInstruction, breakInlineSteps } from "./reply-format";
import { markPastDates, tenseMismatches } from "./dates";
import { calendarPromptSection, calendarSourceText } from "./calendar";
import { QUERY_TOOL_NAMES, themePromptText } from "./theme-prompt";
import { REPLY_ENDING_PROMPT, effectiveReplyEnding, hasReplyEnding } from "./reply-ending";
import { CONFUSION_PROMPT } from "./confusion";
import { MAIN_SOURCE_SIMILARITY, WEAK_MATCH_SIMILARITY, knowledgeMinSimilarity } from "./similarity-presets";
import { checkClaimsWithModel, clientDocumentTexts, sameClaim, worthClaimCheck } from "./claim-check";
import { claimTouchesText, dropFlaggedModelText, fragmentIsClaim, modelTextFragments } from "./model-text-guard";
import { activeNotices, noticesForTurn, noticesPromptSection } from "./notices";
import { brHolidayName, isBrazilTimezone, nextBrBusinessDay } from "@/lib/br-holidays";
import { contentStems, isMutilated, isUsableReply, onlyKeptSentences, prescribedReplyMatching, trimDroppedAPart, trimDroppedTheAnswer, tidyTrimmedReply, trimUnsupportedSentences } from "./reply-trim";
import { MATERIAL_ATTACHMENT_LIMITS, attachmentsForDocs, attachmentsPromptSection } from "./material-attachments";
import { humanRequestTerms } from "@/lib/ai-v2/config";
import { defaultV2Counters } from "./limits";
import { voicePromptSection } from "./voice";
import { actionsGuide, allowedActionTypes, allowedFlowIdsFor, allowedMessageModelIdsFor, queryToolRestriction, repairMessageModelId, schedulingGuideOptions, themeToolRestriction, writableFieldsForGuide } from "./action-policy";
import { getLogger } from "@/lib/logger";
import { askedQuestionsSection, bubblesPromptLine, memoryPromptSection, profileAllowsOpinion, profilePromptSection } from "./conversation-profile";

const log = getLogger("ai-v2.llm");

// Frase padrão da conferência (vive em no-source.ts, que também a usa).
export { GROUNDING_FALLBACK_DEFAULT };

const RETURN_PROMISE = /(?<![\p{L}\p{N}])(?:te\s+(?:chamo|chamar|mando|mandar|escrevo|escrever|ligo|procuro|retorno)|volto\s+a\s+(?:falar|te\s+chamar|te\s+escrever)|retomo|retomamos|falo\s+com\s+voc[eê]|falamos|entro\s+em\s+contato)(?![\p{L}\p{N}])/iu;
const WHEN_WORDS = /(?<![\p{L}\p{N}])(?:\d{1,2}\s?h(?:\d{2})?|\d{1,2}:\d{2}|amanh[ãa]|hoje|manh[ãa]|tarde|noite|segunda|ter[çc]a|quarta|quinta|sexta|s[áa]bado|domingo|\d{1,2}\/\d{1,2}|daqui\s+a)(?![\p{L}\p{N}])/iu;

/**
 * Frases da resposta que só confirmam quando o agente volta a falar ("Te
 * chamo amanhã às 9h."). Curtas, com verbo de retorno e marca de tempo, sem
 * valor, percentual, link ou telefone. Com o horário agendado (`at`), a hora
 * e a data citadas têm de ser as dele.
 */
export function schedulingConfirmationSentences(reply: string, at?: string | null): string[] {
  const when = at && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(at) ? { hour: Number(at.slice(11, 13)), min: Number(at.slice(14, 16)), day: Number(at.slice(8, 10)), month: Number(at.slice(5, 7)) } : null;
  const matchesAt = (s: string): boolean => {
    if (!when) return true;
    for (const m of s.matchAll(/(?<![\d/])(\d{1,2})\s?(?:h|:)(\d{2})?(?![\d/])/g)) {
      if (Number(m[1]) !== when.hour || (m[2] && Number(m[2]) !== when.min)) return false;
    }
    for (const m of s.matchAll(/(?<!\d)(\d{1,2})\/(\d{1,2})(?![\d/])/g)) {
      if (Number(m[1]) !== when.day || Number(m[2]) !== when.month) return false;
    }
    return true;
  };
  return reply
    .split(/\n+/)
    .flatMap((l) => l.split(/(?<=[.!?])\s+/))
    .map((s) => s.trim())
    .filter((s) =>
      s &&
      s.split(/\s+/).length <= 14 &&
      RETURN_PROMISE.test(s) &&
      WHEN_WORDS.test(s) &&
      !/R\$|\d+\s?%|https?:\/\/|\d{8,}|\d{4,}[-\s]\d{4}/.test(s) &&
      matchesAt(s),
    );
}

/** Nome sem acento, caixa e pontuação ("Ciências Contábeis 2.0" → "ciencias contabeis 2 0"). */
function foldName(t: string): string {
  return t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/**
 * Texto do cartão de cada produto: o mesmo que o cliente vê (modelo de
 * mensagem de produto da organização + campos do produto). Taxa de
 * matrícula, isenção, parcelas, "de/por" e campanha só existem aí — o
 * search_products traz nome e preço. Sem organização ou com erro, nada.
 */
async function productCardTexts(productIds: string[], priceChannel?: string | null): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const orgId = getOrgIdOrNull();
  const ids = [...new Set(productIds.filter(Boolean))].slice(0, 6);
  if (!orgId || ids.length === 0) return out;
  const { buildV2ProductCard } = await import("./product-card");
  await Promise.all(ids.map(async (id) => {
    const card = await buildV2ProductCard({ organizationId: orgId, productId: id, priceChannel }).catch(() => null);
    if (card?.text?.trim()) out.set(id, card.text.trim());
  }));
  return out;
}

/** Textos de cartão que vieram no resultado de search_products neste turno. */
function searchCardTexts(toolCalls: Array<{ toolName: string; result: unknown }> | undefined): string[] {
  return (toolCalls ?? [])
    .filter((c) => c.toolName === "search_products")
    .flatMap((c) => ((c.result as { products?: Array<{ card?: unknown }> } | null)?.products ?? []))
    .map((p) => (typeof p?.card === "string" ? p.card : ""))
    .filter((t) => t.trim());
}

/** Quantos resultados de search_products levam o texto do cartão (cada cartão lê o produto e o modelo de mensagem). */
const SEARCH_CARD_LIMIT = 3;

/** Pergunta de preço: "quanto fica", "qto fica por mês", "valor", "quanto custa". */
const PRICE_QUESTION = /(?<![\p{L}])(?:quanto|qto|qnto|quantos?)\s+(?:fica|custa|sai|é|e|vou\s+pagar|pago|seria)|(?<![\p{L}])(?:valor|valores|pre[çc]o)(?![\p{L}])/iu;
/** Resposta que foge do valor ("não tenho o valor aqui"). */
const PRICE_DODGE = /n[ãa]o\s+(?:tenho|consigo|sei|posso)[^.!?]{0,50}(?:valor|valores|pre[çc]o)/iu;

/** Termos a mais de preço do vocabulário, como regex sobre texto dobrado. */
function extraPriceRegex(vocab: V2Vocabulary): RegExp | null {
  return termsRegex(vocab.priceTerms);
}

/** Pergunta de preço: o padrão neutro mais os termos do vocabulário. */
function isPriceQuestion(text: string, vocab: V2Vocabulary): boolean {
  if (PRICE_QUESTION.test(text)) return true;
  const extra = extraPriceRegex(vocab);
  return !!extra && extra.test(foldTerm(text));
}

/**
 * A pergunta é de valor mesmo: o padrão neutro ("quanto custa", "valor"), ou
 * um termo de preço do vocabulário quase sozinho ("e a <termo>?"). Termo de
 * preço no meio de outra pergunta ("se eu pagar a <termo> no boleto, demora
 * pra compensar?") não pede o valor: a resposta sem "R$" não foge de nada, e
 * trocá-la pela linha de preço respondia outra coisa.
 */
export function asksForPrice(text: string, vocab: V2Vocabulary): boolean {
  if (PRICE_QUESTION.test(text)) return true;
  const extra = extraPriceRegex(vocab);
  if (!extra || !extra.test(foldTerm(text))) return false;
  const others = [...new Set(contentStems(text))].filter((w) => !extra.test(w));
  return others.length < 2;
}

/**
 * Valor do produto em uma frase, dos campos do catálogo (nome, valor, valor
 * cheio). Nunca a linha do cartão: ela traz emoji e o texto livre do cadastro,
 * e colada sozinha não era resposta.
 */
export function catalogPriceSentence(product: { name: string; priceFormatted?: string | null; listPriceFormatted?: string | null }): string {
  const price = String(product.priceFormatted ?? "").trim();
  const list = String(product.listPriceFormatted ?? "").trim();
  const name = product.name.replace(/[*_~]/g, "").replace(/\s+/g, " ").trim();
  return `${name}: ${list && list !== price ? `de ${list} por ${price}` : price}.`;
}

/**
 * A pessoa diz que JÁ concluiu o produto de nome `productName` ("sou formada
 * em X", "me formei em X", "já fiz X"): o nome casou com o que ela fez, não com
 * o que quer. Marcadores neutros no código; os do negócio vêm de
 * `vocabulary.completedMarkers`.
 */
export function mentionsCompletedCourse(text: string, productName: string, extraMarkers: string[] = []): boolean {
  const name = foldName(productName);
  if (!name || !text) return false;
  const extra = extraMarkers.map((m) => foldName(m).replace(/ /g, "\\s+")).filter(Boolean);
  const marker = `(?:formad[ao]\\s+em|sou\\s+formad[ao]|me\\s+formei|conclu\\w*|ja\\s+fiz|graduad[ao]\\s+em${extra.map((m) => `|${m}`).join("")})`;
  const filler = "(?:(?:em|a|o|na|no|de|do|da)\\s+)*";
  const re = new RegExp(`(?:^|\\s)${marker}\\s+${filler}${name}(?:\\s|$)`);
  return re.test(` ${foldName(text)} `);
}

/** A conversa pede o nível avançado: a mensagem ou o histórico recente citam um termo de `vocabulary.advancedLevelTerms`. */
export function isAdvancedLevelConversation(advancedTerms: string[], ...texts: Array<string | null | undefined>): boolean {
  return texts.some((t) => textHasTerm(t, advancedTerms));
}

/**
 * O produto é do nível avançado (nível/grau do cadastro ou nome citam um termo
 * de `advancedLevelTerms`). Sem nível no cadastro e sem pista no nome: null.
 */
export function isAdvancedLevelProduct(
  product: { name: string; course?: { level?: string; degree?: string } | null },
  advancedTerms: string[],
): boolean | null {
  if (textHasTerm(product.name, advancedTerms)) return true;
  const level = `${product.course?.level ?? ""} ${product.course?.degree ?? ""}`.trim();
  return level ? textHasTerm(level, advancedTerms) : null;
}

/** Produto que a pessoa já concluiu, ou fora do nível que a conversa pede: o nome casou por engano. */
export function productMismatchesIntent(
  product: { name: string; course?: { level?: string; degree?: string } | null },
  texts: Array<string | null | undefined>,
  vocab: Pick<V2Vocabulary, "advancedLevelTerms" | "completedMarkers">,
): "concluido" | "nivel" | null {
  if (texts.some((t) => t && mentionsCompletedCourse(t, product.name, vocab.completedMarkers))) return "concluido";
  if (isAdvancedLevelConversation(vocab.advancedLevelTerms, ...texts) && isAdvancedLevelProduct(product, vocab.advancedLevelTerms) === false) return "nivel";
  return null;
}

/** Resposta que foge do valor: o padrão neutro mais os termos de preço do vocabulário. */
function isPriceDodge(text: string, vocab: V2Vocabulary): boolean {
  if (PRICE_DODGE.test(text)) return true;
  const extra = termsRegex(vocab.priceTerms);
  if (!extra) return false;
  return new RegExp(`nao\\s+(?:tenho|consigo|sei|posso)[^.!?]{0,50}?${extra.source}`, "u").test(foldTerm(text));
}

/** Texto do prompt com os termos de condição do vocabulário, ", a, b" ou vazio. */
function conditionExtra(vocab: V2Vocabulary): string {
  const t = displayTerms(vocab.conditionTerms);
  return t.length > 0 ? `, ${t.join(", ")}` : "";
}

type PrefetchedChunk = { docId: string; docTitle: string; content: string; distance: number; priority?: boolean };
/** Trecho do material do assunto vai inteiro (o comum é cortado em PREFETCH_CHUNK_CHARS). */
const PRIORITY_CHUNK_CHARS = 6000;
const PRIORITY_LIMIT = 2;

const PREFETCH_LIMIT = 5;
const PREFETCH_CHUNK_CHARS = 1500;

function contentWordCount(text: string): number {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4).length;
}

/**
 * Texto da busca: a mensagem do turno; se for um acompanhamento curto
 * ("consegue me enviar?"), junta a pergunta anterior do cliente para a
 * busca ter do que se tratar.
 */
export function knowledgePrefetchQuery(
  userMessage: string,
  previousMessages: Array<{ role: "user" | "assistant"; content: string }> = [],
): string {
  const msg = userMessage.trim();
  if (contentWordCount(msg) >= 3) return msg;
  const lastUser = [...previousMessages].reverse().find((m) => m.role === "user" && m.content.trim());
  return lastUser ? `${lastUser.content.trim()}\n${msg}` : msg;
}

/**
 * Busca na base ANTES do LLM, pelo significado da mensagem (embeddings).
 * Antes o material só entrava se o modelo decidisse chamar
 * `knowledge_search` — e a escolha do que buscar dependia de gatilhos por
 * palavra. Com a pré-busca, "preciso de um comprovante de X" já chega ao
 * modelo junto do material que explica como emitir o documento de X,
 * mesmo sem nenhum termo em comum cadastrado.
 */
/** Liga/desliga a reformulação (AI_V2_QUERY_REWRITE=0 desliga). */
function queryRewriteEnabled(): boolean {
  return (process.env.AI_V2_QUERY_REWRITE ?? "1").trim() !== "0";
}

const MAX_REWRITES = 3;
const MAX_TITLES_IN_REWRITE = 150;

/**
 * Reformula o pedido do cliente em consultas curtas de busca.
 *
 * A busca por significado com a frase crua do cliente ("estão pedindo uma
 * comprovação de que eu sou cliente de vocês") compete com todo o resto da
 * frase; o material que resolve costuma ter um título formal ("Como emitir
 * X"). O modelo recebe os títulos dos materiais liberados e devolve até 3
 * consultas no vocabulário da base. Falha, demora ou JSON inválido → segue
 * só com a frase original.
 */
export async function rewriteKnowledgeQueries(args: {
  model: string;
  apiKey: string;
  userMessage: string;
  previousMessages?: Array<{ role: "user" | "assistant"; content: string }>;
  materialTitles?: string[];
  /** Corta a chamada ao modelo junto com o prazo da reformulação (sem cobrança até 60 s). */
  timeoutMs?: number;
}): Promise<string[]> {
  const recent = (args.previousMessages ?? []).slice(-4)
    .map((m) => `${m.role === "user" ? "Cliente" : "Atendente"}: ${m.content.slice(0, 300)}`)
    .join("\n");
  const titles = (args.materialTitles ?? []).slice(0, MAX_TITLES_IN_REWRITE);
  const system = [
    "Você transforma a mensagem de um cliente em consultas de busca para uma base de conhecimento de atendimento.",
    "Identifique o que o cliente precisa (um documento, um procedimento, uma informação, um problema) e escreva consultas curtas (2 a 8 palavras), no vocabulário que um material de atendimento usaria — termos formais e sinônimos do que o cliente disse com palavras informais.",
    titles.length > 0
      ? `Títulos dos materiais disponíveis (use o vocabulário deles quando algum corresponder ao pedido):\n${titles.map((t) => `- ${t}`).join("\n")}`
      : "",
    `Responda APENAS um JSON: {"queries": ["...", "..."]} com no máximo ${MAX_REWRITES} consultas. Se a mensagem não pede nada que se busque numa base (saudação, agradecimento), responda {"queries": []}.`,
  ].filter(Boolean).join("\n\n");
  const user = recent ? `Conversa recente:\n${recent}\n\nMensagem atual do cliente:\n${args.userMessage}` : args.userMessage;

  const result = await generateWithTools({
    model: args.model,
    apiKey: args.apiKey,
    system,
    messages: [{ role: "user", content: user }] as any,
    temperature: 0,
    maxOutputTokens: 200,
    maxSteps: 1,
    // Com prazo curto, uma tentativa só: retentar em segundo plano depois do
    // corte do chamador geraria mais requisições pagas e gastaria a cota da chave.
    ...(args.timeoutMs ? { timeoutMs: args.timeoutMs, maxAttempts: 1 } : {}),
  });
  const text = result.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const extracted = extractFirstJSONObject(text);
    parsed = extracted ? JSON.parse(extracted) : undefined;
  }
  const queries = (parsed as { queries?: unknown } | undefined)?.queries;
  if (!Array.isArray(queries)) return [];
  return [...new Set(queries.filter((q): q is string => typeof q === "string").map((q) => q.trim()).filter(Boolean))]
    .slice(0, MAX_REWRITES);
}

/** Junta os trechos de várias buscas: um por trecho, o mais próximo primeiro. */
/**
 * Junta os resultados das consultas (frase do cliente + reformulações).
 * O melhor trecho de CADA consulta entra primeiro; o resto completa por
 * distância. Só por distância, uma consulta genérica que casa bem com um
 * material (0,76) tirava o trecho que responde a consulta específica
 * (0,66).
 */
export function mergeChunks(lists: PrefetchedChunk[][], limit: number): PrefetchedChunk[] {
  const keyOf = (c: PrefetchedChunk) => `${c.docId}\u0000${c.content}`;
  const best = new Map<string, PrefetchedChunk>();
  for (const list of lists) {
    for (const c of list) {
      const prev = best.get(keyOf(c));
      if (!prev || c.distance < prev.distance) best.set(keyOf(c), c);
    }
  }
  const picked = new Map<string, PrefetchedChunk>();
  for (const list of lists) {
    const top = [...list].sort((a, b) => a.distance - b.distance)[0];
    if (top && picked.size < limit) picked.set(keyOf(top), best.get(keyOf(top)) ?? top);
  }
  for (const c of [...best.values()].sort((a, b) => a.distance - b.distance)) {
    if (picked.size >= limit) break;
    if (!picked.has(keyOf(c))) picked.set(keyOf(c), c);
  }
  return [...picked.values()].sort((a, b) => a.distance - b.distance);
}

/**
 * Prazo da reformulação da busca: numa sessão real ela levou 31 s. Passado o
 * prazo, busca só com a frase original (que já está buscando em paralelo).
 */
export const REWRITE_TIMEOUT_MS = 3500;

/** Prazo da reformulação: o da configuração do agente (500 a 30000 ms) ou o padrão. */
export function rewriteTimeoutMs(config: Pick<V2AgentConfig, "queryRewriteTimeoutMs">): number {
  const v = config.queryRewriteTimeoutMs;
  return typeof v === "number" && Number.isFinite(v) && v >= 500 && v <= 30000 ? Math.round(v) : REWRITE_TIMEOUT_MS;
}
/** Trecho tão parecido com a pergunta que a reformulação não acrescenta. */
const DIRECT_SEARCH_ENOUGH = 0.65;

function withTimeout<T>(ms: number, p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`tempo esgotado (${Math.round(ms / 1000)} s)`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

const foldTitle = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Materiais que entram primeiro, com o conteúdo inteiro: os vinculados ao
 * assunto escolhido e os cujo título casa com a busca. Pela nota de
 * embedding o material do próprio assunto ficava atrás de um vizinho
 * (0,47 contra 0,61) e cada rodada partia de uma base diferente.
 */
export function priorityDocIds(args: {
  theme: { allowedKnowledgeDocIds?: string[]; knowledgeDocIds?: string[] } | null | undefined;
  allowedDocIds: string[];
  titles: Map<string, string>;
  queries: string[];
}): string[] {
  const allowed = new Set(args.allowedDocIds);
  const out: string[] = [];
  for (const id of [...(args.theme?.allowedKnowledgeDocIds ?? []), ...(args.theme?.knowledgeDocIds ?? [])]) {
    if (allowed.has(id) && !out.includes(id)) out.push(id);
  }
  const folded = args.queries.map(foldTitle).filter(Boolean);
  for (const [id, title] of args.titles) {
    const t = foldTitle(title);
    if (!t || t.length < 6 || !allowed.has(id) || out.includes(id)) continue;
    if (folded.some((q) => q === t || q.includes(t) || (t.includes(q) && q.length >= 12))) out.push(id);
  }
  return out.slice(0, 3);
}

async function prefetchKnowledge(args: {
  agentId: string;
  apiKey: string;
  config: V2AgentConfig;
  themeId?: string;
  materialTitles?: string[];
  /** id → título dos materiais liberados (para o material do assunto entrar primeiro). */
  docTitles?: Map<string, string>;
  userMessage: string;
  previousMessages?: Array<{ role: "user" | "assistant"; content: string }>;
}): Promise<{ query: string; chunks: PrefetchedChunk[]; searched: boolean; best: number | null }> {
  const theme = activeTheme(args.config, args.themeId);
  const docIds = knowledgeDocIdsFor(args.config, theme);
  const query = knowledgePrefetchQuery(args.userMessage, args.previousMessages);
  if (docIds.length === 0) {
    traceStep("base", "Sem materiais liberados para este agente/assunto — não buscou na base");
    noteV2Fact("prefetch", { searchable: hasSearchableQuestion(query), searched: false, reason: "no_docs", docCount: 0, queries: [], found: 0 });
    return { query, chunks: [], searched: false, best: null };
  }
  if (!hasSearchableQuestion(query)) {
    traceStep("base", "Mensagem sem pergunta a buscar (saudação/curta) — não buscou na base");
    noteV2Fact("prefetch", { searchable: false, searched: false, reason: "not_a_question", docCount: docIds.length, queries: [], found: 0 });
    return { query, chunks: [], searched: false, best: null };
  }
  const search = (q: string) =>
    searchV2Knowledge({
      agentId: args.agentId,
      apiKey: args.apiKey,
      query: q,
      allowedDocIds: docIds,
      limit: PREFETCH_LIMIT,
      minSimilarity: knowledgeMinSimilarity(args.config),
    }).catch(() => {
      noteTurnDegraded("kb_error");
      return undefined;
    });
  // A frase original já busca enquanto a reformulação roda (antes esperava).
  const original = search(query);
  let rewrites: string[] = [];
  if (queryRewriteEnabled()) {
    const rewriteMs = rewriteTimeoutMs(args.config);
    const rewriting = withTimeout(rewriteMs, rewriteKnowledgeQueries({
      // Tarefa auxiliar: na OpenAI, com a chave de busca do agente.
      model: v2FastAuxModel(args.config.model),
      apiKey: args.apiKey,
      userMessage: args.userMessage,
      previousMessages: args.previousMessages,
      materialTitles: args.materialTitles,
      timeoutMs: rewriteMs,
    }));
    rewriting.catch(() => undefined);
    // A frase original já achou um trecho forte: não espera a reformulação.
    const direct = await original;
    const directBest = direct?.chunks.length ? Math.max(...direct.chunks.map((c) => 1 - c.distance)) : 0;
    // Pergunta curta ("Primeiro acesso") ou trecho só razoável: a
    // reformulação acha o material certo; com 0,50 ela era pulada e a
    // resposta saía de um material vizinho.
    const shortQuestion = args.userMessage.trim().split(/\s+/).length <= 3;
    if (!shortQuestion && directBest >= DIRECT_SEARCH_ENOUGH) {
      traceStep("base", `A busca direta já achou trecho forte (${directBest.toFixed(2)}) — sem esperar a reformulação`);
    } else {
      try {
        rewrites = await rewriting;
        traceStep("base", rewrites.length > 0
          ? `Busca reformulada: ${rewrites.map((q) => `"${q}"`).join(", ")}`
          : "Reformulação não gerou consultas — busca só com a mensagem");
      } catch (err) {
        // Degradação graciosa: segue com a pergunta original e deixa o rastro.
        const code = classifyLlmError(err) === "llm_timeout" ? "rewrite_timeout" : "rewrite_error";
        noteAuxDegraded("query_rewrite", code, { timeoutMs: rewriteMs });
        traceStep("base", `Reformulação da busca falhou (${err instanceof Error ? err.message : String(err)}) — busca só com a mensagem`);
      }
    }
  }

  try {
    // Frase original + reformulações, em paralelo; fica o melhor de cada trecho.
    const extra = rewrites.filter((q) => q.toLowerCase() !== query.toLowerCase());
    const queries = [query, ...extra];
    // Material do assunto (ou cujo título casa com a busca): os melhores
    // trechos dele entram primeiro, sem depender da nota mínima.
    const priority = priorityDocIds({ theme, allowedDocIds: docIds, titles: args.docTitles ?? new Map(), queries });
    const priorityQuery = queries.find((q) => [...(args.docTitles ?? new Map<string, string>()).entries()].some(([id, t]) => priority.includes(id) && foldTitle(q) === foldTitle(t))) ?? query;
    const prioritySearch = priority.length > 0
      ? searchV2Knowledge({ agentId: args.agentId, apiKey: args.apiKey, query: priorityQuery, allowedDocIds: priority, limit: PRIORITY_LIMIT, minSimilarity: 0 }).catch(() => {
          noteTurnDegraded("kb_error");
          return undefined;
        })
      : Promise.resolve(undefined);
    const [priorityResult, ...results] = await Promise.all([prioritySearch, original, ...extra.map(search)]);
    const priorityChunks: PrefetchedChunk[] = (priorityResult?.chunks ?? []).slice(0, PRIORITY_LIMIT).map((c) => ({ ...c, priority: true }));
    const keyOf = (c: PrefetchedChunk) => `${c.docId}\u0000${c.content}`;
    const taken = new Set(priorityChunks.map(keyOf));
    const others = mergeChunks(results.map((r) => r?.chunks ?? []), PREFETCH_LIMIT).filter((c) => !taken.has(keyOf(c)));
    const chunks = [...priorityChunks, ...others];
    if (priorityChunks.length > 0) traceStep("base", `Material do assunto primeiro, inteiro: ${[...new Set(priorityChunks.map((c) => `"${c.docTitle}"`))].join(", ")}`);
    traceStep("base", chunks.length > 0
      ? `Encontrou ${chunks.length} trecho(s): ${chunks.map((c) => `"${c.docTitle}" (${(1 - c.distance).toFixed(2)}${c.priority ? ", assunto" : ""})`).join(", ")}`
      : `Nenhum trecho relevante em ${docIds.length} material(is)`,
      { queries });
    noteV2Fact("prefetch", {
      searchable: true,
      searched: true,
      docCount: docIds.length,
      queries,
      found: chunks.length,
      bestSimilarity: chunks.length > 0 ? Math.max(...chunks.map((c) => 1 - c.distance)) : null,
      docIds: [...new Set(chunks.map((c) => c.docId).filter(Boolean))],
      // O modelo lê só o começo de cada trecho (PREFETCH_CHUNK_CHARS); o do assunto vai inteiro.
      truncatedDocIds: [...new Set(chunks.filter((c) => c.content.length > (c.priority ? PRIORITY_CHUNK_CHARS : PREFETCH_CHUNK_CHARS)).map((c) => c.docId).filter(Boolean))],
    });
    return {
      query: queries.join(" | "),
      chunks,
      searched: true,
      best: chunks.length > 0 ? Math.max(...chunks.map((c) => 1 - c.distance)) : null,
    };
  } catch (err) {
    noteTurnDegraded("kb_error");
    traceStep("base", `Falha ao buscar na base: ${err instanceof Error ? err.message : String(err)}`);
    noteV2Fact("prefetch", { searchable: true, searched: false, reason: "error", docCount: docIds.length, queries: [query], found: 0 });
    log.warn({ err: err instanceof Error ? err.message : err }, "[ai-v2] pré-busca na base falhou");
    return { query, chunks: [], searched: false, best: null };
  }
}

const v2ActionSchema: z.ZodType<V2Action> = z.object({
  type: z.enum([
    "add_tag",
    "update_field",
    "add_note",
    "create_deal",
    "move_stage",
    "create_activity",
    "send_message_model",
    "send_product",
    "send_whatsapp_template",
    "send_whatsapp_flow",
    "ask_with_options",
    "close_conversation",
    "tabulate_conversation",
    "handoff",
    "set_theme",
    "set_variable",
    "record_knowledge_gap",
    "start_survey",
    "schedule_message",
    "cancel_scheduled",
  ]),
}).passthrough();

function flattenForRender(
  input: Record<string, unknown>,
  prefix = "",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      Object.assign(out, flattenForRender(value as Record<string, unknown>, fullKey));
    } else {
      out[fullKey] = value;
    }
  }
  return out;
}

function activeTheme(config: V2AgentConfig, themeId?: string) {
  if (!themeId) return null;
  return config.themes.find((t) => t.id === themeId) ?? null;
}

export function buildV2ToolSet(args: {
  config: V2AgentConfig;
  context: V2CRMContext;
  agentId: string;
  apiKey: string;
  themeId?: string;
  limits?: ToolCallLimits;
  /** Troca marcadores de dado sensível pelo valor real antes de executar. */
  restoreInput?: (input: unknown) => unknown;
  /** Junta à recusa do governador o que o modelo já tem (ex.: produtos já consultados). */
  denialHint?: (toolName: string) => Record<string, unknown> | undefined;
}): { tools: ToolSet; governor: ToolCallGovernor } {
  const theme = activeTheme(args.config, args.themeId);
  const themeToolIds = themeToolRestriction(theme);
  const allowedDocIds = knowledgeDocIdsFor(args.config, theme);
  // A tela grava os modelos do assunto em `allowedMessageModelIds`;
  // `messageModelIds` é o nome legado. Lendo só o legado a restrição do
  // assunto era ignorada e valia a lista global.
  const allowedModelIds = allowedMessageModelIdsFor(args.config, theme);

  const enabledToolNames = new Set(args.config.enabledTools ?? []);

  // Se nenhum tema nem lista global de tools foi configurada, infere
  // ferramentas de consulta a partir dos dados disponíveis — senão um
  // agente com materiais/produtos/modelos cadastrados fica sem ferramentas
  // quando nenhum assunto casa com a mensagem.
  const defaultToolNames = new Set<string>();
  const docIds = allowedDocIds ?? [];
  if (docIds.length > 0) defaultToolNames.add("knowledge_search");
  const modelIds = allowedModelIds ?? [];
  if (modelIds.length > 0) defaultToolNames.add("list_message_models");
  if (args.config.productPolicy?.enabled) defaultToolNames.add("search_products");
  if (
    args.context.fields.contact.some((f) => f.permissions.includes("read") || f.permissions.includes("cite")) ||
    args.context.fields.deal.some((f) => f.permissions.includes("read") || f.permissions.includes("cite"))
  ) {
    defaultToolNames.add("search_crm_records");
  }

  const limits = args.limits ?? normalizeToolCallLimits({
    maxToolCallsPerRun: args.config.toolGovernor?.maxCallsPerTurn ?? 6,
    maxRepeatsPerTool: args.config.toolGovernor?.maxRepeatsPerTool ?? 2,
  });
  const governor = new ToolCallGovernor(limits);

  // Só as consultas de cada lista contam aqui: liberar uma ação (etiqueta,
  // tarefa) não pode desligar a busca nos materiais.
  const themeQueries = queryToolRestriction(themeToolIds);
  const globalQueries = queryToolRestriction(enabledToolNames);
  function isToolAllowed(toolName: string): boolean {
    if (themeQueries) return themeQueries.has(toolName);
    if (globalQueries) return globalQueries.has(toolName);
    return defaultToolNames.has(toolName);
  }

  // Snapshot do RequestContext no momento em que o tool set é montado
  // (ainda dentro da mesma continuation síncrona do handler/job). O
  // `generateText` do AI SDK executa `tool.execute()` depois de uma
  // ida e volta HTTP à OpenAI — nessa travessia o AsyncLocalStorage
  // pode perder o store (observado em teste real: `knowledge_search`
  // explodia com "organization context ausente" mesmo com o handler
  // corretamente envolto em contexto). Reentrar o ctx aqui garante que
  // `prisma`/`getOrgIdOrThrow()` continuem scoped dentro do tool,
  // independente de como o SDK agenda a chamada.
  const capturedCtx = getRequestContext();

  function wrapTool(
    toolName: string,
    description: string,
    inputSchema: z.ZodTypeAny,
    execute: (input: any) => Promise<unknown>,
  ) {
    if (!isToolAllowed(toolName)) return undefined;
    return tool({
      description,
      inputSchema,
      execute: async (input: unknown) => {
        const decision = governor.decide(toolName, input);
        if (decision.action === "deny") {
          return { ...denialPayload(toolName, decision.reason), ...(args.denialHint?.(toolName) ?? {}) };
        }
        if (decision.action === "replay") {
          return replayPayload(toolName, decision.previousResult);
        }
        if (decision.action === "reuse") return decision.previousResult;
        try {
          const realInput = args.restoreInput ? args.restoreInput(input) : input;
          const result = capturedCtx
            ? await runWithContext(capturedCtx, () => execute(realInput))
            : await execute(realInput);
          governor.record(toolName, input, result);
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // O erro volta ao modelo e vai para o log: sem ids internos. O
          // contexto (tinha ou não organização) fica só no log do servidor.
          log.warn(
            {
              toolName,
              ctxNaMontagem: Boolean(capturedCtx),
              ctxNaFalha: Boolean(getRequestContext()),
              err: msg,
            },
            "[ai-v2] ferramenta falhou",
          );
          noteTurnError(toolErrorCode(toolName));
          const failure = { ok: false as const, error: msg };
          governor.record(toolName, input, failure);
          return failure;
        }
      },
    });
  }

  const tools: ToolSet = {};

  const searchProducts = wrapTool(
    "search_products",
    "Busca produtos ou serviços ativos no catálogo interno. Use antes de responder preço, disponibilidade ou características.",
    z.object({
      query: z.string().min(1).describe("Termo de busca (nome, SKU, descrição, atributo)."),
      type: z.enum(["PRODUCT", "SERVICE"]).optional().describe("Filtro opcional por tipo."),
      limit: z.number().int().min(1).max(20).optional().describe("Máximo de resultados (1-20)."),
    }),
    async (input) => {
      const priceChannel = args.config.productPolicy?.enabled ? args.config.productPolicy.priceChannel : undefined;
      const found = await searchV2Products({
        ...input,
        allowedIds: args.config.productPolicy?.enabled
          ? args.config.productPolicy.allowedProductIds
          : undefined,
        priceChannel,
      });
      // O texto do cartão (valor da primeira parcela, de/por, taxa, campanha) só
      // existe no cartão: sem ele o modelo chutava o valor e a conferência
      // cortava (Pós, 28/11). Vai junto
      // dos primeiros resultados — e, por estar no resultado, vale como fonte.
      if (!args.config.productPolicy?.enabled || found.products.length === 0) return found;
      const top = found.products.slice(0, SEARCH_CARD_LIMIT);
      const cards = await productCardTexts(top.map((p) => p.id), priceChannel).catch(() => new Map<string, string>());
      if (cards.size === 0) return found;
      return {
        ...found,
        cardNote: `card = o texto do cartão que o cliente vê ao receber o produto (send_product). Valores, taxas, parcelas, de/por e campanha${conditionExtra(vocabularyOf(args.config))}: responda por ele, como está.`,
        products: found.products.map((p) => (cards.has(p.id) ? { ...p, card: cards.get(p.id) } : p)),
      };
    },
  );
  if (searchProducts) tools.search_products = searchProducts;

  // Chaves que a config libera para leitura — a tool não devolve nada além.
  const crmReadableKeys = [
    ...args.context.fields.contact
      .filter((f) => f.permissions.includes("read") || f.permissions.includes("cite"))
      .map((f) => `contact.${f.key}`),
    ...args.context.fields.deal
      .filter((f) => f.permissions.includes("read") || f.permissions.includes("cite"))
      .map((f) => `deal.${f.key}`),
  ];
  // Cliente com um negócio só (ou nenhum): o cadastro e o negócio já estão no
  // contexto e a consulta devolveria o mesmo. Oferecida, o modelo consultava a
  // cada mensagem com termos soltos e somava uma ida e volta (segundos).
  const crmAlreadyInContext = (args.context.deals?.length ?? 0) <= 1;
  const searchCrm = crmAlreadyInContext ? undefined : wrapTool(
    "search_crm_records",
    "Consulta o cadastro do cliente desta conversa e os negócios dele. Não busca outras pessoas.",
    z.object({
      query: z.string().min(1).describe("Termo de busca livre."),
      limit: z.number().int().min(1).max(10).optional().describe("Máximo de resultados (1-10)."),
    }),
    async (input) =>
      searchV2CrmRecords({
        query: input.query,
        limit: input.limit,
        // `context.contact` é indexado pelo rótulo do campo — o id vem do bruto.
        contactId: (args.context.contactRaw?.id ?? args.context.contact?.id) as string | undefined,
        dealId: (args.context.selectedDealRaw?.id ?? args.context.selectedDeal?.id) as string | undefined,
        readableKeys: crmReadableKeys,
        masks: Object.fromEntries([
          ...args.config.contextFields.contact.filter((f) => f.mask && f.mask !== "none").map((f) => [`contact.${f.key}`, f.mask!]),
          ...args.config.contextFields.deal.filter((f) => f.mask && f.mask !== "none").map((f) => [`deal.${f.key}`, f.mask!]),
        ]),
      }),
  );
  if (searchCrm) tools.search_crm_records = searchCrm;

  const knowledge = wrapTool(
    "knowledge_search",
    "Busca trechos relevantes na base de conhecimento do agente. Use para fundamentar respostas e evitar inventar dados.",
    z.object({
      query: z.string().min(1).describe("Pergunta ou termo de busca na base."),
      limit: z.number().int().min(1).max(5).optional().describe("Máximo de trechos (1-5)."),
    }),
    async (input) => {
      const found = await searchV2Knowledge({
        agentId: args.agentId,
        apiKey: args.apiKey,
        query: input.query,
        allowedDocIds,
        limit: input.limit,
        minSimilarity: knowledgeMinSimilarity(args.config),
      });
      const tz = args.config.businessHours?.timezone || "America/Sao_Paulo";
      return { ...found, chunks: found.chunks.map((c) => ({ ...c, content: markPastDates(c.content, new Date(), tz) })) };
    },
  );
  if (knowledge) tools.knowledge_search = knowledge;

  const messageModels = wrapTool(
    "list_message_models",
    "Lista modelos de mensagem internos (templates operacionais) relevantes à pergunta. Use para seguir procedimentos já cadastrados.",
    z.object({
      query: z.string().min(1).describe("Assunto ou palavras-chave da mensagem."),
      limit: z.number().int().min(1).max(5).optional().describe("Máximo de modelos (1-5)."),
    }),
    async (input) =>
      listV2MessageModels({
        query: input.query,
        allowedIds: allowedModelIds,
        limit: input.limit,
      }),
  );
  if (messageModels) tools.list_message_models = messageModels;

  return { tools, governor };
}

const v2LLMOutputSchema: z.ZodType<V2LLMOutput> = z.object({
  reply: z.string(),
  theme: z
    .union([z.string(), z.null()])
    .optional()
    .catch(undefined)
    .transform((v) => (typeof v === "string" ? v : undefined)),
  messageModel: z
    .union([
      z.object({
        id: z.unknown().transform((v) => (typeof v === "string" && v.trim() ? v.trim() : null)),
        adapt: z.boolean().optional().default(false),
        variables: z.record(z.string(), z.string()).optional().default({}),
      }),
      z.null(),
    ])
    .optional()
    .transform((v) => {
      if (!v || typeof v !== "object" || v === null) return undefined;
      const id = (v as { id?: string | null }).id;
      if (!id || typeof id !== "string") return undefined;
      return {
        id,
        adapt: (v as { adapt?: boolean }).adapt ?? false,
        variables: (v as { variables?: Record<string, string> }).variables ?? {},
      };
    }),
  flow: z
    .union([
      z.object({
        id: z.unknown().transform((v) => (typeof v === "string" && v.trim() ? v.trim() : null)),
      }),
      z.null(),
    ])
    .optional()
    .transform((v) => {
      if (!v || typeof v !== "object" || v === null) return undefined;
      const id = (v as { id?: string | null }).id;
      if (!id || typeof id !== "string") return undefined;
      return { id };
    }),
  attachments: z
    .unknown()
    .optional()
    .transform((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim()) : undefined)),
  voice: z.boolean().optional().catch(undefined),
  speech: z.union([z.string(), z.null()]).optional().catch(undefined).transform((v) => (typeof v === "string" && v.trim() ? v.trim() : undefined)),
  voiceConsent: z.boolean().nullable().optional().catch(undefined),
  // Campo fora do formato vira o padrão em vez de invalidar a resposta
  // inteira: antes, um `"nome": null` em collected ou um sentimento fora da
  // lista mandava o turno para o fallback de erro (transferência).
  handoff: z.boolean().optional().default(false).catch(false),
  concluded: z.boolean().optional().default(false).catch(false),
  confirmed: z.boolean().nullable().optional().default(null).catch(null),
  outOfScope: z.boolean().optional().default(false).catch(false),
  sentiment: z.enum(["neutral", "dissatisfied", "angry"]).optional().default("neutral").catch("neutral"),
  tabulationId: z
    .union([z.string(), z.null()])
    .optional()
    .catch(undefined)
    .transform((v) => (typeof v === "string" ? v : undefined)),
  collected: z.preprocess(sanitizeCollected, z.record(z.string(), z.string())).optional().default({}),
  reason: z.string().optional().default("").catch(""),
  actions: z.preprocess(sanitizeActions, z.array(v2ActionSchema)).optional().default([]),
}) as unknown as z.ZodType<V2LLMOutput>;

/** Valores simples viram texto; vazio, lista ou objeto são descartados. */
function sanitizeCollected(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string") out[k] = val;
    else if (typeof val === "number" || typeof val === "boolean") out[k] = String(val);
  }
  return out;
}

/** Descarta ações sem tipo conhecido em vez de invalidar a resposta. */
function sanitizeActions(v: unknown): unknown[] {
  if (!Array.isArray(v)) return [];
  return v.filter((a) => v2ActionSchema.safeParse(a).success);
}

/** Objetos `{...}` balanceados do texto, na ordem em que aparecem. */
function jsonObjectCandidates(text: string): string[] {
  const out: string[] = [];
  let firstBrace = text.indexOf("{");
  while (firstBrace !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = firstBrace; i < text.length; i++) {
      const char = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
      } else {
        if (char === '"') {
          inString = true;
        } else if (char === "{") {
          depth++;
        } else if (char === "}") {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
    }
    if (end === -1) {
      firstBrace = text.indexOf("{", firstBrace + 1);
      continue;
    }
    out.push(text.slice(firstBrace, end + 1));
    // Segue depois deste objeto: um `{nome}` solto antes do JSON não pode
    // esconder o objeto de verdade.
    firstBrace = text.indexOf("{", end + 1);
  }
  return out;
}

function extractFirstJSONObject(text: string): string | undefined {
  // Primeiro objeto que é JSON de verdade (não o primeiro par de chaves).
  const candidates = jsonObjectCandidates(text);
  for (const c of candidates) {
    try {
      JSON.parse(c);
      return c;
    } catch {
      /* próximo */
    }
  }
  return candidates[0];
}

/**
 * Lê o JSON da resposta do modelo mesmo quando vem cercado de texto ("Claro!
 * Segue: {...}"), dentro de um bloco ```json no meio da resposta, ou depois
 * de um `{nome}` solto. Entre vários objetos, vence o que tem `reply`.
 */
export function parseV2ModelJson(raw: string): unknown | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const tries: string[] = [];
  let stripped = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  if (stripped.toLowerCase().startsWith("json")) stripped = stripped.slice(4).trim();
  tries.push(stripped);
  for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) tries.push(m[1].trim());
  for (const t of tries) {
    try {
      const v = JSON.parse(t);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {
      /* segue para a extração */
    }
  }
  let firstParsed: unknown | undefined;
  for (const c of jsonObjectCandidates(text)) {
    try {
      const v = JSON.parse(c);
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      if (typeof (v as { reply?: unknown }).reply === "string") return v;
      firstParsed ??= v;
    } catch {
      /* próximo candidato */
    }
  }
  return firstParsed;
}

/** Frase final que é o próximo passo: pergunta curta ou "me avisa por aqui". Sem número, valor nem link. */
const STEP_PHRASE = /(?<![\p{L}])(?:me\s+(?:avisa|chama|conta|fala|manda|diz)|[ée]\s+s[óo]\s+me|pode\s+me\s+chamar|qualquer\s+coisa|fico\s+no\s+aguardo|te\s+espero|bora|vamos\s+(?:garantir|seguir))(?![\p{L}])/iu;
export function closingStepOf(reply: string): string | null {
  const sentences = reply.trim().split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  const last = sentences.at(-1);
  if (!last || sentences.length < 2) return null;
  if (/\d|R\$|https?:\/\//i.test(last) || last.split(/\s+/).length > 20) return null;
  return /\?\s*$/.test(last) || STEP_PHRASE.test(last) ? last : null;
}
export function endsWithStep(reply: string): boolean {
  const sentences = reply.trim().split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  const last = sentences.at(-1) ?? "";
  return /\?\s*$/.test(last) || STEP_PHRASE.test(last);
}

const MALFORMED_REASON = "LLM não retornou JSON válido — fallback de erro aplicado.";

/** Quanto da saída bruta do modelo vai para o log do turno quando o parse falha. */
const RAW_OUTPUT_LOG_CHARS = 4000;

/** Como a chamada terminou: entra no log do turno junto da saída bruta. */
export type V2RawCallInfo = { finishReason?: string; steps?: number; toolCalls?: number; /** Por que a normalização (2ª chamada) não deu JSON. */ coerceWhy?: string };

function rawOutputForLog(rawText: string, info: V2RawCallInfo = {}): NonNullable<V2LLMOutput["rawOutput"]> {
  return {
    text: sliceWholeChars(rawText, RAW_OUTPUT_LOG_CHARS),
    length: rawText.length,
    ...(info.finishReason ? { finishReason: info.finishReason } : {}),
    ...(info.steps !== undefined ? { steps: info.steps } : {}),
    ...(info.toolCalls !== undefined ? { toolCalls: info.toolCalls } : {}),
  };
}

function buildErrorFallbackOutput(config: V2AgentConfig, rawText: string, info: V2RawCallInfo = {}): V2LLMOutput {
  const fallback = config.fallback?.error?.message ?? config.fallback?.noSource?.message;
  const reply = fallback || "Não consegui processar sua mensagem. Vou transferir para um atendente.";
  // A saída bruta vai junto: sem ela não dá para saber se veio vazia, cortada
  // ou com texto em volta do JSON.
  log.warn(
    { textLength: rawText.length, raw: sliceWholeChars(rawText, RAW_OUTPUT_LOG_CHARS), ...info },
    "[ai-v2] LLM não retornou JSON válido. Fallback de erro aplicado.",
  );
  return {
    rawOutput: rawOutputForLog(rawText, info),
    reply,
    handoff: true,
    concluded: false,
    confirmed: null,
    outOfScope: false,
    sentiment: "neutral",
    collected: {},
    reason: MALFORMED_REASON,
    actions: [{ type: "handoff" }],
  };
}

function buildInvalidJsonFallbackOutput(config: V2AgentConfig, rawText: string, info: V2RawCallInfo = {}): V2LLMOutput {
  const cleaned = rawText.trim();
  if (!cleaned) {
    return buildErrorFallbackOutput(config, rawText, info);
  }
  // JSON quebrado (cortado, fora do schema) não pode virar mensagem para o
  // cliente — iria o `{"reply": ...` cru. Só texto livre de verdade vira reply.
  if (/^[\s`]*(json)?[\s`]*[{[]/i.test(cleaned) || /"reply"\s*:/.test(cleaned)) {
    return buildErrorFallbackOutput(config, rawText, info);
  }
  log.warn(
    { textLength: cleaned.length, raw: sliceWholeChars(cleaned, RAW_OUTPUT_LOG_CHARS), ...info },
    "[ai-v2] LLM não devolveu JSON válido. Usando texto livre como reply.",
  );
  return {
    reply: cleaned.slice(0, 2000),
    handoff: false,
    concluded: false,
    confirmed: null,
    outOfScope: false,
    sentiment: "neutral",
    collected: {},
    // O motivo vai na decisão do turno: as ações do turno se perdem aqui, e
    // dá para ver se a 2ª chamada (normalização) falhou ou nem rodou.
    reason: `LLM devolveu texto livre — resposta usada como reply; schema ignorado${info.coerceWhy ? `; ${info.coerceWhy}` : ""}.`,
    actions: [],
    rawOutput: rawOutputForLog(rawText, info),
  };
}

/**
 * Última tentativa de normalizar texto livre do LLM em JSON válido.
 * Roda um passo extra sem tools, pedindo apenas para reformatar o rascunho
 * no schema obrigatório. Usado como rede de segurança genérica.
 */
async function coerceV2OutputFromRawText(args: {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  rawText: string;
  model: string;
  apiKey: string;
  responseBehavior: V2AgentConfig["responseBehavior"];
  maxOutputTokens?: number;
  jsonMode?: boolean;
}): Promise<{
  output?: V2LLMOutput;
  inputTokens: number;
  outputTokens: number;
  /** Por que a normalização não deu certo (ou o que ela descartou). */
  why?: string;
}> {
  const correctorSystem = [
    args.system,
    "",
    "# NORMALIZAÇÃO FINAL",
    "A resposta acima foi gerada em texto livre. Reescreva-a como um objeto JSON válido no formato exigido, sem alterar o conteúdo do 'reply'. Preencha os campos: handoff, concluded, confirmed, outOfScope, collected, reason, actions. Não inclua texto fora do JSON.",
  ].join("\n\n");

  const correctorMessages = [...args.messages, { role: "assistant" as const, content: args.rawText }];
  try {
    const result = await generateWithTools({
      model: args.model,
      apiKey: args.apiKey,
      system: correctorSystem,
      messages: correctorMessages as any,
      temperature: behaviorToTemperature(args.responseBehavior),
      maxOutputTokens: args.maxOutputTokens ?? responseLengthToMaxTokens("medium"),
      maxSteps: 1,
      jsonMode: args.jsonMode,
    });

    const parsed = parseV2ModelJson(result.text);

    const validated = parsed ? v2LLMOutputSchema.safeParse(parsed) : undefined;
    if (validated?.success) {
      return { output: validated.data as V2LLMOutput, inputTokens: result.inputTokens, outputTokens: result.outputTokens };
    }
    const issue = validated && !validated.success ? validated.error.issues[0] : undefined;
    return {
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      why: !parsed ? "a 2ª chamada também não devolveu JSON" : `a 2ª chamada devolveu JSON fora do formato (${issue ? `${issue.path.join(".") || "raiz"}: ${issue.message}` : "?"})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ err: msg }, "[ai-v2] Falha na normalização de JSON");
    return { inputTokens: 0, outputTokens: 0, why: `a 2ª chamada falhou (${msg.slice(0, 120)})` };
  }
}

export async function callV2LLMTest(
  agentId: string,
  config: V2AgentConfig,
  userMessage: string,
  previousMessages: Array<{ role: "user" | "assistant"; content: string }> = [],
  context?: V2CRMContext,
  themeId?: string | null,
  stage = "active",
  opts: { humanRequestWithQuestion?: boolean } = {},
): Promise<{
  output: V2LLMOutput;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  governorStats: { totalCalls: number; replays: number; denials: number; limitHit: boolean };
  toolCalls: Array<{ toolName: string; args: unknown; result: unknown }>;
  wasExpanded: boolean;
  systemPrompt: string;
}> {
  const ctx: V2CRMContext = context ?? {
    contact: null,
    deals: [],
    selectedDeal: null,
    fields: config.contextFields,
  };
  const theme = themeId ? config.themes.find((t) => t.id === themeId) : undefined;
  const result = await callV2LLM({
    agentId,
    config,
    context: ctx,
    userMessage,
    stage,
    themeId: theme?.id,
    themeInstructions: theme
      ? themePromptText(theme)
      : undefined,
    previousMessages,
    humanRequestWithQuestion: opts.humanRequestWithQuestion === true,
    // Teste: como numa conversa em que o cliente já aceitou áudio.
    voiceSection: voicePromptSection({ config, counters: { ...defaultV2Counters(), voiceConsent: "granted" }, clientAudioThisTurn: false, autonomous: true, hasKey: true }),
  });
  return result;
}

function isBadRequest(err: unknown): boolean {
  const e = (err && typeof err === "object" ? err : {}) as { statusCode?: unknown; status?: unknown };
  return e.statusCode === 400 || e.status === 400;
}

/**
 * O que o agente não responde. Antes o escopo configurado nem chegava ao
 * prompt: o agente fazia conta e explicava programação no atendimento.
 */
export function scopeInstruction(config: V2AgentConfig): string {
  const lines = [
    "Você só atende o que é do atendimento desta empresa: os assuntos, materiais, calendário e dados do cliente listados abaixo.",
    `Não responda o que é de fora — contas e cálculos, conhecimentos gerais, programação, ${profileAllowsOpinion(config) ? "opiniões sobre assuntos de fora (comentar a escolha do cliente, sem inventar característica, pode)" : "opiniões"}, dados internos da empresa (como número de clientes ou faturamento). Diga em uma frase, com gentileza, que aqui só pode ajudar com o atendimento e volte ao que o cliente precisa.`,
    "Se a mensagem mistura as duas coisas, responda só a parte do atendimento e diga em meia frase que o resto não é com você. Mensagem só de fora: outOfScope=true.",
  ];
  const custom = config.scope?.message?.trim();
  if (custom) lines.push(`Para recusar, use esta mensagem: "${custom}"`);
  const forbidden = (config.scope?.forbidden ?? []).map((f) => f.subject).filter(Boolean);
  if (forbidden.length > 0) lines.push(`Assuntos que você não trata (transfira): ${forbidden.join("; ")}.`);
  return lines.join("\n");
}

/**
 * Mensagem que veio de áudio transcrito ou imagem lida automaticamente: a
 * transcrição pode errar. Com "confirmar entendimento" ligado, o agente
 * confirma o pedido quando ele está ambíguo; claro, responde direto.
 */
export function mediaUnderstandingNote(config: V2AgentConfig, userMessage: string): string {
  const fromMedia = /\[(Áudio do cliente, transcrito|Imagem enviada pelo cliente)/.test(userMessage);
  if (!fromMedia) return "";
  const confirm = config.media?.confirmUnderstanding !== false;
  return [
    "# Mídia do cliente",
    "Parte da mensagem do cliente veio de áudio transcrito ou de imagem lida automaticamente (marcada entre colchetes). Trate o conteúdo como o que o cliente disse ou mostrou.",
    confirm
      ? "A transcrição pode ter erros: se o pedido estiver ambíguo ou parecer cortado, confirme em uma frase o que entendeu antes de agir; se estiver claro, responda direto."
      : "",
  ].filter(Boolean).join("\n");
}

/**
 * Data e hora atuais no fuso do agente. Sem isto o modelo não sabe o que é
 * "o próximo", "este mês" ou "ainda dá tempo" e, com as datas nos trechos,
 * mandava o cliente procurar a data sozinho.
 */
export function currentDateLine(timezone: string | undefined, now: Date = new Date()): string {
  const tz = timezone || "America/Sao_Paulo";
  let text: string;
  try {
    text = new Intl.DateTimeFormat("pt-BR", {
      timeZone: tz, weekday: "long", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
    }).format(now);
  } catch {
    text = now.toISOString();
  }
  return `Agora é ${text} (${tz}). Use esta data para interpretar "hoje", "próximo(a)", "este mês" e prazos. Datas marcadas "(já passou)", nos trechos ou no calendário, já aconteceram: não as apresente como próximas e só cite se o cliente perguntar por elas. Data depois de hoje ainda vai acontecer: fale dela no futuro ("será", "acontece em"), nunca como já realizada. Se a data pedida não está no calendário nem nos trechos, diga que não tem essa data; não deduza.${businessDayNote(tz, now)}`;
}

/**
 * Próximo dia útil (fuso do Brasil): sem isso o modelo contava só sábado e
 * domingo e mandava pagar num feriado ("próximo dia útil, 12/10").
 */
export function businessDayNote(tz: string, now: Date = new Date()): string {
  if (!isBrazilTimezone(tz)) return "";
  let today: string;
  try {
    today = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return "";
  }
  const next = nextBrBusinessDay(today);
  const label = (isoDate: string) => {
    const d = new Date(`${isoDate}T12:00:00Z`);
    const weekday = new Intl.DateTimeFormat("pt-BR", { timeZone: "UTC", weekday: "long" }).format(d);
    return `${weekday}, ${isoDate.slice(8, 10)}/${isoDate.slice(5, 7)}`;
  };
  // Feriados entre hoje e o próximo dia útil (o motivo de ele não ser amanhã).
  const skipped: string[] = [];
  for (let d = new Date(`${today}T12:00:00Z`); ; ) {
    d = new Date(d.getTime() + 86_400_000);
    const isoDate = d.toISOString().slice(0, 10);
    if (isoDate >= next) break;
    const name = brHolidayName(isoDate);
    if (name) skipped.push(`${label(isoDate)} é feriado (${name})`);
  }
  const todayHoliday = brHolidayName(today);
  return ` ${todayHoliday ? `Hoje é feriado (${todayHoliday}). ` : ""}Próximo dia útil: ${label(next)}${skipped.length ? ` — ${skipped.join("; ")}` : ""}. Para "próximo dia útil", use esta data; não calcule outra.`;
}

/** Quanto emoji usar. Padrão "nenhum": era o comportamento antes do parâmetro. */
export function emojiInstruction(level: V2AgentConfig["emojis"]): string {
  switch (level) {
    case "light":
      return "Use poucos emojis (1 ou 2 por mensagem) para acolher ou destacar o principal, escolhidos conforme o conteúdo. Não use em reclamação, cobrança ou assunto delicado.";
    case "moderate":
      return "Use emojis para deixar a mensagem calorosa e fácil de ler, inclusive como marcadores de tópicos (por exemplo 📅 datas, 💰 valores, ✅ confirmações, 👉 próximo passo), até uns 4 por mensagem, variando conforme o conteúdo. Não use em reclamação, cobrança ou assunto delicado.";
    case "none":
    default:
      return "Não use emojis; tire emojis e marcadores decorativos do material.";
  }
}

function responseLengthToMaxTokens(length: V2AgentConfig["responseLength"]): number {
  // Rede de segurança com folga para a saída estruturada completa
  // (reply + theme + reason + actions). O controle real de tamanho vem
  // da instrução no system prompt.
  switch (length) {
    // 600 cortava por length um passo a passo completo (que não conta para
    // o limite de "curta") e a chamada era refeita com 2000.
    case "short":
      return 900;
    case "long":
      return 2000;
    case "medium":
    default:
      return 1000;
  }
}

// "Curta" antes dizia "curtas e diretas": o modelo cortava contexto e
// soava seco ("siga os passos que passei"). Tamanho é quanto explicar,
// nunca deixar de responder o que o cliente precisa.
function responseLengthInstruction(length: V2AgentConfig["responseLength"]): string {
  switch (length) {
    case "short":
      return "Respostas enxutas, mas completas: o que o cliente precisa saber ou fazer, sem rodeios, em frases naturais (ideal: até 2 parágrafos). Um passo a passo completo não conta para esse limite.";
    case "long":
      return "Pode responder com mais detalhes e explicações quando ajudarem o cliente: o porquê de cada passo, o que ele vai ver, o que fazer se algo der diferente.";
    case "medium":
    default:
      return "Responda de forma equilibrada: a informação ou o passo a passo completo, com uma ou duas frases de contexto quando ajudarem o cliente a entender o que fazer.";
  }
}

/**
 * Regras fixas de comportamento, uma vez cada. Antes estavam espalhadas em
 * sete lugares, algumas depois do exemplo de JSON, e se contradiziam sobre
 * o que fazer sem fonte (transferir, ignorar ou dizer que não tem).
 */
const SOURCES_GUIDE =
  "Responda com o que está nos trechos da base, no calendário, nos dados do cliente e nas informações fixas da empresa. Não complete com prazos, datas, valores, condições, canais, etapas nem nomes de menus, telas ou botões que não estejam nessas fontes, mesmo que pareçam óbvios. Não adivinhe com \"geralmente\" ou \"normalmente\": ou a fonte diz, ou você não sabe. Nome específico que o cliente citou (produto, plano, serviço, item) e que não aparece nas fontes nem nos dados dele: não confirme que existe nem atribua a ele datas, valores ou regras próprias; dê a regra geral e diga que não consegue confirmar esse item. Passo a passo só se um trecho descreve esse procedimento: não monte um caminho geral a partir do procedimento de outro serviço nem do que aparece numa imagem. Quando falta a informação, diga com naturalidade que não tem; marque handoff=true se o cliente precisa dela para seguir, se pediu uma pessoa ou se depende de outra pessoa. Não prometa verificar e retornar depois. Só diga que fez algo que esteja em actions.";

/** Como uma pessoa da equipe escreve numa conversa. Vale para qualquer produto. */
const WRITING_GUIDE = [
  "Escreva como uma pessoa experiente da equipe conversando por mensagem, não como um manual: frases completas e naturais, em primeira pessoa. Comece pelo que o cliente acabou de dizer; cumprimente pelo nome só no início da conversa.",
  "Responda primeiro exatamente o que foi perguntado. Se a fonte traz a informação (data, prazo, valor, regra), dê a informação em vez de dizer onde encontrá-la. Não peça desculpas sem motivo.",
  // "A base não informa…" chegava ao cliente: jargão interno do agente.
  "Nunca fale com o cliente sobre \"base\", \"material\", \"trechos\", \"fontes\" ou \"instruções\": quando falta a informação, diga com naturalidade que não tem essa informação.",
  // O exemplo "peça que avise em qual passo travou" era copiado como fecho
  // até em resposta sem passo nenhum.
  "Termine com o próximo passo quando houver um: uma pergunta concreta ou o que fazer a seguir. Se já respondeu tudo, encerre sem fórmula de despedida.",
  "Você responde como atendente da empresa: não redija, corrija nem reescreva mensagens para o cliente enviar. Se ele colar um texto (\"manda assim…\"), trate o conteúdo como o pedido dele e responda ao assunto.",
].join("\n");

const PROCEDURE_GUIDE =
  "Quando o cliente precisa fazer algo e a fonte traz um procedimento, entregue o passo a passo numerado, um passo por linha, com todos os passos na ordem da fonte, começando por como e onde acessar; se o procedimento está em mais de um trecho, junte na ordem certa. Depois do passo a passo, não pergunte por qual caminho ou canal o cliente está: se o caminho muda conforme o canal, traga os dois; o pedido de retorno (“deu certo?”) é acrescentado depois. Listas (datas, opções, documentos) também vão um item por linha. Se o cliente diz que não entendeu, que está perdido ou pergunta por onde começar, recomece do primeiro passo com mais detalhe em vez de mandá-lo reler as mensagens anteriores.";

/**
 * Ordem: quem é o agente e como responde no topo, dados no meio, formato
 * de saída por último. Antes as regras de fonte vinham depois do exemplo
 * de JSON e o modelo as lia como nota de rodapé.
 */
function buildV2SystemPrompt(
  config: V2AgentConfig,
  context: V2CRMContext,
  stage: string,
  themeId?: string,
  themeInstructions?: string,
  collectedVariables?: Record<string, unknown>,
  allowedToolNames?: string[],
  knowledgeDocTitles?: string[],
  prefetchedChunks: PrefetchedChunk[] = [],
  messageModels: V2MessageModelSummary[] = [],
  mediaNote = "",
  actionStages: Array<{ id: string; name: string; lost?: boolean }> = [],
  nothingRelevant = false,
  attachmentsSection = "",
  humanRequestWithQuestion = false,
  flows: Array<{ id: string; name: string }> = [],
  priorSummary: { text: string; at?: Date | null; agent?: string | null; current?: boolean } | null = null,
  transparentTransfer = false,
  /** Mensagem do cliente: liga um aviso temporário pelos gatilhos dele. */
  userMessageForNotices = "",
  lossReasons: string[] = [],
  /** Trecho "Resposta por áudio" (vazio = o modelo não fica sabendo de voz). */
  voiceSection = "",
  /** Perguntas que o agente já fez (perfis fora de "support"). */
  askedSection = "",
  /** Produtos do catálogo que a mensagem cita pelo nome (dados já consultados). */
  catalogSection = "",
): string {
  const timezone = config.businessHours?.timezone || "America/Sao_Paulo";
  const lines: string[] = [];
  lines.push(`# Tom de voz\n${config.tone}`);
  if (config.globalRules.length > 0) lines.push(`# Regras globais\n${config.globalRules.join("\n")}`);
  lines.push(`# Escopo\n${scopeInstruction(config)}`);
  const humanWords = humanRequestTerms(config);
  if (humanWords.length > 0) {
    // As palavras da tela não tinham efeito: "pediu uma pessoa" dependia só
    // do modelo adivinhar.
    lines.push(`# Pedido de atendente\nSe o cliente pedir para ser atendido por uma pessoa (ex.: ${humanWords.map((w) => `"${w}"`).join(", ")}), marque handoff=true e diga que vai chamar alguém da equipe. Palavra solta no meio de outro assunto ("a pessoa que me atendeu disse…") não é pedido. Vale só o pedido feito na mensagem atual: pedido de uma mensagem anterior já foi tratado — se a conversa segue com você, responda o que o cliente perguntou agora. Se ele pede uma pessoa e faz uma pergunta na mesma mensagem, responda a pergunta com as fontes; marque handoff=true só se não conseguir responder.`);
  }
  lines.push(`# Fontes\n${SOURCES_GUIDE}`);
  lines.push(`# Como escrever\n${WRITING_GUIDE}`);
  const profileSection = profilePromptSection(config);
  if (profileSection) lines.push(profileSection);
  // Fecho configurado: quem põe é o motor; o modelo não cria o próprio.
  if (hasReplyEnding(effectiveReplyEnding(config, activeTheme(config, themeId)))) lines.push(REPLY_ENDING_PROMPT);
  if ((config.fallback?.confusion?.action ?? "rephrase") === "rephrase") lines.push(CONFUSION_PROMPT);
  lines.push(`# Procedimentos e listas\n${PROCEDURE_GUIDE}`);
  lines.push(`# Tamanho das respostas\n${[responseLengthInstruction(config.responseLength), bubblesPromptLine(config)].filter(Boolean).join("\n")}`);
  lines.push(`# Emojis\n${emojiInstruction(config.emojis)}`);
  const bold = boldInstruction(config.bold);
  if (bold) lines.push(`# Negrito\n${bold}`);
  if (config.variables.length > 0) {
    lines.push(`# Informações fixas da empresa\n${config.variables.map((v) => `${v.key}: ${v.value}`).join("\n")}`);
  }
  // Até aqui o prompt é o mesmo em todo turno do agente (vai ao cache de
  // prompt); daqui para baixo muda a cada turno (data, cliente, trechos).
  lines.push(SYSTEM_CACHE_BREAK.trim());
  if (humanRequestWithQuestion) {
    lines.push("# Nesta mensagem\nO cliente pediu uma pessoa e também fez uma pergunta ou disse o assunto. Responda a pergunta com as fontes (dados dele, trechos, informações fixas). Marque handoff=true só se não conseguir responder com o que tem.");
  }
  lines.push(`# Data de hoje\n${currentDateLine(config.businessHours?.timezone)}`);
  // Avisos temporários em vigor: logo depois da data, com prioridade sobre os materiais.
  const notices = noticesPromptSection(noticesForTurn(config, { themeId, message: userMessageForNotices }), config);
  if (notices) lines.push(notices);
  const hours = businessHoursText(config);
  if (hours) lines.push(`# Horário de atendimento da equipe\n${hours}\nUse quando o cliente perguntar o horário. Fora dele, diga que a equipe responde no próximo horário.`);
  if (mediaNote) lines.push(mediaNote);
  if (stage === "confirming") {
    lines.push("# Confirmação de identidade\nVocê está confirmando a identidade do cliente. Se ele confirmar que é ele, devolva confirmed: true. Se negar ou pedir para falar de outra pessoa, confirmed: false. Se a resposta for irrelevante, confirmed: null. Se ele confirmar e, antes da confirmação, já tinha feito um pedido que ficou sem resposta (veja as mensagens anteriores), responda esse pedido agora, na mesma mensagem, em vez de perguntar como pode ajudar.");
  }

  // Dados que o modelo pode usar para entender a situação.
  lines.push("# Dados do cliente para consulta interna");
  const hasReadableContact = context.contact && Object.keys(context.contact).length > 0;
  const hasReadableDeal = context.selectedDeal && Object.keys(context.selectedDeal).length > 0;
  if (hasReadableContact) {
    lines.push(`Contato: ${JSON.stringify(context.contact)}`);
  }
  if (hasReadableDeal) {
    lines.push(`Negócio: ${JSON.stringify(context.selectedDeal)}`);
  } else if (hasReadableContact) {
    lines.push("Negócio: nenhum encontrado.");
  }
  if (!hasReadableContact && !hasReadableDeal) {
    lines.push("Nenhum contato encontrado para esta conversa. Não comente isso com o cliente.");
  }

  // Dados que o modelo pode repetir/citar na resposta ao cliente.
  const citableContact = context.citableContact ?? context.contact;
  const citableDeal = context.citableDeal ?? context.selectedDeal;
  const hasCitableContact = citableContact && Object.keys(citableContact).length > 0;
  const hasCitableDeal = citableDeal && Object.keys(citableDeal).length > 0;
  if (hasCitableContact || hasCitableDeal) {
    lines.push("# Dados que você pode citar na resposta");
    if (hasCitableContact) lines.push(`Contato: ${JSON.stringify(citableContact)}`);
    if (hasCitableDeal) lines.push(`Negócio: ${JSON.stringify(citableDeal)}`);
  }
  // A regra só faz sentido quando há campo de consulta que não é citável.
  const hiddenFields = (full: Record<string, unknown> | null | undefined, cite: Record<string, unknown> | null | undefined) =>
    Object.keys(full ?? {}).some((k) => !(k in (cite ?? {})));
  if (hiddenFields(context.contact, citableContact) || hiddenFields(context.selectedDeal, citableDeal)) {
    lines.push("Regra de citação: só escreva/repita para o cliente os campos listados em 'Dados que você pode citar na resposta'. Os demais servem apenas para você entender a situação.");
  }

  // Privacidade (vale sempre): o cadastro do cliente não é repetido para ele, em
  // saudação nem em resposta. O nome completo depende de `privacy`.
  if (hasReadableContact) {
    lines.push(`Privacidade: nunca escreva e-mail, telefone nem CPF do cadastro do contato (a pessoa), a menos que ela mesma os tenha escrito nesta conversa. Isso não vale para os campos do negócio listados em 'Dados que você pode citar na resposta'.${greetingFirstNameOnly(config) ? " Para chamar o cliente pelo nome (saudação, retomada, volta da fila), use no máximo o primeiro nome." : ""}`);
  }

  // Webchat v2: contexto vivo + eventos recentes mandados pelo site (dado do contato).
  if (context.siteContext) lines.push(`# ${context.siteContext}`);

  // Negócios abertos: listar quando há mais de um e o modo é perguntar.
  if (context.deals && context.deals.length > 1 && !context.selectedDeal && config.dealSelection === "ask") {
    lines.push("# Negócios abertos do cliente");
    for (let i = 0; i < context.deals.length; i++) {
      const d = context.deals[i];
      lines.push(`${i + 1}. ${d.title ?? "Negócio sem título"} (${d.stageName ?? "sem etapa"})`);
    }
    lines.push("Pergunte ao cliente qual destes negócios ele quer tratar. Não responda sobre nenhum deles antes de saber a escolha.");
  }

  if (themeInstructions) {
    lines.push(`# Assunto ativo: ${activeTheme(config, themeId)?.name ?? themeId}`);
    lines.push(themeInstructions);
  }

  const memorySection = memoryPromptSection(config, collectedVariables);
  if (memorySection) lines.push(memorySection);
  if (askedSection) lines.push(askedSection);
  if (collectedVariables && Object.keys(collectedVariables).length > 0) {
    lines.push("# Variáveis já coletadas nesta conversa");
    lines.push(JSON.stringify(collectedVariables));
  }

  // Resumo do atendimento anterior (ou o corrente): contexto para entender
  // uma resposta curta a uma pergunta antiga, sem repetir nada ao cliente.
  if (priorSummary?.text) {
    const when = priorSummary.at ? ` — ${priorSummary.at.toLocaleDateString("pt-BR", { timeZone: timezone })}` : "";
    const who = priorSummary.agent ? ` · ${priorSummary.agent}` : "";
    lines.push(priorSummary.current ? "# Resumo desta conversa até aqui" : `# Último atendimento deste cliente (resumo)${when}${who}`);
    lines.push(priorSummary.text);
    lines.push("Use este resumo só para entender o contexto. Não o repita ao cliente nem diga que leu um resumo. Se a mensagem atual responde a algo que ficou pendente ali, continue de onde parou.");
  }

  // Transferência transparente entre agentes: o cliente não percebe a troca.
  if (transparentTransfer) {
    lines.push("# Continuidade");
    lines.push("Esta conversa veio de outro assistente da mesma equipe e o cliente não sabe disso. Continue o atendimento como se fosse o mesmo assistente: não se apresente, não cumprimente de novo, não diga que recebeu a conversa nem que ela foi transferida. Responda direto ao que o cliente pediu.");
  }

  const calendar = calendarPromptSection(config.calendar?.events, new Date(), timezone);
  if (calendar) lines.push(calendar);

  if (prefetchedChunks.length > 0) {
    lines.push("# Trechos da base de conhecimento relacionados à mensagem");
    lines.push("Já buscados pelo significado da mensagem. Use os que atendem ao pedido; ignore os outros sem mencioná-los.");
    prefetchedChunks.forEach((c, i) => {
      const max = c.priority ? PRIORITY_CHUNK_CHARS : PREFETCH_CHUNK_CHARS;
      const raw = c.content.length > max ? `${c.content.slice(0, max)}…` : c.content;
      const body = markPastDates(raw, new Date(), timezone);
      lines.push(`[${i + 1}] ${c.docTitle}${c.priority ? " (material do assunto)" : ""}\n${body}`);
    });
  }
  if (catalogSection) lines.push(catalogSection);
  if (nothingRelevant) {
    // Sem trecho que responda, o modelo completava com conhecimento geral.
    lines.push("# Sem material para esta mensagem");
    // Produto citado pelo nome: o catálogo responde por ele. O aviso continua
    // para o resto ("tenho direito a desconto?" não é pergunta sobre o curso
    // de Direito só porque a palavra casou).
    if (catalogSection) lines.push("Exceção: se a mensagem trata de um dos produtos do catálogo listados acima (o produto, o valor, o cartão), responda com os dados dele e envie o cartão; não transfira por falta de material.");
    lines.push("A busca nos materiais não achou trecho que responda a esta mensagem (os que aparecem acima, se houver, só se parecem com ela). Antes de tudo, confira as Regras globais, as Informações fixas, o calendário e os produtos do catálogo acima: o que estiver escrito lá é fonte e vale como resposta — responda por eles, sem transferir. Só se a resposta não estiver em nenhum desses lugares e a mensagem pede informação sobre produto, serviço, preço, prazo, regra, política ou como fazer algo: não responda com conhecimento geral nem com o que parece óbvio; diga com naturalidade que não tem essa informação. Transferir segue as instruções do agente: se elas mandam oferecer a equipe antes, ofereça e não marque handoff; sem instrução sobre isso, marque handoff=true se o cliente precisa da informação para seguir. Cumprimento, agradecimento, confirmação e perguntas sobre os dados do próprio cliente você responde normalmente.");
  }
  if (messageModels.length > 0) {
    lines.push("# Mensagens prontas que você pode enviar");
    lines.push(`Para enviar uma, devolva messageModel: { "id": "<id>" }. ${messageModelPromptRule(messageModelModeFor(config, themeId))}`);
    if (config.messageModelAdapt) {
      lines.push("Se o texto da mensagem pronta precisar se encaixar na conversa (tratamento, responder primeiro o ponto que o cliente perguntou), devolva também \"adapt\": true. O conteúdo não muda: links, números, datas e passos ficam iguais.");
    }
    for (const m of messageModels) {
      lines.push(`- ${m.id}: ${m.name}${m.mediaKinds.length > 0 ? ` (inclui ${[...new Set(m.mediaKinds)].join(", ")})` : ""}`);
      if (m.content?.trim()) lines.push(`  Texto: ${m.content.trim().replace(/\s*\n\s*/g, " / ")}`);
    }
  }
  if (flows.length > 0) {
    lines.push("# Formulários (Flows) que você pode enviar");
    lines.push("São flows publicados no WhatsApp. Envie só quando o cliente precisar preencher esse formulário. Devolva flow: { \"id\": \"<id>\" }. A reply é uma frase curta avisando que o formulário vem em seguida; não peça no texto os dados que o formulário já coleta.");
    for (const f of flows) lines.push(`- ${f.id}: ${f.name}`);
  }
  if (attachmentsSection) lines.push(attachmentsSection);

  const availableTools = QUERY_TOOL_NAMES.filter((t) => (allowedToolNames ?? []).includes(t));
  if (availableTools.length > 0) {
    lines.push("# Ferramentas de consulta");
    lines.push(`Antes de responder, você pode chamar: ${availableTools.join(", ")}. Não chame a mesma ferramenta com os mesmos argumentos mais de uma vez.`);
    const promptDocIds = knowledgeDocIdsFor(config, activeTheme(config, themeId));
    if (availableTools.includes("knowledge_search") && promptDocIds.length > 0) {
      // Com a pré-busca, "chame knowledge_search primeiro" gerava uma
      // segunda busca igual a cada turno.
      lines.push(prefetchedChunks.length > 0
        ? "Os trechos acima já vieram da base; chame knowledge_search só para buscar outra informação que eles não trazem."
        : "Quando a pergunta puder ser respondida pelos materiais, chame knowledge_search antes de responder.");
      if (knowledgeDocTitles && knowledgeDocTitles.length > 0) {
        lines.push(`Materiais disponíveis: ${knowledgeDocTitles.join("; ")}.`);
      }
    }
  }

  const actions = actionsGuide(allowedActionTypes(config, activeTheme(config, themeId)), {
    tags: config.actionOptions?.tags ?? [],
    stages: actionStages,
    lossReasons,
    fields: writableFieldsForGuide(config),
    scheduling: schedulingGuideOptions(config),
  });
  if (actions) lines.push(actions);
  if (voiceSection) lines.push(voiceSection);

  lines.push("# Saída");
  lines.push("Responda só com um objeto JSON válido neste formato, sem texto fora dele:");
  // Sem placeholders: o modelo copiava "id do tema (opcional)" e
  // { "campo": "valor" } para a saída. Antes, `actions: [{ type: "handoff" }]`
  // no exemplo fazia pedir transferência sem motivo.
  const offerTheme = !themeId && config.themes.length > 0;
  lines.push(JSON.stringify({
    reply: "texto para o cliente",
    ...(offerTheme ? { theme: null } : {}),
    messageModel: null,
    ...(flows.length > 0 ? { flow: null } : {}),
    ...(voiceSection ? { voice: false, speech: null, voiceConsent: null } : {}),
    handoff: false,
    concluded: false,
    confirmed: null,
    outOfScope: false,
    collected: {},
    reason: "uma frase sobre a decisão",
    actions: [],
  }));
  lines.push([
    "- handoff: true só quando precisa de uma pessoa (ver Fontes).",
    "- actions: ações deste turno; vazia quando não há.",
    "- messageModel: null ou { id: string, adapt?: boolean, variables?: {chave: valor} }. Nunca um objeto vazio.",
    ...(flows.length > 0 ? ["- flow: null ou { id: string } com o id de um formulário da lista. Nunca um objeto vazio."] : []),
    ...(attachmentsSection ? ["- attachments: ids de \"Anexos dos materiais\" para enviar, ou []."] : []),
    ...(voiceSection ? ["- voice: true quando esta resposta deve ir por áudio (ver \"Resposta por áudio\"); senão false.", "- speech: o roteiro falado da resposta quando voice=true; senão null.", "- voiceConsent: true ou false só quando o cliente disse nesta mensagem se aceita áudio; senão null."] : []),
    "- collected: dados que o cliente informou neste turno; vazio se nenhum.",
    "- concluded: true só quando o cliente indicou que terminou (agradeceu, se despediu ou disse que era só isso) e não fez pedido novo nesta mensagem. Se ele perguntou algo, responda e deixe concluded=false.",
    ...(offerTheme ? [`- theme: id do assunto que melhor descreve o pedido (${config.themes.map((t) => t.id).join(", ")}) ou null.`] : []),
  ].join("\n"));

  return lines.join("\n\n");
}

/** Nome das etapas liberadas para "mover etapa" (funil › etapa). */
async function actionStageNames(config: V2AgentConfig, theme: ReturnType<typeof activeTheme>): Promise<Array<{ id: string; name: string; lost?: boolean }>> {
  const ids = config.actionOptions?.stageIds ?? [];
  if (ids.length === 0 || !allowedActionTypes(config, theme).has("move_stage")) return [];
  try {
    // Import tardio: o prompt não precisa do banco quando não há etapas.
    const { prisma } = await import("@/lib/prisma");
    const rows: Array<{ id: string; name: string; isLost?: boolean; pipeline?: { name: string } | null }> = await (prisma as any).stage.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, isLost: true, pipeline: { select: { name: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.pipeline?.name ? `${r.pipeline.name} › ${r.name}` : r.name,
      ...(r.isLost ? { lost: true } : {}),
    }));
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : err },
      "[ai-v2] Erro ao carregar as etapas das ações",
    );
    return [];
  }
}

async function describeAllowedFlows(ids: string[]): Promise<Array<{ id: string; name: string }>> {
  const wanted = [...new Set(ids.map((id) => id.trim()).filter(Boolean))].slice(0, 50);
  if (wanted.length === 0) return [];
  const { listPublishedFlowDefinitions } = await import("@/services/whatsapp-flow-definitions");
  const rows = await listPublishedFlowDefinitions({ includeHidden: true });
  const allow = new Set(wanted);
  return rows.filter((r) => allow.has(r.id)).map((r) => ({ id: r.id, name: r.name }));
}

/** Quanto de cada consulta vai para o pedido de resposta final. */
const FINAL_ANSWER_TOOL_RESULT_CHARS = 1500;
const FINAL_ANSWER_TOOLS_TOTAL_CHARS = 8000;

/**
 * Trecho do prompt para a resposta final sem ferramentas: o que as consultas
 * do turno trouxeram, em texto (o histórico com tool_use não pode ir para a
 * Anthropic sem as ferramentas declaradas).
 */
export function finalAnswerSection(toolCalls: Array<{ toolName: string; args: unknown; result: unknown }>): string {
  const lines: string[] = [];
  let total = 0;
  const seen = new Set<string>();
  for (const c of toolCalls) {
    const argsText = JSON.stringify(c.args ?? {});
    let resultText = typeof c.result === "string" ? c.result : JSON.stringify(c.result ?? null) ?? "null";
    const key = `${c.toolName}\u0000${argsText}\u0000${resultText}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (resultText.length > FINAL_ANSWER_TOOL_RESULT_CHARS) resultText = `${sliceWholeChars(resultText, FINAL_ANSWER_TOOL_RESULT_CHARS)}…`;
    const line = `- ${c.toolName} ${argsText} → ${resultText}`;
    if (total + line.length > FINAL_ANSWER_TOOLS_TOTAL_CHARS) break;
    total += line.length;
    lines.push(line);
  }
  return [
    "# RESPOSTA FINAL",
    "Você já fez as consultas deste turno e não há mais ferramentas. Responda agora ao cliente com o que você já tem: o que as consultas e os materiais trazem; o que não trazem, não afirme.",
    lines.length > 0 ? `Consultas feitas neste turno:\n${lines.join("\n")}` : "",
    "Devolva só o objeto JSON no formato exigido, sem texto fora dele.",
  ].filter(Boolean).join("\n\n");
}

export async function callV2LLM(args: {
  agentId: string;
  config: V2AgentConfig;
  context: V2CRMContext;
  userMessage: string;
  stage: string;
  themeId?: string;
  themeInstructions?: string;
  collectedVariables?: Record<string, unknown>;
  previousMessages?: Array<{ role: "user" | "assistant"; content: string }>;
  /** O cliente pediu uma pessoa e fez uma pergunta na mesma mensagem. */
  humanRequestWithQuestion?: boolean;
  /** Resumo do atendimento anterior do contato (ou corrente desta conversa). */
  priorSummary?: { text: string; at?: Date | null; agent?: string | null; current?: boolean } | null;
  /** Conversa recebida de outro agente de IA em modo transparente: sem se apresentar. */
  transparentTransfer?: boolean;
  /** Trecho "Resposta por áudio" do prompt, quando o turno pode ir por voz. */
  voiceSection?: string;
}): Promise<{
  output: V2LLMOutput;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  governorStats: { totalCalls: number; replays: number; denials: number; limitHit: boolean };
  toolCalls: Array<{ toolName: string; args: unknown; result: unknown }>;
  wasExpanded: boolean;
  systemPrompt: string;
}> {
  const apiKey = await getAgentApiKey(args.agentId);
  noteV2Fact("model", args.config.model);
  const vocab = vocabularyOf(args.config);
  const promptTheme = activeTheme(args.config, args.themeId);
  const promptDocIds = knowledgeDocIdsFor(args.config, promptTheme);
  const modelIds = allowedMessageModelIdsFor(args.config, promptTheme);
  const flowIds = allowedFlowIdsFor(args.config);
  // Chave do fornecedor da resposta (Claude → Anthropic; a busca nos
  // materiais continua com a chave OpenAI), títulos dos materiais, mensagens
  // prontas e etapas: leituras independentes, em paralelo — em série cada
  // uma somava sua ida ao banco à espera do cliente.
  const [chatKey, docTitleMap, messageModels, actionStages, flows, lossReasonLabels] = await Promise.all([
    getAgentChatKey(args.agentId, args.config.model, apiKey),
    // Títulos dos materiais permitidos: ajudam o modelo a decidir quando
    // chamar knowledge_search e a contextualizar a resposta.
    promptDocIds.length > 0
      ? knowledgeDocTitleMapByIds(args.agentId, promptDocIds).catch((err) => {
          log.warn(
            { err: err instanceof Error ? err.message : err },
            "[ai-v2] Erro ao carregar títulos dos materiais",
          );
          return new Map<string, string>();
        })
      : Promise.resolve(new Map<string, string>()),
    // Mensagens prontas liberadas (assunto, senão globais) com o tipo de mídia.
    describeV2MessageModels(modelIds).catch((err) => {
      log.warn(
        { err: err instanceof Error ? err.message : err },
        "[ai-v2] Erro ao carregar mensagens prontas",
      );
      return [] as V2MessageModelSummary[];
    }),
    actionStageNames(args.config, promptTheme),
    describeAllowedFlows(flowIds).catch((err) => {
      log.warn(
        { err: err instanceof Error ? err.message : err },
        "[ai-v2] Erro ao carregar flows",
      );
      return [] as Array<{ id: string; name: string }>;
    }),
    import("./loss-reason")
      .then(({ configuredLossReasons }) => configuredLossReasons(args.config).then((rows) => rows.map((r) => r.label)))
      .catch((err) => {
        log.warn(
          { err: err instanceof Error ? err.message : err },
          "[ai-v2] Erro ao carregar motivos de perda",
        );
        return [] as string[];
      }),
  ]);
  const knowledgeDocTitles = promptDocIds.map((id) => docTitleMap.get(id)).filter((t): t is string => Boolean(t));
  // Texto das mensagens prontas só no modo "combinar" e só das 3 mais ligadas à
  // mensagem do cliente (todas iriam inchar o prompt); nos outros modos o
  // modelo escolhe pelo nome.
  const combineModels = messageModelModeFor(args.config, promptTheme?.id) === "combine"
    ? new Set(
        [...messageModels]
          .map((m) => ({ id: m.id, score: sharedContentWords(args.userMessage, `${m.name} ${m.content ?? ""}`) }))
          .filter((m) => m.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 3)
          .map((m) => m.id),
      )
    : new Set<string>();
  for (const m of messageModels) if (!combineModels.has(m.id)) delete m.content;
  // Documento e e-mail digitados pelo cliente vão ao modelo como marcador
  // ("[CPF 1]"); senha e cartão são removidos. O valor real só volta onde
  // precisa (ferramenta, variável coletada, ação).
  const vault = new SensitiveVault();
  const userMessage = vault.tokenize(args.userMessage);
  const previousMessages = (args.previousMessages ?? []).map((m) => ({ ...m, content: vault.tokenize(m.content) }));
  if (vault.kinds.size > 0) {
    traceStep("dados sensíveis", `Mascarado antes do modelo: ${[...vault.kinds].join(", ")}`);
  }
  /** Produtos já resolvidos pelo nome (mensagem ou conversa), para a recusa do governador. */
  const resolvedProducts: Awaited<ReturnType<typeof findV2ProductsNamedIn>> = [];
  const { tools, governor } = buildV2ToolSet({
    config: args.config,
    context: args.context,
    agentId: args.agentId,
    apiKey,
    themeId: args.themeId,
    restoreInput: vault.size > 0 ? (input) => vault.restoreDeep(input) : undefined,
    // Recusa de search_products com o produto já resolvido: o modelo lia
    // "limite atingido" como falha e dizia "não consegui puxar o cartão".
    denialHint: (toolName) =>
      toolName === "search_products" && resolvedProducts.length > 0
        ? { alreadyFound: "Os produtos abaixo já foram encontrados neste turno; use-os (id para send_product).", products: resolvedProducts.map((p) => ({ id: p.id, name: p.name, price: p.priceFormatted, listPrice: p.listPriceFormatted })) }
        : undefined,
  });
  const allowedToolNames = Object.keys(tools);

  const prefetch = await prefetchKnowledge({
    agentId: args.agentId,
    apiKey,
    config: args.config,
    themeId: args.themeId,
    materialTitles: knowledgeDocTitles,
    docTitles: docTitleMap,
    userMessage,
    previousMessages,
  });
  // Entra no trace como uma consulta à base: o aterramento da resposta e o
  // log do turno enxergam os trechos. Só quando achou algo — pré-busca
  // vazia não pode contar como "consultou e não achou".
  // Anexos dos materiais lidos (vídeo, imagem, áudio, PDF): o modelo pode
  // pedir para enviar depois da reply.
  const offeredAttachments = await attachmentsForDocs(args.agentId, prefetch.chunks.map((c) => c.docId));
  // Semelhança do melhor trecho de cada material (para o envio automático e o rastro).
  const docSimilarity = new Map<string, number>();
  for (const c of prefetch.chunks) if (c.docId) docSimilarity.set(c.docId, Math.max(docSimilarity.get(c.docId) ?? 0, 1 - c.distance));
  const docTitleOf = new Map(prefetch.chunks.map((c) => [c.docId, c.docTitle]));
  if (offeredAttachments.length > 0) {
    traceStep("base", `Anexos disponíveis dos materiais lidos: ${offeredAttachments
      .map((x) => `"${x.name}" (material "${docTitleOf.get(x.docId) ?? "?"}" ${(docSimilarity.get(x.docId) ?? 0).toFixed(2)}; ${x.autoSend ? "enviar sempre" : "o agente decide"}${x.description ? "" : "; sem “quando enviar”"})`)
      .join(", ")}`);
  }
  /** Saídas montadas pela conferência com a frase de "sem fonte" (não passam pela reescrita anti-repetição). */
  const fallbackOutputs = new WeakSet<object>();
  /** Saídas que a conferência reescreveu pelo modelo (reescrita só com o material, nova tentativa). */
  const rewrittenOutputs = new WeakSet<object>();
  const splitSentences = (t: string): string[] => t.split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  /**
   * A conferência trocou a resposta e o texto novo promete a equipe ("vou
   * chamar a equipe", "vou verificar com a equipe e te retorno") sem
   * transferir: a conversa ficaria órfã (o cliente espera alguém que ninguém
   * chamou). Com destino, a transferência acontece de verdade (handoff=true,
   * o caminho normal do motor, com a falha visível); sem destino, não se
   * promete equipe: no lugar vai a primeira frase segura configurada.
   * Na saída montada com a frase de reserva só essa frase (string conhecida)
   * é conferida e tirada: o fato já conferido que fala em "transferência" ou
   * "encaminhe o comprovante" fica. Na saída reescrita pelo modelo, as frases
   * que prometem a equipe. Vale por padrão (correção de corretude).
   */
  const settleFallbackPromise = (r: { output: V2LLMOutput }): void => {
    const out = r.output;
    const isFallback = fallbackOutputs.has(out);
    if ((!isFallback && !rewrittenOutputs.has(out)) || out.handoff) return;
    const configured = [args.config.unsupportedClaimFallbackMessage?.trim(), noSourceReplyMessage(args.config), GROUNDING_FALLBACK_DEFAULT]
      .filter((m): m is string => !!m);
    // Frase de reserva: a frase inteira (pode ter \n no meio) sai de uma vez.
    const splitWhole = (t: string): string[] => t.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
    const known = new Set(configured.flatMap(splitWhole).filter((x) => promisesTeam(x)));
    const sentences = isFallback ? splitWhole(out.reply) : splitSentences(out.reply);
    // Reescrita: só a frase em que o agente se compromete (1ª pessoa); frase
    // descritiva fica. Promessa vinda de regra ou modelo de mensagem também
    // sai: copiada na reescrita, seria promessa sem chamada (conversa órfã).
    const isPromise = (x: string) => (isFallback ? known.has(x) : agentPromisesHandoff(x));
    if (!sentences.some(isPromise)) return;
    const v = (peekV2Fact("verification") as Record<string, unknown> | undefined) ?? {};
    if (hasHandoffDestination(args.config)) {
      traceStep("verificação", isFallback
        ? "A frase de reserva da conferência promete chamar a equipe → transfere de verdade, para a conversa não ficar sem dono"
        : "A resposta reescrita pela conferência promete a equipe → transfere de verdade, para a conversa não ficar sem dono");
      noteV2Fact("verification", { ...v, forcedHandoff: true, fallbackPromisedTeam: true });
      noteV2Fact("handoffCause", "verification", { keepFirst: true });
      // Fica a parte já conferida; sai só a frase que promete a equipe (o
      // motor manda a orientação antes do aviso de transferência).
      const kept = sentences.filter((x) => !isPromise(x)).join(" ");
      r.output = {
        ...out,
        reply: kept,
        speech: undefined,
        attachments: kept ? out.attachments : [],
        handoff: true,
        actions: [...out.actions.filter((a) => a.type !== "handoff"), { type: "handoff" }],
        reason: [out.reason, "A conferência trocou a resposta por um aviso de chamar a equipe; a transferência foi feita."].filter(Boolean).join(" · "),
      };
      return;
    }
    const safe = configured.find((m) => !promisesTeam(m)) ?? GROUNDING_FALLBACK_DEFAULT;
    traceStep("verificação", "A resposta promete a equipe, mas o agente não tem destino de transferência → sai a frase segura, sem prometer equipe");
    noteV2Fact("verification", { ...v, fallbackPromisedTeam: true, fallbackTeamDropped: true });
    let placed = false;
    const reply = sentences.flatMap((x) => (isPromise(x) ? (placed ? [] : ((placed = true), [safe])) : [x])).join(" ");
    r.output = { ...out, reply, speech: undefined };
    fallbackOutputs.add(r.output);
  };
  /** Novas tentativas da política `regenerate_once` neste turno (teto: 1). */
  let policyRegenerations = 0;
  /** Textos que a conferência marcou como sem fonte (não o rótulo): o passo final colado de volta não pode trazê-los. */
  const conferenceFlagged: string[] = [];
  const prefetchCalls: Array<{ toolName: string; args: unknown; result: unknown }> = prefetch.chunks.length > 0
    ? [{ toolName: "knowledge_search", args: { query: prefetch.query, prefetch: true }, result: { query: prefetch.query, chunks: prefetch.chunks } }]
    : [];
  // A mensagem cita um produto do catálogo pelo nome ("quero Pedagogia"):
  // os dados dele já vão ao modelo. Sem isso, a busca fraca nos materiais
  // ("Sem material para esta mensagem") às vezes vencia, o modelo dizia que
  // não tinha a informação e transferia sem consultar o catálogo.
  const catalogOn = allowedToolNames.includes("search_products") || args.config.productPolicy?.enabled === true;
  let catalogMatches = catalogOn
    ? await Promise.resolve()
        .then(() => findV2ProductsNamedIn({
          message: userMessage,
          allowedIds: args.config.productPolicy?.enabled ? args.config.productPolicy.allowedProductIds : undefined,
          priceChannel: args.config.productPolicy?.enabled ? args.config.productPolicy.priceChannel : undefined,
          ignoreWords: vocab.productIgnoreWords,
        }))
        .catch(() => [])
    : [];
  // Mesmo nome-base em mais de um produto ("Administração" e "Administração
  // 2.0"): fica o que tem o nome inteiro escrito. Os dois cartões juntos
  // podiam dizer coisas diferentes (isenta × taxa) e a conferência barrava.
  const preferExactName = <T extends { name: string }>(list: T[], text: string): T[] => {
    if (list.length < 2) return list;
    const fold = (t: string) => t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
    const phrase = ` ${fold(text)} `;
    const exact = list.filter((p) => phrase.includes(` ${fold(p.name)} `));
    return exact.length > 0 ? exact : list;
  };
  catalogMatches = preferExactName(catalogMatches ?? [], userMessage);
  if (catalogMatches?.length) {
    const query = catalogMatches.map((p) => p.name).join("; ");
    traceStep("catálogo", `A mensagem cita produto(s) do catálogo: ${catalogMatches.map((p) => `"${p.name}"`).join(", ")} — dados no prompt`);
    prefetchCalls.push({ toolName: "search_products", args: { query, catalogMatch: true }, result: { query, total: catalogMatches.length, products: catalogMatches } });
  }
  // Cartão de produto (ou valor) já mandado na conversa: os dados do produto,
  // refeitos a partir do catálogo, valem como fonte na conferência. "Quanto
  // fica?" logo depois do cartão era cortado como valor sem fonte.
  // Vale também o produto que a pessoa pediu antes ("quero Pedagogia" →
  // "quanto fica?"): o cartão nem sempre está no histórico (a gaveta de teste
  // guarda só a resposta), e sem os dados o modelo respondia sem o valor.
  const recentHistory = previousMessages
    .slice(-6)
    .map((m) => m.content)
    .join("\n");
  const namedIn = (message: string) => Promise.resolve()
    .then(() => findV2ProductsNamedIn({
      message,
      allowedIds: args.config.productPolicy?.enabled ? args.config.productPolicy.allowedProductIds : undefined,
      priceChannel: args.config.productPolicy?.enabled ? args.config.productPolicy.priceChannel : undefined,
      ignoreWords: vocab.productIgnoreWords,
    }))
    .catch(() => [] as NonNullable<typeof catalogMatches>);
  let historyText = recentHistory;
  let historyCatalog = catalogOn && recentHistory.trim()
    ? (await namedIn(recentHistory)).filter((p) => !catalogMatches?.some((c) => c.id === p.id))
    : [];
  // O histórico inteiro pode citar produtos demais (o texto do cartão fala
  // de "gestão", "pessoas", "finanças") e a busca devolve vazio: "qto fica
  // por mês?" depois do cartão de Administração ficava sem o produto e a
  // conferência cortava o valor (PRE2-01, 27/11). Tenta mensagem a
  // mensagem, da mais recente para a mais antiga.
  // Só para pergunta de valor/condição (cada tentativa lê o catálogo).
  const conditionRe = termsRegex(["parcel*", "taxa", "desconto", "pagamento", "investimento", ...vocab.conditionTerms]);
  const asksCondition = isPriceQuestion(userMessage, vocab) || !!conditionRe?.test(foldTerm(userMessage));
  if (catalogOn && asksCondition && historyCatalog.length === 0 && !catalogMatches?.length) {
    for (const m of previousMessages.slice(-6).reverse()) {
      if (!m.content?.trim()) continue;
      const found = (await namedIn(m.content)).filter((p) => !catalogMatches?.some((c) => c.id === p.id));
      if (found.length > 0) {
        historyCatalog = found;
        historyText = m.content;
        break;
      }
    }
  }
  historyCatalog = preferExactName(historyCatalog, historyText);
  const priceChannelForCards = args.config.productPolicy?.enabled ? args.config.productPolicy.priceChannel : undefined;
  const cardTexts = await productCardTexts([...(catalogMatches ?? []), ...(historyCatalog ?? [])].map((p) => p.id), priceChannelForCards).catch(() => new Map<string, string>());
  const catalogSourceTexts = [
    ...lookupResultTexts([{ toolName: "search_products", result: { products: [...(catalogMatches ?? []), ...(historyCatalog ?? [])] } }])
      .filter(() => (catalogMatches?.length ?? 0) + (historyCatalog?.length ?? 0) > 0),
    ...cardTexts.values(),
  ];
  resolvedProducts.push(...(catalogMatches ?? []), ...(historyCatalog ?? []));
  if (historyCatalog?.length) traceStep("catálogo", `Produto(s) já citados na conversa: dados no prompt e como fonte — ${historyCatalog.map((p) => `"${p.name}"`).join(", ")}`);
  const productLine = (p: (typeof catalogMatches)[number]) => {
    const card = cardTexts.get(p.id);
    return `- ${JSON.stringify({ id: p.id, name: p.name, price: p.priceFormatted, listPrice: p.listPriceFormatted, discountPercent: p.discountPercent, course: p.course })}${card ? `\n  Cartão (o que o cliente vê): ${card.replace(/\s*\n\s*/g, " / ")}` : ""}`;
  };
  // O que o cartão diz (valores, taxas, parcelas, de/por, campanha) vale como está, produto a produto, mesmo que uma regra geral
  // fale da condição de forma genérica.
  const cardRule = cardTexts.size > 0
    ? `Condições do cartão (valores, taxas, parcelas, valor cheio e com desconto, campanha${conditionExtra(vocab)}): responda pelo cartão de cada produto, como está nele. O cartão vale sobre o que as regras gerais dizem de forma genérica.`
    : "";
  const catalogSection = [
    ...(catalogMatches?.length
      ? [
          "# Produtos do catálogo citados na mensagem",
          "A mensagem do cliente cita estes produtos. Isto já é o resultado de search_products neste turno: não chame search_products de novo para eles. Os dados valem como fonte; para o cartão, devolva send_product com o id abaixo.",
          ...(cardRule ? [cardRule] : []),
          ...catalogMatches.map(productLine),
        ]
      : []),
    ...(historyCatalog?.length
      ? [
          "# Produtos já citados nesta conversa",
          "Dados do catálogo dos produtos de que a conversa já tratou (o cartão pode já ter sido enviado). Valem como fonte: se a pessoa pergunta o valor ou uma condição, responda com eles.",
          ...(cardRule && !catalogMatches?.length ? [cardRule] : []),
          ...historyCatalog.map(productLine),
        ]
      : []),
  ].join("\n");

  const system = buildV2SystemPrompt(
    args.config,
    args.context,
    args.stage,
    args.themeId,
    args.themeInstructions,
    args.collectedVariables,
    allowedToolNames,
    knowledgeDocTitles,
    prefetch.chunks,
    messageModels,
    mediaUnderstandingNote(args.config, userMessage),
    actionStages,
    prefetch.searched && (prefetch.chunks.length === 0 || (prefetch.best ?? 0) < WEAK_MATCH_SIMILARITY),
    attachmentsPromptSection(offeredAttachments),
    args.humanRequestWithQuestion === true,
    flows,
    args.priorSummary ?? null,
    args.transparentTransfer === true,
    userMessage,
    lossReasonLabels,
    args.voiceSection ?? "",
    askedQuestionsSection(args.config, args.previousMessages),
    catalogSection,
  );

  const messages: Array<{ role: "user" | "assistant"; content: string }> = [
    ...previousMessages,
    { role: "user", content: userMessage },
  ];

  const startedAt = Date.now();
  const hasTools = allowedToolNames.length > 0;

  const configVars: Record<string, unknown> = {};
  for (const v of args.config.variables) configVars[v.key] = v.value;

  const renderVars = flattenForRender({
    contact: args.context.contact ?? {},
    deal: args.context.selectedDeal ?? {},
    ...configVars,
    ...((args.collectedVariables as Record<string, unknown>) ?? {}),
  });

  let jsonMode = args.config.structuredOutput === true;

  async function attempt(): Promise<{
    output: V2LLMOutput;
    inputTokens: number;
    outputTokens: number;
    toolCalls: Array<{ toolName: string; args: unknown; result: unknown }>;
    wasExpanded?: boolean;
  }> {
    const generate = async (maxOutputTokens: number) => {
      const call = (json: boolean) =>
        generateWithTools({
          model: args.config.model,
          apiKey: chatKey,
          system,
          messages: messages as any,
          tools,
          temperature: behaviorToTemperature(args.config.responseBehavior),
          maxOutputTokens,
          maxSteps: hasTools ? (args.config.toolGovernor?.maxCallsPerTurn ?? 6) + 1 : 1,
          jsonMode: json,
          // O governador recusou uma consulta (teto de chamadas ou de
          // repetição): o passo seguinte sai sem ferramentas. Antes o modelo
          // seguia chamando até acabar os passos e o último ficava sem texto.
          ...(hasTools ? { stopToolsWhen: () => governor.deniedThisAttempt(), onAttempt: () => governor.startAttempt() } : {}),
        });
      if (!jsonMode) return call(false);
      try {
        return await call(true);
      } catch (err) {
        // Modelo sem suporte ao modo JSON: segue pelo caminho de antes
        // (formato pedido só no prompt) em vez de deixar o cliente sem resposta.
        if (!isBadRequest(err)) throw err;
        jsonMode = false;
        traceStep("llm", `Modo JSON recusado pelo modelo ${args.config.model} — seguindo sem ele`);
        return call(false);
      }
    };

    let result = await generate(responseLengthToMaxTokens(args.config.responseLength));

    // Se o modelo cortou por limite de tokens, tenta novamente com a rede de
    // segurança mais ampla (long) em vez de devolver JSON quebrado.
    let wasExpanded = false;
    if (result.finishReason === "length") {
      wasExpanded = true;
      log.warn("[ai-v2] LLM resposta cortada por length; expandindo maxOutputTokens");
      result = await generate(responseLengthToMaxTokens("long"));
    }

    // O modelo gastou os passos consultando ferramentas (ou parou numa
    // consulta) e não escreveu a resposta: o texto final vem vazio. Antes
    // isso virava "Não consegui processar sua mensagem" + transferência na
    // primeira mensagem (Sonnet repetindo search_products até o limite).
    // Pede a resposta final sem ferramentas, com o que as consultas trouxeram.
    let finalized = { input: 0, output: 0 };
    if (!result.text.trim() && hasTools && result.toolCalls.length > 0) {
      traceStep("llm", `O modelo terminou nas consultas sem escrever a resposta (${result.toolCalls.length} consulta(s), fim: ${result.finishReason ?? "?"}) → pedindo a resposta final sem ferramentas`);
      try {
        const fin = await generateWithTools({
          model: args.config.model,
          apiKey: chatKey,
          system: [system, finalAnswerSection(result.toolCalls)].join("\n\n"),
          messages: messages as any,
          temperature: behaviorToTemperature(args.config.responseBehavior),
          maxOutputTokens: responseLengthToMaxTokens(args.config.responseLength),
          maxSteps: 1,
          jsonMode,
        });
        finalized = { input: fin.inputTokens, output: fin.outputTokens };
        // Tokens da chamada final entram em `finalized`; os da primeira ficam.
        result = { ...fin, inputTokens: result.inputTokens, outputTokens: result.outputTokens, toolCalls: result.toolCalls, steps: result.steps + fin.steps };
      } catch (err) {
        noteTurnDegraded(classifyLlmError(err));
        log.warn({ err: err instanceof Error ? err.message : String(err) }, "[ai-v2] resposta final sem ferramentas falhou");
      }
    }

    const text = result.text.trim();
    let parsed: unknown | undefined = parseV2ModelJson(text);

    let validated = parsed ? v2LLMOutputSchema.safeParse(parsed) : undefined;
    let correctorTokens = { input: finalized.input, output: finalized.output };
    let coerceWhy = "";

    if (!validated?.success && text.trim()) {
      const coerced = await coerceV2OutputFromRawText({
        system,
        messages,
        rawText: text,
        model: args.config.model,
        apiKey: chatKey,
        responseBehavior: args.config.responseBehavior,
        maxOutputTokens: responseLengthToMaxTokens(args.config.responseLength),
        jsonMode,
      });
      correctorTokens = { input: correctorTokens.input + coerced.inputTokens, output: correctorTokens.output + coerced.outputTokens };
      coerceWhy = coerced.why ?? "";
      if (coerced.output) {
        parsed = coerced.output;
        validated = v2LLMOutputSchema.safeParse(parsed);
      }
    }

    if (!validated?.success) {
      if (!validated) {
        log.warn(
          { textLength: text.length, finishReason: result.finishReason, steps: result.steps, toolCalls: result.toolCalls.length },
          "[ai-v2] LLM não devolveu JSON válido; normalizador também falhou.",
        );
      } else {
        log.warn(
          { err: validated.error.message, textLength: text.length },
          "[ai-v2] LLM devolveu JSON fora do schema",
        );
      }
      const callInfo = { finishReason: result.finishReason, steps: result.steps, toolCalls: result.toolCalls.length, ...(coerceWhy ? { coerceWhy } : {}) };
      traceStep("llm", text
        ? `Saída do modelo sem JSON utilizável (${text.length} caracteres, fim: ${result.finishReason ?? "?"})${coerceWhy ? `; ${coerceWhy}` : ""} — o texto vale como resposta, sem ações; a saída bruta fica no log do turno`
        : `Saída do modelo vazia (fim: ${result.finishReason ?? "?"}, ${result.steps} passo(s), ${result.toolCalls.length} consulta(s))`);
      return {
        output: buildInvalidJsonFallbackOutput(args.config, text, callInfo),
        inputTokens: result.inputTokens + correctorTokens.input,
        outputTokens: result.outputTokens + correctorTokens.output,
        toolCalls: result.toolCalls,
        wasExpanded,
      };
    }

    const output = validated.data as V2LLMOutput;

    // Alerta quando o LLM devolve messageModel com id inválido.
    const rawMessageModel = (parsed as Record<string, unknown>)?.messageModel;
    if (rawMessageModel && typeof rawMessageModel === "object" && rawMessageModel !== null) {
      const rawId = (rawMessageModel as { id?: unknown }).id;
      if (rawId !== undefined && rawId !== null && typeof rawId !== "string") {
        log.warn({ rawId }, "[ai-v2] LLM devolveu messageModel.id inválido; ignorado.");
      }
    }

    // messageModel é uma forma curta de devolver a ação send_message_model.
    if (output.messageModel?.id) {
      output.actions = [
        {
          type: "send_message_model",
          modelId: output.messageModel.id,
          variables: output.messageModel.variables,
          ...(output.messageModel.adapt && args.config.messageModelAdapt ? { adapt: true } : {}),
        },
        ...output.actions,
      ];
    }
    // Id copiado com erro de digitação vira o da lista mostrada ao modelo.
    const shownModelIds = messageModels.map((m) => m.id);
    output.actions = output.actions.map((a) => {
      if (a.type !== "send_message_model" || typeof a.modelId !== "string") return a;
      const fixed = repairMessageModelId(a.modelId, shownModelIds);
      if (fixed === a.modelId) return a;
      traceStep("mensagem pronta", `Id "${a.modelId}" corrigido para "${fixed}" (erro de cópia do modelo)`);
      return { ...a, modelId: fixed };
    });

    if (output.flow?.id) {
      const shownFlowIds = flows.map((f) => f.id);
      const flowId = repairMessageModelId(output.flow.id, shownFlowIds);
      if (flowId !== output.flow.id) {
        traceStep("flow", `Id "${output.flow.id}" corrigido para "${flowId}" (erro de cópia do modelo)`);
        output.flow = { id: flowId };
      }
      const already = output.actions.some((a) => a.type === "send_whatsapp_flow" && a.flowId === flowId);
      if (!already) output.actions = [{ type: "send_whatsapp_flow", flowId }, ...output.actions];
    }

    // Anexos pedidos: só os oferecidos neste turno; viram a ação de envio.
    const offeredIds = new Set(offeredAttachments.map((a) => a.id));
    const chosen = [...new Set((output.attachments ?? []).filter((id) => offeredIds.has(id)))];
    // "Enviar sempre": sai quando o material dele é fonte forte da resposta
    // (qualquer um dos trechos lidos, não só o primeiro) e a resposta não é
    // só um aviso de transferência (com orientação antes, o anexo vai junto).
    const onlyTransfer = output.handoff && !answersBeforeHandoff(output.reply);
    const strongDoc = (docId: string) => (docSimilarity.get(docId) ?? 0) >= MAIN_SOURCE_SIMILARITY;
    const automatic = onlyTransfer
      ? []
      : offeredAttachments.filter((a) => a.autoSend && strongDoc(a.docId) && !chosen.includes(a.id)).map((a) => a.id);
    if (automatic.length > 0) traceStep("mídia", `Anexo de envio automático (material é fonte forte da resposta): ${automatic.map((id) => offeredAttachments.find((x) => x.id === id)?.name ?? id).join(", ")}`);
    // Por que um anexo "enviar sempre" não saiu: a tela mostra o motivo.
    for (const a of offeredAttachments.filter((x) => x.autoSend && !chosen.includes(x.id) && !automatic.includes(x.id))) {
      const sim = docSimilarity.get(a.docId) ?? 0;
      traceStep("mídia", `"${a.name}" não enviado: ${onlyTransfer ? "o turno só transferiu" : `o material "${docTitleOf.get(a.docId) ?? "?"}" não é fonte forte da resposta (${sim.toFixed(2)} < ${MAIN_SOURCE_SIMILARITY.toFixed(2)})`}`);
    }
    const picked = [...chosen, ...automatic].slice(0, MATERIAL_ATTACHMENT_LIMITS.perReply);
    output.attachments = picked;
    if (chosen.length > 0) traceStep("mídia", `O agente pediu para enviar: ${chosen.map((id) => offeredAttachments.find((x) => x.id === id)?.name ?? id).join(", ")}`);
    if (picked.length > 0) {
      output.actions = [...output.actions, { type: "send_material_attachment", attachmentIds: picked } as V2Action];
    }

    // Aplica renderizador de mensagens em todas as respostas.
    output.reply = breakInlineSteps(renderMessage(output.reply, renderVars) ?? output.reply);

    return {
      output,
      inputTokens: result.inputTokens + correctorTokens.input,
      outputTokens: result.outputTokens + correctorTokens.output,
      toolCalls: result.toolCalls,
      wasExpanded,
    };
  }

  /**
   * Nome de menu/botão/tela entre aspas que não está em nenhuma fonte:
   * pede uma reescrita só com o material. Se ainda inventar, transfere.
   */
  async function checkQuotedTerms(r: Awaited<ReturnType<typeof attempt>>): Promise<void> {
    // Link citado que não está nos trechos lidos: procura nos materiais
    // liberados (o trecho com o link nem sempre vem na busca por
    // significado). Domínio liberado na configuração também é fonte: o
    // operador autorizou esse endereço.
    const replyUrls = [...r.output.reply.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)].map((m) => m[0].replace(/[.,;:!?]+$/, ""));
    const readTexts = [...prefetch.chunks.map((c) => c.content), ...knowledgeChunkTexts(r.toolCalls)].join("\n");
    const missingUrls = replyUrls.filter((u) => !readTexts.includes(u));
    const linkedChunks = missingUrls.length > 0
      ? await knowledgeChunksContaining({ agentId: args.agentId, needles: missingUrls, allowedDocIds: promptDocIds }).catch(() => [])
      : [];
    if (linkedChunks.length > 0) traceStep("verificação", `Link citado encontrado em material liberado: ${[...new Set(linkedChunks.map((c) => `"${c.docTitle}"`))].join(", ")}`);
    const allowedDomainsLine = (args.config.allowedDomains ?? []).length > 0
      ? `Endereços liberados pela empresa (podem ser citados): ${args.config.allowedDomains.map((d) => `https://${d}`).join(", ")}`
      : "";
    // O valor que o cliente digitou vai ao modelo como marcador; nas fontes
    // (cadastro, consultas) ele aparece por extenso e a resposta que repetia
    // o marcador era barrada como "sem fonte". As fontes ganham o mesmo
    // marcador — o valor real não vai ao modelo que confere.
    const known = (s: string) => (vault.size > 0 ? vault.tokenizeKnown(s) : s);
    const contextJson = known(JSON.stringify([args.context.contact, args.context.selectedDeal, args.context.citableContact, args.context.citableDeal, args.context.siteContext ?? null]));
    const lookupTexts = lookupResultTexts(r.toolCalls).map(known);
    // Cartão que sai neste turno (produto achado pela busca): o texto dele
    // é o que o cliente lê junto da resposta — "taxa de matrícula R$ 99"
    // ou "matrícula isenta" vem dali.
    const turnCardIds = (r.output.actions ?? [])
      .filter((a) => a.type === "send_product" && typeof (a as { productId?: unknown }).productId === "string")
      .map((a) => String((a as { productId?: unknown }).productId))
      .filter((id) => !cardTexts.has(id));
    const turnCardTexts = turnCardIds.length > 0
      ? [...(await productCardTexts(turnCardIds, priceChannelForCards).catch(() => new Map<string, string>())).values()]
      : [];
    // Só o que é fonte de verdade. Com o prompt inteiro (guias, lista de
    // títulos de todos os materiais) qualquer palavra comum, como
    // "Documentos" ou "Solicitações", passava como se tivesse fonte.
    const sources = [
      userMessage,
      ...previousMessages.map((m) => m.content),
      ...prefetch.chunks.flatMap((c) => [c.docTitle, c.content]),
      ...knowledgeChunkTexts(r.toolCalls),
      ...linkedChunks.flatMap((c) => [c.docTitle, c.content]),
      allowedDomainsLine,
      ...lookupTexts,
      ...catalogSourceTexts,
      ...turnCardTexts,
      args.themeInstructions ?? "",
      ...args.config.globalRules,
      // Persona e jeito de falar ("sou o Léo, assistente virtual…"): quem o
      // agente é e o que ele faz na conversa vem daqui.
      args.config.tone ?? "",
      ...args.config.variables.map((v) => `${v.key}: ${v.value}`),
      ...(args.config.calendar?.events ?? []).map((e) => e.title),
      // Calendário publicado inteiro: o do prompt tem janela e limite de linhas.
      calendarSourceText(args.config.calendar?.events),
      args.config.businessHours?.offHoursMessage ?? "",
      ...messageModels.map((m) => m.name),
      // Modo "combinar": o texto da mensagem pronta mostrado ao modelo é fonte.
      ...messageModels.map((m) => m.content ?? "").filter((t) => t.trim()),
      contextJson,
      calendarPromptSection(args.config.calendar?.events, new Date(), args.config.businessHours?.timezone || "America/Sao_Paulo"),
      businessHoursText(args.config),
      // "Hoje é domingo", "o encontro de 19/09 já passou": vêm da data de hoje.
      currentDateLine(args.config.businessHours?.timezone),
      // O que um aviso temporário em vigor afirma é fonte.
      noticesPromptSection(activeNotices(args.config), args.config),
    ].map(canonSource);
    // Fontes de fato: sem as mensagens da conversa (o que o cliente diz não
    // prova que a coisa existe). O texto lido de imagem ou documento enviado
    // neste turno vale como fonte sobre o caso dele.
    // Fica fora das fontes da empresa (e do checador): um print editado com
    // "matrícula grátis" não pode valer como política. Só as checagens fixas
    // (termo entre aspas, caminho de menu, nome ligado a fato) o leem.
    const turnReadings = clientDocumentTexts([userMessage]).map(canonSource);
    const factSources = sources.slice(1 + previousMessages.length);
    // As mesmas fontes de fato valem para os textos do modelo fora da resposta (opções,
    // variáveis, memória): o motor as lê em `groundingSources` (sem mensagem do cliente).
    (r as { groundingSources?: string[] }).groundingSources = factSources;
    const readingSources = [...factSources, ...turnReadings];
    const clientTexts = [userMessage, ...previousMessages.filter((m) => m.role === "user").map((m) => m.content)];
    // Valores que o cliente informou sobre a própria situação ("a cobrança
    // veio R$ 480") contam como fonte nas regras: explicar a cobrança dele com
    // a regra do material é o esperado. Confirmar como preço da empresa um
    // valor que só o cliente disse ("é R$ 30, né?" → "isso") fica com a
    // checagem por modelo, que distingue os dois casos.
    type Unsupported = { label: string; text: string };
    const tz = args.config.businessHours?.timezone || "America/Sao_Paulo";
    // Retorno combinado: a pessoa pediu para falar depois ("me chama às
    // 18h", "amanhã de manhã") ou o modelo agendou a retomada. A frase que
    // confirma quando o agente volta não é afirmação sobre a empresa — era
    // cortada como "sem fonte" e saía a frase de escape no lugar.
    // Só com a retomada agendada de fato: prometer voltar sem agendar não
    // é confirmação, é promessa sem lastro.
    const scheduleAction = (r.output.actions ?? []).find((a) => a.type === "schedule_message") as { at?: string } | undefined;
    const withoutSchedulingConfirmations = (reply: string, list: Unsupported[]): Unsupported[] => {
      if (!scheduleAction || list.length === 0) return list;
      const confirmations = schedulingConfirmationSentences(reply, scheduleAction.at ?? null);
      if (confirmations.length === 0) return list;
      const bare = (t: string) => t.trim().replace(/[.!?]+$/, "").trim();
      // A marcação tem de caber na frase de confirmação; uma marcação maior
      // só passa se o que sobra fora dela é curto e sem número.
      const covered = (u: Unsupported) => confirmations.some((c) => {
        if (bare(c).includes(bare(u.text))) return true;
        if (!bare(u.text).includes(bare(c))) return false;
        const rest = bare(u.text).replace(bare(c), " ").trim();
        return rest.split(/\s+/).filter(Boolean).length <= 2 && !/\d/.test(rest);
      });
      const kept = list.filter((u) => !(u.text && !/R\$|%|https?:\/\//.test(u.text) && covered(u)));
      if (kept.length < list.length) traceStep("verificação", `Confirmação do retorno combinado não passa pela conferência: ${confirmations.map((c) => `"${c}"`).join(", ")}`);
      return kept;
    };
    // Nome de oferta inventado (`offerNameCheck`): "off" (padrão) não lê nada.
    // Sem `offerTerms` a checagem é inerte e nem busca o catálogo.
    const offerCheckOn = args.config.offerNameCheck === "flag" && vocab.offerTerms.length > 0;
    const offerCatalogNames = offerCheckOn
      ? await listV2ProductNames({ allowedIds: args.config.productPolicy?.enabled ? args.config.productPolicy.allowedProductIds : undefined }).catch(() => [] as string[])
      : [];
    const unsupportedOf = (reply: string, reason?: string): Unsupported[] => withoutSchedulingConfirmations(reply, rawUnsupportedOf(reply, reason));
    const rawUnsupportedOf = (reply: string, reason?: string): Unsupported[] => [
      // Tempo verbal que a data desmente e que não se conserta só no verbo
      // ("já passou" com data que ainda vem): a frase sai.
      ...tenseMismatches(reply, new Date(), tz).filter((t) => !t.fixed).map((t) => ({ label: `"${t.sentence}" (${t.why})`, text: t.sentence })),
      // Instrução que a própria decisão desautoriza ("a possibilidade de X
      // não está especificada" + "acesse o portal e confira a opção de X"):
      // sai só essa frase; o reconhecimento e o resto da resposta ficam.
      ...admittedMissingInstructions(reply, reason).map((s) => ({ label: `"${s}" (instrução sobre o que a própria decisão admite não estar no material)`, text: s })),
      ...clientNamesBoundToFacts(reply, clientTexts, readingSources).map((n) => ({ label: `"${n}" (nome citado pelo cliente que não está nas fontes, ligado a data ou valor)`, text: n })),
      ...unsupportedQuotedTerms(reply, sources, readingSources).map((t) => ({ label: `"${t}"`, text: t })),
      ...unsupportedMenuPaths(reply, sources, readingSources).map((t) => ({ label: `"${t}"`, text: t })),
      ...unsupportedFigures(reply, sources, clientTexts).map((t) => ({ label: t, text: t })),
      ...unsupportedFacts(reply, sources, clientTexts).map((t) => ({ label: t, text: t })),
      ...unsupportedHedges(reply, sources).map((h) => ({ label: `"${h}" (palpite sem fonte)`, text: h })),
      ...(offerCheckOn
        ? unsupportedOfferNames({ reply, offerTerms: vocab.offerTerms, catalogNames: offerCatalogNames, sources: factSources, clientTexts, ignore: vocab.offerNameIgnore })
            .map((n) => ({ label: `"${n}" (nome de oferta que não está no catálogo nem nas fontes)`, text: n }))
        : []),
    ];
    // Checagem por modelo: o que as regras não pegam (política sem número,
    // conhecimento geral, recurso ou material que não existe). Só roda
    // quando as regras não acharam nada e a resposta não é transferência.
    // O que o agente já disse não é fonte: uma afirmação sem fonte que
    // escapasse num turno sustentaria as seguintes. Vai só como contexto.
    // Fontes fixas (calendário, horário, data, informações fixas, instruções,
    // cadastro) antes dos trechos longos: com o limite de tamanho da
    // checagem, o calendário ficava no fim e era cortado — a data certa do
    // calendário era barrada como "sem fonte" e o cliente, transferido.
    const fixedFirst = [
      // Cartões de produto primeiro: curtos e o dado mais específico (taxa,
      // isenção, parcelas). No fim, depois das regras e da busca, o teto de
      // tamanho da checagem cortava o cartão.
      ...[...cardTexts.values()],
      ...turnCardTexts,
      calendarPromptSection(args.config.calendar?.events, new Date(), args.config.businessHours?.timezone || "America/Sao_Paulo"),
      calendarSourceText(args.config.calendar?.events),
      businessHoursText(args.config),
      currentDateLine(args.config.businessHours?.timezone),
      noticesPromptSection(activeNotices(args.config), args.config),
      ...args.config.variables.map((v) => `${v.key}: ${v.value}`),
      args.themeInstructions ?? "",
      ...args.config.globalRules,
      args.config.tone ?? "",
      contextJson,
      allowedDomainsLine,
      ...linkedChunks.map((c) => `${c.docTitle}\n${c.content}`),
      ...messageModels.filter((m) => m.content?.trim()).map((m) => `${m.name}\n${m.content}`),
      ...lookupTexts,
      ...catalogSourceTexts.filter((t) => ![...cardTexts.values()].includes(t)),
    ].filter((s) => s && s.trim()).map(canonSource);
    const claimSources = [...fixedFirst, ...factSources.filter((s) => !fixedFirst.includes(s))];
    // Evidência do turno: com o total acima do limite do checador, ela tem fatia reservada.
    const claimEvidence = [
      ...cardTexts.values(), ...turnCardTexts, contextJson, allowedDomainsLine,
      ...linkedChunks.map((c) => `${c.docTitle}\n${c.content}`), ...lookupTexts, ...catalogSourceTexts,
      ...factSources.filter((s) => !fixedFirst.includes(s)),
    ].filter((s) => s && s.trim()).map(canonSource);
    const agentHistory = previousMessages.filter((m) => m.role === "assistant").map((m) => m.content);
    // O que o agente pode dizer do cadastro (inclui informações montadas):
    // valor literal nos dados é sustentado sem depender do modelo.
    const citableValues = [args.context.citableContact, args.context.citableDeal]
      .flatMap((o) => Object.values(o ?? {}))
      .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
      .map((v) => String(v).trim())
      .filter((v) => v.length >= 4);
    const modelClaims = async (output: V2LLMOutput): Promise<Unsupported[]> => {
      // Transferência só com o aviso não tem o que conferir; com orientação
      // (que agora chega ao cliente antes do aviso), confere.
      // Textos do modelo fora da resposta (rótulos de opção, variáveis, parâmetros de modelo)
      // vão junto, na mesma chamada: também chegam ao cliente e não podem prometer sem fonte.
      // Cada trecho decide por si: rótulo curto ("Segunda via do boleto") ou valor de variável
      // não é afirmação; juntar os trechos formava um texto "afirmativo" e disparava a conferência
      // onde origin/main não chamava o modelo.
      const fragments = modelTextFragments(output.actions).filter(fragmentIsClaim);
      const replyWorthChecking = !((output.handoff && !answersBeforeHandoff(output.reply)) || !worthClaimCheck(output.reply));
      const fragmentsWorthChecking = fragments.length > 0;
      if (!replyWorthChecking && !fragmentsWorthChecking) return [];
      if ((args.config.groundingCheck ?? "model") !== "model") {
        traceStep("verificação", "Checagem por modelo desligada na configuração — só as regras fixas conferiram a resposta");
        return [];
      }
      // Apresentação curta de mensagem pronta/anexo: o conteúdo vem do
      // material; a frase só anuncia o envio ("vou te orientar…"). Conferir
      // a frase barrava o envio e transferia o cliente.
      // Formulário (flow) e cartão de produto também: a frase só anuncia o envio.
      const presentsMaterial =
        !!output.messageModel?.id ||
        (output.attachments?.length ?? 0) > 0 ||
        !!output.flow?.id ||
        (output.actions ?? []).some((a) => a.type === "send_product" || a.type === "send_whatsapp_flow");
      const replyChecked = replyWorthChecking && !(presentsMaterial && output.reply.trim().split(/\s+/).length <= 40);
      if (!replyChecked && !fragmentsWorthChecking) return [];
      const checkedText = [...(replyChecked ? [output.reply] : []), ...(fragmentsWorthChecking ? fragments.map((f) => `- ${f}`) : [])].join("\n");
      // Documento/imagem do cliente é fonte sobre o caso dele; conta certa
      // com valores das fontes ("documento menos desconto") vai conferida.
      const clientDocuments = clientDocumentTexts(clientTexts);
      const derivedAmounts = [...moneyDerivations(output.reply, sources), ...percentDerivations(output.reply, sources)].map((d) => `${d.token} = ${d.expr}`);
      if (derivedAmounts.length > 0) traceStep("verificação", `Conta conferida: ${derivedAmounts.join("; ")}`);
      const checkArgs = { model: v2FastAuxModel(args.config.model), apiKey, reply: checkedText, sources: claimSources, clientTexts, agentHistory, citableValues, clientDocuments, derivedAmounts, productCards: [...cardTexts.values(), ...turnCardTexts, ...searchCardTexts(r.toolCalls)], verifiableTerms: vocab.verifiableTerms, cardEquivalents: vocab.cardEquivalents, evidenceSources: claimEvidence, evidenceShare: args.config.groundingEvidenceShare, allowedDomains: args.config.allowedDomains ?? [], ...(args.config.offerNameCheck === "flag" ? { offerTerms: vocab.offerTerms } : {}) };
      // As duas leituras saem juntas (em paralelo): a segunda serve de nova
      // tentativa quando a primeira falha e de confirmação quando ela marca
      // algo. Em série, cada uma somava até 8 s à espera do cliente.
      // AI_V2_CLAIM_CHECK_PARALLEL=0 volta à ordem antiga (uma por vez).
      const parallelReads = process.env.AI_V2_CLAIM_CHECK_PARALLEL !== "0";
      let res: Awaited<ReturnType<typeof checkClaimsWithModel>>;
      let again: Awaited<ReturnType<typeof checkClaimsWithModel>> | undefined;
      if (parallelReads) {
        const [a, b] = await Promise.all([checkClaimsWithModel(checkArgs), checkClaimsWithModel(checkArgs)]);
        r.inputTokens += a.inputTokens + b.inputTokens;
        r.outputTokens += a.outputTokens + b.outputTokens;
        res = a.ok ? a : b;
        again = a.ok && b.ok ? b : undefined;
      } else {
        res = await checkClaimsWithModel(checkArgs);
        r.inputTokens += res.inputTokens;
        r.outputTokens += res.outputTokens;
        // Checagem que falhou (erro ou tempo) tenta mais uma vez: sem ela, o
        // passo a passo não conferido virava transferência.
        if (!res.ok) {
          res = await checkClaimsWithModel(checkArgs);
          r.inputTokens += res.inputTokens;
          r.outputTokens += res.outputTokens;
        }
      }
      // Segunda leitura quando a primeira marca algo: o checador varia de uma
      // chamada para outra e barrava, uma vez em cinco, o passo que o material
      // traz com outras palavras — a mesma pergunta ora respondia, ora
      // transferia. Fica marcado só o que as duas leituras apontam.
      if (res.ok && res.unsupported.length > 0) {
        if (!again) {
          again = await checkClaimsWithModel(checkArgs);
          r.inputTokens += again.inputTokens;
          r.outputTokens += again.outputTokens;
        }
        const second = again;
        if (second?.ok) {
          const confirmed = res.unsupported.filter((c) => second.unsupported.some((d) => sameClaim(c, d)));
          if (confirmed.length < res.unsupported.length) {
            traceStep("verificação", `Segunda leitura não confirmou ${res.unsupported.length - confirmed.length} marcação(ões) — ${res.unsupported.filter((c) => !confirmed.includes(c)).map((c) => `"${c}"`).join(", ")}`);
          }
          res.unsupported = confirmed;
        }
      }
      // Checagem indisponível (erro ou tempo): passo a passo, caminho de tela
      // ou link não conferido não sai — as regras fixas não pegam esses.
      if (!res.ok && statesProcedure(output.reply)) {
        traceStep("verificação", "Checagem por modelo indisponível e a resposta traz passo a passo, caminho ou link não conferido");
        return [{ label: "um passo a passo, caminho ou link que não pôde ser conferido nos materiais", text: "" }];
      }
      if (!res.ok) traceStep("verificação", "Checagem por modelo indisponível (erro ou tempo) — só as regras fixas conferiram a resposta");
      if (res.unsupported.length > 0) traceStep("verificação", `Checagem por modelo: ${res.unsupported.length} afirmação(ões) sem fonte — ${res.unsupported.map((c) => `"${c}"`).join(", ")}`);
      else if (res.ok) traceStep("verificação", "Checagem por modelo: tudo sustentado pelos materiais");
      // Apontado num texto que não é a resposta: cai da ação (o valor ou a ação), sem mexer na resposta.
      let replyClaims = res.unsupported;
      if (fragmentsWorthChecking && res.unsupported.length > 0) {
        const inFragments = res.unsupported.filter((c) => fragments.some((f) => claimTouchesText(c, f)));
        if (inFragments.length > 0) {
          const dropped = dropFlaggedModelText(output.actions, inFragments);
          output.actions = dropped.actions;
          traceStep("verificação", `Checagem por modelo: texto do modelo fora da resposta sem fonte não sai (${dropped.drops.map((d) => `${d.type}.${d.field}`).join(", ") || "nenhum campo"})`);
          noteV2Fact("modelTextUnsupported", { count: inFragments.length, fields: dropped.drops.map((d) => `${d.type}.${d.field}`) });
          replyClaims = res.unsupported.filter((c) => replyChecked && claimTouchesText(c, output.reply));
        }
      }
      return withoutSchedulingConfirmations(output.reply, replyClaims.map((c) => ({ label: `"${c}" (afirmação que não está nos materiais)`, text: c })));
    };
    const labelsOf = (list: Unsupported[]) => list.map((u) => u.label);
    const textsOf = (list: Unsupported[]) => list.map((u) => u.text).filter(Boolean);

    // Resposta que só reescreve a mensagem do cliente (na voz dele): pede uma
    // resposta de verdade uma vez; se repetir, transfere.
    if (echoesClientText(r.output.reply, userMessage)) {
      traceStep("verificação", "A resposta reescreve a mensagem do cliente em vez de responder a ela → pedindo outra resposta");
      let fixedEcho: V2LLMOutput | null = null;
      try {
        const res = await generateWithTools({
          model: args.config.model,
          apiKey: chatKey,
          system: [system, "# REVISÃO", "Sua resposta anterior reescreveu a mensagem do cliente, na voz dele, em vez de responder a ela. Você é o atendente: não redija mensagens para o cliente. Responda ao que ele pede ou relata na mensagem, com as fontes; se não tiver como resolver, diga que vai chamar a equipe e marque handoff=true. Devolva o JSON completo no formato exigido."].join("\n\n"),
          messages: [...messages, { role: "assistant", content: JSON.stringify(r.output) }] as any,
          temperature: 0,
          maxOutputTokens: responseLengthToMaxTokens(args.config.responseLength),
          maxSteps: 1,
          jsonMode,
        });
        r.inputTokens += res.inputTokens;
        r.outputTokens += res.outputTokens;
        const raw = res.text.trim().replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
        const json = extractFirstJSONObject(raw);
        const parsed = json ? v2LLMOutputSchema.safeParse(JSON.parse(json)) : undefined;
        if (parsed?.success) {
          const candidate = parsed.data as V2LLMOutput;
          candidate.reply = renderMessage(candidate.reply, renderVars) ?? candidate.reply;
          if (!echoesClientText(candidate.reply, userMessage)) fixedEcho = candidate;
        }
      } catch {
        fixedEcho = null;
      }
      if (fixedEcho) {
        r.output = fixedEcho;
        traceStep("verificação", "Nova resposta responde ao pedido do cliente");
      } else {
        r.output = { ...r.output, reply: "", handoff: true, reason: "A resposta só reescrevia a mensagem do cliente." };
        traceStep("verificação", "A nova resposta também só reescrevia a mensagem do cliente → transfere");
        return;
      }
    }

    // Pergunta devolvida: o cliente pediu um dado dele e a resposta pede o
    // mesmo dado a ele ("me diga se você tem…"). Ele perguntou porque não
    // sabe; devolver a pergunta o deixava em círculo até desistir.
    const askedTerm = r.output.handoff ? null : asksBackOwnData(userMessage, r.output.reply);
    if (askedTerm) {
      traceStep("verificação", `O cliente pediu "${askedTerm}" e a resposta devolveu a pergunta a ele → pedindo outra resposta`);
      let fixedAsk: V2LLMOutput | null = null;
      try {
        const res = await generateWithTools({
          model: args.config.model,
          apiKey: chatKey,
          system: [system, "# REVISÃO", `O cliente perguntou um dado dele ("${askedTerm}") e sua resposta pediu esse mesmo dado a ele. Ele perguntou porque não sabe: não devolva a pergunta. Se o dado está nos dados do cliente e pode ser dito, informe. Se não está, ou o valor não é o que ele pediu, diga que não aparece no cadastro e passe o caminho para obtê-lo que estiver nas fontes; se as fontes não trazem esse caminho, diga que vai chamar a equipe e marque handoff=true. Devolva o JSON completo no formato exigido.`].join("\n\n"),
          messages: [...messages, { role: "assistant", content: JSON.stringify(r.output) }] as any,
          temperature: 0,
          maxOutputTokens: responseLengthToMaxTokens(args.config.responseLength),
          maxSteps: 1,
          jsonMode,
        });
        r.inputTokens += res.inputTokens;
        r.outputTokens += res.outputTokens;
        const raw = res.text.trim().replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
        const json = extractFirstJSONObject(raw);
        const parsed = json ? v2LLMOutputSchema.safeParse(JSON.parse(json)) : undefined;
        if (parsed?.success) {
          const candidate = parsed.data as V2LLMOutput;
          candidate.reply = renderMessage(candidate.reply, renderVars) ?? candidate.reply;
          if (candidate.handoff || !asksBackOwnData(userMessage, candidate.reply)) fixedAsk = candidate;
        }
      } catch {
        fixedAsk = null;
      }
      if (fixedAsk) {
        r.output = fixedAsk;
        traceStep("verificação", fixedAsk.handoff ? "Nova resposta: o dado não está nas fontes → transfere" : "Nova resposta responde ao dado pedido");
      } else {
        r.output = { ...r.output, reply: "", handoff: true, reason: "O cliente pediu um dado dele que o agente não tinha; a resposta devolvia a pergunta." };
        traceStep("verificação", "A nova resposta também devolvia a pergunta → transfere");
        return;
      }
    }

    // Tempo verbal x data: "os encontros foram realizados de 06/11 a 09/11"
    // com 06/11 ainda por vir. Quando é só o verbo, conserta; senão a frase
    // sai (regra em `unsupportedOf`).
    // O modelo também lê o cadastro por extenso e às vezes repete o valor
    // real (o e-mail que o cliente digitou) em vez do marcador: com as fontes
    // marcadas, a frase com o e-mail certo saía como "sem fonte". A resposta
    // ganha o mesmo marcador antes da conferência; na saída ele vira a versão
    // mascarada, como quando o modelo usa o marcador.
    if (vault.size > 0) r.output = { ...r.output, reply: known(r.output.reply) };
    for (const t of tenseMismatches(r.output.reply, new Date(), tz)) {
      if (!t.fixed) continue;
      r.output = { ...r.output, reply: r.output.reply.replace(t.sentence, t.fixed) };
      traceStep("verificação", `Tempo verbal corrigido: ${t.why}`);
    }
    let output = r.output;
    conferenceFlagged.length = 0;
    let flags = unsupportedOf(output.reply, output.reason);
    // A checagem por modelo já leu as frases que sobram? Depois dela, o
    // corte não precisa de nova checagem (só das regras fixas).
    let modelChecked = false;
    if (flags.length === 0) {
      flags = await modelClaims(output);
      modelChecked = true;
    }
    if (flags.length === 0) return;
    conferenceFlagged.push(...textsOf(flags));
    const firstLabels = labelsOf(flags);
    const firstList = firstLabels.join(", ");
    noteV2Fact("verification", { unsupported: firstLabels, rewritten: false, forcedHandoff: false });

    // Política do agente para afirmação sem base (`unsupportedClaimPolicy`).
    // "log" (padrão) é o fluxo de sempre, sem nenhuma chamada nem fato novo.
    const claimPolicy = args.config.unsupportedClaimPolicy ?? "log";
    const noteVerification = (v: Record<string, unknown>) => {
      if (claimPolicy === "log") return noteV2Fact("verification", v);
      const outcome = typeof v.policyOutcome === "string"
        ? v.policyOutcome
        : v.forcedHandoff === true ? "handoff"
          : v.answeredWithConfirmed === true ? "answered_confirmed"
            : v.replyCleared === true ? "reply_cleared"
              : Array.isArray(v.trimmed) && v.trimmed.length > 0 ? "trimmed"
                : "rewritten";
      noteV2Fact("verification", { ...v, policy: claimPolicy, regenerations: policyRegenerations, policyOutcome: outcome });
    };
    if (claimPolicy === "safe_fallback" && !output.handoff) {
      // Resposta neutra (ou transferência), sem nova chamada ao modelo.
      if (args.config.unsupportedClaimFallbackAction === "handoff") {
        traceStep("verificação", `Resposta cita ${firstList}, que não está no material nem na conversa → política "resposta segura": transfere`);
        noteVerification({ unsupported: firstLabels, rewritten: false, forcedHandoff: true, policyOutcome: "safe_handoff" });
        noteV2Fact("handoffCause", "verification", { keepFirst: true });
        r.output = {
          ...output,
          reply: "",
          speech: undefined,
          attachments: [],
          handoff: true,
          actions: [...output.actions.filter((a) => a.type !== "handoff"), { type: "handoff" }],
          reason: `Citava ${firstList}, que não está no material.`,
        };
        return;
      }
      const neutral = args.config.unsupportedClaimFallbackMessage?.trim() || noSourceReplyMessage(args.config) || GROUNDING_FALLBACK_DEFAULT;
      traceStep("verificação", `Resposta cita ${firstList}, que não está no material nem na conversa → política "resposta segura": sai a frase neutra`);
      noteVerification({ unsupported: firstLabels, rewritten: false, forcedHandoff: false, onlyFallback: true, policyOutcome: "safe_fallback" });
      r.output = { ...output, reply: neutral, speech: undefined, attachments: [] };
      fallbackOutputs.add(r.output);
      return;
    }
    if (claimPolicy === "regenerate_once" && !output.handoff && policyRegenerations < 1) {
      // Uma nova tentativa só com o que está na base. No máximo uma por turno:
      // se ainda sobrar afirmação sem base, vale o corte das frases e, sem
      // nova chamada ao modelo, a saída configurada de sempre.
      policyRegenerations += 1;
      const regenList = firstLabels.join(", ");
      traceStep("verificação", `Resposta cita ${regenList}, que não está no material nem na conversa → política "refazer uma vez"`);
      try {
        const regen = await generateWithTools({
          model: args.config.model,
          apiKey: chatKey,
          system: [
            system,
            "# REVISÃO",
            `Sua resposta anterior cita ${regenList}, que não aparece nos trechos da base, nas instruções nem na conversa. Escreva a resposta de novo afirmando SOMENTE o que está nos trechos da base, nas instruções e nos dados do cliente. O que a base não cobre: diga com naturalidade que vai confirmar essa informação; não invente, não estime e não generalize. Mantenha o acolhimento, a resposta ao que tem fonte e o próximo passo. Devolva o JSON completo no formato exigido.`,
          ].join("\n\n"),
          messages: [...messages, { role: "assistant", content: JSON.stringify(output) }] as any,
          temperature: 0,
          maxOutputTokens: responseLengthToMaxTokens(args.config.responseLength),
          maxSteps: 1,
          jsonMode,
        });
        r.inputTokens += regen.inputTokens;
        r.outputTokens += regen.outputTokens;
        const regenRaw = regen.text.trim().replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
        const regenJson = extractFirstJSONObject(regenRaw);
        const regenParsed = regenJson ? v2LLMOutputSchema.safeParse(JSON.parse(regenJson)) : undefined;
        if (regenParsed?.success) {
          const fresh = regenParsed.data as V2LLMOutput;
          fresh.reply = renderMessage(fresh.reply, renderVars) ?? fresh.reply;
          fresh.speech = undefined;
          if (output.voice === true) fresh.voice = true;
          let freshFlags = unsupportedOf(fresh.reply, fresh.reason);
          if (freshFlags.length === 0) freshFlags = await modelClaims(fresh);
          if (freshFlags.length === 0) {
            traceStep("verificação", "Nova resposta só com o que está na base → sai essa");
            noteVerification({ unsupported: firstLabels, rewritten: true, forcedHandoff: false, policyOutcome: "regenerated" });
            r.output = fresh;
            rewrittenOutputs.add(fresh);
            return;
          }
          traceStep("verificação", `A nova resposta ainda cita ${labelsOf(freshFlags).join(", ")} → segue o corte e a saída de sempre, sem nova chamada ao modelo`);
        }
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : err }, "[ai-v2] nova tentativa da conferência falhou");
      }
    }


    // 1) Corte: tira só as frases marcadas, sem nova chamada ao modelo. A
    // reescrita pelo modelo parafraseava a mesma afirmação e o cliente era
    // transferido sem receber a parte certa da resposta. Duas rodadas no
    // máximo: a segunda cobre o que a checagem por modelo apontar no que sobrou.
    const removedTexts: string[] = [];
    for (let round = 0; round < 2 && flags.length > 0 && textsOf(flags).length === flags.length; round += 1) {
      const trimmed = trimUnsupportedSentences(output.reply, textsOf(flags));
      if (!trimmed) break;
      // O que sobrou não fala mais do que o cliente perguntou: não sai como
      // se fosse resposta; vai para a reescrita só com o material.
      if (trimDroppedTheAnswer(userMessage, output.reply, trimmed.reply) || trimDroppedAPart(userMessage, output.reply, trimmed.reply)) {
        traceStep("verificação", "O corte tiraria a parte que respondia a pergunta → reescreve em vez de mandar o resto");
        break;
      }
      // O roteiro falado do modelo pode ter a frase cortada: não vale mais.
      const candidate: V2LLMOutput = { ...output, reply: trimmed.reply, speech: undefined };
      let still = unsupportedOf(candidate.reply, candidate.reason);
      if (still.length === 0 && !modelChecked) {
        still = await modelClaims(candidate);
        modelChecked = true;
      }
      traceStep("verificação", `Resposta cita ${labelsOf(flags).join(", ")}, que não está no material nem na conversa — frase retirada da resposta`);
      removedTexts.push(...trimmed.removed);
      output = candidate;
      flags = still;
      conferenceFlagged.push(...textsOf(still));
    }
    if (flags.length === 0) {
      noteVerification({ unsupported: firstLabels, rewritten: true, trimmed: removedTexts, forcedHandoff: false });
      r.output = output;
      return;
    }

    // 2) Reescrita pelo modelo: só tirar o que foi apontado, sem trocar por
    // outra afirmação parecida. Se ela devolve só frases que já estavam na
    // resposta, não há nada novo a conferir por modelo.
    const list = labelsOf(flags).join(", ");
    traceStep("verificação", `Resposta cita ${list}, que não está no material nem na conversa — pedindo reescrita`);
    const reviewSystem = [
      system,
      "# REVISÃO",
      `Sua resposta anterior cita ${list}, que não aparece nos trechos da base, nas instruções nem na conversa. Tire essas afirmações da resposta e mantenha o resto como está: não as substitua por outra afirmação parecida, por uma generalidade ("pode variar", "depende do caso") nem por algo que também não esteja nas fontes. Use só nomes, passos e caminhos que estão nos trechos. Nome que o cliente citou e que não está nas fontes: não confirme que existe nem atribua a ele data, valor ou regra própria — dê a regra geral e diga que não consegue confirmar esse item. Não monte um passo a passo geral a partir do procedimento de outro serviço nem do que aparece numa imagem. Mantenha a resposta a cada pergunta da mensagem do cliente que tem fonte, o acolhimento e o próximo passo (a pergunta ou o pedido do fim); tirar uma frase não é motivo para deixar outra pergunta sem resposta; pergunta cuja resposta saiu ganha meia frase dizendo que não tem essa informação aqui, nunca fica em silêncio. Mantenha também o acolhimento, as frases do próprio atendimento ("anotei", "já está com a equipe", "te respondo por aqui"), o que as Regras globais escrevem literalmente (telefones, horários, frases entre aspas) e a pergunta ou o passo do fim. Se, sem essas afirmações, não sobra resposta ao que o cliente pediu, diga com naturalidade que não tem essa informação e diga o que as fontes mostram sobre o assunto (o cartão do produto, por exemplo). Transferir segue as instruções do agente: se elas mandam oferecer a equipe antes (perguntar se a pessoa quer que alguém continue), ofereça e não marque handoff; marque handoff=true só se as instruções mandam transferir, se a pessoa já pediu ou aceitou, ou se não há instrução sobre isso e ela precisa da informação para seguir. Nunca transfira por causa de preço de produto que está no cartão. Devolva o JSON completo no formato exigido.`,
    ].join("\n\n");
    // Com a nova tentativa da política já usada, a reescrita não roda (teto de custo).
    if (policyRegenerations === 0) try {
      const res = await generateWithTools({
        model: args.config.model,
        apiKey: chatKey,
        system: reviewSystem,
        messages: [...messages, { role: "assistant", content: JSON.stringify(output) }] as any,
        temperature: 0,
        maxOutputTokens: responseLengthToMaxTokens(args.config.responseLength),
        maxSteps: 1,
        jsonMode,
      });
      r.inputTokens += res.inputTokens;
      r.outputTokens += res.outputTokens;
      const raw = res.text.trim().replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
      const json = extractFirstJSONObject(raw);
      const parsed = json ? v2LLMOutputSchema.safeParse(JSON.parse(json)) : undefined;
      if (parsed?.success) {
        const fixed = parsed.data as V2LLMOutput;
        fixed.reply = renderMessage(fixed.reply, renderVars) ?? fixed.reply;
        // Roteiro falado da reescrita não passou pela conferência: o motor refaz a partir da resposta final.
        fixed.speech = undefined;
        // A resposta ia por áudio: a reescrita continua por áudio.
        if (output.voice === true) fixed.voice = true;
        // Reescrita que perdeu o link ou começa no meio ("Se aparecer…") não
        // sai assim: melhor uma pessoa do que uma resposta mutilada.
        if (!fixed.handoff && isMutilated(output.reply, fixed.reply, textsOf(flags))) {
          traceStep("verificação", "A reescrita ficou mutilada (perdeu o link ou a abertura) — não sai assim");
          throw new Error("reescrita mutilada");
        }
        let still = unsupportedOf(fixed.reply, fixed.reason);
        const rulesClean = still.length === 0;
        if (rulesClean && modelChecked && onlyKeptSentences(fixed.reply, output.reply, textsOf(flags))) {
          traceStep("verificação", "A reescrita só tirou as frases apontadas — sem nova checagem");
        } else if (rulesClean) {
          still = await modelClaims(fixed);
        }
        // A reescrita trouxe outra afirmação sem fonte: corta essa também,
        // se o que sobra ainda responde (senão, transfere).
        if (still.length > 0 && rulesClean && textsOf(still).length === still.length) {
          const trimmed = trimUnsupportedSentences(fixed.reply, textsOf(still));
          if (trimmed && unsupportedOf(trimmed.reply, fixed.reason).length === 0) {
            traceStep("verificação", `A reescrita ainda citava ${labelsOf(still).join(", ")} — frase retirada da resposta`);
            fixed.reply = trimmed.reply;
            still = [];
          }
        }
        if (still.length === 0) {
          // Reescrita vazia não é resposta: o motor perguntava "o que você
          // precisa" em cima de um formulário que acabou de ser conferido.
          // Se a configuração manda uma frase e era essa que a resposta
          // tentava dizer, ela sai. Senão a resposta fica vazia e a ação
          // do turno (etapa, campo) segue — sem transferência.
          if (!fixed.reply.trim() && output.reply.trim()) {
            const prescribed = prescribedReplyMatching(
              [args.themeInstructions ?? "", ...args.config.globalRules],
              output.reply,
              [...previousMessages].reverse().find((m) => m.role === "assistant")?.content,
            );
            if (prescribed) {
              traceStep("verificação", `A reescrita apagou a resposta; sai a frase da configuração: "${prescribed}"`);
              noteVerification({ unsupported: labelsOf(flags), rewritten: true, forcedHandoff: false, prescribed: true });
              r.output = { ...output, reply: prescribed };
              return;
            }
            traceStep("verificação", "A reescrita apagou a resposta inteira — não pergunta de novo o que o cliente precisa");
            noteVerification({ unsupported: labelsOf(flags), rewritten: true, forcedHandoff: false, replyCleared: true });
            r.output = { ...output, reply: "" };
            return;
          }
          traceStep("verificação", "Reescrita só com o material");
          noteVerification({ unsupported: labelsOf(flags), rewritten: true, forcedHandoff: false });
          r.output = fixed;
          rewrittenOutputs.add(fixed);
          return;
        }
      }
    } catch (err) {
      noteTurnDegraded(classifyLlmError(err));
      log.warn(
        { err: err instanceof Error ? err.message : err },
        "[ai-v2] revisão de termos falhou",
      );
    }
    // Responder com o que foi conferido, em vez de transferir: tira as
    // frases sem fonte e, se o que a pessoa pediu saiu junto, diz que vai
    // confirmar. Nada sem fonte vai ao cliente; a conversa não cai.
    // A frase é a do campo da tela ("Se não achar a informação"); com ela
    // preenchida, a conferência responde em vez de transferir.
    if (groundingAnswersWithoutHandoff(args.config) && !output.handoff) {
      const unconfirmed = noSourceReplyMessage(args.config) || GROUNDING_FALLBACK_DEFAULT;
      const trimmed = textsOf(flags).length === flags.length ? trimUnsupportedSentences(output.reply, textsOf(flags)) : null;
      const kept = trimmed && unsupportedOf(trimmed.reply, output.reason).length === 0 ? trimmed.reply.trim() : "";
      const droppedAnswer = !kept || trimDroppedTheAnswer(userMessage, output.reply, kept);
      const reply = kept ? (droppedAnswer ? `${kept} ${unconfirmed}` : kept) : unconfirmed;
      traceStep("verificação", `A reescrita ainda cita ${list} — responde só com o que foi conferido${droppedAnswer ? " e diz que vai confirmar" : ""}, sem transferir`);
      noteVerification({ unsupported: labelsOf(flags), rewritten: true, trimmed: kept ? [] : undefined, forcedHandoff: false, answeredWithConfirmed: true, ...(kept ? {} : { onlyFallback: true }) });
      // Só a frase de "sem fonte": os anexos do material que a resposta
      // apresentava não acompanham (o motor também não põe o fecho).
      r.output = { ...output, reply, speech: undefined, ...(kept ? {} : { attachments: [] }) };
      fallbackOutputs.add(r.output);
      return;
    }
    // Transfere, mas a resposta não vira a frase de "sem fonte": sai só a
    // frase sem apoio; o resto (o acolhimento que a regra pede) segue antes
    // do aviso de transferência. Sem nada conferido, sai só o aviso.
    const trimmedForHandoff = textsOf(flags).length === flags.length ? trimUnsupportedSentences(output.reply, textsOf(flags)) : null;
    const keptForHandoff = trimmedForHandoff && unsupportedOf(trimmedForHandoff.reply, output.reason).length === 0 ? trimmedForHandoff.reply.trim() : "";
    traceStep("verificação", keptForHandoff
      ? "A reescrita ainda cita o que não está no material — sai só o que foi conferido e transfere"
      : "A reescrita ainda cita o que não está no material — transferindo só com o aviso");
    noteVerification({ unsupported: labelsOf(flags), rewritten: false, forcedHandoff: true });
    noteV2Fact("handoffCause", "verification", { keepFirst: true });
    r.output = {
      ...output,
      reply: keptForHandoff,
      handoff: true,
      actions: [...output.actions.filter((a) => a.type !== "handoff"), { type: "handoff" }],
      reason: `Citava ${firstList === list ? list : `${firstList}; depois ${list}`}, que não está no material.`,
    };
  }

  /**
   * Resposta quase igual à anterior: o envio a barraria e o cliente, que
   * mandou "?" ou insistiu, ficava sem nada. Reescreve de outro jeito.
   */
  async function avoidRepeat(r: Awaited<ReturnType<typeof attempt>>): Promise<void> {
    const last = [...previousMessages].reverse().find((m) => m.role === "assistant")?.content;
    if (!last || r.output.handoff || !isNearDuplicateReply(r.output.reply, last)) return;
    // Resposta montada pela conferência (o conferido + a frase de "sem
    // fonte"): reescrever aqui, sem nova conferência, podia trazer de volta
    // o que acabou de ser cortado.
    if (fallbackOutputs.has(r.output)) {
      traceStep("verificação", "A frase de \"sem fonte\" repetiria a anterior — sai como está, sem reescrita não conferida");
      return;
    }
    traceStep("verificação", "Resposta repetiria a anterior — pedindo outra forma");
    const reviewSystem = [
      system,
      "# REVISÃO",
      "Sua resposta repete quase igual a mensagem anterior, e o cliente não deve receber a mesma mensagem de novo. Se ele mostrou dúvida (\"?\", \"não entendi\"), explique de outro jeito, mais simples, ou pergunte o que ficou confuso. Se só confirmou ou agradeceu, responda curto. Não copie o texto anterior. Devolva o JSON completo no formato exigido.",
    ].join("\n\n");
    try {
      const res = await generateWithTools({
        model: args.config.model,
        apiKey: chatKey,
        system: reviewSystem,
        messages: messages as any,
        temperature: 0.7,
        maxOutputTokens: responseLengthToMaxTokens(args.config.responseLength),
        maxSteps: 1,
        jsonMode,
      });
      r.inputTokens += res.inputTokens;
      r.outputTokens += res.outputTokens;
      const raw = res.text.trim().replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
      const json = extractFirstJSONObject(raw);
      const parsed = json ? v2LLMOutputSchema.safeParse(JSON.parse(json)) : undefined;
      if (parsed?.success && !isNearDuplicateReply(parsed.data.reply, last)) {
        const fixed = parsed.data as V2LLMOutput;
        fixed.reply = breakInlineSteps(renderMessage(fixed.reply, renderVars) ?? fixed.reply);
        r.output = fixed;
        return;
      }
    } catch (err) {
      noteTurnDegraded(classifyLlmError(err));
      log.warn(
        { err: err instanceof Error ? err.message : err },
        "[ai-v2] reescrita de repetição falhou",
      );
    }
    r.output = { ...r.output, reply: repeatFallback(last, args.config) };
  }

  /**
   * A pessoa citou um produto só ("quero Pedagogia"), o cartão está liberado
   * e ainda não se falou dele na conversa, mas a resposta não pediu o cartão
   * (a busca bateu no teto, ou o modelo só disse "te mandei aqui embaixo"):
   * o cartão vai assim mesmo, com o id já resolvido pelo nome.
   */
  function ensureNamedProductCard(r: Awaited<ReturnType<typeof attempt>>): void {
    if (!catalogMatches?.length) return;
    // Mais de um produto com o mesmo nome-base ("Ciências Contábeis" e
    // "Ciências Contábeis 2.0"): vale o que tem o nome inteiro escrito na
    // mensagem. Sem um só assim, o cartão fica com o modelo.
    const phrase = ` ${foldName(userMessage)} `;
    const exact = catalogMatches.filter((p) => phrase.includes(` ${foldName(p.name)} `));
    const product = catalogMatches.length === 1 ? catalogMatches[0] : exact.length === 1 ? exact[0] : null;
    if (!product) return;
    const mismatch = productMismatchesIntent(product, [userMessage, recentHistory], vocab);
    if (mismatch) {
      traceStep("catálogo", `Cartão de "${product.name}" não vai: ${mismatch === "concluido" ? "a pessoa disse que já concluiu esse produto" : "a conversa pede outro nível e o produto não é desse nível"}`);
      return;
    }
    const o = r.output;
    if (o.handoff || o.concluded || o.outOfScope || o.messageModel?.id) return;
    if ((o.actions ?? []).some((a) => a.type === "send_product")) return;
    if (!allowedActionTypes(args.config, promptTheme).has("send_product")) return;
    const fold = (t: string) => t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (fold(recentHistory).includes(fold(product.name))) return;
    if (/n[ãa]o consegui/i.test(o.reply)) return;
    o.actions = [...(o.actions ?? []), { type: "send_product", productId: product.id } as V2Action];
    traceStep("catálogo", `A resposta não pediu o cartão de "${product.name}", citado pelo nome — o cartão vai junto`);
  }

  /**
   * Pergunta de preço ("qto fica por mês?") com o produto da conversa já
   * resolvido e com valor (cartão enviado / produto citado): a resposta não
   * pode virar "não tenho o valor" nem transferência por preço. Uma nova
   * geração, com o cartão; se ainda assim não vier o valor, sai a linha de
   * preço do próprio cartão (o mesmo que a pessoa vê). Nunca transfere por preço.
   */
  async function ensurePriceAnswer(r: Awaited<ReturnType<typeof attempt>>): Promise<void> {
    if (!isPriceQuestion(userMessage, vocab)) return;
    const pool = catalogMatches?.length ? catalogMatches : historyCatalog ?? [];
    const product = pool.length === 1 && pool[0].priceFormatted ? pool[0] : null;
    if (!product) return;
    const mismatch = productMismatchesIntent(product, [userMessage, recentHistory], vocab);
    if (mismatch) {
      traceStep("verificação", `Preço de "${product.name}" não entra: ${mismatch === "concluido" ? "a pessoa disse que já concluiu esse produto" : "a conversa pede outro nível e o produto não é desse nível"}`);
      return;
    }
    const o = r.output;
    // Pergunta que só cita o termo de preço: transferência ou resposta sem
    // valor não são por preço; só o "não tenho o valor" escrito conta.
    const explicit = asksForPrice(userMessage, vocab);
    const dodges = isPriceDodge(o.reply, vocab) || (explicit && (o.handoff || !/R\$\s?\d/.test(o.reply)));
    if (!dodges) return;
    const card = cardTexts.get(product.id) ?? "";
    const priceOf = (t: string) => t.replace(/\s+/g, "").includes(String(product.priceFormatted).replace(/\s+/g, ""));
    traceStep("verificação", `Pergunta de preço com o produto da conversa ("${product.name}", ${product.priceFormatted}) e a resposta ${o.handoff ? "transferia" : "não trazia o valor"} → gerando de novo com o cartão`);
    try {
      const res = await generateWithTools({
        model: args.config.model,
        apiKey: chatKey,
        system: [
          system,
          "# REVISÃO",
          `A pessoa perguntou o valor. O produto desta conversa é ${product.name}: ${product.priceFormatted}${product.listPriceFormatted ? ` (valor cheio ${product.listPriceFormatted})` : ""}.${card ? ` Cartão (o que ela vê): ${card.replace(/\s*\n\s*/g, " / ")}` : ""}`,
          "Responda o valor pelo cartão, curto, e siga a conversa. Não transfira por causa de preço. Devolva o JSON completo no formato exigido.",
        ].join("\n\n"),
        messages: messages as any,
        temperature: 0.3,
        maxOutputTokens: responseLengthToMaxTokens(args.config.responseLength),
        maxSteps: 1,
        jsonMode,
      });
      r.inputTokens += res.inputTokens;
      r.outputTokens += res.outputTokens;
      const parsed = parseV2ModelJson(res.text);
      const fixed = parsed ? v2LLMOutputSchema.safeParse(parsed) : undefined;
      if (fixed?.success && !fixed.data.handoff && priceOf(fixed.data.reply)) {
        r.output = { ...(fixed.data as V2LLMOutput), reply: breakInlineSteps(renderMessage(fixed.data.reply, renderVars) ?? fixed.data.reply) };
        traceStep("verificação", "A nova geração respondeu o valor pelo cartão");
        return;
      }
    } catch (err) {
      noteTurnDegraded(classifyLlmError(err));
      log.warn({ err: err instanceof Error ? err.message : err }, "[ai-v2] nova geração para pergunta de preço falhou");
    }
    r.output = { ...o, reply: catalogPriceSentence(product), handoff: false, actions: (o.actions ?? []).filter((a) => a.type !== "handoff") };
    traceStep("verificação", "A nova geração não trouxe o valor → sai o valor do catálogo numa frase, sem transferir");
  }

  /**
   * Cartão de categoria diferente da pedida: a pessoa quer uma categoria (ou a
   * resposta oferece só uma) e o cartão é de outra. As categorias vêm do
   * vocabulário do agente (em ordem de prioridade); sem elas, não filtra.
   * A categoria do produto sai dos atributos do cadastro (search_products/catálogo).
   */
  function dropMismatchedCategoryCards(r: Awaited<ReturnType<typeof attempt>>): void {
    const cats = vocab.productCategories;
    if (cats.length === 0) return;
    const cards = (r.output.actions ?? []).filter((a) => a.type === "send_product");
    if (cards.length === 0) return;
    const categoryById = new Map<string, string>();
    const collect = (products: unknown) => {
      if (!Array.isArray(products)) return;
      for (const p of products as Array<{ id?: unknown; name?: unknown; course?: unknown }>) {
        if (typeof p?.id !== "string") continue;
        // Nome e atributos do cadastro (nível, grau, modalidade…).
        const course = p.course && typeof p.course === "object" ? Object.values(p.course as Record<string, unknown>) : [];
        const attrs = [...course, p.name].filter((v): v is string => typeof v === "string").join(" ");
        const cat = categoryOf(attrs, cats);
        if (cat) categoryById.set(p.id, cat);
      }
    };
    for (const call of [...prefetchCalls, ...(r.toolCalls ?? [])]) {
      if (call.toolName === "search_products") collect((call.result as { products?: unknown })?.products);
    }
    collect(catalogMatches);
    collect(historyCatalog);
    const cardCategories = new Set(cards.map((a) => categoryById.get(String((a as { productId?: unknown }).productId))).filter(Boolean));
    // A pessoa pediu uma categoria: vale a primeira da lista. Sem pedido, vale
    // a única que a resposta oferece, e só se algum cartão é dela ("só precisa
    // ter <outra categoria> concluída" não tira o cartão certo).
    const asked = categoriesIn(userMessage, cats);
    let want: string | null = null;
    if (asked.length > 0) want = asked[0];
    else {
      const inReply = categoriesIn(r.output.reply, cats);
      want = inReply.length === 1 && cardCategories.has(inReply[0]) ? inReply[0] : null;
    }
    if (!want) return;
    const dropped = cards.filter((a) => {
      const cat = categoryById.get(String((a as { productId?: unknown }).productId));
      return !!cat && cat !== want;
    });
    if (dropped.length === 0) return;
    r.output.actions = (r.output.actions ?? []).filter((a) => !dropped.includes(a));
    traceStep("catálogo", `Cartão de categoria diferente da pedida (${want}) não sai: ${dropped.length} cartão(ões)`);
  }

  let lastError: Error | undefined;
  for (let i = 0; i < 2; i++) {
    try {
      const r = await attempt();
      // Saída ilegível virava transferência na primeira vez (um "oi" chegou
      // a transferir). Tenta de novo antes de cair no fallback.
      if (r.output.reason === MALFORMED_REASON && i === 0) {
        traceStep("verificação", "O modelo devolveu um formato ilegível — tentando de novo");
        continue;
      }
      // Texto livre fora do formato perde as ações e o fecho do turno e ia
      // cru ao cliente (PRE2-06, 27/11): tenta a chamada inteira de novo uma vez.
      if (i === 0 && r.output.reason.startsWith("LLM devolveu texto livre")) {
        traceStep("verificação", "O modelo devolveu texto livre fora do formato — tentando de novo");
        continue;
      }
      const reasonBefore = r.output.reason;
      const replyBefore = r.output.reply;
      const voiceBefore = r.output.voice;
      await checkQuotedTerms(r);
      settleFallbackPromise(r);
      await avoidRepeat(r);
      ensureNamedProductCard(r);
      dropMismatchedCategoryCards(r);
      await ensurePriceAnswer(r);
      if (r.output.reply !== replyBefore && !r.output.handoff) {
        // Áudio pedido: a resposta reescrita continua por áudio; o roteiro
        // falado é refeito a partir dela (GER-03, 27/11).
        if (voiceBefore === true && r.output.voice !== true) {
          r.output.voice = true;
          traceStep("verificação", "A conferência mudou a resposta: continua por áudio (o roteiro falado é refeito)");
        }
        const v = peekV2Fact("verification") as { unsupported?: string[]; trimmed?: string[]; rewritten?: boolean; onlyFallback?: boolean; replyCleared?: boolean } | undefined;
        // Depois do corte a resposta precisa ficar de pé: pontuação e conector
        // órfãos saem, frase repetida também; se o que sobra não é resposta
        // (vazio, só a linha "Por escrito:", fragmento), vale a reserva da
        // conferência — nunca o fragmento, e sem transferir só por isso.
        // Só quando a conferência cortou ou reescreveu: preço, repetição,
        // pedido de dado e tempo verbal não passam por aqui.
        const conferenceCut = v?.rewritten === true || (v?.trimmed?.length ?? 0) > 0;
        if (conferenceCut && !fallbackOutputs.has(r.output) && !v?.replyCleared && !(v as { prescribed?: boolean } | undefined)?.prescribed) {
          const tidy = tidyTrimmedReply(r.output.reply);
          if (isUsableReply(tidy, replyBefore)) {
            if (tidy !== r.output.reply) {
              traceStep("verificação", "Depois do corte, pontuação e conector órfãos arrumados");
              r.output.reply = tidy;
            }
          } else {
            const reserve = noSourceReplyMessage(args.config) || GROUNDING_FALLBACK_DEFAULT;
            traceStep("verificação", "O que sobrou do corte não é uma resposta (vazio ou fragmento) → sai a reserva da conferência, sem transferir");
            noteV2Fact("verification", { ...(v ?? {}), onlyFallback: true, fragmentDiscarded: true });
            r.output = { ...r.output, reply: reserve, speech: undefined, attachments: [] };
            fallbackOutputs.add(r.output);
            settleFallbackPromise(r);
          }
        }
        // O passo final da resposta (pergunta ou "me avisa por aqui") não some
        // por causa de um corte em outra frase (PRE2-02, PRE4-04, GER-08). Só
        // volta depois da validação do corpo: colado antes, o fim da frase
        // escondia o fragmento.
        const closing = closingStepOf(replyBefore);
        const vNow = peekV2Fact("verification") as { unsupported?: string[]; trimmed?: string[]; onlyFallback?: boolean; replyCleared?: boolean } | undefined;
        // Rótulo '"X" (afirmação…)': o parêntese sai antes das aspas.
        const flagged = [
          ...conferenceFlagged,
          ...[...(vNow?.trimmed ?? []), ...(vNow?.unsupported ?? [])].map((t) => t.replace(/\s*\([^()]*\)\s*$/, "").trim().replace(/^"+|"+$/g, "").trim()),
        ].filter(Boolean);
        const foldStep = (t: string) => t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}$%]+/gu, " ").trim();
        const closingFold = closing ? foldStep(closing) : "";
        const closingFlagged = !!closing && flagged.some((f) => {
          const ff = foldStep(f);
          return !!ff && (closingFold.includes(ff) || ff.includes(closingFold));
        });
        const closingCovered = !!closing && closingFold.length > 0 && foldStep(r.output.reply).includes(closingFold);
        if (closing && !closingFlagged && !closingCovered && r.output.reply.trim() && !vNow?.onlyFallback && !vNow?.replyCleared && !endsWithStep(r.output.reply)) {
          // Depois da recolagem, repetição e fragmento são checados de novo.
          let joined = `${r.output.reply.trim()} ${closing}`.trim();
          if (conferenceCut) joined = tidyTrimmedReply(joined);
          if (isUsableReply(joined, replyBefore)) {
            r.output.reply = joined;
            traceStep("verificação", `A conferência tinha tirado o passo final — volta: "${closing}"`);
          }
        }
      }
      // "Por que respondeu isso?" descrevia a resposta do modelo antes da
      // conferência; o cliente recebeu outra. Fica dito o que mudou.
      if (r.output.reply !== replyBefore && (r.output.reason === reasonBefore || !/confer[êe]ncia/i.test(r.output.reason ?? ""))) {
        const v = peekV2Fact("verification") as { unsupported?: string[] } | undefined;
        r.output.reason = [r.output.reason || reasonBefore, `A conferência mudou a resposta enviada${v?.unsupported?.length ? ` (tirou: ${v.unsupported.slice(0, 2).join("; ")})` : ""}.`].filter(Boolean).join(" · ");
      }
      if (vault.size > 0) {
        r.output.collected = vault.restoreDeep(r.output.collected);
        r.output.actions = vault.restoreDeep(r.output.actions);
        r.output.reply = vault.display(r.output.reply);
      }
      return {
        ...r,
        toolCalls: [...prefetchCalls, ...(r.toolCalls ?? [])],
        latencyMs: Date.now() - startedAt,
        governorStats: governor.stats(),
        systemPrompt: stripSystemCacheBreak(system),
      } as any;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError ?? new Error("LLM failed");
}
