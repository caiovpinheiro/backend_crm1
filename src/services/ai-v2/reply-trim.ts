/**
 * Corte de frase sem fonte. Quando a checagem marca uma afirmação que não
 * está nos materiais, o caminho era pedir ao modelo outra resposta — que
 * parafraseava a mesma afirmação e acabava em transferência, com o cliente
 * sem a parte da resposta que estava certa. Aqui só o que foi marcado sai e
 * o resto segue, sem nova chamada ao modelo, desde que o que sobra ainda
 * responda e não fique mutilado (sem abertura, sem o link, começando por
 * "Se aparecer…"). Passo de lista sai inteiro, nunca pela metade, e só
 * quando a lista fica com dois passos ou mais; os que sobram são
 * renumerados (antes o passo inventado levava a resposta inteira embora e o
 * cliente era transferido). Nenhum domínio de cliente.
 */

import { sameWordStem } from "./themes";

export type TrimResult = { reply: string; removed: string[] };

/** Começo de frase que é só cortesia (não conta como conteúdo). */
const COURTESY = /^(?:oi|ol[aá]|bom dia|boa tarde|boa noite|tudo bem|obrigad|de nada|por nada|fico [àa] disposi|qualquer (?:d[úu]vida|coisa)|estou por aqui|[ée] s[óo] (?:me )?chamar|posso (?:te )?ajudar|precisa de (?:mais )?alguma coisa|se precisar|conte comigo|espero ter ajudado|disponha|entendi|entendo|perfeito|combinado|claro|certo)\b/i;
/** Conector que fica órfão quando a frase anterior sai. */
const ORPHAN_CONNECTOR = /^(?:al[ée]m disso|por isso|assim|dessa forma|desse modo|ou seja|tamb[ée]m|ent[ãa]o|por esse motivo|isso significa que|no entanto|mas|por[ée]m|e|sendo assim|nesse caso|com isso|depois(?: disso)?|em seguida|na sequ[êe]ncia|feito isso|ap[óo]s isso|por fim|por [úu]ltimo)[,:]\s+/i;
/** Palavra final que mostra frase quebrada: conector, conjunção, preposição ou artigo sem o que viria depois. */
const BROKEN_TAIL = /(?:^|[^\p{L}])(?:ent[ãa]o|assim|por isso|porque|pois|que|e|ou|mas|ou seja|de|da|do|das|dos|em|no|na|nos|nas|a|o|as|os|um|uma|ao|aos|[àa]s|para|pra|com|por|pelo|pela|pelos|pelas|sem|sobre|como|se|quando)$/iu;
/** Conjunção repetida no lugar do trecho cortado ("…nota do ENEM e, e o pagamento"). */
const DUPLICATE_CONJUNCTION = /(?<![\p{L}])(e|ou|mas)\s*,\s*\1(?![\p{L}])/iu;
/** Resposta que começa no meio: condição ou continuação sem o que veio antes. */
const CONTINUATION_START = /^(?:se|caso|depois|em seguida|ent[ãa]o|assim|tamb[ée]m|al[ée]m disso|por fim|agora|na sequ[êe]ncia|quando|feito isso|ap[óo]s|a[ií])\b/i;
// Passo numerado: "1.", "1)", "1️⃣", "Passo 1:", marcador ou emoji de lista.
const LIST_ITEM = /^\s*(?:\d+[.)]|\d️?⃣|(?:passo|etapa)\s+\d+\s*[:.)-]|[-•*▪➡👉✅📌]️?)\s*/iu;
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/g;
/** Fim de frase, ou link seguido de espaço e maiúscula (link não termina com ponto). */
const SENTENCE_BOUNDARY = /(?<=[.!?])(?<!(?:^|[^\p{L}])(?:[Ss]rs?|[Ss]ra|[Ss]rta|[Dd]ra?|[Pp]rofa?|[Aa]v|[Ee]xmo|[Ee]xma)\.)\s+|(?<=https?:\/\/[^\s]+)\s+(?=\p{Lu})/u;
/** Oração de causa no começo ("Como ele é necessário para seguir, …"). */
const CAUSAL_START = /^(?:como|j[áa] que|uma vez que|visto que|dado que|pois|porque)\s+/i;
/** Oração que sozinha não é frase: finalidade, condição, tempo ("Para o primeiro acesso, …"). */
const DEPENDENT_START = /^(?:para|pra|se|caso|quando|assim que|antes de|depois de|ap[óo]s|at[ée] que|enquanto|embora|mesmo que|apesar de|conforme)\s/i;
/** Abertura que só nomeia o assunto ("Sobre o prazo…", "Quanto ao valor…"). */
const TOPIC_START = /^(?:sobre|quanto (?:a|ao|aos|[àa]s?)|em rela[çc][ãa]o (?:a|ao|aos|[àa]s?)|com rela[çc][ãa]o (?:a|ao|aos|[àa]s?)|a respeito d[aeo]s?)\s/i;
/** Verbo comum: com ele a frase de assunto já diz algo ("Sobre isso, não consigo…"). */
const COMMON_VERB = /(?<![\p{L}])(?:[ée]|est[áa]|est[ãa]o|s[ãa]o|foi|fica|ficam|tem|t[êe]m|tenho|temos|h[áa]|pode|podem|posso|consigo|consegue|precisa|precisam|preciso|vai|v[ãa]o|vou|deve|devem|existe|n[ãa]o|quer|quero|sei|sabe)(?![\p{L}])/iu;

