/**
 * "Sem material": resposta com fato (número, data, prazo, passo, caminho,
 * link) quando nada nos materiais cobre a mensagem. O modelo completava com
 * o que parecia óbvio. Vale igual para o WhatsApp e a Conversa de teste.
 * Nenhum domínio de cliente.
 */

import type { V2AgentConfig, V2CRMContext, V2LLMOutput } from "@/lib/ai-v2/types";
import { calendarPromptSection, calendarSourceText } from "./calendar";
import { businessHoursText } from "./rules";
import { FACT_IN_SENTENCE, canonSource, lookupResultTexts, unsupportedFacts, unsupportedFigures, unsupportedLongDates } from "./ground-reply";
import { standaloneClause } from "./reply-trim";
import { WEAK_MATCH_SIMILARITY } from "./similarity-presets";
import { getV2ThemeById } from "./themes";

/** A resposta afirma algo verificável: número/data/prazo, passos, caminho de tela, link. */
export function statesFacts(reply: string): boolean {
  return (
    FACT_IN_SENTENCE.test(reply) ||
    /^\s*\d+[.)]\s+\S/m.test(reply) ||
    /\S\s*[>→»]\s*\S/.test(reply) ||
    /https?:\/\//i.test(reply)
  );
}

/** Passo a passo, caminho de tela ou link: o que só um material sustenta. */
export function statesProcedure(reply: string): boolean {
  return /^\s*\d+[.)]\s+\S/m.test(reply) || /\S\s*[>→»]\s*\S/.test(reply) || /https?:\/\//i.test(reply);
}

/**
 * Fontes fixas do agente, fora dos materiais: informações fixas, regras
 * gerais, instruções do assunto, calendário e o que as consultas do modelo
 * (produtos, CRM) devolveram.
 */
export function fixedSources(
  config: V2AgentConfig,
  themeId: string | null | undefined,
  toolCalls: Array<{ toolName: string; result: unknown }> | undefined,
  now: Date = new Date(),
): string[] {
  return [
    ...(config.variables ?? []).map((v) => `${v.key}: ${v.value}`),
    ...(config.globalRules ?? []),
    (themeId ? getV2ThemeById(config, themeId)?.instructions : undefined) ?? "",
    calendarPromptSection(config.calendar?.events, now, config.businessHours?.timezone || "America/Sao_Paulo"),
    calendarSourceText(config.calendar?.events),
    businessHoursText(config),
    ...lookupResultTexts(toolCalls),
  ].filter((s) => s.trim());
}

/**
 * A resposta traz data, valor ou prazo e todos vêm das fontes fixas (ex.: a
 * data do calendário). Passo a passo, caminho e link não entram: esses só o
 * material sustenta.
 */
export function factsBackedBy(reply: string, sources: string[]): boolean {
  if (sources.length === 0 || !FACT_IN_SENTENCE.test(reply) || statesProcedure(reply)) return false;
  sources = sources.map(canonSource);
  return unsupportedFigures(reply, sources).length === 0 && unsupportedFacts(reply, sources).length === 0 && unsupportedLongDates(reply, sources).length === 0;
}

/** A resposta usa um dado do cadastro do cliente (então não é invenção de produto). */
export function mentionsClientData(reply: string, context: V2CRMContext): boolean {
  const text = reply.toLowerCase();
  const values = [context.contact, context.selectedDeal, context.citableContact, context.citableDeal]
    .flatMap((o) => Object.values(o ?? {}))
    .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    .map((v) => String(v).trim().toLowerCase())
    .filter((v) => v.length >= 4);
  return values.some((v) => text.includes(v));
}

/** O modelo diz que não tem a informação ("não tenho", "não encontrei", "não consigo confirmar"). */
export function lacksInformation(reply: string): boolean {
  return /\bn[aã]o (?:tenho|encontrei|achei|sei|consigo (?:confirmar|informar|ver|verificar))\b|\bn[aã]o h[aá] (?:essa )?informa|\bsem (?:essa )?informa[cç]/i.test(reply);
}

/**
 * Resposta que orienta o cliente além de avisar a transferência: vale
 * mandar antes do aviso. Antes só o aviso chegava e a orientação se perdia.
 */
export function answersBeforeHandoff(reply: string): boolean {
  const text = reply.trim();
  if (text.split(/\s+/).length < 12) return false;
  // Tirando o aviso de transferência e o "não tenho essa informação", sobra
  // orientação? ("A taxa é cobrada só na primeira entrega; o valor exato
  // eu não tenho" — a regra vale mandar.)
  const rest = text.split(/(?<=[.!?])\s+|\n+/).filter((s) => !announcesTransfer(s) && !lacksInformation(s)).join(" ");
  return rest.split(/\s+/).filter(Boolean).length >= 10;
}

