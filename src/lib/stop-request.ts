/**
 * Detector ÚNICO de "pedido de bloqueio" (parar de receber mensagens), usado nos dois pontos que
 * olham o texto do cliente para o bloqueio por contato: a captura pela IA no encerramento do turno
 * (`captureOptOutFromTurn`, que REGISTRA) e o gancho de mensagem recebida (`noteInboundForOptOut`,
 * que só deixa de REVOGAR quando o texto também é pedido de parar). A decisão de envio NÃO detecta
 * pedido de parar (decisão do dono, 12/12: mensagem comum depois do bloqueio não libera nada).
 *
 * Determinístico, sem modelo de linguagem, sem texto em log, métrica ou banco. Fica de fora desta
 * regra, de propósito, `DEFAULT_OPT_OUT_TERMS` (compartilhada com a régua de follow-up e com a
 * pesquisa de satisfação): nenhum desses usos importa este módulo.
 *
 * O pedido é a união de:
 *  (i)   frases padrão (`DEFAULT_OPT_OUT_TERMS`);
 *  (ii)  termos configurados nos agentes da MESMA organização (`autoSend.optOutTerms`, publicado e
 *        rascunho) e do agente do turno: UNIÃO com os padrão, nunca substituição;
 *  (iii) palavra solta ("pare", "stop", "sair", ou termo de agente de uma palavra), SOMENTE com contexto
 *        claro de interrupção de comunicações: a mensagem INTEIRA é a palavra (mais, no máximo, cortesia
 *        mínima) E a última mensagem enviada ao cliente naquela conversa foi comunicação PROATIVA
 *        comprovável, dentro de `STOP_WORD_CONTEXT_MS`, sem mensagem do cliente nem resposta livre no
 *        meio. "quero sair daqui" ou "pare um pouco" nunca bloqueiam.
 *
 * Qualquer falha de leitura do contexto = não é pedido (nunca presume), com métrica sem conteúdo.
 */
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import { DEFAULT_OPT_OUT_TERMS, isOptOut, normalizeForMatch } from "@/services/ai-v2/agenda";

const log = getLogger("stop-request");

/**
 * PROPOSTO (a confirmar pelo dono): prazo máximo entre a comunicação proativa e a palavra solta.
 * Alternativas: 24 h (janela da sessão) ou 7 dias. Constante única.
 */
export const STOP_WORD_CONTEXT_MS = 72 * 3_600_000;

/** Palavras que, SOZINHAS e com contexto claro, são pedido de bloqueio. */
export const STOP_WORDS: ReadonlySet<string> = new Set(["pare", "stop", "sair"]);

/** Cortesia mínima aceita junto da palavra ("pare por favor"). PROPOSTO: até 2 palavras. */
const COURTESY_WORDS: ReadonlySet<string> = new Set(["por", "favor", "pfv", "pf", "pls", "please"]);
const MAX_COURTESY_WORDS = 2;

/** Tipos de mensagem que não são fala com o cliente: não entram como "a última mensagem enviada". */
const NON_CONVERSATION_TYPES = ["note", "ai_draft", "ai_summary", "event", "event_transfer", "reaction"] as const;

export type StopTextKind = "frase" | "palavra_solta";

function wordsOf(term: string): string[] {
  const n = normalizeForMatch(term);
  return n ? n.split(" ") : [];
}

/**
 * Classifica o TEXTO (sem contexto, sem banco). "frase": casa com termo padrão ou com termo de agente
 * de 2 ou mais palavras. "palavra_solta": o texto inteiro é uma palavra de {pare, stop, sair} ou termo
 * de agente de UMA palavra, mais no máximo 2 palavras de cortesia; qualquer outra palavra derruba.
 */
export function classifyStopText(text: string | null | undefined, agentTerms: readonly string[] = []): StopTextKind | null {
  const n = normalizeForMatch(text);
  if (!n) return null;
  const phraseTerms = [...DEFAULT_OPT_OUT_TERMS, ...agentTerms.filter((t) => wordsOf(t).length >= 2)];
  if (isOptOut(text, phraseTerms)) return "frase";
  const single = new Set<string>(STOP_WORDS);
  for (const t of agentTerms) {
    const w = wordsOf(t);
    if (w.length === 1) single.add(w[0]!);
  }
  const words = n.split(" ");
  const stops = words.filter((w) => single.has(w));
  if (stops.length !== 1) return null;
  const others = words.filter((w) => !single.has(w));
  if (others.length > MAX_COURTESY_WORDS || !others.every((w) => COURTESY_WORDS.has(w))) return null;
  return "palavra_solta";
}

/**
 * Termos de parar PRÓPRIOS dos agentes de IA (`autoSend.optOutTerms`) nas configurações dadas (publicada
 * e rascunho de cada agente). Configuração ausente (null) ou sem a chave = sem termos próprios. Forma
 * inesperada (não objeto, lista que não é lista) LANÇA: configuração que não se consegue ler não é
 * "sem termos" (não presumir). Só em memória: o conteúdo dos termos nunca vai para log nem métrica.
 */
export function stopTermsOfAgentConfigs(configs: unknown[]): string[] {
  const out: string[] = [];
  const asRecord = (v: unknown): Record<string, unknown> | null => {
    if (v == null) return null;
    if (typeof v !== "object" || Array.isArray(v)) throw new Error("config_ilegivel");
    return v as Record<string, unknown>;
  };
  for (const cfg of configs) {
    const auto = asRecord(asRecord(cfg)?.autoSend);
    const terms = auto?.optOutTerms;
    if (terms == null) continue;
    if (!Array.isArray(terms)) throw new Error("config_ilegivel");
    for (const t of terms) if (typeof t === "string" && t.trim()) out.push(t);
  }
  return out;
}

