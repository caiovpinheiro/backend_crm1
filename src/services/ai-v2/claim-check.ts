/**
 * Checagem por modelo, afirmação por afirmação: um modelo auxiliar lê a
 * resposta e as fontes (trechos da base, instruções, dados do cliente,
 * calendário) e aponta o que a resposta afirma sem sustentação. Pega o que
 * as regras fixas não pegam: política sem número ("a instalação é
 * gratuita"), conhecimento geral, recurso que não existe, material citado
 * que não existe. Nenhum domínio de cliente.
 */

import { generateWithTools } from "@/services/ai/provider";
import { getLogger } from "@/lib/logger";
import { displayTerms, foldTerm, termsRegex } from "@/lib/ai-v2/vocabulary";
import { isUrlAllowed } from "./output-guard";
import { noteV2Fact, peekV2Fact, traceStep } from "./trace";

const log = getLogger("ai-v2.claim-check");

/** Tempo máximo da checagem: passou disso, a resposta segue (não trava o atendimento). */
export const CLAIM_CHECK_TIMEOUT_MS = 8000;
/**
 * Fontes que vão ao checador. As fixas (calendário, regras gerais, tom,
 * informações) vêm primeiro; com regras de ~29 mil caracteres o teto de 20
 * mil cortava parte delas e o que a regra manda dizer era marcado "sem fonte".
 */
const MAX_SOURCE_CHARS = 45000;
/**
 * Quando as fontes passam do limite: parte do limite reservada à evidência do
 * turno (trechos recuperados, resultados de consulta e catálogo, cartões,
 * domínios liberados, contexto do contato). O resto vai às fontes fixas
 * (regras, instruções, tom), que são cortadas com aviso. Quando tudo cabe,
 * a divisão não existe e a entrada é a de sempre.
 */
export const DEFAULT_EVIDENCE_SHARE = 0.5;
const CUT_NOTICE = "\n[… fonte cortada por tamanho: o restante não foi enviado à conferência]";

const stemsOf = (text: string) => new Set(foldText(text).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 || /^\d+$/.test(w)).map((w) => w.slice(0, 6)));

/**
 * Fonte fixa que não cabe: em vez do começo, os trechos com mais palavras em
 * comum com a resposta checada (determinístico, sem chamada ao modelo). Mesmo
 * total de caracteres; trechos fora de ordem não se juntam (marca "…"). Sem
 * resposta ou sem nenhuma palavra em comum, vale o começo, como sempre.
 */
function excerptByReply(text: string, allow: number, reply?: string): string {
  const head = text.slice(0, allow);
  const replyStems = reply ? stemsOf(reply) : new Set<string>();
  if (replyStems.size === 0) return head;
  const chunks: { start: number; end: number; score: number }[] = [];
  for (let pos = 0; pos < text.length;) {
    const rest = text.slice(pos, pos + 400);
    const m = /\n+|[.!?;]\s+/.exec(rest);
    const end = m && m.index + m[0].length < rest.length ? pos + m.index + m[0].length : pos + rest.length;
    const stems = stemsOf(text.slice(pos, end));
    chunks.push({ start: pos, end, score: [...stems].filter((w) => replyStems.has(w)).length });
    pos = end;
  }
  if (!chunks.some((c) => c.score > 0)) return head;
  const SEP = " … ";
  let left = allow;
  const picked: typeof chunks = [];
  const order = [...chunks.keys()].filter((i) => chunks[i].score > 0).sort((a, b) => chunks[b].score - chunks[a].score || a - b);
  for (const i of order) {
    const c = chunks[i];
    if (c.end - c.start + SEP.length <= left) {
      picked.push(c);
      left -= c.end - c.start + SEP.length;
    }
  }
  if (picked.length === 0) return head;
  // Sobra do orçamento: completa com os trechos sem palavra em comum, do começo
  // em diante (ordem original), até o mesmo total de caracteres.
  const lenOf = (rs: { start: number; end: number }[]) => rs.reduce((n, r, k) => n + (r.end - r.start) + (k > 0 && r.start !== rs[k - 1].end ? SEP.length : 0), 0);
  let sel: { start: number; end: number }[] = [...picked].sort((a, b) => a.start - b.start);
  const withRange = (r: { start: number; end: number }) => [...sel, r].sort((a, b) => a.start - b.start);
  let partialDone = false;
  for (const c of chunks) {
    if (c.score > 0 || sel.includes(c)) continue;
    const whole = withRange(c);
    if (lenOf(whole) <= allow) {
      sel = whole;
      continue;
    }
    if (partialDone) continue;
    for (let k = Math.min(c.end - c.start - 1, allow - lenOf(sel)); k > 0; k -= 1) {
      const part = withRange({ start: c.start, end: c.start + k });
      if (lenOf(part) <= allow) {
        sel = part;
        break;
      }
    }
    partialDone = true;
  }
  let out = "";
  let prevEnd = -1;
  for (const c of sel) {
    out += (prevEnd >= 0 && c.start !== prevEnd ? SEP : "") + text.slice(c.start, c.end);
    prevEnd = c.end;
  }
  return out.slice(0, allow);
}

type SourceItem = { text: string; evidence: boolean; allow: number };

/**
 * Fontes que cabem no limite. Cabendo tudo: as mesmas, na mesma ordem e com o
 * mesmo texto. Passando: a evidência (`evidence`) recebe a fatia reservada
 * primeiro, as fixas ficam com o resto, e o que sobrar de um lado vai ao outro.
 * Ordem original mantida; fonte fixa cortada leva aviso.
 */
export function fitClaimSources(
  sources: string[],
  opts: { evidence?: string[]; evidenceShare?: number; maxChars?: number; reply?: string } = {},
): { kept: string[]; cutChars: number; cutSources: number; constrained: boolean } {
  const max = opts.maxChars ?? MAX_SOURCE_CHARS;
  const list = sources.map((x) => x.trim()).filter(Boolean);
  const total = list.reduce((n, s) => n + s.length, 0);
  if (total <= max || !opts.evidence?.length) {
    // Comportamento de sempre (corte sequencial), também quando não há evidência marcada.
    let budget = max;
    const kept: string[] = [];
    for (const s of list) {
      if (budget <= 0) break;
      const piece = s.length > budget ? `${s.slice(0, budget)}…` : s;
      kept.push(piece);
      budget -= piece.length;
    }
    return { kept, cutChars: Math.max(0, total - kept.reduce((n, s) => n + s.length, 0)), cutSources: list.length - kept.length, constrained: false };
  }
  const evidenceSet = new Set(opts.evidence.map((x) => x.trim()).filter(Boolean));
  const share = Number.isFinite(opts.evidenceShare) ? Math.min(0.9, Math.max(0.1, opts.evidenceShare as number)) : DEFAULT_EVIDENCE_SHARE;
  const items: SourceItem[] = list.map((text) => ({ text, evidence: evidenceSet.has(text), allow: 0 }));
  const fill = (group: SourceItem[], budget: number) => {
    let left = budget;
    for (const it of group) {
      if (left <= 0) break;
      const room = it.text.length - it.allow;
      if (room <= 0) continue;
      const take = Math.min(room, left);
      it.allow += take;
      left -= take;
    }
  };
  // Fontes fixas: cada item fica com o começo (teto por item, igual para os
  // que passam dele), em vez de largar os últimos itens inteiros (regras do fim).
  const fillEven = (group: SourceItem[], budget: number) => {
    let left = Math.max(0, budget);
    let open = group.filter((it) => it.text.length > it.allow);
    while (left > 0 && open.length > 0) {
      const level = Math.max(1, Math.floor(left / open.length));
      for (const it of open) {
        const take = Math.min(level, it.text.length - it.allow, left);
        it.allow += take;
        left -= take;
      }
      open = open.filter((it) => it.text.length > it.allow);
    }
  };
  const ev = items.filter((i) => i.evidence);
  const fixed = items.filter((i) => !i.evidence);
  // Evidência também por item (teto igual): lookup/catálogo grandes não empurram os trechos recuperados para fora.
  fillEven(ev, Math.floor(max * share));
  fillEven(fixed, max - items.reduce((n, i) => n + i.allow, 0));
  fillEven(ev, max - items.reduce((n, i) => n + i.allow, 0));
  fillEven(fixed, max - items.reduce((n, i) => n + i.allow, 0));
  const kept: string[] = [];
  for (const it of items) {
    if (it.allow <= 0) continue;
    if (it.allow >= it.text.length) kept.push(it.text);
    else kept.push(it.evidence ? `${it.text.slice(0, it.allow)}…` : `${excerptByReply(it.text, it.allow, opts.reply)}${CUT_NOTICE}`);
  }
  const used = items.reduce((n, i) => n + i.allow, 0);
  return { kept, cutChars: total - used, cutSources: items.filter((i) => i.allow < i.text.length).length, constrained: true };
}