/**
 * O que sobra de uma frase depois de tirar a oração principal (o aviso de
 * transferência, o trecho sem fonte) precisa ficar de pé. Sem vírgula
 * dentro, o que sobrou é só a oração que abria a frase: a de causa perde o
 * conector ("Como ele é necessário." → "Ele é necessário."); a de
 * finalidade, condição ou tempo sai ("Para o primeiro acesso." não diz
 * nada). Vazio quando não sobra frase.
 */
export function standaloneClause(clause: string): string {
  const s = clause.trim();
  // "Ana, para informar o valor com segurança": o vocativo não torna a
  // oração independente — o que conta é o que vem depois dele.
  const vocative = s.match(/^([\p{Lu}][\p{L}]+(?:\s[\p{Lu}][\p{L}]+)?),\s+/u);
  const body = vocative ? s.slice(vocative[0].length) : s;
  const withVocative = (rest: string) => (vocative ? `${vocative[1]}, ${rest}` : rest.charAt(0).toUpperCase() + rest.slice(1));
  // Partes separadas por vírgula. Basta uma oração principal para a frase
  // ficar de pé. Sem nenhuma ("Como X, para Y", "Para X, como Y", "Como X,
  // mas Y"), a de causa vira a principal e leva junto o "mas/e…" que a
  // segue; o que é só finalidade/condição sai. Sem oração de causa, não
  // sobra frase.
  const pieces = body.split(PIECE_SEPARATOR);
  const kinds = pieces.map(pieceKind);
  if (kinds.includes("main")) return withoutTrailingCondition(s);
  const c = kinds.indexOf("causal");
  if (c < 0) return "";
  const kept = [pieces[c].replace(CAUSAL_START, "")];
  for (let i = c + 1; i < pieces.length && kinds[i] === "continuation"; i += 1) kept.push(pieces[i]);
  const rest = kept.join(", ");
  // "Como você precisa dessa informação para seguir" sem o resto da frase:
  // "dessa", "isso" apontavam para o que foi cortado. Sozinha, não diz nada.
  if (/(?<![\p{L}])(?:d?ess[ae]s?|d?est[ae]s?|n?isso|n?isto|disso|disto|dele|dela)(?![\p{L}])/iu.test(rest)) return "";
  return withVocative(rest);
}

/** Separa as partes da frase: vírgula ou travessão. */
const PIECE_SEPARATOR = /[,;]\s+|\s+[—–]\s+/;

/**
 * Condição/finalidade no fim do que sobrou ("entendo a frustração — se o
 * pedido continua em análise"): ela pertencia à oração que saiu ("…, vou te
 * passar"). Sai junto, desde que antes dela fique uma oração principal.
 */
function withoutTrailingCondition(sentence: string): string {
  let text = sentence;
  for (;;) {
    const seps = [...text.matchAll(new RegExp(PIECE_SEPARATOR.source, "g"))];
    const last = seps.at(-1);
    if (!last || last.index === undefined) return text;
    const tail = text.slice(last.index + last[0].length);
    if (pieceKind(tail) !== "dependent") return text;
    const head = text.slice(0, last.index).trim();
    const hasMain = head.split(PIECE_SEPARATOR).some((p) => pieceKind(p) === "main" && p.trim().split(/\s+/).length >= 2);
    if (!hasMain) return text;
    text = head;
  }
}

/** Começo de oração ligada à anterior ("mas você não recebeu…"). */
const CONTINUATION_PIECE = /^(?:mas|por[ée]m|e|ou|contudo|entretanto|no entanto|todavia)\s/i;
/** Locução curta sem verbo ("No Portal do Cliente"): sozinha não diz nada. */
const PREPOSITION_START = /^(?:em|no|na|nos|nas|pelo|pela|pelos|pelas|com|sem|sobre|ao|aos|[àa]s?)\s/i;