// Mesmas formas que `announcesTransfer` reconhece como aviso: "acionar o
// time", "chamar o setor", "passar para a equipe". Faltando aqui, "se o
// erro continuar, será necessário acionar o time" não era vista como
// condição e a resposta transferia na hora, com a instrução junto.
const TRANSFER_WORD = new RegExp(
  [
    String.raw`\b(?:encaminh\w*|transfer(?:ir|irei|imos|e|o|indo)\b|transfir\w*|repass(?:ar|o|ei|amos|aremos)\s+(?:(?:voc[eê]|te|lhe|o caso|a conversa|o atendimento)\s+)?(?:para|pra|[àa]|ao)\s+(?:a\s+|o\s+)?(?:time|equipe|setor|secretaria|financeiro|comercial|atendimento|atendente|algu[eé]m|coordena\w*|suporte|pessoal|departamento|[áa]rea|respons[áa]vel|especialista|colega)\b)`,
    String.raw`\b(?:chamar|acionar|envolver|direcionar)\s+(?:(?:voc[eê]|te|lhe)\s+)?(?:para\s+|pra\s+)?(?:algu[eé]m|uma pessoa|um(?:a)? (?:colega|atendente|especialista|respons[áa]vel|consultor(?:a)?)|o time|a equipe|o setor|o pessoal|o departamento|a [áa]rea|o suporte|o atendimento)`,
    String.raw`\bpassar\s+(?:voc[eê]\s+|o caso\s+|o atendimento\s+)?(?:para|pra)\s+(?:o time|a equipe|o setor|o atendimento|algu[eé]m|uma pessoa|um atendente)`,
  ].join("|"),
  "i",
);
/** "se"/"caso" como condição: no começo da frase ou depois de vírgula, "e", "mas"… ("o seu caso" e "se aplica" não contam). */
const CONDITION = /(?:^|[,;:(]\s*|\b(?:e|mas|ou|porém|porem|então|entao)\s+)(?:se|caso)(?![\p{L}])/iu;

/**
 * A resposta põe uma condição para transferir ("se o valor continuar
 * diferente, encaminho à equipe"; "caso não apareça, te transfiro"):
 * toda frase que fala em transferir é condicional. Transferir na hora
 * deixava o cliente na fila sem ter conferido o que o agente pediu.
 */
export function conditionalHandoff(reply: string): boolean {
  const sentences = reply.split(/(?<=[.!?])\s+|\n+/).filter((s) => TRANSFER_WORD.test(s));
  return sentences.length > 0 && sentences.every((s) => CONDITION.test(s.trim()));
}

/** A resposta já avisa a transferência (não vale mandar antes do aviso). */
export function announcesTransfer(reply: string): boolean {
  return /\b(?:transfer|encaminh|atendente|equipe)\w*/i.test(reply) ||
    // "vou repassar para a secretaria" (pessoa ou setor como objeto; "repasse"
    // de valores e "repassar as informações" não contam).
    /\brepass(?:ar|o|ei|amos|aremos)\s+(?:(?:voc[eê]|te|lhe|o caso|a conversa|o atendimento)\s+)?(?:para|pra|[àa]|ao)\s+(?:a\s+|o\s+)?(?:time|equipe|setor|secretaria|financeiro|comercial|atendimento|atendente|algu[eé]m|coordena\p{L}*|suporte|pessoal|departamento|[áa]rea|respons[áa]vel|especialista|colega)(?![\p{L}])/iu.test(reply) ||
    // "vou chamar o time de X", "já acionei o setor", "chamar alguém" (e não "chamar a atenção").
    /\b(?:chamar|chamei|chamo|acionar|acionei|aciono|envolver|envolvi|direcionar|direcionei)\s+(?:(?:voc[eê]|te|lhe)\s+)?(?:para\s+|pra\s+)?(?:algu[eé]m|uma pessoa|um(?:a)? (?:colega|atendente|especialista|respons[áa]vel)|o time|a equipe|o setor|o pessoal|o departamento|a [áa]rea|o suporte|o respons[áa]vel|o especialista|(?:um|uma|o|a) consultor(?:a)?|o atendimento|o financeiro)(?![\p{L}])/iu.test(reply) ||
    // "vou te passar para o time…" (e não "vou te passar o link").
    /\b(?:vou|irei|vamos|posso)\s+(?:te\s+|lhe\s+)?passar\s+(?:voc[eê]\s+)?(?:para|pra)\b/i.test(reply);
}

/**
 * Explicação curta do modelo que sai antes da mensagem configurada de
 * transferência: a resposta sem as frases que avisam a transferência (essas
 * viram a mensagem configurada). Vazio quando não sobra explicação. Um
 * caminho só: a mesma situação gera a mesma estrutura de mensagem.
 */
export function handoffExplanation(reply: string): string {
  // A resposta já fecha com a passagem ("Entendo sua frustração. Anotei seu
  // pedido de cancelamento e alguém da equipe te responde por aqui"): vai
  // inteira, como está — é a frase literal da regra. Antes sobrava só o aviso
  // padrão, sem acolhimento nem o pedido (POS8-06, POS4-02, 27/11).
  if (promisesReturn(reply) && !conditionalHandoff(reply)) return reply.trim();
  const lines = reply
    .split(/\r?\n/)
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/)
        .map((s) => withoutTransferClause(withoutTransferDoneClause(s)))
        .filter((s) => s.trim() && (!isEmpathyOnly(s) || acknowledgesFeeling(s)))
        .join(" ")
        .trim(),
    )
    .filter(Boolean);
  const text = lines.join("\n").trim();
  return text.split(/\s+/).filter(Boolean).length >= 4 || (text && acknowledgesFeeling(text)) ? text : "";
}

/**
 * Acolhimento do que a pessoa sente ("Entendo sua frustração", "sinto pela
 * demora"): não é cortesia vazia, é o que a regra pede antes da passagem.
 * "Entendo a dúvida", "claro", "ok" continuam saindo.
 */
export function acknowledgesFeeling(sentence: string): boolean {
  return /(?<![\p{L}])(?:frustra\p{L}*|chatea\p{L}*|irrita\p{L}*|indigna\p{L}*|chatead\p{L}*|preocupa\p{L}*|susto|transtorno|demora|espera|incômodo|incomodo|sinto\s+(?:muito|por\s+isso|pela|pelo)|lamento)(?![\p{L}])/iu.test(sentence);
}

/**
 * Anúncio no passado ou no presente: "já chamei o time", "já avisei",
 * "passei pra consultora", "tô vendo isso aqui", "estou chamando alguém".
 * A mensagem configurada de transferência sai logo em seguida e diz o mesmo
 * — antes a frase saía duas vezes, às vezes idêntica.
 */