const TERMS_CACHE_MS = 60_000;
const termsCache = new Map<string, { at: number; terms: string[] }>();

/** Só para teste. */
export function __resetStopRequestCache(): void {
  termsCache.clear();
}

/**
 * Termos de agente da organização (todos os agentes, publicado e rascunho), com cache de 60 s por
 * organização (nunca cache de decisão de envio). Termo de outra organização nunca entra. Configuração
 * ilegível ou leitura falha: sem termos próprios (as frases padrão e as 3 palavras continuam valendo),
 * com métrica sem conteúdo; a falha não é guardada em cache.
 */
export async function loadOrgStopTerms(organizationId: string): Promise<string[]> {
  const hit = termsCache.get(organizationId);
  const now = Date.now();
  if (hit && now - hit.at < TERMS_CACHE_MS) return hit.terms;
  try {
    const rows = await prismaBase.aIAgentConfig.findMany({ where: { organizationId }, select: { simpleConfig: true, draftConfig: true } });
    const terms = stopTermsOfAgentConfigs(rows.flatMap((r) => [r.simpleConfig, r.draftConfig]));
    termsCache.set(organizationId, { at: now, terms });
    return terms;
  } catch {
    countMetric("stop_request.agent_terms_unreadable", "read");
    return [];
  }
}

/**
 * A última mensagem enviada ao cliente, antes de `before`, na MESMA conversa, foi comunicação proativa
 * comprovável, dentro do prazo, sem mensagem do cliente nem resposta livre no meio? Lança se a leitura falhar.
 *
 * M = mensagem anterior mais recente da conversa, desconsiderando privadas, notas, rascunho e resumo de IA,
 * eventos, reações e mensagens de sistema. Condições: M é saída, não falhou, tem no máximo
 * `STOP_WORD_CONTEXT_MS` e é proativa por um destes sinais reais (nenhum por conteúdo): modelo
 * (`messageType = template`: campanha, mensagem agendada, follow-up, inatividade ou API por modelo);
 * envio da agenda/régua (`AIV2ScheduledSend.sentMessageId`); mensagem agendada (`ScheduledMessage.sentMessageId`);
 * pesquisa de satisfação (`ConversationCsat.messageId`); campanha em texto (`CampaignRecipient.metaMessageId`).
 * Lembrete de inatividade e passo de automação em TEXTO LIVRE não têm sinal comprovável: ficam de fora.
 */
export async function lastOutboundWasProactive(args: { organizationId: string; conversationId: string; before: Date }): Promise<boolean> {
  const { organizationId, conversationId, before } = args;
  const m = await prismaBase.message.findFirst({
    where: {
      organizationId,
      conversationId,
      createdAt: { lt: before },
      isPrivate: false,
      authorType: { not: "system" },
      messageType: { notIn: [...NON_CONVERSATION_TYPES] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, direction: true, sendStatus: true, messageType: true, externalId: true, createdAt: true },
  });
  if (!m || m.direction !== "out" || m.sendStatus === "failed") return false;
  if (before.getTime() - m.createdAt.getTime() > STOP_WORD_CONTEXT_MS) return false;
  if (m.messageType === "template") return true;
  const bySend = await prismaBase.aIV2ScheduledSend.findFirst({ where: { organizationId, conversationId, sentMessageId: m.id }, select: { id: true } });
  if (bySend) return true;
  const byScheduled = await prismaBase.scheduledMessage.findFirst({ where: { organizationId, conversationId, sentMessageId: m.id }, select: { id: true } });
  if (byScheduled) return true;
  const bySurvey = await prismaBase.conversationCsat.findFirst({ where: { organizationId, conversationId, messageId: m.id }, select: { id: true } });
  if (bySurvey) return true;
  if (m.externalId) {
    const byCampaign = await prismaBase.campaignRecipient.findFirst({ where: { organizationId, metaMessageId: m.externalId }, select: { id: true } });
    if (byCampaign) return true;
  }
  return false;
}

export type IsStopRequestArgs = {
  organizationId: string;
  conversationId: string | null | undefined;
  /** Texto do cliente (só testado em memória, nunca gravado nem logado). */
  text: string | null | undefined;
  /**
   * Hora da PRIMEIRA mensagem do cliente que compõe `text` (o contexto é a mensagem anterior a ela: a
   * resposta que a IA acabou de enviar não conta). Pode ser um leitor preguiçoso, chamado só se a palavra
   * solta for candidata. Sem hora, a palavra solta não vale.
   */
  firstMessageAt: Date | null | undefined | (() => Promise<Date | null | undefined>);
  /** Termos do agente do turno, unidos aos da organização. */
  ownTerms?: readonly string[];
};

/** Pedido de bloqueio? Nunca lança: falha de leitura = false (com métrica sem conteúdo). */
export async function isStopRequest(args: IsStopRequestArgs): Promise<boolean> {
  try {
    if (!normalizeForMatch(args.text)) return false;
    const orgTerms = await loadOrgStopTerms(args.organizationId);
    const kind = classifyStopText(args.text, [...(args.ownTerms ?? []), ...orgTerms]);
    if (kind === null) return false;
    if (kind === "frase") return true;
    if (!args.conversationId) return false;
    const first = typeof args.firstMessageAt === "function" ? await args.firstMessageAt() : args.firstMessageAt;
    if (!first) return false;
    return await lastOutboundWasProactive({ organizationId: args.organizationId, conversationId: args.conversationId, before: first });
  } catch (err) {
    log.warn({ org: args.organizationId, code: (err as { code?: unknown } | null)?.code }, "[stop-request] leitura do contexto falhou: não é pedido");
    countMetric("stop_request.context_read_failed", "read");
    return false;
  }
}

function countMetric(scope: string, kind: string): void {
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope, kind }))
    .catch(() => undefined);
}