function pieceKind(piece: string): "main" | "causal" | "dependent" | "topic" | "continuation" {
  const p = piece.trim();
  if (CAUSAL_START.test(p)) return "causal";
  if (DEPENDENT_START.test(p)) return "dependent";
  // Só o assunto, sem dois-pontos nem verbo: "Sobre o tempo para concluir o curso".
  if (TOPIC_START.test(p) && !p.includes(":") && !COMMON_VERB.test(p)) return "topic";
  if (CONTINUATION_PIECE.test(p)) return "continuation";
  if (PREPOSITION_START.test(p) && p.split(/\s+/).length <= 4) return "dependent";
  return "main";
}

function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[*_~`"“”]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function contentWords(s: string): string[] {
  return norm(s).split(/[^\p{L}\p{N}$%/]+/u).filter((w) => w.length >= 4 || /\d/.test(w));
}

type Unit = { text: string; line: number; listItem: boolean };

/** Frases da resposta: por linha e, dentro da linha, por ponto/!/? (link também separa). */
export function splitReplyUnits(reply: string): Unit[] {
  const units: Unit[] = [];
  reply.split(/\r?\n/).forEach((line, i) => {
    const listItem = LIST_ITEM.test(line);
    const parts = listItem ? [line] : line.split(SENTENCE_BOUNDARY);
    for (const p of parts) if (p.trim()) units.push({ text: p, line: i, listItem });
  });
  return units;
}

/** A frase contém a marcação: literal (começo dela) ou a maior parte das palavras dela. */
function unitMatches(unitNorm: string, flagged: string): boolean {
  const f = norm(flagged);
  if (!f) return false;
  if (unitNorm.includes(f.slice(0, 40))) return true;
  // A marcação abrange várias frases ("Acesse X e toque em Y. Depois,
  // selecione Z."): cada frase inteira dentro dela também sai — antes só a
  // primeira saía e sobrava "Depois, selecione Z." solto.
  const u = unitNorm.replace(/[.!?;:,\s]+$/, "").trim();
  if (u.split(/\s+/).length >= 4 && f.includes(u)) return true;
  const words = contentWords(flagged);
  if (words.length < 2) return false;
  const vocab = new Set(contentWords(unitNorm));
  return words.filter((w) => vocab.has(w)).length / words.length >= 0.7;
}

function wordCount(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length;
}

/** Texto dobrado (minúsculas, sem acento, sem marcação) com o índice original de cada caractere. */
function foldChars(s: string): { folded: string; map: number[] } {
  const out: string[] = [];
  const map: number[] = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (/[*_~`"“”]/.test(ch)) continue;
    if (/\s/.test(ch)) {
      if (out.length > 0 && out[out.length - 1] === " ") continue;
      out.push(" ");
      map.push(i);
      continue;
    }
    for (const c of ch.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")) {
      out.push(c);
      map.push(i);
    }
  }
  return { folded: out.join(""), map };
}

const QUESTION_STOP = new Set([
  "para", "como", "qual", "quais", "quando", "onde", "porque", "pois", "esse", "essa", "esses", "essas", "isso", "este", "esta", "isto",
  "aqui", "ainda", "tambem", "minha", "minhas", "meus", "voce", "voces", "favor", "gostaria", "queria", "quero", "preciso", "sobre",
  "fazer", "pode", "posso", "consigo", "tenho", "fica", "ficar", "seria", "estou", "sera", "caso", "certo", "obrigado", "obrigada",
]);

/** Palavras de conteúdo de uma pergunta (4+ letras, sem as que só ligam a frase). */
export function contentStems(text: string): string[] {
  return norm(text)
    .replace(/\[[^\]]*\]:?/g, " ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 4 && !QUESTION_STOP.has(w));
}

/**
 * O corte tirou justamente a parte que respondia a pergunta: a resposta
 * original falava do que o cliente perguntou (2+ palavras da pergunta) e o
 * que sobrou não fala de nada disso. Mandar o resto parecia resposta e não
 * respondia ("o frete vale para o pedido X?" → "o valor aparece no resumo").
 */
export function trimDroppedTheAnswer(question: string, original: string, trimmed: string): boolean {
  const q = [...new Set(contentStems(question))];
  if (q.length < 2) return false;
  const hits = (text: string) => {
    const words = contentStems(text);
    return q.filter((w) => words.some((x) => sameWordStem(w, x))).length;
  };
  return hits(original) >= 2 && hits(trimmed) === 0;
}

/**
 * Mensagem com várias perguntas ("quanto é, é presencial, tem estágio, quando
 * começa…?"): o corte tirou a única parte da resposta que tratava de uma
 * delas. Melhor reescrever (que diz em meia frase que o ponto depende ou não
 * tem aqui) do que mandar o resto com a pergunta em silêncio (GER-06, 27/11).
 */