const TRANSFER_DONE_CLAUSE = /,?\s*(?:e\s+)?(?:por isso|ent[ãa]o|assim)?\s*,?\s*(?:eu\s+)?(?:j[áa]\s+)?(?:(?:chamei|passei|encaminhei|transferi|pedi|direcionei|repassei)\b(?=[^.!?]*\b(?:time|equipe|setor|pessoal|consultor|consultora|algu[eé]m|atendente|respons[áa]vel|especialista|colega|coordena|suporte|financeiro|secretaria))|(?:avisei|acionei|sinalizei|notifiquei)\b|(?:t[ôo]|to|estou|j[áa] estou)\s+(?:chamando|passando|encaminhando|transferindo|acionando|avisando)\b)[^.!?]*[.!?]?\s*$/i;
/** Frase só de "estou vendo isso" ("Tô vendo isso aqui pra você."): sem conteúdo, anuncia que alguém vai ver. */
const LOOKING_INTO_IT = /^\s*(?:[\p{L}]+,\s*)?(?:j[áa]\s+)?(?:t[ôo]|to|estou|vou)\s+(?:vendo|verificando|checando|olhando|ver|verificar|checar|olhar)\s+(?:isso|isto|aqui|esse ponto|essa quest[ãa]o)(?:\s+(?:aqui|pra voc[eê]|para voc[eê]|agora|j[áa]|com (?:o|a) (?:time|equipe)))*\s*[.!]?\s*$/iu;

/** Tira a oração que diz que a transferência já foi feita ou está sendo feita (frase que é só isso sai inteira). */
export function withoutTransferDoneClause(sentence: string): string {
  const s = sentence.trim();
  if (LOOKING_INTO_IT.test(s)) return "";
  if (!TRANSFER_DONE_CLAUSE.test(s)) return s;
  const cut = standaloneClause(s.replace(TRANSFER_DONE_CLAUSE, "").trim().replace(/[,;:\s]+$/, ""));
  if (!cut || cut.split(/\s+/).length < 3) return "";
  return /[.!?]$/.test(cut) ? cut : `${cut}.`;
}

/** Oração que anuncia a transferência, ligada por vírgula/conector ("…, então vou chamar a equipe"). */
const TRANSFER_CLAUSE = /,?\s*(?:e\s+)?(?:por isso|ent[ãa]o|assim|portanto|logo|dessa forma|por esse motivo)?\s*,?\s*(?:eu\s+)?(?:vou|irei|vamos|preciso|precisamos|posso)\s+(?:te\s+|lhe\s+)?(?:encaminhar|transferir|passar|chamar|direcionar|acionar|pedir)[^.!?]*[.!?]?\s*$/i;

/**
 * Tira da frase só a oração de aviso ("…, então vou chamar alguém da
 * equipe"): a parte que diz O QUE falta ("seu e-mail não está cadastrado
 * aqui, e ele é necessário para seguir") é a explicação e fica. Frase que é
 * só o aviso sai inteira.
 */
export function withoutTransferClause(sentence: string): string {
  const s = sentence.trim();
  if (!announcesTransfer(s)) return s;
  // "Me manda um print do comprovante que eu passo pra equipe conferir": o
  // pedido fica, sai só "que eu passo pra equipe…" (a frase inteira saía e o
  // pedido do comprovante sumia — POS6-02).
  const relay = s.replace(/[,;]?\s+(?:que|e)\s+(?:eu\s+)?(?:j[áa]\s+)?(?:passo|repasso|encaminho|mando|levo|envio)\s+(?:pra|para|[àa])\s+(?:a\s+|o\s+)?(?:equipe|time|setor|atendimento|algu[eé]m|consultor\p{L}*)\b[^.!?]*([.!?]?)\s*$/iu, "$1").trim();
  if (relay !== s && relay.split(/\s+/).length >= 3 && !announcesTransfer(relay)) return /[.!?]$/.test(relay) ? relay : `${relay}.`;
  // "…online; vou te passar…" deixava "online;." e "Como X, vou chamar…" deixava "Como X.".
  const cut = standaloneClause(s.replace(TRANSFER_CLAUSE, "").trim().replace(/[,;:\s]+$/, ""));
  if (!cut || announcesTransfer(cut) || cut.split(/\s+/).length < 3) return "";
  return /[.!?]$/.test(cut) ? cut : `${cut}.`;
}

/** Frase só de empatia/cortesia, sem conteúdo ("Ana, entendo a dúvida."). */
export function isEmpathyOnly(sentence: string): boolean {
  const s = sentence.trim().replace(/^[\p{L}\s]{1,30}?[,!]\s*/u, "");
  if (s.split(/\s+/).length > 7) return false;
  return /^(?:entendo|entendi|compreendo|imagino|sinto muito|poxa|que pena|tudo bem|claro|certo|perfeito|ok|obrigad[oa]|sem problemas?)\b/i.test(s);
}

/** Frase padrão quando a conferência tira o ponto pedido e o agente responde sem transferir. */
/** Sem promessa de ação ("já deixei anotado"): o agente não anotou nada. */
export const GROUNDING_FALLBACK_DEFAULT = "Esse ponto eu prefiro confirmar antes de te passar, tá?";

/**
 * Frase de "sem fonte": o campo da tela ("Se não achar a informação nos
 * materiais", `fallback.noSource.message`) vale para as duas conferências —
 * material vazio e afirmação sem fonte. Agente antigo que só tem o campo
 * escondido (`groundingFallbackMessage` com `groundingFallback="answer"`)
 * continua com ele. Vazio = nenhuma frase configurada.
 */
export function noSourceReplyMessage(config: Pick<V2AgentConfig, "fallback" | "groundingFallback" | "groundingFallbackMessage">): string {
  const screen = config.fallback?.noSource?.message?.trim();
  if (screen) return screen;
  return config.groundingFallback === "answer" ? config.groundingFallbackMessage?.trim() ?? "" : "";
}

/**
 * A conferência de afirmações responde (sem transferir) quando há frase de
 * "sem fonte" na tela; sem ela, vale o modo antigo (padrão: transferir).
 */
export function groundingAnswersWithoutHandoff(config: Pick<V2AgentConfig, "fallback" | "groundingFallback">): boolean {
  return !!config.fallback?.noSource?.message?.trim() || config.groundingFallback === "answer";
}

/**
 * A resposta traz conteúdo além da pergunta do fim (informação, valor,
 * explicação): "O curso custa R$ 199 com a bolsa. Vamos garantir?" não é
 * troca sem avanço só por terminar em "?". Reconhecimento curto
 * ("Entendo.", "A rotina pesa mesmo.") não conta como conteúdo.
 */
