/**
 * Contrato de decisão do gateway: a resposta final do modelo traz `leitura`, `estrategia` e `mensagem`, na MESMA chamada.
 * Só `mensagem` vai ao cliente. O resto é registrado no turno e consumido só nos pontos mecânicos descritos em turn.ts.
 *
 * Forma preferida: uma ferramenta final (`reply`) SEM `execute`: o laço do modelo termina nela, sem nova ida ao modelo.
 * Se o modelo escrever texto em vez de chamar a ferramenta, o texto é a mensagem (contrato ausente, registrado).
 * Nada aqui decide conduta: as enumerações descrevem o que o modelo leu; quem decide o que dizer é o modelo.
 */
import { tool } from "ai";
import { z } from "zod";

export const DECISION_TOOL = "reply";

export const MOMENTO = ["conhecendo", "avaliando", "comparando", "negociando", "decidido", "adiando", "saindo", "pediu_parar", "outro_assunto"] as const;
export const OBJECAO = ["preco", "tempo", "confianca", "adequacao", "terceiro_decide", "nenhuma"] as const;
export const SINAL_COMPRA = ["nenhum", "fraco", "claro"] as const;
export const SAIDA = ["nenhuma", "despedida", "adiamento", "consentiu_retorno", "pediu_parar"] as const;
export const CONFIANCA = ["alta", "baixa"] as const;
export const ESTRATEGIA = ["informar", "descobrir", "mostrar_valor", "apresentar_alternativa", "registrar_pedido", "convidar_avancar", "dar_espaco", "combinar_retorno", "chamar_equipe", "encerrar"] as const;

export type Leitura = {
  momento: (typeof MOMENTO)[number];
  mudou: { houve: boolean; texto: string };
  criterio: string;
  objecao: (typeof OBJECAO)[number];
  sinal_compra: (typeof SINAL_COMPRA)[number];
  saida: (typeof SAIDA)[number];
  inconsistencia: { houve: boolean; texto: string };
  falta_saber: string;
  confianca: (typeof CONFIANCA)[number];
};
export type Decision = { leitura: Leitura; estrategia: (typeof ESTRATEGIA)[number]; mensagem: string };
/** O que foi lido de um retorno do modelo. `decision` só existe quando TODO o contrato é válido; `partial` guarda o que veio válido. */
export type ParsedDecision = {
  /** ok = contrato inteiro válido; broken = veio algo mas faltou/inválido; missing = o modelo não usou o contrato. */
  contract: "ok" | "broken" | "missing";
  problems: string[];
  /** Mensagem ao cliente (pode ser vazia). */
  message: string;
  decision?: Decision;
  /** Condições que o modelo DECLARA ter informado na mensagem (produto e opção como a consulta devolveu). Só vale o que a consulta do turno revelou; o valor nunca vem daqui. */
  declared?: Array<{ produto: string; opcao: string | null }>;
  partial: { leitura?: Partial<Leitura>; estrategia?: string };
  /** Valor máximo que a pessoa disse poder pagar (lido de leitura.valor_maximo); fora do contrato obrigatório. */
  limit?: number;
};

const list = (l: readonly string[]) => l.join(" | ");
const short = z.string().max(400);
/** Esquema deliberadamente frouxo (tudo opcional, texto livre): valor fora do combinado nunca derruba a chamada; quem confere é `parseDecision`. */
/** Instrução do campo (não é regra de conduta): o modelo só lista o que de fato informou. */
export const CONDICOES_DITAS = "Liste as condições que você de fato informou nesta mensagem, cada uma com o produto e a opção como a consulta devolveu; vazio se não informou nenhuma.";
export const decisionSchema = z.object({
  leitura: z.object({
    momento: z.string().optional().describe(list(MOMENTO)),
    mudou: z.object({ houve: z.boolean().optional(), texto: short.optional() }).optional().describe("A pessoa mudou de intenção ou de assunto desde a sua última resposta? Em uma frase, o quê."),
    criterio: short.optional().describe("O critério de decisão que a pessoa disse, com as palavras dela; vazio se não disse."),
    objecao: z.string().optional().describe(list(OBJECAO)),
    sinal_compra: z.string().optional().describe(list(SINAL_COMPRA)),
    saida: z.string().optional().describe(`${list(SAIDA)}. despedida = se despediu sem pedir nada; adiamento = vai pensar ou voltar depois, sem aceitar ser procurada; consentiu_retorno = pediu ou aceitou ser procurada; pediu_parar = não quer mais mensagens.`),
    inconsistencia: z.object({ houve: z.boolean().optional(), texto: short.optional() }).optional().describe("A pessoa apontou incoerência em algo que o negócio lhe enviou?"),
    falta_saber: short.optional().describe("O que falta saber para ajudar melhor; vazio se nada."),
    confianca: z.string().optional().describe(list(CONFIANCA)),
    valor_maximo: z.string().optional().describe("O valor máximo que a pessoa disse poder pagar, como ela disse (ex.: 110, R$ 150 por mês); vazio se não disse. Se ela mudou o valor, o mais recente."),
  }).optional(),
  estrategia: z.string().optional().describe(list(ESTRATEGIA)),
  mensagem: z.string().optional().describe("O texto exato que a pessoa vai ler. Nada de leitura nem de estratégia aqui."),
  condicoes_ditas: z.array(z.object({ produto: z.string().describe("o id do produto, como a consulta devolveu"), opcao: z.string().optional().describe("o nome da opção, como a consulta devolveu") })).optional().describe(CONDICOES_DITAS),
});

