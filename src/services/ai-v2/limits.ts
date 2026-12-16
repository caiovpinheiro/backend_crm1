/**
 * Contadores de paradas do motor v2 (SPEC 3.16).
 * Nenhum domínio de cliente.
 */

import type { V2AgentConfig } from "@/lib/ai-v2/types";

export interface V2Counters {
  courtesyReplies: number;
  helpOffers: number;
  stalledExchanges: number;
  nonsenseMessages: number;
  loopCount: number;
  lastLoopMessage?: string;
  aiTransferCount: number;
  /** Agentes que já cuidaram da mensagem em curso (cadeia no mesmo turno): barra ciclo. */
  chainAgentIds?: string[];
  surveyPending: boolean;
  /** Opções mandadas na última resposta (botões/lista/numeradas), até o cliente responder. */
  pendingOptions?: string[];
  /** A pergunta pós-encerramento já foi feita nesta janela (não se repete). */
  postCloseAsked?: boolean;
  /** Já perguntou uma vez o que a pessoa precisa (pedido de atendente sem assunto). */
  humanRequestAsked?: boolean;
  /** Pediu pessoa com assunto, o agente respondeu e ofereceu a equipe: o próximo pedido transfere. */
  humanRequestOffered?: boolean;
  /** Resumo corrente da conversa ("atualizar a cada resposta"). */
  runningSummary?: string;
  /** O agente já deu uma orientação (passo a passo, mensagem pronta, material) nesta conversa. */
  guidanceGiven?: boolean;
  /** Avisos temporários já ditos nesta conversa no lugar de uma transferência. */
  noticesShown?: string[];
  /** Perguntou "o que você precisa?" ao pedido de atendente; a próxima mensagem transfere. */
  humanRequestPending?: boolean;
  /** Transferência sem destino: vezes seguidas em que a IA manteve a conversa em vez de transferir. */
  noDestinationKept?: number;
  /** Transferência sem destino: o aviso da fila já foi dito nesta conversa. */
  noDestinationNoticeSent?: boolean;
  /**
   * Previsão de espera: a oferta "aguardar ou chamar depois" já saiu nesta
   * conversa (uma vez só). `labels` são os dois botões, separados de
   * `pendingOptions`; `answered` marca a escolha do cliente.
   */
  waitOffer?: { at: string; labels: string[]; minutes?: number; state: "busy" | "unknown" | "closed"; answered?: "wait" | "later"; planned?: { type: string; id?: string } };
  /** Agente de IA que passou esta conversa para o atual — não devolver para ele (ping-pong). */
  receivedFromAgentId?: string;
  /** Áudio: o cliente aceitou ou recusou receber resposta por voz. */
  voiceConsent?: "granted" | "denied";
  /** Áudio: a pergunta de permissão já foi feita nesta conversa. */
  voiceAsked?: boolean;
  /** Áudio: o cliente já mandou áudio nesta conversa (dispensa a permissão). */
  voiceClientAudio?: boolean;
  /** Áudio: quantos o agente já mandou nesta conversa. */
  voiceCount?: number;
  /** Áudio: entrega sem desfecho conhecido (ver `VoiceDeliveryState` em voice.ts). Nunca guarda texto. */
  voiceDelivery?: { messageId: string; state: "delivery_uncertain" | "fallback_claimed" | "delivered_late" | "failed_confirmed" | "dropped" | "uncertain_final"; since: string; companion: boolean; cancelRequestedAt?: string };
  /**
   * Lembretes de inatividade já mandados desde a última mensagem do agente:
   * `anchorAt` é essa mensagem, `lastAt` o último lembrete (para saber que a
   * última mensagem enviada é o lembrete, não uma resposta nova).
   */
  idleFollowUp?: { anchorAt: string; sent: number; lastAt: string; kind?: "procedure" | "question" | "other" };
}

export function defaultV2Counters(): V2Counters {
  return {
    courtesyReplies: 0,
    helpOffers: 0,
    stalledExchanges: 0,
    nonsenseMessages: 0,
    loopCount: 0,
    aiTransferCount: 0,
    surveyPending: false,
  };
}