export function hasContentBeyondQuestion(reply: string): boolean {
  const statements = reply
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((s) => s.trim())
    .filter((s) => s && !s.endsWith("?") && !isEmpathyOnly(s));
  if (statements.length === 0) return false;
  const text = statements.join(" ");
  // Fato (valor, data, prazo, percentual, passo, link) é avanço. Sem fato,
  // só explicação de verdade: duas frases e 20+ palavras — uma abertura
  // longa ("Entendo, muita gente passa por isso…") não zera o contador.
  if (statesFacts(text)) return true;
  return statements.length >= 2 && text.split(/\s+/).filter(Boolean).length >= 20;
}

/** Tira a(s) pergunta(s) do fim: o que sobra é a parte que informa ("" se só havia pergunta). */
export function withoutTrailingQuestion(reply: string): string {
  const sentences = reply
    .trim()
    .split(/\n+/)
    .flatMap((line, i, all) => line.split(/(?<=[.!?])\s+/).map((s, j, parts) => (j === parts.length - 1 && i < all.length - 1 ? `${s}\n` : `${s} `)));
  while (sentences.length > 0 && sentences[sentences.length - 1].trim().endsWith("?")) sentences.pop();
  return sentences.join("").trim();
}

/** Resposta que já fecha o turno: termina em pergunta ou diz que a equipe/o agente retorna. */
export function explanationClosesTurn(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/\?\s*(?:[\p{Extended_Pictographic}\uFE0F\u200D]\s*)*$/u.test(t)) return true;
  return promisesReturn(t);
}

/**
 * A resposta já diz que a equipe ou o agente retorna ("anotei e te respondo
 * por aqui", "a equipe te responde", "já já te chamam"). Só isso dispensa o
 * aviso de transferência logo depois; terminar em pergunta, não.
 */
export function promisesReturn(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return /(?<![\p{L}])(?:j[áa]\s+te\s+retorno|te\s+retorno|te\s+dou\s+(?:um\s+)?retorno|retorno\s+(?:por\s+aqui|j[áa]|em\s+breve)|volto\s+(?:a\s+falar|aqui|j[áa])|te\s+(?:chamo|aviso|respondo|confirmo)(?:\s+(?:por\s+aqui|aqui|j[áa]|em\s+breve))?|(?:eu\s+)?vejo\s+(?:isso|isto|o\s+\p{L}+|a\s+\p{L}+)?\s*com\s+voc[eê]|vejo\s+isso\s+(?:aqui|pra\s+voc[eê])|(?:a\s+)?equipe\s+(?:j[áa]\s+)?(?:te\s+)?(?:responde|retorna|chama|manda|fala\s+com\s+voc[eê])|algu[eé]m\s+(?:da\s+equipe\s+)?(?:j[áa]\s+)?(?:te\s+)?(?:chama|responde|retorna)|j[áa]\s+j[áa]\s+te\s+(?:chamam|chamo|respondem|respondo|retornam|retorno))(?![\p{L}])/iu.test(t);
}

export type V2PrefetchFact = { searched?: boolean; found?: number; bestSimilarity?: number | null };

/** Nada relevante nos materiais para esta mensagem (buscou e não achou). */
export function nothingRelevantFound(prefetch: V2PrefetchFact | undefined): boolean {
  if (!prefetch?.searched) return false;
  return (prefetch.found ?? 0) === 0 || (prefetch.bestSimilarity ?? 0) < WEAK_MATCH_SIMILARITY;
}

/**
 * Aplica a saída "sem material" quando:
 *  - o modelo consultou e tudo voltou vazio, e não há dado do cliente; ou
 *  - nada relevante nos materiais (pré-busca e consultas do modelo) e a
 *    resposta afirma fatos que não vêm do cadastro do cliente.
 * Muda `output` no lugar. `handoff` diz se transferiu (sem mensagem
 * configurada) ou só respondeu com a mensagem "sem material".
 */