/** Ferramenta final: sem `execute`, o laço do modelo termina aqui e o motor lê os argumentos. */
export const decisionTool = () => tool({
  description: "Entrega a resposta final: a sua leitura da pessoa, a estratégia escolhida e a mensagem. Chame uma única vez, por último, depois das consultas e ações. Só a mensagem chega à pessoa.",
  inputSchema: decisionSchema,
});

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const text = (x: unknown) => (typeof x === "string" ? x.trim() : "");
const pick = <T extends string>(x: unknown, allowed: readonly T[]): T | undefined => { const v = text(x).toLowerCase().replace(/\s+/g, "_"); return (allowed as readonly string[]).includes(v) ? (v as T) : undefined; };
const flag = (x: unknown): { houve: boolean; texto: string } | undefined => (isObj(x) && typeof x.houve === "boolean" ? { houve: x.houve, texto: text(x.texto).slice(0, 400) } : undefined);

/** Valor dito pela pessoa ("110", "R$ 1.200,50 por mês") como número; nada aproveitável = undefined. */
export function parseLimit(x: unknown): number | undefined {
  const t = typeof x === "number" ? String(x) : typeof x === "string" ? x : "";
  const m = t.match(/\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?/);
  if (!m) return undefined;
  const raw = m[0];
  const n = /\.\d{3}/.test(raw) ? Number(raw.replace(/\./g, "").replace(",", ".")) : Number(raw.replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Lê os argumentos da ferramenta final. Nunca lança. */
export function parseDecision(args: unknown): ParsedDecision {
  if (!isObj(args)) return { contract: "broken", problems: ["argumentos ausentes"], message: "", partial: {} };
  const rawMsg = typeof args.mensagem === "string" ? args.mensagem.trim() : "";
  // A própria mensagem também passa pelo extrator: contrato escrito dentro da mensagem não vai ao cliente.
  const ex = extractMessage(rawMsg);
  const message = ex.discarded ? "" : ex.message;
  const l = isObj(args.leitura) ? args.leitura : {};
  const problems: string[] = [];
  if (!isObj(args.leitura)) problems.push("leitura ausente");
  const momento = pick(l.momento, MOMENTO), objecao = pick(l.objecao, OBJECAO), sinal = pick(l.sinal_compra, SINAL_COMPRA), saida = pick(l.saida, SAIDA), confianca = pick(l.confianca, CONFIANCA);
  const mudou = flag(l.mudou), incons = flag(l.inconsistencia), estrategia = pick(args.estrategia, ESTRATEGIA);
  for (const [k, v] of Object.entries({ momento, objecao, sinal_compra: sinal, saida, confianca, mudou, inconsistencia: incons, estrategia })) if (v === undefined) problems.push(`${k} ausente ou inválido`);
  if (!message) problems.push("mensagem vazia");
  const lim = parseLimit(l.valor_maximo);
  const declared = Array.isArray(args.condicoes_ditas) ? args.condicoes_ditas.flatMap((x: unknown) => (isObj(x) && text(x.produto) ? [{ produto: text(x.produto).slice(0, 120), opcao: text(x.opcao).slice(0, 120) || null }] : [])).slice(0, 10) : undefined;
  const partial: ParsedDecision["partial"] = {
    leitura: { ...(momento ? { momento } : {}), ...(mudou ? { mudou } : {}), ...(typeof l.criterio === "string" ? { criterio: l.criterio.trim().slice(0, 400) } : {}), ...(objecao ? { objecao } : {}), ...(sinal ? { sinal_compra: sinal } : {}), ...(saida ? { saida } : {}), ...(incons ? { inconsistencia: incons } : {}), ...(typeof l.falta_saber === "string" ? { falta_saber: l.falta_saber.trim().slice(0, 400) } : {}), ...(confianca ? { confianca } : {}) },
    ...(estrategia ? { estrategia } : {}),
  };
  if (problems.length || !momento || !objecao || !sinal || !saida || !confianca || !mudou || !incons || !estrategia) return { contract: "broken", problems, message, partial, ...(declared ? { declared } : {}), ...(lim ? { limit: lim } : {}) };
  return { contract: "ok", problems: [], message, partial, ...(declared ? { declared } : {}), ...(lim ? { limit: lim } : {}), decision: { leitura: { momento, mudou, criterio: text(l.criterio).slice(0, 400), objecao, sinal_compra: sinal, saida, inconsistencia: incons, falta_saber: text(l.falta_saber).slice(0, 400), confianca }, estrategia, mensagem: message } };
}

/** Objetos JSON de nível alto dentro de um texto (varredura com chaves e aspas; ignora o que não fecha). */
function topLevelObjects(t: string): Array<{ start: number; end: number; value: unknown }> {
  const out: Array<{ start: number; end: number; value: unknown }> = [];
  let i = 0;
  while (i < t.length) {
    if (t[i] !== "{") { i++; continue; }
    let depth = 0, inStr = false, esc = false, k = i, closed = -1;
    for (; k < t.length; k++) {
      const c = t[k];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === "{") depth++; else if (c === "}") { depth--; if (depth === 0) { closed = k; break; } }
    }
    if (closed < 0) { i++; continue; }
    try { out.push({ start: i, end: closed + 1, value: JSON.parse(t.slice(i, closed + 1)) }); i = closed + 1; } catch { i++; }
  }
  return out;
}
const STRUCT_KEY = /["'](leitura|estrategia)["']\s*:/i;

export type Extracted = { message: string; /** havia estrutura do contrato no texto */ structured: boolean; /** estrutura sem mensagem aproveitável: nada sai */ discarded: boolean; decision?: ParsedDecision };
/**
 * EXTRATOR ÚNICO de tudo que o modelo escreve como texto e pode ir ao cliente. Objeto com `leitura`/`estrategia`/`mensagem`
 * (puro, com prosa antes ou depois, em bloco de código) vira SÓ a `mensagem`; se há estrutura e não dá para extrair a mensagem
 * com segurança, descarta (resposta vazia). Texto sem estrutura passa como está.
 */
export function extractMessage(raw: string): Extracted {
  const t = (raw ?? "").trim();
  if (!t) return { message: "", structured: false, discarded: false };
  const objs = topLevelObjects(t).filter((o) => isObj(o.value) && ("leitura" in (o.value as object) || "estrategia" in (o.value as object) || "mensagem" in (o.value as object)));
  if (objs.length) {
    // O último objeto do contrato vale (o modelo pode ter escrito rascunho antes).
    const o = objs[objs.length - 1].value as Record<string, unknown>;
    const inner = typeof o.mensagem === "string" ? extractMessage(o.mensagem) : null;
    const msg = inner ? (inner.discarded ? "" : inner.message) : "";
    return { message: msg, structured: true, discarded: !msg, decision: parseDecision(o) };
  }
  // Estrutura que não foi possível ler (JSON quebrado, chaves soltas): nada disso vai ao cliente.
  if (STRUCT_KEY.test(t)) return { message: "", structured: true, discarded: true };
  return { message: t, structured: false, discarded: false };
}

/**
 * Texto final do modelo quando ele não chamou a ferramenta. Passa pelo extrator único: o contrato escrito no texto vira só a mensagem
 * (a decisão lida fica registrada); estrutura sem mensagem nunca vai ao cliente; qualquer outro texto é a própria mensagem (contrato ausente).
 */
export function parseTextReply(raw: string): ParsedDecision {
  const e = extractMessage(raw);
  if (e.structured) {
    if (e.decision && !e.discarded) return { ...e.decision, message: e.message };
    return { contract: "broken", problems: ["texto estruturado sem mensagem aproveitável"], message: "", partial: e.decision?.partial ?? {} };
  }
  return { contract: "missing", problems: e.message ? ["o modelo não chamou a ferramenta de resposta"] : [], message: e.message, partial: {} };
}

const SENTENCES = (t: string) => t.split(/(?<=[.!?])\s+|\n+/).filter((x) => x.trim());
/**
 * Texto de abertura enviado ANTES de um cartão/oferta: curto, sem pergunta e sem números (valores e condições vêm só do cartão, que é a fonte).
 * Devolve o motivo da recusa (texto para o modelo corrigir) ou null se serve.
 */
export function openingProblem(text: string): string | null {
  const t = (text ?? "").trim();
  if (!t) return "A abertura está vazia.";
  if (t.length > 280) return "A abertura é longa demais: escreva uma ou duas frases curtas.";
  if (/[?？]/.test(t)) return "A abertura não leva pergunta: a única pergunta do turno vai na mensagem final.";
  if (/\d/.test(t)) return "A abertura não leva números nem valores: eles vêm no cartão.";
  return null;
}
/** No máximo uma pergunta por mensagem: mantém a primeira frase com pergunta e descarta as seguintes frases com pergunta. */
export function limitQuestions(text: string): string {
  const parts = SENTENCES(text ?? "");
  let seen = false;
  const kept = parts.filter((x) => { if (!/[?？]\s*$/.test(x.trim()) && !/[?？]/.test(x)) return true; if (seen) return false; seen = true; return true; });
  return kept.length === parts.length ? text : kept.join(" ").trim();
}

/** Instruções do motor para a conduta (texto universal; o objetivo vem da configuração do agente). */
export function engineInstructions(objective?: string, o: { tools?: boolean } = {}): string[] {
  return [
    `Você conduz esta conversa a serviço do objetivo do negócio${objective ? `: ${objective}` : ""}. Antes de responder, leia a pessoa: em que momento ela está, o que mudou desde a sua última resposta e o que ela diz que pesa na decisão. Sua iniciativa segue a forma de conduzir definida pelo negócio nas regras e o sinal da pessoa: convide diretamente quem quer avançar, não repita o mesmo convite logo depois de recusado (siga pelo que pesa para a pessoa e volte a convidar quando surgir um motivo novo) e despeça-se, em uma frase, de quem se despede.`,
    "Convite para avançar (inscrever, fechar, comprar): só quando a pessoa der sinal de interesse ou depois de você entender o que pesa na decisão dela. Antes disso, descubra o que pesa (valor, tempo, forma, confiança...) com UMA pergunta e sem convite; não convide em toda resposta. No máximo uma pergunta por turno, somando o texto de abertura de um cartão e a mensagem final.",
    "Quando a pessoa contar o motivo ou a situação dela, ligue isso a um benefício concreto do que está sendo apresentado, usando só fatos que vieram de consulta, material ou regra do negócio. Sem fato disponível para sustentar o benefício, não afirme: pergunte.",
    "Adiamento (vou pensar, depois eu chamo, agora não): UMA vez só, com leveza, pergunte o que ficou pendente OU proponha um momento concreto para retomar; se ela aceitar e houver a ferramenta schedule_followup, agende (consentimento true só com o aceite). Se ela recusar ou já tiver adiado antes, respeite e despeça-se em uma frase, sem nova pergunta nem convite. Quem pediu para parar não recebe nada disso.",
    "Cartão ou oferta (send_offer): preencha `abertura` com uma ou duas frases curtas apresentando o item, sem pergunta e sem números; ela sai ANTES do cartão. A mensagem final vem depois do cartão: não repita a apresentação nem o que o cartão já diz, e leve nela a única pergunta do turno (ou nenhuma).",
    "Alternativas de condição: só as que a consulta autorizar, uma por vez (ferramenta request_next_price_option). Condição já apresentada continua valendo e nunca é negada nem piorada. Pedido além do autorizado: registre com request_better_terms, sem prometer.",
    "Quando não souber algo que uma consulta responde (valor, condição, item), consulte antes de responder, sem pedir licença; se nenhuma consulta responde, diga o que sabe e ofereça confirmar. Consultas e ações independentes entre si saem na mesma vez. Nunca afirme que uma condição é a melhor ou a maior, nem gratuidade, desconto ou prazo, se a consulta deste turno não trouxe isso.",
    ...(o.tools === false ? ["Nesta etapa não há ferramentas: escreva apenas a mensagem à pessoa, em texto simples, sem JSON, sem leitura, sem estratégia e sem estrutura."] : [
    `Termine SEMPRE chamando a ferramenta ${DECISION_TOOL}, uma única vez e por último, depois das consultas e ações: nela vão a sua leitura da pessoa, a estratégia e a mensagem. Só a mensagem chega à pessoa; não escreva texto fora da ferramenta. Registre em criterio, com as palavras dela, o que a pessoa disse que pesa na decisão. Em condicoes_ditas: ${CONDICOES_DITAS.charAt(0).toLowerCase()}${CONDICOES_DITAS.slice(1)}`,
    ]),
  ];
}