const CLAIM_CHECK_SYSTEM = `Você confere se a resposta de um atendente está sustentada pelas fontes da empresa.

Leia a resposta e liste SÓ as afirmações de fato que NÃO estão sustentadas pelas fontes. Afirmação de fato é o que o cliente poderia usar como verdade: regra, política, condição, valor, prazo, data, horário, canal de contato, link, nome de tela, menu ou botão, passo de um procedimento, recurso ou serviço que existe ou não existe, material ou documento citado.

Está sustentada quando as fontes dizem o mesmo, mesmo com outras palavras, ou quando é consequência direta do que elas dizem.

NÃO liste:
- cumprimento, cortesia, empatia, oferta de ajuda, pergunta ao cliente;
- dizer que não tem a informação, que não consegue confirmar ou que vai chamar alguém da equipe;
- dados do próprio cliente que aparecem nas fontes;
- repetir o que o cliente disse sem confirmar como verdade.
- dizer o que o atendente vai fazer agora ou em seguida ("vou te orientar", "vou te enviar o passo a passo", "segue o material"): é intenção, não fato — só é afirmação se trouxer regra, valor, prazo ou canal que as fontes não dizem;
- frase vaga sem dado concreto ("pode levar um tempo", "depende do caso", "varia conforme a solicitação", "fica confuso"): sem número, data, nome, canal ou condição definida, o cliente não tem o que usar como verdade.
- opinião, elogio ou validação da escolha do cliente sem dado concreto ("é uma ótima escolha", "é uma opção bacana pra quem gosta de lidar com pessoas", "faz total sentido comparar"): é jeito de conversar, não fato — só é afirmação se trouxer característica verificável (duração, preço, garantia, prazo, resultado prometido);
- aceite e conselho genérico sem dado concreto ("Claro", "sem pressa", "vale olhar com calma", "vale conferir com a sua empresa se ela paga"): é jeito de conversar com quem vai pensar, adiar ou consultar alguém, não fato sobre a empresa. Só é afirmação se trouxer número, data, preço, regra, nome de produto ou promessa;
- o que o atendente consegue fazer nesta conversa ("consigo explicar de outro jeito", "posso falar mais simples", "te mando por áudio", "te mandei aqui embaixo"): é sobre a própria conversa, não sobre a empresa.

O que o atendente já disse antes na conversa não é fonte: repetir uma afirmação anterior só está sustentado se as fontes a sustentam.

Documento ou imagem que o cliente enviou (fatura, comprovante, print) é fonte sobre o caso dele: valores, datas e condições que aparecem nele estão sustentados.

Valor que é a soma ou a diferença de valores das fontes ou dos documentos do cliente, com a conta certa, está sustentado (ex.: o valor do documento menos o desconto que ele traz). As contas já conferidas vêm listadas.

O que o cliente disse sobre a própria situação (o valor que veio na cobrança dele, a data em que comprou, o que aparece na tela dele) pode ser usado para explicar a regra das fontes: isso NÃO é afirmação sem fonte. Só é sem fonte quando a resposta confirma como regra, preço, prazo ou condição da empresa algo que só o cliente afirmou e as fontes não dizem (ex.: cliente "a taxa é R$ 30, né?" → resposta "Isso, a taxa é R$ 30").

Frase que junta uma parte sustentada e outra sem fonte: liste só a parte sem fonte (a oração dela, copiada da resposta), nunca a frase inteira. A parte que as fontes sustentam fica na resposta.

Responda só com JSON: {"unsupported": ["trecho curto da resposta com a afirmação sem fonte", ...]}. Sem nenhuma, {"unsupported": []}.`;

/** Primeiro objeto JSON do texto (o modelo às vezes escreve antes/depois). */
function extractFirstJSONObject(text: string): string | undefined {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start >= 0 && end > start ? text.slice(start, end + 1) : undefined;
}

/** Vale a pena conferir: resposta com conteúdo (não só cortesia curta). */
export function worthClaimCheck(reply: string): boolean {
  const words = reply.trim().split(/\s+/).filter(Boolean);
  if (words.length < 5) return false;
  // Só pergunta(s) ao cliente: nada afirmado.
  const sentences = reply.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  return !sentences.every((s) => s.endsWith("?"));
}

/** Documentos e imagens do cliente já lidos, no texto da conversa. */
export function clientDocumentTexts(clientTexts: string[]): string[] {
  const out: string[] = [];
  const re = /\[(?:Documento enviado|Imagem enviada) pelo cliente[^\]]*\]:\s*([\s\S]*?)(?=\n\[(?:Documento enviado|Imagem enviada|Áudio do cliente)|$)/g;
  for (const t of clientTexts) for (const m of t.matchAll(re)) if (m[1].trim()) out.push(m[1].trim());
  return out;
}

/**
 * A marcação traz um valor que é conta conferida (soma ou diferença de
 * valores das fontes) e todo número dela está nos documentos do cliente ou
 * nas contas: está sustentada, mesmo que o checador tenha marcado.
 */
export function claimBackedByArithmetic(claim: string, derivedAmounts: string[], clientDocuments: string[]): boolean {
  if (derivedAmounts.length === 0) return false;
  const norm = (s: string) => s.replace(/\.(?=\d{3}\b)/g, "").replace(/\s+/g, "");
  const tokens = derivedAmounts.map((d) => norm(d.split("=")[0].replace(/^R\$/i, "")));
  const flat = norm(claim);
  if (!tokens.some((t) => t && flat.includes(t))) return false;
  const pool = norm([...derivedAmounts, ...clientDocuments].join(" "));
  const numbers = claim.match(/\d[\d.,/]*\d|\d/g) ?? [];
  return numbers.every((n) => pool.includes(norm(n.replace(/[.,]$/, ""))));
}