export function applyNoSourceGuard(args: {
  config: V2AgentConfig;
  output: V2LLMOutput;
  context: V2CRMContext;
  toolCalls: Array<{ toolName: string; args?: unknown; result: unknown }> | undefined;
  queriedEmpty: boolean;
  prefetch: V2PrefetchFact | undefined;
  /** Assunto do turno: as instruções dele contam como fonte fixa. */
  themeId?: string | null;
  /**
   * Mensagens da conversa (cliente e agente: proposta enviada, cartão do
   * produto, valor que a pessoa escreveu). O que está nelas não é invenção —
   * a conferência do turno já as aceita; aqui a resposta inteira virava o
   * aviso padrão (POS6-05: "a taxa é R$ 99", com a proposta na conversa).
   */
  conversationTexts?: string[];
}): { applied: boolean; handoff: boolean; explanationDropped?: boolean; trimmed?: boolean } {
  const { config, output, context } = args;
  const backing = [...fixedSources(config, args.themeId, args.toolCalls), ...(args.conversationTexts ?? []).filter((t) => t?.trim())];
  if (output.concluded) return { applied: false, handoff: false };
  const hasClientData = !!context.contact || !!context.selectedDeal;
  const modelQueried = (args.toolCalls ?? []).some((c) => !(c.args as { prefetch?: boolean } | undefined)?.prefetch);
  const modelFound = modelQueried && !args.queriedEmpty;
  const legacy = args.queriedEmpty && !hasClientData;
  const invented =
    (args.queriedEmpty || (nothingRelevantFound(args.prefetch) && !modelFound)) &&
    statesFacts(output.reply) &&
    !mentionsClientData(output.reply, context) &&
    // Data do calendário, valor das informações fixas, preço do catálogo:
    // não é invenção só porque os materiais não falam disso.
    !factsBackedBy(output.reply, backing);
  // O modelo já transfere: o que importa é a explicação que sai antes do
  // aviso. Fato sem material nela ("o prazo é de 5 dias; vou te passar…")
  // não vai — fica só o aviso configurado.
  if (output.handoff) {
    if (!invented) return { applied: false, handoff: false };
    // Sai só a frase que afirma fato sem apoio; acolhimento, pedido ao
    // cliente e a frase de passagem ficam. Sem nada que sobre, o aviso.
    const keptBeforeHandoff = output.reply
      .split(/\n+/)
      .map((line) => line.split(/(?<=[.!?])\s+/).filter((sent) => sent.trim() && !(statesFacts(sent) && !mentionsClientData(sent, context) && !factsBackedBy(sent, backing))).join(" ").trim())
      .filter(Boolean)
      .join("\n")
      .trim();
    output.reply = keptBeforeHandoff || config.handoff.message;
    output.reason = [output.reason, keptBeforeHandoff
      ? "explicação antes da transferência afirmava fatos sem material — essa frase saiu"
      : "explicação antes da transferência afirmava fatos sem material — só o aviso sai"].filter(Boolean).join(" · ");
    return { applied: true, handoff: true, explanationDropped: !keptBeforeHandoff, trimmed: !!keptBeforeHandoff };
  }
  if (!legacy && !invented) return { applied: false, handoff: false };
  const noSourceMessage = noSourceReplyMessage(config);
  // A frase de "sem fonte" promete a equipe ("vou verificar com a equipe e
  // te retorno"): com destino, transfere de verdade (a mesma regra da
  // conferência); sem destino, não se promete o que ninguém vai fazer.
  const promised = !!noSourceMessage && promisesTeam(noSourceMessage);
  if (promised && hasHandoffDestination(config)) {
    const fixed = backing;
    const kept = output.reply
      .split(/\n+/)
      .map((line) => line.split(/(?<=[.!?])\s+/).filter((sent) => sent.trim() && !(statesFacts(sent) && !mentionsClientData(sent, context) && !factsBackedBy(sent, fixed))).join(" ").trim())
      .filter(Boolean)
      .join("\n")
      .trim();
    output.handoff = true;
    output.actions = [...(output.actions ?? []).filter((a) => a.type !== "handoff"), { type: "handoff" }];
    output.reply = !legacy && kept && kept.split(/\s+/).length >= 3 && !promisesTeam(kept) ? kept : config.handoff.message;
    output.reason = "Nada nos materiais cobre a mensagem (consulta sem resultados) e a frase de 'sem material' promete a equipe — transferido de verdade";
    return { applied: true, handoff: true };
  }
  if (noSourceMessage) {
    // Sai só a frase que afirma fato sem apoio; o resto da resposta
    // (acolhimento, o que a regra manda dizer) fica, seguido da frase de
    // "sem fonte". Antes a resposta inteira virava só essa frase.
    const fixed = backing;
    const kept = output.reply
      .split(/\n+/)
      .map((line) => line.split(/(?<=[.!?])\s+/).filter((sent) => sent.trim() && !(statesFacts(sent) && !mentionsClientData(sent, context) && !factsBackedBy(sent, fixed))).join(" ").trim())
      .filter(Boolean)
      .join("\n")
      .trim();
    output.handoff = false;
    // Consultou e não achou nada, sem dado do cliente: a resposta toda é
    // palpite; vai só a frase. Nos demais, fica o que não afirma fato.
    const message = promised ? safeNoSourceMessage(config) : noSourceMessage;
    output.reply = !legacy && kept && kept.split(/\s+/).length >= 3 ? `${kept} ${message}` : message;
    output.reason = "Nada nos materiais cobre a mensagem (consulta sem resultados) — saída 'sem material de consulta' configurada";
    return { applied: true, handoff: false };
  }
  output.handoff = true;
  output.reply = config.handoff.message;
  output.reason = "Nada nos materiais cobre a mensagem (consulta sem resultados)";
  return { applied: true, handoff: true };
}

/**
 * O texto promete que a equipe vai agir ("vou chamar a equipe", "vou verificar
 * com a equipe e te retorno", "já acionei a equipe", "nossa equipe vai entrar
 * em contato", "já te transfiro"). Usa o mesmo reconhecimento de
 * `announcesTransfer`, sem a oferta ("posso te encaminhar para a equipe?") e
 * sem a condição ("se quiser falar com a equipe, é só pedir"): menção sem
 * promessa não transfere.
 */
export function promisesTeam(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return t.split(/(?<=[.!?])\s+|\n+/).some((s) => {
    const sentence = s.trim();
    if (!sentence || !announcesTransfer(sentence)) return false;
    // Oferta: pergunta ou "posso …" não é promessa.
    if (/\?\s*$/.test(sentence) || /\bposso\b/i.test(sentence)) return false;
    // Condição: "se quiser…", "caso precise…", "quando precisar…".
    if (CONDITION.test(sentence) || /\b(?:quando|sempre que)\s+(?:voc[eê]\s+)?(?:quiser|precisar|preferir|desejar)\b/i.test(sentence)) return false;
    return true;
  });
}

/** Frase de "sem fonte" que não promete a equipe: a configurada, se não promete; senão a padrão. */
export function safeNoSourceMessage(config: Pick<V2AgentConfig, "fallback" | "groundingFallback" | "groundingFallbackMessage">): string {
  const m = noSourceReplyMessage(config);
  return m && !promisesTeam(m) ? m : GROUNDING_FALLBACK_DEFAULT;
}

/** Há para onde transferir: o destino padrão do agente existe (e tem id, quando o tipo exige). */
export function hasHandoffDestination(config: Pick<V2AgentConfig, "handoff">): boolean {
  const d = config.handoff?.defaultDestination;
  if (!d || typeof d !== "object" || !d.type) return false;
  if (d.type === "department") return true;
  return typeof d.id === "string" && d.id.trim().length > 0;
}