function parseWaitOffer(raw: unknown): Pick<V2Counters, "waitOffer"> {
  if (!raw || typeof raw !== "object") return {};
  const o = raw as Record<string, unknown>;
  const labels = Array.isArray(o.labels) ? o.labels.filter((x): x is string => typeof x === "string").slice(0, 2) : [];
  const state = o.state === "busy" || o.state === "unknown" || o.state === "closed" ? o.state : null;
  if (!state || typeof o.at !== "string") return {};
  const pl = o.planned && typeof o.planned === "object" ? (o.planned as Record<string, unknown>) : null;
  const planned = pl && typeof pl.type === "string" ? { type: pl.type, ...(typeof pl.id === "string" && pl.id ? { id: pl.id } : {}) } : null;
  return {
    waitOffer: {
      at: o.at,
      labels,
      ...(Number.isFinite(Number(o.minutes)) && o.minutes !== null && o.minutes !== undefined ? { minutes: Number(o.minutes) } : {}),
      state,
      ...(o.answered === "wait" || o.answered === "later" ? { answered: o.answered } : {}),
      ...(planned ? { planned } : {}),
    },
  };
}

const VOICE_DELIVERY_STATES = ["delivery_uncertain", "fallback_claimed", "delivered_late", "failed_confirmed", "dropped", "uncertain_final"] as const;

function parseVoiceDelivery(raw: unknown): Pick<V2Counters, "voiceDelivery"> {
  if (!raw || typeof raw !== "object") return {};
  const o = raw as Record<string, unknown>;
  const state = (VOICE_DELIVERY_STATES as readonly unknown[]).includes(o.state) ? (o.state as (typeof VOICE_DELIVERY_STATES)[number]) : null;
  if (!state || typeof o.messageId !== "string" || !o.messageId || typeof o.since !== "string") return {};
  return {
    voiceDelivery: {
      messageId: o.messageId,
      state,
      since: o.since,
      companion: o.companion === true,
      ...(typeof o.cancelRequestedAt === "string" ? { cancelRequestedAt: o.cancelRequestedAt } : {}),
    },
  };
}

export function parseV2Counters(raw: unknown): V2Counters {
  if (!raw || typeof raw !== "object") return defaultV2Counters();
  const r = raw as Record<string, unknown>;
  return {
    courtesyReplies: Number(r.courtesyReplies) || 0,
    helpOffers: Number(r.helpOffers) || 0,
    stalledExchanges: Number(r.stalledExchanges) || 0,
    nonsenseMessages: Number(r.nonsenseMessages) || 0,
    loopCount: Number(r.loopCount) || 0,
    ...(typeof r.runningSummary === "string" && r.runningSummary ? { runningSummary: r.runningSummary } : {}),
    lastLoopMessage: typeof r.lastLoopMessage === "string" ? r.lastLoopMessage : undefined,
    aiTransferCount: Number(r.aiTransferCount) || 0,
    ...(Array.isArray(r.chainAgentIds) ? { chainAgentIds: r.chainAgentIds.filter((x): x is string => typeof x === "string") } : {}),
    surveyPending: Boolean(r.surveyPending),
    ...(r.postCloseAsked === true ? { postCloseAsked: true } : {}),
    ...(r.humanRequestAsked === true ? { humanRequestAsked: true } : {}),
    ...(r.guidanceGiven === true ? { guidanceGiven: true } : {}),
    ...(r.humanRequestOffered === true ? { humanRequestOffered: true } : {}),
    ...(Array.isArray(r.noticesShown) ? { noticesShown: r.noticesShown.filter((x): x is string => typeof x === "string") } : {}),
    ...(r.humanRequestPending === true ? { humanRequestPending: true } : {}),
    ...(Number(r.noDestinationKept) > 0 ? { noDestinationKept: Number(r.noDestinationKept) } : {}),
    ...(r.noDestinationNoticeSent === true ? { noDestinationNoticeSent: true } : {}),
    ...parseWaitOffer(r.waitOffer),
    ...(typeof r.receivedFromAgentId === "string" && r.receivedFromAgentId ? { receivedFromAgentId: r.receivedFromAgentId } : {}),
    ...(r.voiceConsent === "granted" || r.voiceConsent === "denied" ? { voiceConsent: r.voiceConsent } : {}),
    ...(r.voiceAsked === true ? { voiceAsked: true } : {}),
    ...(r.voiceClientAudio === true ? { voiceClientAudio: true } : {}),
    ...(Number(r.voiceCount) > 0 ? { voiceCount: Number(r.voiceCount) } : {}),
    ...parseVoiceDelivery(r.voiceDelivery),
    ...(Array.isArray(r.pendingOptions) && r.pendingOptions.length > 0
      ? { pendingOptions: r.pendingOptions.filter((o): o is string => typeof o === "string").slice(0, 10) }
      : {}),
  };
}