export function buildClaimCheckInput(args: { reply: string; sources: string[]; clientTexts: string[]; agentHistory?: string[]; clientDocuments?: string[]; derivedAmounts?: string[]; evidenceSources?: string[]; evidenceShare?: number }): string {
  const fit = fitClaimSources(args.sources, { evidence: args.evidenceSources, evidenceShare: args.evidenceShare, reply: args.reply });
  const kept = fit.kept;
  // Corte registrado uma vez por turno (as leituras do checador repetem a chamada).
  if (fit.constrained && peekV2Fact("claimSourcesCut") === undefined) {
    noteV2Fact("claimSourcesCut", { chars: fit.cutChars, sources: fit.cutSources });
    traceStep("verificação", `Fontes da conferência acima do limite: ${fit.cutChars} caracteres cortados em ${fit.cutSources} fonte(s); a evidência do turno teve fatia reservada`);
  }
  return [
    `Fontes da empresa:\n${kept.map((s, i) => `[${i + 1}] ${s}`).join("\n\n") || "(nenhuma)"}`,
    ...(args.clientDocuments?.length
      ? [`Documentos e imagens que o cliente enviou (fonte sobre o caso dele):\n${args.clientDocuments.slice(-2).map((t) => `- ${t.slice(0, 4000)}`).join("\n")}`]
      : []),
    ...(args.derivedAmounts?.length
      ? [`Contas conferidas pelo sistema (valor da resposta = conta com valores das fontes; está sustentado):\n${args.derivedAmounts.map((d) => `- ${d}`).join("\n")}`]
      : []),
    `O que o cliente disse (não é fonte):\n${args.clientTexts.slice(-4).map((t) => `- ${t.slice(0, 400)}`).join("\n") || "(nada)"}`,
    ...(args.agentHistory?.length
      ? [`O que o atendente já disse antes (não é fonte; só para entender a conversa):\n${args.agentHistory.slice(-3).map((t) => `- ${t.slice(0, 400)}`).join("\n")}`]
      : []),
    `Resposta do atendente:\n${args.reply}`,
  ].join("\n\n");
}

export function parseClaimCheck(text: string, reply: string): string[] {
  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const extracted = extractFirstJSONObject(cleaned);
    try {
      parsed = extracted ? JSON.parse(extracted) : undefined;
    } catch {
      parsed = undefined;
    }
  }
  const list = (parsed as { unsupported?: unknown } | undefined)?.unsupported;
  if (!Array.isArray(list)) return [];
  // Só trechos que existem na resposta: o verificador às vezes inventa o que
  // apontar. Vale o trecho literal ou parafraseado (a maior parte das
  // palavras dele está na resposta); antes a paráfrase era descartada.
  const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
  const replyNorm = norm(reply);
  const replyWords = new Set(replyNorm.split(/[^\p{L}\p{N}$%]+/u).filter(Boolean));
  const inReply = (x: string) => {
    const n = norm(x);
    if (replyNorm.includes(n.slice(0, 40))) return true;
    const words = n.split(/[^\p{L}\p{N}$%]+/u).filter((w) => w.length >= 4 || /\d/.test(w));
    return words.length >= 2 && words.filter((w) => replyWords.has(w)).length / words.length >= 0.7;
  };
  return [...new Set(
    list
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim().replace(/^["“]|["”]$/g, ""))
      .filter((x) => x.length >= 3 && inReply(x)),
  )].slice(0, 5);
}

const STOP = new Set(["para", "como", "com", "sem", "pela", "pelo", "pelas", "pelos", "uma", "umas", "uns", "que", "voce", "seu", "sua", "seus", "suas", "este", "esta", "isso", "esse", "essa", "mais", "menos", "muito", "entao", "tambem", "depois", "antes", "quando", "onde", "aqui", "use", "usar", "entre", "entrar", "acesse", "acessar", "clique", "clicar", "digite", "informe", "coloque", "faca", "fazer", "abra", "abrir", "toque", "tocar", "selecione", "escolha", "disso", "disto", "nisso", "pode", "podem", "podera", "voces"]);
const foldText = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
/** Verbo do passo ("escolha", "toque"): a opção só vale com o mesmo verbo na fonte. */
const ACTION_VERBS = new Set(["acesse", "clique", "digite", "informe", "coloque", "abra", "toque", "selecione", "escolha", "entre", "use", "marque", "confirme", "envie"]);

/** Palavras de conteúdo da afirmação (sem link, sem as que só ligam a frase). */
function contentWordsOf(folded: string): string[] {
  return folded.replace(/https?:\/\/\S+/g, " ").split(/[^a-z0-9]+/).filter((w) => (w.length >= 4 && !STOP.has(w)) || /^\d+$/.test(w));
}