export function trimDroppedAPart(question: string, original: string, trimmed: string): boolean {
  const parts = question
    .split(/[?;,]|\s+e\s+(?=(?:d[áa]|tem|quando|qual|quanto|como|onde|[ée]|posso|pode)(?![\p{L}]))/iu)
    .map((p) => [...new Set(contentStems(p))])
    .filter((stems) => stems.length > 0);
  if (parts.length < 2) return false;
  const hit = (stems: string[], text: string) => {
    const words = contentStems(text);
    // "presencial" × "semipresencial": a palavra dentro da outra também conta.
    return stems.some((w) => words.some((x) => sameWordStem(w, x) || (w.length >= 6 && x.includes(w))));
  };
  return parts.some((stems) => hit(stems, original) && !hit(stems, trimmed));
}

const WRAP_CHARS = "*_~`\"“”";
const OPENER: Record<string, string> = { "”": "“" };
const CLOSER: Record<string, string> = { "“": "”" };

/** No trecho, a marca abriu sem fechar (ou fechou sem abrir). */
function unmatchedWrap(span: string, open: string, close: string): boolean {
  const count = (ch: string) => span.split(ch).length - 1;
  return open === close ? count(open) % 2 === 1 : count(open) !== count(close);
}

/**
 * Tira só o trecho marcado de dentro da frase (a frase que trazia o link e
 * o passo 1 saía inteira por causa de uma oração sem fonte). Vale quando a
 * marcação é uma oração (4+ palavras) achada literalmente e sobra frase.
 */