/**
 * Na resposta reescrita pela conferência: a oração em que o próprio agente se
 * compromete a passar a conversa para uma pessoa ou setor. Regra de duas
 * partes, por oração (quebra em . ; : — ! ? e nas conjunções "e"/"mas" quando
 * vem novo verbo):
 *  (A) compromisso do agente: 1ª pessoa no futuro ("vou/vamos/irei + verbo"),
 *      presente progressivo ("estou + gerúndio"), passado ("acionei", "passei"…)
 *      ou "já está com";
 *  (B) o alvo desse verbo, a até 5 palavras, é pessoa ou setor (equipe,
 *      atendente, consultor, financeiro…), sem "sobre/como/quando…" no meio.
 * Promessa = A e B na mesma oração. "Não" anula só a própria oração. Frase
 * descritiva ("A equipe corrige em 5 dias", "Encaminhe o comprovante") não é
 * promessa: o fato fica no texto.
 */
const HANDOFF_TARGET = String.raw`(?:equipe|time|setor|atendentes?|atendimento|consultor(?:a|es|as)?|especialistas?|secretaria|financeiro|comercial|coordena[çc][ãa]o|tutor(?:a|es|as)?|respons[áa]ve(?:l|is)|algu[eé]m|suporte|[áa]rea|departamento|colegas?)`;
const HANDOFF_VERBS = String.raw`(?:chamar|acionar|encaminhar|transferir|repassar|passar|levar|pedir|solicitar|conectar|consultar|ver|verificar|confirmar|checar|falar|deixar|avisar|envolver|direcionar|sinalizar|notificar|colocar|enviar|mandar|abrir)`;
const HANDOFF_PAST = String.raw`(?:chamei|acionei|passei|encaminhei|deixei|pedi|transferi|repassei|avisei|sinalizei|notifiquei|solicitei|levei|conectei|consultei|verifiquei|confirmei|chequei|coloquei|direcionei|enviei|mandei|abri)`;
const HANDOFF_GERUND = String.raw`(?:chamando|acionando|encaminhando|transferindo|repassando|passando|levando|pedindo|solicitando|conectando|consultando|vendo|verificando|confirmando|checando|falando|deixando|avisando|envolvendo|direcionando|sinalizando|notificando|colocando|enviando|mandando|abrindo)`;
const HANDOFF_PRESENT = String.raw`(?:chamo|aciono|encaminho|transfiro|passo|repasso|levo|envio|mando|aviso|conecto|direciono|notifico|sinalizo|solicito|pe[çc]o|consulto|verifico|confirmo|checo|coloco|deixo|envolvo|abro)`;
const HANDOFF_BLOCK = /^(?:sobre|como|quando|enquanto|porque|se|depois|ap[óo]s|onde|qual|quais|quanto)$/iu;
const HANDOFF_TARGET_RE = new RegExp(String.raw`^${HANDOFF_TARGET}$`, "iu");
const RE_VERB = new RegExp(String.raw`^(?:${HANDOFF_VERBS}|${HANDOFF_GERUND})$`, "u");
const RE_GERUND = new RegExp(String.raw`^${HANDOFF_GERUND}$`, "u");
const RE_PAST = new RegExp(String.raw`^${HANDOFF_PAST}$`, "u");
const RE_PRESENT = new RegExp(String.raw`^${HANDOFF_PRESENT}$`, "u");
/** Verbos em que o alvo é objeto direto ("acionar o suporte", "chamar um consultor"). */
const RE_DIRECT = /^(?:cham|acion|envolv|notific|avis|consult|sinaliz|direcion)/u;
const RE_ASK = /^(?:pedir|solicitar|pedi|solicitei|pedindo|solicitando|pe[çc]o|solicito)$/u;
const RE_DET = /^(?:a|o|as|os|um|uma|uns|umas|nosso|nossa|nossos|nossas|outro|outra|algum|alguma)$/u;
const RE_CLITIC = /^(?:te|lhe|voc[eê])$/u;
const RE_SKIP = /^(?:te|lhe|voc[eê]|j[áa]|agora|logo|ainda|s[óo]|apenas|tamb[ée]m|primeiro|rapidinho|precisar|estar)$/u;
const RE_LEAD = /^(?:te|lhe|voc[eê]|j[áa]|agora|logo|ainda|s[óo]|apenas|tamb[ée]m|ent[ãa]o|eu)$/u;
const RE_TRANSFER = /^(?:transferir|transferindo|transferi|transfiro)$/u;
/** Verbos de transferir: só com eles "te/você" + "para você falar com X" ainda aponta X como destino. */
const RE_MOVE = /^(?:transfer|encaminh|pass|direcion|conect|lev)/u;
/** Depois de "vai te chamar / entrar em contato com você": a oração termina ou só vem tempo curto / canal atual. */
const RE_VAI_TAIL = /^(?:(?:em breve|em instantes|em alguns minutos|j[áa]|logo|agora|aqui|por aqui|neste chat|por este canal)(?:\s+|$))*(?:(?:tudo bem|ok|certo)\??)?$/u;
/** "Para" + infinitivo ou "você" é oração de finalidade ("para falar com…", "pra você falar…"), não destino. */
const RE_PURPOSE = /^(?:voc[eê]|\p{L}{1,}(?:ar|er|ir))$/u;
/** Depois de "e": novo sujeito ou novo verbo, a oração do alvo acabou. */
const RE_NEW_CLAUSE = /^(?:voc[eê]|ele|ela|eles|elas|eu|n[óo]s|vai|v[ãa]o|vou|pode|podem|\p{L}+(?:ei|ou))$/u;
/** Objeto que é endereço/portal: "área de inscrição" ali é página, não setor. */
const RE_LINK_OBJ = /^(?:link|links|site|p[áa]gina|formul[áa]rio|endere[çc]o|url|portal|plataforma)$/u;
const RE_NEG = /^(?:n[ãa]o|nunca|jamais)$/u;
const RE_CASE_SUBJECT = /^(?:(?:seu|sua|o|a|esse|essa|este|esta)\s+)?(?:caso|atendimento|conversa|chamado|demanda)$/u;