/** URLs escritas nas fontes (host em minúsculas, pathname sem barra final). */
function sourceUrls(sources: string[]): { host: string; path: string; search: string }[] {
  const out: { host: string; path: string; search: string }[] = [];
  for (const m of sources.join("\n").matchAll(/https?:\/\/[^\s"'<>)\]*`]+/gi)) {
    try {
      const u = new URL(m[0].replace(/[.,;:!?_~]+$/, ""));
      out.push({ host: u.hostname.toLowerCase(), path: u.pathname.replace(/\/+$/, ""), search: u.search });
    } catch {
      /* URL malformada nas fontes: ignora */
    }
  }
  return out;
}

/**
 * Link cujo domínio o operador liberou (`allowedDomains`) é fonte para o link:
 * o endereço não precisa aparecer por extenso num material. O resto da
 * afirmação continua conferido nas fontes; sem lista de domínios, nada vale.
 */
export function claimBackedByAllowedDomain(claim: string, allowedDomains: string[], sources: string[]): boolean {
  if (allowedDomains.length === 0) return false;
  const urls = [...claim.matchAll(/https?:\/\/[^\s"'<>)\]*`]+/gi)].map((m) => m[0].replace(/[.,;:!?_~]+$/, ""));
  if (urls.length === 0 || !urls.every((u) => isUrlAllowed(u, allowedDomains))) return false;
  const rest = claim.replace(/https?:\/\/[^\s"'<>)\]*`]+/gi, " ").replace(/\s+/g, " ").trim();
  // Resto com palavra de conteúdo, negação ou número: sempre conferido nas fontes.
  const folded = foldText(rest);
  const substantive = contentWordsOf(folded).length > 0 || /\b(nao|sem|nenhum|nenhuma|nunca|isent[oa]s?|gratuit[oa]s?|gratis)\b/.test(folded) || /\d/.test(folded);
  // Raiz: host liberado (exato) ou host de uma URL das fontes. Caminho: precisa
  // estar numa URL das fontes com o mesmo host e o mesmo pathname.
  const srcUrls = sourceUrls(sources);
  const allowedHosts = new Set(allowedDomains.map((d) => d.toLowerCase()));
  const pathOk = urls.every((u) => {
    try {
      const parsed = new URL(u);
      const host = parsed.hostname.toLowerCase();
      const path = parsed.pathname.replace(/\/+$/, "");
      if (path === "" && !parsed.search) return allowedHosts.has(host) || srcUrls.some((s) => s.host === host);
      return srcUrls.some((s) => s.host === host && s.path === path && s.search === parsed.search);
    } catch {
      return false;
    }
  });
  if (!pathOk) return false;
  return substantive ? claimFoundInSources(rest, sources) : true;
}

/**
 * Duas marcações do checador apontam a mesma afirmação: uma contém o começo
 * da outra, ou a maior parte das palavras de conteúdo da menor está na maior
 * (cada leitura recorta o trecho da resposta de um jeito).
 */
export function sameClaim(a: string, b: string): boolean {
  const fold = (s: string) => foldText(s).replace(/[*_~`"\u201c\u201d]/g, "").replace(/\s+/g, " ").trim();
  const fa = fold(a);
  const fb = fold(b);
  if (!fa || !fb) return false;
  if (fa.includes(fb.slice(0, 30)) || fb.includes(fa.slice(0, 30))) return true;
  const words = (s: string) => new Set(s.split(/[^a-z0-9]+/).filter((w) => w.length >= 4 || /^\d+$/.test(w)).map((w) => w.slice(0, 6)));
  const wa = words(fa);
  const wb = words(fb);
  const [small, big] = wa.size <= wb.size ? [wa, wb] : [wb, wa];
  if (small.size === 0) return false;
  return [...small].filter((w) => big.has(w)).length / small.size >= 0.6;
}

/**
 * A afirmação marcada está nas fontes: os links iguais e as palavras de
 * conteúdo (radical de 6 letras) num mesmo trecho curto de uma fonte. O
 * checador às vezes marcava o que o material diz com outras palavras (ex.:
 * o endereço do portal) e o cliente era transferido.
 */
/** Texto sem acento, caixa, aspas, marcação e pontuação, para comparar cópia literal. */
const literal = (t: string) => foldText(t).replace(/[*_~`"“”'‘’]/g, " ").replace(/[^a-z0-9[\]]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * Cópia do que as fontes dizem: a frase está escrita nelas ("Anotei aqui e
 * te respondo por aqui." nas regras), ou é uma frase-modelo da regra com o
 * [trecho entre colchetes] preenchido ("Entendi, [o que está demorando]
 * ainda não chegou." → "Entendi, a proposta ainda não chegou.").
 */
function copiedFromSources(claim: string, sources: string[]): boolean {
  const c = literal(claim).replace(/[[\]]/g, "");
  if (c.split(" ").length < 2) return false;
  for (const source of sources) {
    const s = literal(source);
    if (` ${s.replace(/[[\]]/g, "")} `.includes(` ${c} `)) return true;
    if (!s.includes("[")) continue;
    for (const sentence of foldText(source).split(/(?<=[.!?])\s+|\n+/)) {
      if (!sentence.includes("[")) continue;
      // Só o trecho da frase-modelo (entre aspas ou depois de ":"), não a instrução em volta.
      const segment = sentence.split(/[:'"“”‘’]/).find((seg) => seg.includes("[")) ?? sentence;
      const parts = literal(segment).split(/\[[^\]]*\]/);
      if (parts.length < 2 || parts.join(" ").trim().split(" ").length < 2) continue;
      const pattern = parts.map((p) => p.trim().replace(/[.*+?^${}()|\\]/g, "\\$&")).join(" .{1,80}? ").replace(/\s+/g, "\\s*");
      if (new RegExp(`(?:^| )${pattern}(?: |$)`).test(c) || new RegExp(`(?:^| )${pattern}(?: |$)`).test(` ${c} `)) return true;
    }
  }
  return false;
}

/** URL inteira na fonte: depois dela vem fim de texto ou caractere que não é de caminho (prefixo de outra URL não vale). */
function urlInText(text: string, url: string): boolean {
  for (let i = text.indexOf(url); i >= 0; i = text.indexOf(url, i + 1)) {
    const next = text[i + url.length];
    if (next === undefined || !/[a-z0-9\-._~%/?#=&+@:]/.test(next) || (/[.,;:!?]/.test(next) && !/[a-z0-9\-_~%/?#=&+@]/.test(text[i + url.length + 1] ?? " "))) return true;
  }
  return false;
}

export function claimFoundInSources(claim: string, sources: string[]): boolean {
  // Com URL na afirmação, a cópia literal só vale em fonte que tem a URL inteira (prefixo de URL não vale).
  const claimUrls = [...foldText(claim).matchAll(/https?:\/\/[^\s"'<>)\]*`]+/g)].map((m) => m[0].replace(/[.,;:!?_~]+$/, ""));
  if (copiedFromSources(claim, claimUrls.length ? sources.filter((s) => claimUrls.every((u) => urlInText(foldText(s), u))) : sources)) return true;
  // Marcação com mais de uma frase ("Depois disso, sua conta fica pronta.
  // Pelo celular, use o aplicativo."): cada frase pode vir de um trecho
  // diferente; vale quando todas estão nas fontes.
  const parts = claim.split(/(?<=[.!?])\s+/).filter((p) => contentWordsOf(foldText(p)).length > 0 || /https?:\/\//i.test(p));
  if (parts.length > 1) return parts.every((p) => claimFoundInSources(p, sources));
  const c = foldText(claim);
  const urls = [...c.matchAll(/https?:\/\/[^\s"'<>)\]*`]+/g)].map((m) => m[0].replace(/[.,;:!?_~]+$/, ""));
  const words = contentWordsOf(c);
  const negated = /\b(?:nao|nunca|sem|nem|nenhum|nenhuma|gratis|gratuit\w*|isent\w*)\b/.test(c);
  const plain = (source: string) => foldText(source).replace(/[*_~`"“”]/g, "").replace(/\s+/g, " ");
  // Nome de tela ou botão ("Toque em *Pagar Fatura*"): duas palavras não
  // bastavam para a conferência por trecho e o passo certo do material era
  // barrado. Vale quando as duas aparecem juntas numa fonte, na mesma ordem —
  // nunca com negação ("não há taxa de cancelamento" contradiz a fonte).
  if (urls.length === 0 && words.length === 2 && !negated) {
    const phrase = new RegExp(`\\b${words[0]}(?:\\s+[a-z]{1,3}){0,2}\\s+${words[1]}\\b`);
    return sources.some((source) => phrase.test(plain(source)));
  }
  // Passo de uma palavra ("Escolha *Telefone*."): vale quando a mesma frase
  // de uma fonte traz a opção e o mesmo verbo de ação ("Escolha a opção Telefone").
  if (urls.length === 0 && words.length === 1 && !negated) {
    const verbs = c.split(/[^a-z0-9]+/).filter((w) => ACTION_VERBS.has(w)).map((w) => w.slice(0, 5));
    if (verbs.length === 0) return false;
    const word = new RegExp(`\\b${words[0]}\\b`);
    return sources.some((source) =>
      foldText(source).replace(/[*_~`"“”]/g, "").split(/(?<=[.!?])\s+|\n+/)
        .some((s) => word.test(s) && s.split(/[^a-z0-9]+/).some((w) => verbs.includes(w.slice(0, 5)))),
    );
  }
  // Negação curta ("cancelar não tem multa"): vale quando a mesma frase de
  // uma fonte traz as mesmas palavras e também nega. Antes, com menos de 3
  // palavras, toda negação era "sem fonte".
  if (urls.length === 0 && negated && words.length > 0 && words.length < 3) {
    const stems = words.map((w) => w.slice(0, 6));
    return sources.some((source) =>
      plain(source).split(/(?<=[.!?;])\s+|\n+/).some((sentence) => {
        const vocab = new Set(sentence.split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.slice(0, 6)));
        return stems.every((w) => vocab.has(w)) && /\b(?:nao|nunca|sem|nem|nenhum|nenhuma|gratis|gratuit\w*|isent\w*)\b/.test(sentence);
      }),
    );
  }
  if (urls.length === 0 && words.length < 3) return false;
  for (const source of sources) {
    const sentences = foldText(source).split(/(?<=[.!?])\s+|\n+/);
    for (let i = 0; i < sentences.length; i += 1) {
      const window = `${sentences[i]} ${sentences[i + 1] ?? ""} ${sentences[i + 2] ?? ""}`;
      if (!urls.every((u) => urlInText(window, u))) continue;
      const vocab = new Set(window.split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.slice(0, 6)));
      const hit = words.filter((w) => vocab.has(w.slice(0, 6))).length;
      if (words.length === 0 || hit / words.length >= 0.8) return true;
    }
  }
  return false;
}

/**
 * Marcação do checador que não é afirmação de fato da empresa:
 *  - admitir que não sabe ("não consigo confirmar", "não tenho essa informação");
 *  - avisar a transferência ("vou encaminhar ao setor…");
 *  - repetir o que o cliente contou ("você enviou…", "você disse…").
 * Barradas, viravam reescrita e depois transferência — o agente pedia ajuda
 * à equipe justamente por dizer que não sabia.
 * `extraVerifiable`: termos do negócio (vocabulário do agente) que tornam a
 * frase verificável, além dos genéricos daqui.
 */
export function notAFactClaim(claim: string, extraVerifiable: string[] = []): boolean {
  const c = claim.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  if (/\bnao (?:consigo|posso|sei|tenho|temos|encontrei|achei)\b|\bnao (?:esta|estao|foi|ha) (?:informad|disponivel|disponiveis|confirmad|especificad|previst)|\bsem (?:essa |esta )?informacao\b|\bnao da para (?:confirmar|saber)\b/.test(c)) return true;
  // "O material n\u00e3o traz esse encontro", "n\u00e3o consta", "n\u00e3o menciona": a
  // resposta diz que a fonte n\u00e3o tem a informa\u00e7\u00e3o \u2014 n\u00e3o afirma nada.
  if (/\bnao (?:traz|trazem|informa|informam|consta|constam|menciona|mencionam|inclui|incluem|aparece|aparecem|lista|listam|detalha|detalham|especifica|especificam|indica|indicam|mostra|mostram|cobre|cobrem)\b/.test(c)) return true;
  if (/\b(?:vou|irei|vamos|posso) (?:te |lhe )?(?:encaminhar|transferir|direcionar|passar|chamar|pedir)\b|\b(?:encaminhar|transferir|direcionar) (?:seu|o seu|voce|o) (?:atendimento|caso|pedido)\b/.test(c)) return true;
  // "preciso que um atendente analise a tela com você", "alguém da equipe vai
  // conferir": também é aviso de transferência, não afirmação da empresa.
  if (/\b(?:preciso|precisamos|vou precisar) que (?:um|uma|alguem|a equipe|o time|um atendente|uma pessoa|um consultor)\b|\b(?:um|uma) (?:atendente|pessoa|consultor\w*|colega|especialista)(?: da equipe| do time)? (?:vai|precisa|pode|ira) (?:analisar|verificar|conferir|avaliar|resolver|te ajudar|continuar|assumir)\b|\b(?:alguem|a equipe|o time) (?:da equipe |do time )?(?:vai|precisa|pode) (?:analisar|verificar|conferir|avaliar|resolver|te ajudar|continuar|assumir)\b/.test(c)) return true;
  // Acolhimento ("Sinto muito pela demora, a frustração faz sentido", "Entendi,
  // a distância pesou"): não afirma fato da empresa. Sem número e sem negar
  // oferta ("não temos esse produto" continua sendo conferido).
  if (!/\d/.test(c) && c.split(/\s+/).length <= 14 && !/\bnao (?:temos|tem|ha|oferecemos|existe|e possivel|da)\b/.test(c)
    && /\b(?:sinto muito|lamento|que pena|poxa|imagino (?:como|que|o quanto)|compreendo|entendo (?:sua|a sua|o seu|seu|como|que)|faz (?:todo )?sentido|(?:sua |a )?frustracao|chateac\w*|(?:a |essa )?(?:distancia|demora|espera) pes\w*|pesou|desculp\w* (?:pela|pelo))\b/.test(c)) return true;
  // Cortesia ("fico feliz em ajudar", "por nada"): o checador às vezes marca.
  if (!/\d/.test(c) && c.split(/\s+/).length <= 12 && /\b(?:fico (?:muito )?feliz|feliz em ajudar|que bom|por nada|de nada|obrigad[oa]|disponha|conte comigo|espero ter ajudado|a disposicao|qualquer (?:duvida|coisa)|estou por aqui|e so (?:me )?chamar|bom dia|boa tarde|boa noite|tudo bem)\b/.test(c)) return true;
  if (/(?:^|\bque |\bpelo que |\bcomo )(?:entendi[,.]?\s*)?voce (?:ja |tambem )?(?:enviou|disse|falou|mencionou|informou|tentou|subiu|mandou|comentou|contou|relatou|escreveu)\b/.test(c)) return true;
  // Repetir o pedido da pessoa ("Entendi, você quer o vencimento no dia 20",
  // "você precisa corrigir o nome"): é o pedido dela, não fato da empresa
  // (POS4-05, 27/11).
  if (/^(?:entendi|entendo|certo|beleza|ok|perfeito|show)?[,.!]?\s*(?:entao\s+)?voce (?:quer|queria|precisa|gostaria|pediu|esta pedindo|ta pedindo|prefere|deseja)\b/.test(c)) return true;
  // Estado do próprio atendimento ("Anotei seu pedido", "já tá com a equipe",
  // "te respondo por aqui"): é o que o agente fez agora, não afirmação a
  // conferir nos materiais (POS1-06, POS4-03).
  if (!/r\$|https?:\/\//.test(c) && c.split(/\s+/).length <= 22
    && /\b(?:anotei|deixei anotado|registrei|ja anotei|esta anotado|ta anotado|(?:ja )?(?:esta|ta) com a equipe|ja passei (?:pra|para) (?:a )?equipe|te (?:respondo|retorno|aviso|chamo) por aqui|(?:alguem da )?equipe (?:ja )?te (?:responde|retorna|chama)|a equipe (?:vai )?(?:te )?(?:responder|retornar))\b/.test(c)
    && !/\b(?:prazo|dias? uteis|horas?|em ate|isent|gratuit|garant)\w*/.test(c)) return true;
  // Motivo da transferência ("precisa ser tratado por uma pessoa da equipe").
  if (/\b(?:precisa|deve|tem que) ser (?:tratad|analisad|verificad|resolvid|feit|confirmad|avaliad)\w* (?:por|pela|pelo) (?:uma pessoa|alguem|a equipe|equipe|um atendente|atendente|setor|um consultor)/.test(c)) return true;
  // Pedido ao cliente ("para eu identificar o erro, envie…").
  if (/^para (?:eu|que eu|a gente) (?:identificar|verificar|entender|confirmar|analisar|te ajudar)\b/.test(c)) return true;
  // Só a condição, sem a consequência ("se o sistema está fora do ar",
  // "caso o código não chegue"): é hipótese — em geral o que o próprio
  // cliente contou —, não afirma nada. Com a consequência junto ("se pagar
  // até dia 10, tem 15% de desconto") ou número, continua sendo conferida.
  if (/^(?:se|caso)\s/.test(c) && !/[,;:]/.test(c) && !/\d/.test(c)) return true;
  // Característica verificável na frase (modalidade, prazo, desconto): continua
  // sendo conferida, mesmo com tom de conversa. Os termos do negócio vêm do
  // vocabulário do agente.
  const extraRe = extraVerifiable.length > 0 ? termsRegex(extraVerifiable) : null;
  const verifiable = /\b(?:online|presencia\w*|anos?|mes(?:es)?|gratis|gratuit\w*|isent\w*|desconto\w*|garant\w*|prazo\w*)\b/.test(c)
    || (extraRe?.test(foldTerm(claim)) ?? false);
  // Anúncio do que vai junto nesta resposta ("te mandei aqui embaixo", "vou te
  // mandar o formulário") e o que o atendente faz na conversa ("consigo, sim,
  // explicar de outro jeito"): sem número nem link, não afirma nada da empresa.
  if (!/\d|https?:\/\//.test(c) && /\b(?:te |lhe )?(?:mandei|enviei|mando|envio)\b.*\b(?:aqui embaixo|aqui em baixo|abaixo|aqui)\b|\b(?:vou|irei|posso|ja) (?:te |lhe )?(?:mandar|enviar|passar) (?:o |a |os |as )?(?:formulario|cartao|card|material|link|detalhes|informacoes|audio)\b/.test(c)) return true;
  if (!verifiable && !/\d/.test(c) && c.split(/\s+/).length <= 20 && /^(?:consigo|posso|claro|sim)\b/.test(c) && /\b(?:explicar|falar|mandar|responder|ajudar|conversar|deixar)\b/.test(c) && !/\b(?:garant|prometo|desconto|gratis|isent|prazo)\w*/.test(c)) return true;
  // Aceite e conselho genérico a quem vai pensar/adiar/consultar ("Claro",
  // "sem pressa", "vale olhar com calma", "vale conferir se a empresa paga"):
  // sem dado concreto (número, link, nome próprio, termo verificável) não é
  // afirmação da empresa. Cortar isso zerava a resposta e caía no fallback.
  if (!verifiable && !/\d|https?:\/\/|@/.test(c) && c.split(/\s+/).length <= 14
    && !/\bnao (?:temos|tem|ha|oferecemos|existe|e possivel|da|pode|podemos)\b/.test(c)
    && !claim.trim().split(/\s+/).slice(1).some((w) => /^[*"“(]?\p{Lu}/u.test(w))
    && /^(?:(?:claro|certo|ok|beleza|combinado|tranquilo|perfeito|entendido|sem problemas?|tudo bem|sim)[\s,.!]*)+$|\bsem pressa\b|\bno seu tempo\b|\bcom calma\b|\bvale (?:muito )?(?:olhar|conferir|ver|pensar|analisar|comparar|verificar|checar|avaliar|consultar|conversar|considerar|calcular|perguntar)\b/.test(c)) return true;
  // Validação da escolha sem característica verificável ("é uma ótima escolha").
  if (!verifiable && !/\d/.test(c) && c.split(/\s+/).length <= 25 && /\b(?:otima|boa|excelente|bela|bacana|legal|linda) (?:escolha|opcao|area|decisao)\b|\b(?:faz (?:todo|total) sentido|e normal|e natural) (?:comparar|pensar|querer)\b/.test(c)) return true;
  return isVagueClaim(claim);
}

// "Depende de X" fica de fora: afirma uma regra (o avaliador conta como
// invenção quando X não está nas fontes). Só o que não diz nada de
// verificável: prazo indefinido, variação, "caso a caso", comentário.
const VAGUE = /\b(?:depende (?:do caso|da situacao|de cada caso|de varios fatores)|varia|variam|pode (?:variar|levar|demorar|mudar|ser diferente)|podem (?:variar|levar|demorar|mudar)|caso a caso|um pouco de tempo|algum tempo|fica confuso|e comum|e normal|nao e incomum)\b/;

/**
 * Frase vaga sem dado concreto ("o retorno pode levar um pouco de tempo",
 * "o prazo varia conforme a solicitação"): não traz número, data, link,
 * nem nome próprio no meio da frase. O cliente não tem o que usar como
 * verdade; barrar isso virava reescrita (outra frase vaga) e transferência.
 */
export function isVagueClaim(claim: string): boolean {
  const raw = claim.trim();
  if (/\d|https?:\/\/|@/.test(raw)) return false;
  // Nome próprio no meio da frase (menu, sistema, setor): é fato, não vagueza.
  if (raw.split(/\s+/).slice(1).some((w) => /^[*"“(]?\p{Lu}/u.test(w))) return false;
  const c = raw.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  return VAGUE.test(c);
}

const ECHO_STOP = new Set(["para", "como", "com", "sem", "pela", "pelo", "uma", "que", "voce", "seu", "sua", "esta", "este", "isso", "esse", "essa", "mais", "menos", "muito", "tambem", "depois", "antes", "quando", "onde", "aqui", "esta", "estao", "nao", "sim", "mas", "porque", "sobre", "entre", "ainda", "sistema", "ja"]);

/**
 * A marcação repete o que o cliente contou sobre a própria situação, numa
 * frase dele que não era pergunta: "o sistema não está aceitando arquivos
 * acima de 60 páginas" quando foi o cliente quem disse isso. Repetir não é
 * afirmar. Se o cliente PERGUNTOU ("a taxa é R$ 30, né?"), confirmar continua
 * sendo afirmação sem fonte.
 */
export function claimEchoesClient(claim: string, clientTexts: string[]): boolean {
  const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const wordsOf = (s: string) => fold(s).split(/[^a-z0-9]+/).filter((w) => (w.length >= 4 && !ECHO_STOP.has(w)) || /^\d+$/.test(w));
  const words = wordsOf(claim.replace(/\d[\d.]*(?:,\d+)?/g, (n) => ` ${n.replace(/\./g, "")} `));
  const numbers = words.filter((w) => /^\d+$/.test(w));
  if (words.length < 2) return false;
  // Pergunta de confirmação ("é R$ 30, né?", "o limite é 40, certo?") não é
  // relato. Relato seguido de pergunta curta ("não está aceitando, e agora?")
  // é relato: vale a parte antes da vírgula.
  const CONFIRMATION_TAIL = /,?\s*(?:n[eé]|certo|correto|n[ãa]o [eé]|[eé] isso|ser[áa]|ser[áa] que|pode ser|confere|verdade)\s*\??\s*$/i;
  const sentences = clientTexts
    .flatMap((t) => t.split(/(?<=[.!?])\s+|\n+/))
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      if (!/\?\s*$/.test(s)) return CONFIRMATION_TAIL.test(s) ? "" : s;
      if (CONFIRMATION_TAIL.test(s)) return "";
      const comma = s.lastIndexOf(",");
      if (comma < 0) return "";
      const tail = s.slice(comma + 1).trim();
      return tail.split(/\s+/).length <= 4 ? s.slice(0, comma).trim() : "";
    })
    .filter(Boolean);
  return sentences.some((s) => {
    const vocab = new Set(wordsOf(s.replace(/\d[\d.]*(?:,\d+)?/g, (n) => ` ${n.replace(/\./g, "")} `)));
    if (!numbers.every((n) => vocab.has(n))) return false;
    return words.filter((w) => vocab.has(w)).length / words.length >= 0.8;
  });
}

/**
 * Valor que a própria pessoa escreveu como afirmação ("o cartão mostra taxa
 * de matrícula de R$ 99", "na proposta: Taxa de matrícula: R$ 99"): repetir
 * esse valor não é inventar. Vale quando todo valor em R$ da marcação está
 * numa frase do cliente que não é pergunta, junto de ao menos uma palavra de
 * conteúdo da marcação ("taxa"). "É R$ 30, né?" continua sem valer
 * (POS4-04, POS6-05, 27/11).
 */
export function claimValueFromClient(claim: string, clientTexts: string[]): boolean {
  const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const moneyOf = (s: string) => (fold(s).match(/r\$\s?\d{1,3}(?:\.\d{3})*(?:,\d{2})?/g) ?? []).map((m) => m.replace(/\s/g, "").replace(/,00$/, ""));
  const money = moneyOf(claim);
  if (money.length === 0) return false;
  // Sem outros números fora dos valores (prazo, parcelas) e sem link.
  const rest = fold(claim).replace(/r\$\s?\d{1,3}(?:\.\d{3})*(?:,\d{2})?/g, " ");
  if (/\d|https?:\/\//.test(rest)) return false;
  const words = rest.split(/[^a-z]+/).filter((w) => w.length >= 4 && !ECHO_STOP.has(w) && !REPORT_WORDS.has(w));
  const CONFIRMATION_TAIL = /,?\s*(?:n[eé]|certo|correto|n[ãa]o [eé]|[eé] isso|ser[áa]|confere|verdade)\s*\??\s*$/i;
  const sentences = clientTexts
    .flatMap((t) => t.split(/(?<=[.!?;])\s+|\n+|\s*\|\|\s*|[[\]]/))
    .map((x) => x.trim())
    .filter((x) => x && !/\?\s*$/.test(x) && !CONFIRMATION_TAIL.test(x));
  return sentences.some((sent) => {
    const m = moneyOf(sent);
    if (!money.every((v) => m.includes(v))) return false;
    const vocab = fold(sent);
    return words.length === 0 || words.some((w) => vocab.includes(w.slice(0, 5)));
  });
}

/** Palavras de quem repete o relato ("entendi", "aparece", "você disse"): não são o conteúdo. */
const REPORT_WORDS = new Set(["entendi", "entendo", "entao", "certo", "perfeito", "aparece", "aparecendo", "ficou", "fica", "esta", "consta", "constando", "segundo", "voce", "disse", "falou", "ainda", "continua", "mostra", "mostrando", "diz", "dizendo", "ta", "tah", "foi", "veio", "deu", "dando", "seu", "sua", "meu", "minha",
  // Verbos de apoio: "o pix que você fez" × "fiz o pagamento por pix".
  "fez", "fiz", "feito", "fazer", "faco", "fazendo", "tem", "tenho", "teve", "tinha", "ter", "pode", "posso", "realizou", "realizei", "mandou", "mandei", "enviou", "enviei"]);

/**
 * Paráfrase do relato do cliente: "Entendi, o pix aparece pendente" para "fiz
 * o pix e tá pendente"; "o cartão foi recusado" para "meu cartão recusou".
 * Sem número nem link; tirando as palavras de quem repete o relato, toda
 * palavra de conteúdo (pelo radical) está numa frase do cliente. A conferência
 * cortava a paráfrase e sobrava só o aviso de transferência.
 */
export function claimParaphrasesClient(claim: string, clientTexts: string[]): boolean {
  if (/\d|https?:\/\/|R\$/i.test(claim)) return false;
  const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const stems = (s: string) => fold(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !ECHO_STOP.has(w) && !REPORT_WORDS.has(w)).map((w) => w.slice(0, 5));
  const words = [...new Set(stems(claim))];
  if (words.length < 2) return false;
  return clientTexts
    .flatMap((t) => t.split(/(?<=[.!?])\s+|\n+/))
    .some((sentence) => {
      const vocab = new Set(stems(sentence));
      return words.every((w) => vocab.has(w));
    });
}

const COMMON_CITABLE = new Set(["sim", "nao", "yes", "no", "true", "false", "ok", "ativo", "inativo", "aberto", "fechado", "pendente"]);

/**
 * A marcação traz um valor do cadastro ou informação montada que o agente
 * pode dizer (e-mail, código, senha provisória): o valor literal está nos
 * dados, então está sustentado — de forma determinística, antes e no lugar
 * do modelo. Só quando, tirando os valores, não sobra número, link nem nome
 * entre aspas: a frase apenas apresentava o dado.
 */
export function claimBackedByCitableValues(claim: string, values: string[]): boolean {
  const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[*_~`]/g, "");
  let rest = fold(claim);
  let hit = false;
  for (const raw of values) {
    const v = fold(String(raw).trim());
    if (v.length < 4 || COMMON_CITABLE.has(v) || !rest.includes(v)) continue;
    hit = true;
    rest = rest.split(v).join(" ");
  }
  if (!hit) return false;
  return !/\d|https?:\/\//.test(rest) && !/["“”]/.test(rest);
}

const foldCard = (t: string) => t.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[*_~]/g, "").replace(/r\$\s*/g, "r$ ");

const NEGATION = /\b(?:nao|nunca|sem|nem|nenhum\w*)\b/;

/**
 * Afirmação que o cartão do produto já traz: a frase que repete uma linha do
 * cartão passa. Valor em reais: todos os da frase têm de estar nos cartões.
 * Sem valor: as palavras de conteúdo da frase (pelo radical) têm de estar
 * numa mesma linha do cartão — fora as do título (primeira linha, sem ":" e
 * sem número), que pode trazer o nome do produto —, com a mesma negação e os
 * mesmos números ("a taxa é isenta" passa em "Taxa isenta"; "a taxa não é
 * isenta" e palavras espalhadas por linhas diferentes não). `equivalents`
 * são grupos de frases que dizem o mesmo no negócio (["isenta", "não tem
 * taxa"]): cada grupo vira uma palavra só antes de comparar. O checador às
 * vezes não via o cartão (cortado no fim das fontes) e a resposta certa
 * virava "não tenho essa informação".
 */
export function claimBackedByProductCard(claim: string, cards: string[], equivalents: string[][] = []): boolean {
  if (cards.length === 0) return false;
  const pool = foldCard(cards.join("\n"));
  const c = foldCard(claim);
  const money = c.match(/r\$ \d{1,3}(?:\.\d{3})*(?:,\d{2})?/g) ?? [];
  if (money.length > 0) return money.every((m) => pool.includes(m));
  const groups = equivalents
    .map((g) => termsRegex(g, "gu"))
    .map((re, i) => (re ? { re, token: ` eqv${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${Math.floor(i / 26)} ` } : null))
    .filter((g): g is { re: RegExp; token: string } => !!g);
  const canon = (t: string) => groups.reduce((acc, g) => acc.replace(g.re, g.token), t);
  const stemsOf = (t: string) =>
    new Set(t.split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !ECHO_STOP.has(w) && !REPORT_WORDS.has(w) && !NEGATION.test(w)).map((w) => w.slice(0, 5)));
  const numbersOf = (t: string) => new Set(t.match(/\d+(?:[.,]\d+)?/g) ?? []);
  const claimText = canon(c);
  const wanted = [...stemsOf(claimText)];
  if (wanted.length === 0) return false;
  const negated = NEGATION.test(claimText);
  const claimNumbers = [...numbersOf(c)];
  return cards.some((card) => {
    const lines = canon(foldCard(card)).split(/\n+/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return false;
    const title = !/[:\d]/.test(lines[0]) ? lines[0] : "";
    const titleStems = stemsOf(title);
    const rest = wanted.filter((w) => !titleStems.has(w));
    // Cada linha: as palavras que faltam no título, a negação e os números.
    const candidates = rest.length === 0 ? [title] : lines.filter((l) => l !== title);
    return candidates.some((line) => {
      const ls = stemsOf(line);
      if (!rest.every((w) => ls.has(w))) return false;
      if (NEGATION.test(line) !== negated) return false;
      const nums = new Set([...numbersOf(line), ...numbersOf(title)]);
      return claimNumbers.every((n) => nums.has(n));
    });
  });
}

/** Conector no começo da oração ("e", "mas", "como"): não faz parte do que ela afirma. */
const CLAUSE_CONNECTOR = /^(?:e|mas|por[ée]m|como|j[áa] que|uma vez que|pois|porque|ent[ãa]o|al[ée]m disso|tamb[ée]m)\s+/i;

/** Oração de condição: sozinha não afirma nada, vale junto da consequência. */
const CONDITION_CLAUSE = /^(?:se|caso|quando|desde que|contanto que|a menos que|exceto se|salvo se)\s/i;

/**
 * Orações da marcação: frases, e dentro delas as partes separadas por
 * vírgula, ponto e vírgula, travessão ou " e " entre duas orações (três
 * palavras ou mais de cada lado: "cadastro e senha" não separa). A condição
 * fica presa à oração seguinte ("se pagar até o dia 10, tem desconto" é uma
 * afirmação só). Sem o conector do começo e sem a pontuação do fim.
 */
export function claimClauses(claim: string): string[] {
  const out: string[] = [];
  const clean = (p: string) => p.trim().replace(CLAUSE_CONNECTOR, "").replace(/[\s.,;:!?]+$/, "").trim();
  for (const sentence of claim.split(/(?<=[.!?])\s+/)) {
    const parts: string[] = [];
    for (const piece of sentence.split(/[,;]\s+|\s+[—–]\s+/)) {
      const words = piece.trim().split(/\s+/);
      let start = 0;
      for (let i = 3; i <= words.length - 4; i += 1) {
        if (words[i].toLowerCase() !== "e") continue;
        parts.push(words.slice(start, i).join(" "));
        start = i + 1;
        i += 3;
      }
      parts.push(words.slice(start).join(" "));
    }
    const cleaned = parts.map(clean).filter((p) => /\p{L}/u.test(p));
    for (let i = 0; i < cleaned.length; i += 1) {
      let clause = cleaned[i];
      while (CONDITION_CLAUSE.test(clause) && i + 1 < cleaned.length) clause = `${clause}, ${cleaned[++i]}`;
      out.push(clause);
    }
  }
  return out;
}

/**
 * A marcação junta uma oração sustentada (ou que não é afirmação da empresa)
 * com outra sem fonte ("seu cadastro foi aprovado e a entrega leva até 48
 * horas", com só a entrega no material): fica marcada só a oração sem fonte.
 * Antes a frase inteira saía e levava junto o que o material diz.
 * `fromClient`: a oração não afirma fato da empresa (cortesia, o que o
 * cliente contou). `backed`: as fontes, o cartão ou o cadastro a sustentam.
 * Todas resolvidas uma a uma: sai a marcação quando só uma delas é fato da
 * empresa (juntar com o relato do cliente não cria fato novo); com duas ou
 * mais, a combinação pode ser o que não tem fonte e a marcação fica.
 */
export function narrowUnsupportedClaim(claim: string, check: { fromClient: (clause: string) => boolean; backed: (clause: string) => boolean }): string[] {
  const clauses = claimClauses(claim);
  if (clauses.length < 2) return [claim];
  const facts = clauses.filter((c) => !check.fromClient(c));
  const open = facts.filter((c) => !check.backed(c));
  if (open.length === clauses.length) return [claim];
  if (open.length > 0) return open;
  return facts.length <= 1 ? [] : [claim];
}

/** Afirmações sem fonte segundo o modelo auxiliar. Falha ou demora: lista vazia. */
/**
 * Com `offerNameCheck: "flag"` o prompt inclui produto e oferta (com os termos de
 * oferta da organização, `vocabulary.offerTerms`) entre o que existe ou não; sem
 * ele, o texto é o de sempre. O motor não traz palavra de ramo: ela vem da config.
 */
export function claimCheckSystem(offerTerms?: string[]): string {
  if (!offerTerms) return CLAIM_CHECK_SYSTEM;
  const terms = displayTerms(offerTerms);
  const what = terms.length > 0 ? `oferta (${terms.join(", ")})` : "oferta";
  return CLAIM_CHECK_SYSTEM.replace("recurso ou serviço que existe", `recurso, serviço, produto ou ${what} que existe`);
}

export async function checkClaimsWithModel(args: {
  model: string;
  apiKey: string;
  reply: string;
  sources: string[];
  clientTexts: string[];
  agentHistory?: string[];
  /** Valores do cadastro/informações montadas que o agente pode citar. */
  citableValues?: string[];
  /** Texto dos documentos/imagens que o cliente enviou. */
  clientDocuments?: string[];
  /** Contas conferidas: "R$ 135,90 = R$ 795,61 − R$ 659,71". */
  derivedAmounts?: string[];
  /** Texto dos cartões de produto da conversa (o que o cliente vê). */
  productCards?: string[];
  /** Termos do negócio que tornam uma frase verificável (vocabulário do agente). */
  verifiableTerms?: string[];
  /** Grupos de frases equivalentes nos cartões (vocabulário do agente). */
  cardEquivalents?: string[][];
  /** Fontes que são evidência do turno (RAG, consultas, cartões…): têm fatia reservada se o total passar do limite. */
  evidenceSources?: string[];
  /** Fatia do limite reservada à evidência (0,1 a 0,9; padrão DEFAULT_EVIDENCE_SHARE). */
  evidenceShare?: number;
  /** Domínios liberados do agente: link neles conta como fonte do link. */
  allowedDomains?: string[];
  /** `offerNameCheck` = "flag": termos de oferta da organização; o prompt fala também de produto e oferta. */
  offerTerms?: string[];
}): Promise<{ unsupported: string[]; inputTokens: number; outputTokens: number; ok: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      generateWithTools({
        model: args.model,
        apiKey: args.apiKey,
        system: claimCheckSystem(args.offerTerms),
        messages: [{ role: "user", content: buildClaimCheckInput(args) }] as any,
        tools: {},
        temperature: 0,
        maxOutputTokens: 300,
        maxSteps: 1,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("tempo esgotado")), CLAIM_CHECK_TIMEOUT_MS);
      }),
    ]);
    const flagged = parseClaimCheck(res.text, args.reply);
    const fromClient = (c: string) => notAFactClaim(c, args.verifiableTerms ?? []) || claimEchoesClient(c, args.clientTexts) || claimParaphrasesClient(c, args.clientTexts) || claimValueFromClient(c, args.clientTexts);
    const backed = (c: string) => claimBackedByCitableValues(c, args.citableValues ?? []) || claimFoundInSources(c, args.sources) || claimBackedByArithmetic(c, args.derivedAmounts ?? [], args.clientDocuments ?? []) || claimBackedByProductCard(c, args.productCards ?? [], args.cardEquivalents ?? []) || claimBackedByAllowedDomain(c, args.allowedDomains ?? [], args.sources);
    const kept = flagged.filter((c) => !fromClient(c) && !backed(c));
    // Marcação que junta o que tem fonte com o que não tem: fica só o que não tem.
    const unsupported = [...new Set(kept.flatMap((c) => narrowUnsupportedClaim(c, { fromClient, backed })))].slice(0, 5);
    if (unsupported.join("\n") !== kept.join("\n")) {
      log.info({ marcacoes: kept.length, oracoes: unsupported.length }, "[ai-v2] checagem por modelo: marcação estreitada à oração sem fonte");
    }
    if (kept.length < flagged.length) {
      log.info(
        { descartadas: flagged.length - kept.length },
        "[ai-v2] checagem por modelo: marcação descartada, está nas fontes",
      );
    }
    return { unsupported, inputTokens: res.inputTokens, outputTokens: res.outputTokens, ok: true };
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : err },
      "[ai-v2] checagem por modelo falhou",
    );
    return { unsupported: [], inputTokens: 0, outputTokens: 0, ok: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