function removeSpan(unitText: string, flagged: string): string | null {
  const f = norm(flagged);
  const words = contentWords(flagged).length;
  if (words < 2) return null;
  const { folded, map } = foldChars(unitText);
  const idx = folded.indexOf(f);
  if (idx < 0) return null;
  let start = map[idx];
  let end = map[idx + f.length - 1] + 1;
  // Oração curta (2–3 palavras de conteúdo) só sai inteira, entre limites de
  // oração: começo da frase (ou só o conector antes dela), vírgula, ponto e
  // vírgula, travessão ou " e "/" mas " dos dois lados. "Seu cadastro foi
  // aprovado e a entrega leva até 48 horas" perdia a frase toda.
  if (words < 4) {
    const before = unitText.slice(0, start);
    const after = unitText.slice(end);
    const leadConnector = LEAD_CONNECTOR.test(before);
    const boundaryBefore = !/\p{L}/u.test(before) || leadConnector || /[,;—–]\s*$/.test(before) || /\s(?:e|mas)\s+$/i.test(before);
    const boundaryAfter = /^\s*(?:[,;.!?—–]|$|(?:e|mas|por[ée]m)\s)/i.test(after);
    if (!boundaryBefore || !boundaryAfter) return null;
    if (leadConnector) start = before.search(/\S/);
  }
  // Negrito/itálico/aspas ficam fora da busca: o fechamento ("*1º de outubro*")
  // ficava para trás e a resposta saía com "*;" solto.
  while (end < unitText.length && WRAP_CHARS.includes(unitText[end]) && unmatchedWrap(unitText.slice(start, end), OPENER[unitText[end]] ?? unitText[end], unitText[end])) end += 1;
  while (start > 0 && WRAP_CHARS.includes(unitText[start - 1]) && unmatchedWrap(unitText.slice(start, end), unitText[start - 1], CLOSER[unitText[start - 1]] ?? unitText[start - 1])) start -= 1;
  // Artigo/preposição colado ao trecho ("você precisa do <cortado>, não da
  // declaração", "pela imagem, o <cortado>."): sem o trecho, não fica de pé.
  if (/(?:^|[\s,;:(—–])(?:o|a|os|as|um|uma|do|da|dos|das|de|no|na|nos|nas|em|ao|aos|[àa]s?|pelo|pela|pelos|pelas|para|pra|com|seu|sua|seus|suas)$/i.test(unitText.slice(0, start).trimEnd())) return null;
  let rest = `${unitText.slice(0, start)} ${unitText.slice(end)}`;
  rest = rest
    // "Ana, <trecho cortado>, mas o prazo…": sobrava "Ana,, mas o prazo…".
    // A oposição era ao trecho que saiu; sem ele, fica "Ana, o prazo…".
    .replace(/([,;:])\s*,\s*(?:mas|por[ée]m|entretanto|contudo|no entanto)\s+/gi, "$1 ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/([,;:])(?:\s*[,;:])+/g, "$1")
    .replace(/[,;:]\s*([.!?])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/(?:^|\s)(?:e|ou|mas)\s*([.!?])?\s*$/i, "$1")
    .trim();
  const cutAtStart = !/\p{L}/u.test(unitText.slice(0, start));
  const cutAtEnd = !/\p{L}/u.test(unitText.slice(end));
  // Marcação no começo da frase ("Se X, me diga…"): sobrava ", me diga…".
  if (cutAtStart) {
    rest = rest.replace(/^[,;:.\s]+/, "").replace(ORPHAN_CONNECTOR, "").replace(/^(?:e|mas|por[ée]m)\s+/i, "");
    // "…, e não consigo congelá-lo": o pronome apontava para o que saiu.
    if (/\p{L}-(?:l|n)?[oa]s?(?![\p{L}])|(?<![\p{L}])(?:n?isso|disso)(?![\p{L}])/iu.test(rest)) return null;
    rest = rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  // Marcação no meio: o que sobra dos dois lados também precisa de uma
  // oração principal ("Como X, <cortado>, para Y" não é frase).
  if (!cutAtStart && !cutAtEnd) {
    const whole = standaloneClause(rest.replace(/[,;:.!?\s]+$/, ""));
    if (!whole) return null;
    rest = whole;
  }
  // Marcação no fim da frase: o que sobra é o começo dela, que precisa ficar de pé.
  if (cutAtEnd) {
    const head = standaloneClause(rest.replace(/[,;:.!?\s]+$/, ""));
    if (!head) return null;
    rest = head;
  }
  // Depois da limpeza a frase não pode terminar pendurada nem trazer conjunção
  // órfã: é melhor tirar a frase inteira do que mandar frase quebrada.
  if (BROKEN_TAIL.test(rest.replace(/[\s,;:.!?]+$/, "")) || DUPLICATE_CONJUNCTION.test(rest)) return null;
  if (wordCount(rest.replace(URL_RE, "link")) < 4 && !URL_RE.test(rest)) return null;
  if (!/[.!?]$/.test(rest) && /[.!?]$/.test(unitText.trim())) rest = `${rest}.`;
  return rest;
}

/** Só o conector antes do trecho, no começo da frase ("Como <trecho>, …"): sai junto. */
const LEAD_CONNECTOR = /^\s*(?:como|j[áa] que|uma vez que|visto que|dado que|pois|porque|e|mas)\s+$/i;

/** O que sobrou ainda responde: tamanho mínimo e ao menos uma frase de conteúdo. */
function stillAnswers(units: Unit[]): boolean {
  const text = units.map((u) => u.text).join(" ");
  if (wordCount(text) < 12) return false;
  return units.some((u) => wordCount(u.text) >= 8 && !COURTESY.test(u.text.trim()) && !/\?\s*$/.test(u.text.trim()));
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? "";
}

const CONDITION_START = /^(?:se|caso|quando)\s/i;

/**
 * A abertura nova é a condição que estava no meio da primeira frase original,
 * com a consequência junto ("Como X, se pagar no boleto, compensa em até 48
 * horas." → "Se pagar no boleto, compensa em até 48 horas."): saiu só a
 * oração da frente, a frase fica de pé. Diferente de "Se aparecer…" que era
 * uma frase própria depois de outra cortada.
 */
function carvedCondition(first: string, firstOriginal: string): boolean {
  if (!CONDITION_START.test(first)) return false;
  const sentence = first.split(SENTENCE_BOUNDARY)[0].replace(/[\s.!?]+$/, "");
  if (!standaloneClause(sentence)) return false;
  const n = norm(sentence);
  return firstOriginal.split(SENTENCE_BOUNDARY).some((unit) => {
    const u = norm(unit);
    const at = u.indexOf(n);
    return at > 0 && /[,;—–]\s*$/.test(u.slice(0, at));
  });
}

/**
 * A versão cortada ficou mutilada: começa por condição/continuação que o
 * original não tinha, começa por passo de lista sem a abertura, ou perdeu um
 * link que não estava marcado. Aí não sai assim.
 */
export function isMutilated(original: string, trimmed: string, flagged: string[] = []): boolean {
  const first = firstLine(trimmed);
  const firstOriginal = firstLine(original);
  if (CONTINUATION_START.test(first) && !CONTINUATION_START.test(firstOriginal) && !carvedCondition(first, firstOriginal)) return true;
  if (LIST_ITEM.test(first) && !LIST_ITEM.test(firstOriginal)) return true;
  const flaggedUrls = new Set(flagged.flatMap((f) => f.match(URL_RE) ?? []));
  const kept = new Set(trimmed.match(URL_RE) ?? []);
  for (const url of original.match(URL_RE) ?? []) if (!flaggedUrls.has(url) && !kept.has(url)) return true;
  return false;
}

/** Conector que não pode ficar pendurado antes de pontuação ("mas;", "e."). */
const HANGING = "mas|por[ée]m|contudo|entretanto|todavia|pois|porque";
const NEGATION = new Set(["nao", "nunca", "jamais", "sem", "nem", "nenhum", "nenhuma", "nada", "ninguem"]);
const upperFirst = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

const HANGING_WRITTEN_LABEL = /(^|[.!?…]\s+)por escrito\s*[:;,.!…—-]*\s*$/i;

/**
 * Arruma o que sobra depois de um corte: pontuação e conector órfãos
 * (", mas", "mas;", vírgula logo depois de emoji, ";" pendurado no fim) e
 * frases repetidas (uma contida na outra). Só mexe na forma; não acrescenta
 * texto. Sem corte nada muda: quem chama só usa depois de cortar.
 */
export function tidyTrimmedReply(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => {
    if (LIST_ITEM.test(line)) return line.replace(/\s+$/, "");
    // Rótulo "Por escrito:" sem dado (o corte/reescrita tirou o valor): sai a linha
    // ou o rótulo pendurado no fim da frase. Com dado depois, fica.
    let t = line.replace(HANGING_WRITTEN_LABEL, "$1").trimEnd();
    // Assinatura do defeito: fim de frase, emoji e vírgula/conector ("! 😊, mas posso…").
    // Emoji no meio da frase ("café ☕, ou chá") não mexe.
    t = t.replace(/([.!?]\s*\p{Extended_Pictographic}\uFE0F?)\s*[,;:]\s*(?:(?:mas|por[ée]m|contudo)\s+)?(?=\p{L})/giu, (_m, head: string) => `${head} `);
    // Conector pendurado antes de pontuação: "nome, mas; esse…" / "é isso e."
    t = t.replace(new RegExp(`[,;]?\\s+(?:${HANGING})\\s*(?=[;:.!?]|$)`, "gi"), "");
    // Pontuação dobrada ou solta.
    t = t.replace(/\s+([.,;:!?])/g, "$1").replace(/([,;:])(?:\s*[,;:])+/g, "$1").replace(/[,;:]\s*([.!?])/g, "$1");
    t = t.replace(/^[\s,;:]+/, "").replace(/\s*[,;]\s*$/, ".").replace(/\s{2,}/g, " ").trim();
    // Maiúscula depois de fim de frase (e emoji) quando o conector saiu.
    t = t.replace(/([.!?](?:\s+|\s*\p{Extended_Pictographic}️?\s*))(\p{Ll})/gu, (_m, head: string, c: string) => `${head}${c.toUpperCase()}`);
    return t;
  });
  // Dois-pontos no fim só valem antes de uma lista; no fim da resposta viram ponto.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue;
    lines[i] = lines[i].replace(/\s*:\s*$/, ".");
    break;
  }
  // Frases repetidas: sai a igual (fica a primeira) ou a contida em outra, na
  // mesma ordem, contando números e negação ("3 vezes" ≠ "6 vezes"; "aceitamos"
  // ≠ "não aceitamos"). Frase diferente nunca some.
  const units: Array<{ line: number; text: string; tokens: string[] }> = [];
  lines.forEach((line, li) => {
    if (LIST_ITEM.test(line)) return;
    for (const part of line.split(SENTENCE_BOUNDARY)) {
      if (!part.trim()) continue;
      const tokens = norm(part).split(/[^\p{L}\p{N}$%]+/u).filter(Boolean);
      units.push({ line: li, text: part, tokens });
    }
  });
  const dropped = new Set<number>();
  const negations = (t: string[]) => t.filter((w) => NEGATION.has(w)).length;
  const covered = (a: string[], b: string[]) => {
    let k = 0;
    for (const w of b) if (k < a.length && w === a[k]) k += 1;
    return k === a.length && negations(a) === negations(b);
  };
  units.forEach((a, i) => {
    if (a.tokens.length < 3) return;
    units.forEach((b, j) => {
      if (i === j || dropped.has(i) || dropped.has(j)) return;
      if (!covered(a.tokens, b.tokens)) return;
      // Iguais: sai a segunda. Contida numa maior: sai a menor.
      if (a.tokens.length === b.tokens.length ? j < i : a.tokens.length < b.tokens.length) dropped.add(i);
    });
  });
  const kept = lines.map((line, li) => {
    if (LIST_ITEM.test(line)) return line;
    const mine = units.map((u, i) => ({ u, i })).filter(({ u }) => u.line === li);
    return mine.filter(({ i }) => !dropped.has(i)).map(({ u }) => u.text.trim()).join(" ");
  });
  const out: string[] = [];
  for (const l of kept) {
    if (!l.trim() && (out.length === 0 || !out[out.length - 1].trim())) continue;
    out.push(l);
  }
  return out.join("\n").trim();
}

/** Linha de dados que acompanha o áudio ("Por escrito: …"): não é corpo de resposta. */
// Também o rótulo sozinho ("Por escrito."): o arrumo troca o ":" do fim por ".".
const WRITTEN_LINE = /^\s*por escrito\s*(?::.*|[.!…]*)$/gim;
/** Conector que não fecha frase: "…, mas." (letra solta e "como?" não contam). "e"/"ou" só em minúscula: "modelo E" é nome. */
const DANGLING_END = /(?:^|[\s(])(?:mas|por[ée]m|pois|porque)$/i;
const DANGLING_END_LOWER = /(?:^|[\s(])(?:e|ou)$/;
/** Palavra seguida de reticências ("aprov…", "cadastro..."). */
const ELLIPSIS_AFTER_WORD = /[\p{L}\p{N}](?:…|\.{3})(?=\s|$)/gu;

/**
 * O que sobrou do corte é uma resposta que pode ir ao cliente: tem texto
 * além da linha "Por escrito:" e não é fragmento (reticências cortando
 * palavra, fim em conector, vírgula/ponto e vírgula/dois-pontos soltos).
 * Resposta curta e completa ("Fica R$ 121,45.") vale. Reticências só contam
 * como corte quando não estavam na resposta original ("original"): o corte
 * por frase não cria reticências, então as que já estavam são de quem
 * escreveu ("Deixa eu ver aqui…").
 */
export function isUsableReply(text: string, original?: string): boolean {
  const body = text.replace(WRITTEN_LINE, " ").trim();
  if (!body) return false;
  if (!/[\p{L}\p{N}]/u.test(body.replace(/\p{Extended_Pictographic}\uFE0F?/gu, " "))) return false;
  for (const m of body.matchAll(ELLIPSIS_AFTER_WORD)) {
    const idx = m.index ?? 0;
    const tail = body.slice(Math.max(0, idx - 19), idx + m[0].length);
    if (!original?.includes(tail)) return false;
  }
  // Só o fim conta para o resto: abertura "Para trocar:" antes de uma lista é normal.
  const last = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
  const l = last.replace(/\p{Extended_Pictographic}\uFE0F?/gu, "").trim();
  const bare = l.replace(/[.!?…;:,\s]+$/, "");
  if (DANGLING_END.test(bare) || DANGLING_END_LOWER.test(bare)) return false;
  if (/[,;:]$/.test(l)) return false;
  return true;
}

/**
 * Tira da resposta o que foi marcado: só o trecho, quando a marcação é uma
 * oração dentro de uma frase maior; a frase inteira quando ela é a própria
 * marcação; o passo de lista inteiro, com os outros renumerados. `null`
 * quando o corte não se aplica: marcação não localizada, lista que ficaria
 * com menos de dois passos, resposta mutilada ou o que sobra não responde
 * mais (aí vale a reescrita pelo modelo).
 */
export function trimUnsupportedSentences(reply: string, flagged: string[]): TrimResult | null {
  const texts = flagged.map((f) => f.trim()).filter(Boolean);
  if (texts.length === 0) return null;
  const units = splitReplyUnits(reply);
  const drop = new Set<number>();
  const replaced = new Map<number, string>();
  for (const f of texts) {
    let found = false;
    units.forEach((u, i) => {
      if (!unitMatches(norm(u.text), f)) return;
      found = true;
      const rest = u.listItem ? null : removeSpan(replaced.get(i) ?? u.text, f);
      if (rest !== null) replaced.set(i, rest);
      else drop.add(i);
    });
    if (!found) return null;
  }
  for (const i of replaced.keys()) if (drop.has(i)) replaced.delete(i);
  const droppedSteps = [...drop].filter((i) => units[i].listItem).length;
  if (droppedSteps > 0 && units.filter((u, i) => u.listItem && !drop.has(i)).length < 2) return null;
  if (drop.size + replaced.size === 0 || drop.size === units.length) return null;

  const kept: Unit[] = [];
  units.forEach((u, i) => {
    if (drop.has(i)) return;
    let text = replaced.get(i) ?? u.text;
    // Frase logo depois de uma cortada: o conector fica sem antecedente.
    if (i > 0 && drop.has(i - 1) && ORPHAN_CONNECTOR.test(text.trim())) {
      const rest = text.trim().replace(ORPHAN_CONNECTOR, "");
      text = rest.charAt(0).toUpperCase() + rest.slice(1);
    }
    kept.push({ ...u, text });
  });
  if (!stillAnswers(kept)) return null;

  // Remonta por linha; linhas em branco que separavam parágrafos ficam como uma só.
  const original = reply.split(/\r?\n/);
  const out: string[] = [];
  let lastLine = -1;
  for (const u of kept) {
    if (u.line === lastLine) {
      out[out.length - 1] = `${out[out.length - 1]} ${u.text.trim()}`;
      continue;
    }
    const gap = lastLine >= 0 && original.slice(lastLine + 1, u.line).some((l) => !l.trim());
    if (gap && out.length > 0) out.push("");
    out.push(u.text.trim());
    lastLine = u.line;
  }
  const joined = tidyTrimmedReply(out.join("\n")).trim();
  const result = droppedSteps > 0 ? renumberSteps(joined) : joined;
  // O que sobra precisa ser uma resposta; fragmento não sai (vale a reescrita ou a reserva).
  if (!isUsableReply(result, reply)) return null;
  if (isMutilated(reply, result, texts)) return null;
  const removed = [...drop].sort((a, b) => a - b).map((i) => units[i].text.trim());
  for (const [i, rest] of replaced) removed.push(`${units[i].text.trim()} → ${rest}`);
  return { reply: result, removed };
}

/**
 * A reescrita só tirou frases: toda frase dela já estava na resposta
 * original (fora das cortadas). Nada novo a conferir — a checagem por
 * modelo já passou por essas frases.
 */
export function onlyKeptSentences(rewritten: string, original: string, removed: string[]): boolean {
  // Sem o número do passo: tirar um passo renumera os seguintes.
  const clean = (t: string) => norm(t).replace(/^(?:\d+[.)]|[-•*])\s*/, "");
  const removedNorm = removed.map(clean).filter(Boolean);
  const keptNorm = splitReplyUnits(original)
    .map((u) => clean(u.text))
    .filter((t) => t && !removedNorm.some((r) => t === r || t.includes(r) || r.includes(t)));
  if (keptNorm.length === 0) return false;
  const newUnits = splitReplyUnits(rewritten).map((u) => clean(u.text)).filter(Boolean);
  if (newUnits.length === 0) return false;
  const sameSentence = (a: string, b: string) => {
    if (a === b || b.includes(a)) return true;
    const wa = new Set(contentWords(a));
    const wb = new Set(contentWords(b));
    if (wa.size === 0 || wb.size === 0) return false;
    let inter = 0;
    for (const w of wa) if (wb.has(w)) inter += 1;
    return inter / (wa.size + wb.size - inter) >= 0.85;
  };
  return newUnits.every((n) => keptNorm.some((k) => sameSentence(n, k)));
}

/** Número do passo: "1.", "1)", "Passo 1:" ou o emoji "1️⃣". */
const STEP_NUMBER = /^(\s*(?:(?:passo|etapa)\s+)?)(\d{1,2})(\uFE0F?\u20E3|\s*[.):-])/i;

const PRESCRIBED_REPLY = /(?:\breply\b|\bresposta\b)[^"\n“”]{0,60}:\s*[“"]([^"”]{8,300})[”"]/gi;

/** Frases que a configuração manda o agente dizer, entre aspas, depois de "resposta" ou "reply". */
export function prescribedCustomerReplies(texts: readonly string[]): string[] {
  const out: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(PRESCRIBED_REPLY)) {
      const sentence = m[1].trim();
      if (sentence) out.push(sentence);
    }
  }
  return [...new Set(out)];
}