/** Alvo (pessoa ou setor) na posição k. "Responsável financeiro" (quem paga) e "área do aluno" (portal) não são alvo. */
function isTarget(words: string[], k: number, linkObj = false): boolean {
  const w = words[k];
  if (!w || !HANDOFF_TARGET_RE.test(w)) return false;
  const next = words[k + 1] ?? "";
  if (/^respons[áa]ve(?:l|is)$/u.test(w) && /^(?:financeir\p{L}*|legal|legais)$/u.test(next)) return false;
  if (/^[áa]rea$/u.test(w) && /^(?:do|da|dos|das|restrita|logada|virtual)$/u.test(next)) return false;
  if (linkObj && /^[áa]rea$/u.test(w) && next === "de") return false;
  return true;
}

/** Alvo logo na posição k, pulando artigos ("para [a] equipe", "com [um] atendente"). */
function targetAfter(words: string[], k: number, linkObj = false): boolean {
  let n = 0;
  while (k < words.length && n < 3 && RE_DET.test(words[k]!)) { k++; n++; }
  return isTarget(words, k, linkObj);
}

/**
 * O alvo só conta como destino da conversa quando vem depois de
 * para/pra/ao/à/com/que, ou como objeto direto de chamar/acionar…
 * Complemento "de/da/do" de um objeto ("o contato da secretaria", "o e-mail
 * do financeiro") não é destino. `words` já vem em minúsculas e sem pontuação.
 */
function handoffTargetNear(words: string[], from: number, verb: string): boolean {
  if (RE_DIRECT.test(verb)) {
    let k = from;
    while (k < words.length && (RE_CLITIC.test(words[k]!) || /^(?:para|pra)$/u.test(words[k]!))) k++;
    if (targetAfter(words, k)) return true;
  }
  let purposeQue = -1;
  for (let i = from, gap = 0; i < words.length && gap <= 5; i++, gap++) {
    const w = words[i]!;
    if (HANDOFF_BLOCK.test(w)) return false;
    // "é só falar com…", "agora é só combinar com…": a oração do compromisso acabou.
    if (w === "é" && words[i + 1] === "só") return false;
    // "e você fala…", "e vai…": outra oração, o alvo dela não é destino deste verbo.
    if (w === "e" && RE_NEW_CLAUSE.test(words[i + 1] ?? "")) return false;
    // "que" só liga o alvo depois de pedir/solicitar ("solicitar que a equipe…").
    if (w === "que") {
      if (i === purposeQue) continue;
      if (!RE_ASK.test(verb)) return false;
      if (targetAfter(words, i + 1)) return true;
      continue;
    }
    if (/^(?:para|pra|ao|aos|à|com)$/u.test(w)) {
      if (/^(?:para|pra)$/u.test(w) && !targetAfter(words, i + 1)) {
        // Oração de finalidade: só encerra a busca com objeto não clítico entre o verbo e o "para" ("passar o contato para você falar…").
        // Só te/você ("te transferir para você falar com um atendente"): a busca segue até "com <alvo>".
        const objBetween = words.slice(from, i).some((x) => !RE_SKIP.test(x));
        // Objeto só te/você + verbo que não transfere ("te avisar para você falar com…"): o alvo é de outra oração.
        if (!objBetween && !RE_MOVE.test(verb) && !RE_ASK.test(verb)) {
          const nx = words[i + 1] ?? "";
          if (nx === "que" || (RE_PURPOSE.test(nx) && !(RE_CLITIC.test(nx) && /^(?:com|ao|aos|à)$/u.test(words[i + 2] ?? "")))) return false;
        }
        // Só te/você + verbo de transferir: a finalidade só aponta destino com verbo de conversar ("para você falar com…").
        if (!objBetween && RE_MOVE.test(verb)) {
          let j = i + 1;
          while (j < words.length && /^(?:que|voc[eê]|poder|possa)$/u.test(words[j]!)) j++;
          if (j > i + 1 || RE_PURPOSE.test(words[i + 1] ?? "")) {
            if (!/^(?:falar|fale|conversar|converse|tratar|trate|ser|seja)$/u.test(words[j] ?? "")) return false;
          }
        }
        if (!objBetween && words[i + 1] === "que") { purposeQue = i + 1; continue; }
        // Objeto + "para <não alvo>" ("o formulário para envio ao financeiro"): o alvo é do objeto, não destino.
        if (objBetween) return false;
      }
      const linkObj = words.slice(from, i).some((x) => RE_LINK_OBJ.test(x));
      if (targetAfter(words, i + 1, linkObj)) return true;
    }
  }
  return false;
}

/** "Vou te transferir, só um instante": transferir já é o destino, desde que não tenha outro objeto ("transferir você de turma"). */
function transferAlone(words: string[], from: number): boolean {
  let k = from;
  while (k < words.length && RE_CLITIC.test(words[k]!)) k++;
  const rest = words.slice(k).join(" ");
  return rest === "" || /^(?:(?:s[óo]|apenas|agora|j[áa]|mesmo|imediatamente|rapidinho|em breve|em instantes|um (?:instante|momento|minutinho))(?:\s+|$))+$/u.test(rest) || /^(?:seu|sua) (?:atendimento|caso|conversa|chamado)(?![\p{L}])/u.test(rest);
}

function verbCommits(words: string[], idx: number, stops: boolean[] = []): boolean {
  // A vírgula depois do verbo encerra a oração do compromisso ("Já te enviei, é só falar com…").
  let cut = idx;
  while (cut < words.length - 1 && !stops[cut]) cut++;
  words = words.slice(0, cut + 1);
  const verb = words[idx] ?? "";
  return handoffTargetNear(words, idx + 1, verb) || (RE_TRANSFER.test(verb) && transferAlone(words, idx + 1));
}

function handoffClauses(sentence: string): string[] {
  return sentence
    .split(/[.;:!?\n—–]+|\s-\s/u)
    .flatMap((c) => c.split(/\s+(?:e|mas)\s+(?=(?:te|lhe|me|j[áa]|vou|vamos|irei|iremos|estou|estamos|n[ãa]o|nunca|tamb[ée]m)(?![\p{L}])|\p{L}+(?:ei|ou|ando|endo|indo)(?![\p{L}]))/iu))
    .map((c) => c.trim())
    .filter(Boolean);
}