// Os limites só valem depois que o contador andou: com limite 0 (aceito
// pela config) `0 >= 0` bloqueava toda resposta do agente desde o 1º turno.
export function shouldStopCourtesy(config: V2AgentConfig, counters: V2Counters): boolean {
  return counters.courtesyReplies > 0 && counters.courtesyReplies >= config.limits.maxCourtesyReplies;
}

export function shouldStopHelpOffer(config: V2AgentConfig, counters: V2Counters): boolean {
  return counters.helpOffers > 0 && counters.helpOffers >= config.limits.maxHelpOffers;
}

/**
 * Trocas sem avanço: o agente só perguntou de novo (sem orientação, material,
 * ação nem dado coletado) e o cliente respondeu. É decidido no fim do turno,
 * olhando a resposta — no início bloquearia a resposta que resolveria.
 */
export function shouldStopStalled(config: V2AgentConfig, counters: V2Counters): boolean {
  return counters.stalledExchanges > 0 && counters.stalledExchanges >= config.limits.maxStalledExchanges;
}

export function shouldStopNonsense(config: V2AgentConfig, counters: V2Counters): boolean {
  return counters.nonsenseMessages > 0 && counters.nonsenseMessages >= config.limits.nonsenseLimit;
}

export function detectLoop(
  config: V2AgentConfig,
  counters: V2Counters,
  message: string,
): boolean {
  const normalized = message.toLowerCase().trim();
  if (counters.lastLoopMessage && counters.lastLoopMessage === normalized) {
    counters.loopCount++;
  } else {
    counters.loopCount = 1;
    counters.lastLoopMessage = normalized;
  }
  return counters.loopCount >= config.limits.maxLoopCount;
}

export type V2StopAction = "none" | "handoff" | "close" | "silence";

export interface V2StopResult {
  blocksReply: boolean;
  action: V2StopAction;
  reason: string;
  /**
   * "Avisar e silenciar": no turno em que o limite é atingido o cliente
   * recebe um aviso; nos seguintes, silêncio. Antes só silenciava.
   */
  warn?: boolean;
}

/** Motivo do limite de mensagens sem sentido/fora do escopo. */
export const NONSENSE_LIMIT_REASON = "limite de mensagens sem sentido";

export function evaluateV2StopLimits(
  config: V2AgentConfig,
  counters: V2Counters,
  message: string,
  opts: { countLoop?: boolean } = {},
): V2StopResult {
  // A detecção de loop soma 1 a cada chamada. O motor avalia os limites em
  // mais de um ponto do turno; só a primeira chamada pode contar, senão a
  // mesma mensagem conta como repetida dentro do próprio turno.
  if (opts.countLoop !== false) detectLoop(config, counters, message);
  if (counters.loopCount >= config.limits.maxLoopCount) {
    return {
      blocksReply: true,
      action: config.limits.nonsenseAction === "handoff" ? "handoff" : "silence",
      reason: "loop detectado",
      warn: config.limits.nonsenseAction !== "handoff" && counters.loopCount === config.limits.maxLoopCount,
    };
  }
  if (shouldStopCourtesy(config, counters)) {
    return { blocksReply: true, action: "none", reason: "limite de respostas de cortesia" };
  }
  if (shouldStopHelpOffer(config, counters)) {
    return { blocksReply: true, action: "none", reason: "limite de ofertas de ajuda" };
  }
  if (shouldStopNonsense(config, counters)) {
    return {
      blocksReply: true,
      action: config.limits.nonsenseAction === "handoff" ? "handoff" : "silence",
      reason: NONSENSE_LIMIT_REASON,
      warn: config.limits.nonsenseAction !== "handoff" && counters.nonsenseMessages === config.limits.nonsenseLimit,
    };
  }
  // Trocas sem avanço: avaliadas pelo motor depois da resposta do modelo
  // (`shouldStopStalled`), não aqui.
  return { blocksReply: false, action: "none", reason: "" };
}