/**
 * A frase literal da configuração que a resposta apagada estava tentando dizer.
 * Só devolve quando uma frase casa com o que foi apagado e ainda não foi a
 * mensagem anterior. Duas candidatas: não escolhe.
 */
export function prescribedReplyMatching(
  texts: readonly string[],
  wipedReply: string,
  lastAgentMessage?: string | null,
): string | null {
  const wiped = new Set(contentWords(wipedReply));
  if (wiped.size === 0) return null;
  const last = lastAgentMessage ? new Set(contentWords(lastAgentMessage)) : null;
  const hits = prescribedCustomerReplies(texts).filter((sentence) => {
    const tokens = contentWords(sentence);
    if (tokens.length < 3) return false;
    const covered = (bag: Set<string>) => tokens.filter((w) => bag.has(w)).length / tokens.length;
    if (covered(wiped) < 0.75) return false;
    if (last && covered(last) >= 0.85) return false;
    return true;
  });
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Renumera cada lista numerada depois de um passo retirado ("1, 3, 4" vira
 * "1, 2, 3"), mantendo o estilo do número. Linha de texto entre passos
 * começa outra lista; linha em branco não.
 */
export function renumberSteps(text: string): string {
  let n = 0;
  return text
    .split("\n")
    .map((line) => {
      const m = line.match(STEP_NUMBER);
      if (!m) {
        if (line.trim()) n = 0;
        return line;
      }
      n += 1;
      const keycap = m[3].includes("\u20E3");
      const mark = keycap ? (n <= 9 ? `${n}\uFE0F\u20E3` : `${n}.`) : `${n}${m[3]}`;
      return `${m[1]}${mark}${line.slice(m[0].length)}`;
    })
    .join("\n");
}