function clausePromisesHandoff(clause: string): boolean {
  // "pro" = "para o".
  const raw = clause.replace(/(?<![\p{L}])pro(?![\p{L}])/giu, "para o").split(/\s+/);
  const lower = raw.map((w) => w.toLowerCase().replace(/[,()"“”]/g, ""));
  const stops = raw.map((w) => /,$/.test(w));
  if (/^(?:se|caso)$/iu.test(lower[0] ?? "")) return false;
  // "Não" anula só quando cola no verbo ("não vou", "não te passei"); "Não se preocupe, vou…" e "Não encontrei isso, vou…" não anulam.
  const negBefore = (i: number) => {
    let k = i - 1;
    while (k >= 0 && RE_SKIP.test(lower[k]!)) k--;
    return k >= 0 && RE_NEG.test(lower[k]!) && !/[,;]$/.test(raw[k]!);
  };
  const skipAux = (i: number) => {
    while (i < lower.length) {
      if (RE_SKIP.test(lower[i]!)) i++;
      else if (lower[i] === "ter" && lower[i + 1] === "que") i += 2;
      else break;
    }
    return i;
  };
  for (let i = 0; i < lower.length; i++) {
    const w = lower[i]!;
    // "já está com a equipe": só com a conversa como sujeito (ou sem sujeito), não um item ("sua atividade já está com…").
    // O sujeito são as palavras depois da última vírgula ("Pronto, já está com…", "Não se preocupe, já está com…").
    if (/^j[áa]$/u.test(w) && /^est[áa]$/u.test(lower[i + 1] ?? "") && lower[i + 2] === "com") {
      let from = i;
      while (from > 0 && !/,$/.test(raw[from - 1]!)) from--;
      if (!negBefore(i) && (i === from || RE_CASE_SUBJECT.test(lower.slice(from, i).join(" "))) && targetAfter(lower, i + 3)) return true;
      continue;
    }
    // vou/vamos/irei/iremos + verbo (e o infinitivo que vem depois de "e": "vou anotar e passar para a equipe")
    if (/^(?:vou|vamos|irei|iremos)$/u.test(w)) {
      if (negBefore(i)) continue;
      const cands = [skipAux(i + 1)];
      for (let k = i + 1; k < lower.length; k++) {
        if (lower[k] !== "e") continue;
        // "e" dentro de oração de finalidade ("para você preencher e enviar ao financeiro"): o verbo depois dele não é do compromisso.
        let inPurpose = false;
        for (let p = i + 1; p < k; p++) {
          if (/^(?:para|pra)$/u.test(lower[p]!) && RE_PURPOSE.test(lower[p + 1] ?? "") && !targetAfter(lower, p + 1)) { inPurpose = true; break; }
        }
        if (inPurpose) break;
        cands.push(skipAux(k + 1));
      }
      if (cands.some((c) => RE_VERB.test(lower[c] ?? "") && !negBefore(c) && verbCommits(lower, c, stops))) return true;
      continue;
    }
    // "Um atendente vai te chamar": a própria equipe diz que vai procurar o cliente
    // Idem "vai entrar em contato com você", "vai falar com você", "vai te responder", "vai retornar".
    if (/^(?:vai|v[ãa]o)$/u.test(w) && i > 0) {
      const withYou = (x: string | undefined) => RE_CLITIC.test(x ?? "") || x === "contigo";
      let end = -1;
      if (RE_CLITIC.test(lower[i + 1] ?? "") && /^(?:chamar|atender|contatar|ligar|procurar|responder|retornar)$/u.test(lower[i + 2] ?? "")) end = i + 3;
      else if (lower[i + 1] === "entrar" && lower[i + 2] === "em" && lower[i + 3] === "contato" && lower[i + 4] === "com" && withYou(lower[i + 5])) end = i + 6;
      else if (lower[i + 1] === "entrar" && lower[i + 2] === "em" && lower[i + 3] === "contato" && lower[i + 4] === "contigo") end = i + 5;
      else if (lower[i + 1] === "falar" && lower[i + 2] === "com" && withYou(lower[i + 3])) end = i + 4;
      else if (lower[i + 1] === "falar" && lower[i + 2] === "contigo") end = i + 3;
      else if (lower[i + 1] === "retornar") {
        if (i + 2 >= lower.length) end = i + 2;
        else if (/^(?:para|pra|com)$/u.test(lower[i + 2]!) && withYou(lower[i + 3])) end = i + 4;
      }
      // Só vale se a oração termina ali (ou vem só "em breve", "agora", "neste chat"…): canal externo, prazo, condição ou objeto bloqueiam.
      if (end >= 0 && RE_VAI_TAIL.test(lower.slice(end).join(" "))) {
        const k = i - 1;
        if (isTarget(lower, k) && !negBefore(i) && lower.slice(0, k).every((x) => RE_DET.test(x))) return true;
      }
      continue;
    }
    // estou/estamos + gerúndio
    if (/^(?:estou|estamos)$/u.test(w)) {
      if (negBefore(i)) continue;
      const j = skipAux(i + 1);
      if (RE_GERUND.test(lower[j] ?? "") && verbCommits(lower, j, stops)) return true;
      continue;
    }
    // passado: "acionei a equipe", "já te passei pra equipe"
    if (RE_PAST.test(w) && !negBefore(i) && verbCommits(lower, i, stops)) return true;
    // presente da 1ª pessoa no começo da oração: "Te encaminho para a equipe", "já aciono o time"
    if (RE_PRESENT.test(w) && lower.slice(0, i).every((x) => RE_LEAD.test(x)) && verbCommits(lower, i, stops)) return true;
  }
  return false;
}

export function agentPromisesHandoff(sentence: string): boolean {
  return handoffClauses(sentence).some(clausePromisesHandoff);
}
