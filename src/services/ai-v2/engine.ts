/**
 * Motor v2 de processamento de turno.
 * Nenhum domínio de cliente.
 */

import { engineSkipReason, recordAiInboundSkip } from "@/services/ai-v2/inbound-skip";
import { vocabularyOf } from "@/lib/ai-v2/vocabulary";
import { prisma } from "@/lib/prisma";
import { normalizeV2Config } from "@/lib/ai-v2/config";
import type { V2Action, V2AgentConfig, V2CRMContext, V2Destination, V2LLMOutput, V2Owner, V2Stage, V2Theme } from "@/lib/ai-v2/types";
import type { V2ActionResult } from "./actions";
import { applyConfirmationIdentity, buildVariableMap, confirmationIdentityValues, defaultFormatter, renderMessage } from "@/lib/ai-v2/message-render";
import { fieldMasks } from "@/lib/ai-v2/field-mask";
import { createDeal } from "@/services/deals";
import { resolveV2AgentForConversation } from "./agent-resolver";
import { contactPiiOf } from "./pii-echo";
import { loadV2Context, buildAskDealMessage, describeV2ContextForTrace, tryParseDealChoice, type V2LoadedContext } from "./context";
import { detectV2Sentiment, shouldActOnSentiment } from "./sentiment";
import { evaluateV2Rules, isCommandRule, isWithinV2BusinessHours, messageIsRuleCommand, outsideHoursNote } from "./rules";
import { getV2ThemeById } from "./themes";
import { themeTextForSelection, themeThresholds as themeThresholdsOf, agentAskedQuestion, selectV2ThemeSemantic, type V2ThemeSelection } from "./theme-semantic";
import { tryGetAgentApiKey } from "@/services/ai/agent-key";
import { detectV2MediaKinds, evaluateV2Media } from "./media";
import { enrichTurnWithMedia } from "./media-turn";
import { CLIENT_AUDIO_MARK } from "./media-understanding";
import { startOfPeriod } from "./cost-guard";
import { applyVoiceConsent, decideVoice, deliverVoiceReply, speechMatchesReply, stripAudioTags, traceVoiceSkipped, tryGetAgentVoiceKey, spokenVersion, voiceCharsSince, voiceCompanionLine, voiceConfigured, voicePromptSection } from "./voice";
import { isMediaPlaceholderText } from "@/lib/ai-agents/media-placeholder";
import { clientWordsOnly, getMediaTexts, isBareFileName, mediaTextLine, neutralizeMediaMarks, understoodKindOf } from "./media-understanding";
import { callV2LLM } from "./llm";
import { themePromptText } from "./theme-prompt";
import { actionValueAllowed, allowedActionTypes, allowedFlowIdsFor, allowedMessageModelIdsFor, humanRequestSubject, mentionsHumanRequest, normalizeAskOptions, productAllowedByPolicy } from "./action-policy";

export { mentionsHumanRequest };
import { guardV2Output } from "./output-guard";
import { messageModelFilesOnly, messageModelModeFor } from "@/lib/ai-v2/message-model-mode";
import { customSystemMessage, systemMessage } from "@/lib/ai-v2/system-messages";
import { isDeferralText, isShortAckText } from "@/lib/ai-agents/tabulation-classify-policy";
import { isCourtesyOnlyInbound } from "@/services/post-close-return";
import { executeV2Actions, sendV2TextMessage, applyV2ClosureFieldUpdates, v2HumanBehavior, OWNERSHIP_LOST_ERROR } from "./actions";
import { findInheritablePostCloseState, getV2ConversationState, upsertV2ConversationState } from "./state";
import { isCourtesyOnly, scheduleReplyNote } from "./agenda";
import { logV2Turn } from "./log";
import { resolveLoadedVersion, turnSourceOf } from "./version-lineage";
import { noteDecisionDiscard, noteDecisionEligible, noteDecisionMoment, noteDecisionObservation, noteDecisionOperation } from "./decision-record";
import { classifyLlmError, noteTurnError } from "./turn-error";
import { noteV2Fact, peekV2Fact, runWithV2Trace, traceStep, v2TraceWasLogged } from "./trace";
import { evaluateV2StopLimits, parseV2Counters, shouldStopStalled, type V2Counters } from "./limits";
import { answerToPostCloseQuestion, classifyPostCloseMessage, getPostCloseBehavior, isGreetingOnlyMessage, keepOpenOnNewRequest, postCloseHandoffMessage, postCloseQuestion, postCloseShortReply, isExplicitResolution } from "./closure";
import { isConfusionMessage, rephraseAfterConfusion } from "./confusion";
import { announcesTransfer, answersBeforeHandoff, applyNoSourceGuard, conditionalHandoff, explanationClosesTurn, handoffExplanation, promisesReturn, hasContentBeyondQuestion, hasHandoffDestination, noSourceReplyMessage, promisesTeam, safeNoSourceMessage, withoutTrailingQuestion, type V2PrefetchFact } from "./no-source";
import { NONSENSE_LIMIT_REASON } from "./limits";
import { applyV2Tabulation } from "./tabulation";
import { withoutChoiceQuestionAfterSteps, applyReplyEnding, asksClient, classifyReply, effectiveReplyEnding, isGreetingOnlyReply, replyEndingButtons, replyEndingPhrases, withoutReplyEndings } from "./reply-ending";
import { canonSource, hasSearchableQuestion, isNearDuplicateReply, knowledgeChunkTexts, lookupResultTexts, repeatFallback, unsupportedFacts, unsupportedFigures } from "./ground-reply";
import { isAutomatedBusinessReply, productCardSlot, promisesConfirmation, splitReplyBubbles, withoutRepeatedQuestion } from "./conversation-profile";
import { voiceModelInfo } from "./voice-provider";
import { loadPriorV2Summary, summaryEnabled, updateRunningSummary, writeV2Summary, SUMMARY_MESSAGE_TYPE } from "./summary";
import { looksLikeSystemError, saysTriedAndFailed } from "./retry-signal";
import { noticeExplainingFailure } from "./notices";
import { applyBoldPolicy } from "./reply-format";
import { MESSAGE_MODEL_MIN_COVERAGE, MESSAGE_MODEL_REPEATED, announcesSending, introBeforeMaterial, lastV2ResetAt, mediaResendPlan, messageModelCoverage, pickPromisedModelId, recentMediaDeliveries, recentlySentMessageModels, resendWindowStart, saysNotReceived, recentlyAppliedRuleIds, RULE_REPLY_ACTION_TYPES } from "./sent-materials";
import { attachmentsBlockedByResend } from "./material-attachments";
import { buildV2Interactive, matchPendingOption, type V2InteractivePayload } from "./interactive";
import { simpleHandoff } from "./handoff";
import { noReplyReleaseDestination } from "./no-reply-release";
import { handoffTurnRecord, HANDOFF_FAILED, handoffSlaMinutes, type HandoffOutcome } from "./handoff-outcome";
import { gateHandoffDestination } from "./handoff-readiness";
import {
  buildWaitEstimateFact, buildWaitMessage, decideWaitOffer, gateWaitEstimate, readWaitEstimatePolicy, runLaterEffects,
  waitChoiceOf, waitChoiceReply, waitOfferFresh, waitOfferNote, writeWaitNote,
} from "./wait-estimate";
import { destinationFromModelChecked, handoffRoutingOptions, handoffSummaryReason } from "./handoff-options";
import { guardedCollected, sanitizeModelTextActions } from "./model-text-guard";
import { ownershipLossText, readConversationOwnership, readConversationStillUnclaimed, type OwnershipCheck, type OwnershipLoss } from "./ownership-gate";
import { loadWebchatAiContextBlock } from "@/lib/webchat/ai-context";
import { formatCampaignDispatchBlock, hydrateOutboundTemplateContent, loadLastCampaignDispatchContext } from "@/services/ai/campaign-context";
import { dispatchTrackingEnabled, resolveTurnDispatch } from "./dispatch";
import { pickQueueNotice, queuedMessageFor } from "./queue-notice";
import {
  currentV2OnboardingStep,
  isV2OnboardingStepCompleted,
  advanceV2OnboardingState,
  incrementStepAttempt,
  parseV2OnboardingState,
  shouldHandoffOnboardingStep,
} from "./onboarding";
import { loadV2AutomationBridge, mapAutomationVariables, continueV2AutomationOnClose } from "./automation-bridge";
import {
  normalizePhoneDigits,
  phoneMatchesAllowlist,
} from "@/services/ai/phone-allowlist";
import { isAiAttendanceEnabled } from "@/services/ai/attendance-gate";
import { ensureV2AgentSchema } from "./ensure-schema";
import { checkV2CostCap } from "./cost-guard";
import { getLogger } from "@/lib/logger";

const log = getLogger("ai-v2.engine");

function mapV2AutonomyToPrisma(mode: V2AgentConfig["autonomyMode"]): "AUTONOMOUS" | "DRAFT" {
  return mode === "auto" ? "AUTONOMOUS" : "DRAFT";
}

const QUERY_TOOL_NAMES = new Set([
  "search_products",
  "search_crm_records",
  "knowledge_search",
  "list_message_models",
]);

function isEmptyQueryResult(result: unknown): boolean {
  if (result === null || result === undefined) return true;
  if (typeof result !== "object") return false;
  const r = result as Record<string, unknown>;
  if ("total" in r && typeof r.total === "number") return r.total === 0;
  if ("products" in r && Array.isArray(r.products)) return r.products.length === 0;
  if ("contacts" in r || "deals" in r) {
    return (
      (!Array.isArray(r.contacts) || r.contacts.length === 0) &&
      (!Array.isArray(r.deals) || r.deals.length === 0)
    );
  }
  if ("chunks" in r && Array.isArray(r.chunks)) return r.chunks.length === 0;
  if ("models" in r && Array.isArray(r.models)) return r.models.length === 0;
  return false;
}

function allQueryToolResultsEmpty(
  toolCalls: Array<{ toolName: string; result: unknown }> | undefined,
): boolean {
  if (!toolCalls || toolCalls.length === 0) return false;
  const queryCalls = toolCalls.filter((c) => QUERY_TOOL_NAMES.has(c.toolName));
  if (queryCalls.length === 0) return false;
  return queryCalls.every((c) => isEmptyQueryResult(c.result));
}

/** Registra que este agente passou a mensagem em curso adiante (cadeia do turno). */
function rememberChainAgent(counters: V2Counters, agentId: string): void {
  counters.chainAgentIds = [...new Set([...(counters.chainAgentIds ?? []), agentId])];
}

export function resolveHandoffDestination(
  config: V2AgentConfig,
  destination: V2Destination,
  counters: V2Counters,
  selfAgentId?: string,
): V2Destination {
  // Destino é o próprio agente (assunto/regra apontando para ele mesmo):
  // transferir para si copiava o turno, respondia de novo e transferia de
  // novo até o teto — duas respostas iguais, dois resumos, e só então a
  // equipe. Vale o destino padrão; se ele também for o próprio agente, o
  // departamento.
  // Devolver para o agente que acabou de passar a conversa (A → B → A):
  // ping-pong até o teto, com aviso e resumo a cada volta. Vale o destino
  // padrão — ou o departamento, se o padrão for um dos dois.
  if (destination.type === "ai_agent" && destination.id && counters.receivedFromAgentId && destination.id === counters.receivedFromAgentId) {
    const fallback = config.handoff.defaultDestination;
    const bounces = fallback.type === "ai_agent" && (fallback.id === counters.receivedFromAgentId || fallback.id === selfAgentId);
    const next: V2Destination = bounces ? { type: "department" } : fallback;
    traceStep("transferência", `Destino é o agente que acabou de passar a conversa → ${next.type}${next.id ? ` (${next.id})` : ""}`);
    return next;
  }
  if (destination.type === "ai_agent" && selfAgentId && destination.id === selfAgentId) {
    const fallback = config.handoff.defaultDestination;
    const next: V2Destination = fallback.type === "ai_agent" && fallback.id === selfAgentId ? { type: "department" } : fallback;
    traceStep("transferência", `Destino é o próprio agente → ${next.type}${next.id ? ` (${next.id})` : ""}`);
    return next;
  }
  // Ciclo na mesma mensagem (A → B → C → A): agente que já cuidou desta
  // mensagem não a recebe de novo; vale o destino padrão — ou o
  // departamento, se o padrão também já passou por ela. Sem teto numérico:
  // cadeia legítima pode ser longa, e o cliente mudar de assunto não gasta
  // cota (antes contava a vida do ticket e caía no padrão em silêncio).
  const chain = counters.chainAgentIds ?? [];
  if (destination.type === "ai_agent" && destination.id && chain.includes(destination.id)) {
    const fallback = config.handoff.defaultDestination;
    const next: V2Destination = fallback.type === "ai_agent" && fallback.id && chain.includes(fallback.id) ? { type: "department" } : fallback;
    traceStep("transferência", `Ciclo entre agentes de IA nesta mensagem (o destino já cuidou dela) → ${next.type}${next.id ? ` (${next.id})` : ""}`);
    return next;
  }
  return destination;
}

export type V2TurnInput = {
  conversationId: string;
  channel: "meta" | "baileys" | string;
  userMessage: string;
  messageType?: string;
  turnId?: string;
  /**
   * Organização do turno. Permite gravar `engine_conversation_not_found` em
   * `ai_inbound_skips` mesmo quando a conversa não existe mais.
   */
  organizationId?: string | null;
  /** Mensagens do cliente neste turno (áudio/imagem viram texto a partir delas). */
  messageIds?: string[];
  /** Tentativas anteriores deste turno (0 = primeira). */
  attempt?: number;
  /** Momento do claim do turno: prova de posse antes de cada envio. */
  claimedAt?: Date | null;
};

/** Motivos de envio barrado que significam "uma pessoa assumiu a conversa". */
const HUMAN_TOOK_OVER = new Set(["unassigned", "assignee_changed", "assignee_not_ai", "human_replied_during_run", "human_last_outbound"]);

/** O agente de IA de destino recebe conversas em modo transparente (sem se apresentar). */
async function aiAgentReceivesTransparently(agentConfigId: string): Promise<boolean> {
  try {
    const row = await (prisma as unknown as {
      aIAgentConfig: { findUnique: (args: unknown) => Promise<{ simpleConfig?: unknown } | null> };
    }).aIAgentConfig.findUnique({ where: { id: agentConfigId }, select: { simpleConfig: true } });
    const entry = (row?.simpleConfig as { entry?: { onAiTransfer?: unknown } } | null | undefined)?.entry;
    return entry?.onAiTransfer === "continue";
  } catch {
    return false;
  }
}

export type V2TurnResult = {
  sentReply?: string;
  handoff: boolean;
  closed: boolean;
  error?: string;
};

const STAGES_ORDERED: V2Stage[] = ["idle", "confirming", "identifying", "active", "closed"];

/** Mídia que veio junto com texto e ficou de fora ("pedir texto"). */
const MEDIA_IGNORED_NOTE: Record<string, string> = {
  audio: "[O cliente também mandou um áudio, que não dá para ouvir por aqui: responda o texto e avise em uma frase curta que só consegue ler mensagens escritas.]",
  image: "[O cliente também mandou uma imagem, que não dá para ver por aqui: responda o texto e avise em uma frase curta que não consegue abrir imagens.]",
  document: "[O cliente também mandou um documento, que não dá para abrir por aqui: responda o texto e avise em uma frase curta que não consegue abrir arquivos.]",
};

const MEDIA_ASK_TEXT_DEFAULT: Record<string, string> = {
  audio: "Não consigo ouvir áudios por aqui. Pode me escrever o que precisa?",
  image: "Não consigo ver imagens por aqui. Pode me escrever o que aparece nela?",
  document: "Não consigo abrir arquivos por aqui. Pode me escrever o que precisa?",
};
/**
 * Aviso de transferência para pessoas com o horário da equipe, quando a
 * transferência acontece fora dele (feriado, pausa, fim do expediente). Só
 * a transferência pedida pelo modelo levava o horário; identificação, atalho,
 * mídia e as outras saíam sem ele e o cliente esperava como se alguém fosse
 * responder agora. Para outro agente de IA não vale: ele responde.
 */
function withTeamHours(message: string, config: V2AgentConfig, destinationType: string | undefined): string {
  if (destinationType === "ai_agent") return message;
  const note = outsideHoursNote(config);
  if (!note || message.includes(note)) return message;
  return [message.trim(), note].filter(Boolean).join("\n\n");
}

const MEDIA_NOT_UNDERSTOOD_DEFAULT: Record<string, string> = {
  audio: "Não consegui entender o seu áudio. Pode me escrever o que precisa?",
  image: "Não consegui ler a sua imagem. Pode me escrever o que aparece nela?",
  document: "Não consegui ler esse arquivo. Pode me mandar um print da parte com a dúvida ou escrever o que precisa?",
};

function ownerToPrisma(owner: V2Owner): string {
  return owner === "automation" ? "automation" : owner;
}

function prismaToOwner(raw: string): V2Owner {
  if (raw === "pessoa") return "pessoa";
  if (raw === "automation") return "automation";
  if (raw === "ninguem") return "ninguem";
  return "agente";
}

async function loadAgentConfig(agentConfigId: string): Promise<{ config: V2AgentConfig; active: boolean; versionId?: string; rawConfig: unknown; organizationId?: string } | null> {
  const row = await (prisma as unknown as {
    aIAgentConfig: {
      findUnique: (args: { where: { id: string }; select: { simpleConfig: boolean; id: boolean; active: boolean; organizationId: boolean } }) => Promise<{ id: string; simpleConfig: unknown; active: boolean; organizationId?: string } | null>;
    };
  }).aIAgentConfig.findUnique({
    where: { id: agentConfigId },
    select: { id: true, simpleConfig: true, active: true, organizationId: true },
  });
  if (!row || !row.simpleConfig) return null;
  try {
    const config = normalizeV2Config(row.simpleConfig);
    // `versionId` é o campo antigo (id do agente), mantido para quem já o lê.
    // A versão publicada realmente carregada vai em `facts.loadedVersion`.
    return { config, active: row.active ?? true, versionId: row.id, rawConfig: row.simpleConfig, organizationId: row.organizationId };
  } catch (err) {
    log.error({ err }, "[ai-v2] invalid config");
    return null;
  }
}

async function getConversationContact(conversationId: string): Promise<string | null> {
  const conv = await (prisma as unknown as {
    conversation: {
      findUnique: (args: { where: { id: string }; select: { contactId: boolean } }) => Promise<{ contactId: string | null } | null>;
    };
  }).conversation.findUnique({
    where: { id: conversationId },
    select: { contactId: true },
  });
  return conv?.contactId ?? null;
}

async function getConversationPhone(conversationId: string): Promise<string | null> {
  const conv = await (prisma as unknown as {
    conversation: {
      findUnique: (args: {
        where: { id: string };
        select: { contact: { select: { phone: boolean } } };
      }) => Promise<{ contact: { phone: string | null } | null } | null>;
    };
  }).conversation.findUnique({
    where: { id: conversationId },
    select: { contact: { select: { phone: true } } },
  });
  return conv?.contact?.phone ?? null;
}

function isPhoneAllowed(config: V2AgentConfig, phone: string | null): boolean {
  const allowed = config.allowedPhoneNumbers ?? [];
  if (allowed.length === 0) return true;
  if (!phone) return false;
  const allowSet = new Set(allowed.map((a) => normalizePhoneDigits(a)).filter(Boolean));
  return phoneMatchesAllowlist(phone, allowSet);
}

function mergeCollectedVariables(
  existing: Record<string, unknown>,
  collected: Record<string, string>,
): Record<string, unknown> {
  return { ...existing, ...collected };
}

/** O agente (bot) já mandou alguma mensagem ao cliente nesta conversa. */
async function agentAlreadySpoke(conversationId: string): Promise<boolean> {
  try {
    const row = await (prisma as unknown as {
      message: { findFirst: (args: unknown) => Promise<{ id: string } | null> };
    }).message.findFirst({
      where: { conversationId, direction: "out", isPrivate: false, authorType: "bot", messageType: { notIn: ["note", SUMMARY_MESSAGE_TYPE] } },
      select: { id: true },
    });
    return !!row;
  } catch {
    return false;
  }
}

/**
 * As mensagens do turno chegaram antes da última resposta do agente: o
 * turno anterior (que rodava quando elas chegaram) já respondeu.
 */
async function arrivedBeforeLastReply(conversationId: string, messageIds: string[] | undefined): Promise<boolean> {
  if (!messageIds?.length) return false;
  try {
    const db = prisma as unknown as {
      message: {
        findMany: (args: unknown) => Promise<Array<{ createdAt: Date }>>;
        findFirst: (args: unknown) => Promise<{ id: string } | null>;
      };
    };
    const own = await db.message.findMany({ where: { id: { in: messageIds } }, select: { createdAt: true } });
    if (own.length === 0) return false;
    const last = new Date(Math.max(...own.map((m) => new Date(m.createdAt).getTime())));
    // Só resposta que chegou ao cliente: nota interna, resumo da
    // transferência entre agentes e evento de sistema não respondem nada.
    // O resumo gravado na transferência Pré → Pós contava como resposta e o
    // "oi" do cliente ficava sem nenhuma.
    const reply = await db.message.findFirst({
      where: {
        conversationId,
        direction: "out",
        isPrivate: false,
        authorType: { in: ["bot", "human"] },
        messageType: { notIn: ["note", SUMMARY_MESSAGE_TYPE] },
        createdAt: { gt: last },
      },
      select: { id: true },
    });
    return !!reply;
  } catch {
    return false;
  }
}

/**
 * Depois das mensagens deste turno o cliente mandou outra (com conteúdo) e
 * ela já foi respondida. É o turno copiado na transferência entre agentes
 * (ou reenfileirado) rodando depois do turno da mensagem seguinte:
 * responder a antiga agora manda a mesma resposta duas vezes.
 */
async function conversationMovedOn(conversationId: string, messageIds: string[] | undefined): Promise<boolean> {
  if (!messageIds?.length) return false;
  try {
    const db = prisma as unknown as {
      message: {
        findMany: (args: unknown) => Promise<Array<{ createdAt?: Date; content?: string | null; messageType?: string | null }>>;
        findFirst: (args: unknown) => Promise<{ id: string } | null>;
      };
    };
    const own = await db.message.findMany({ where: { id: { in: messageIds } }, select: { createdAt: true } });
    if (own.length === 0) return false;
    const last = new Date(Math.max(...own.map((m) => new Date(m.createdAt ?? 0).getTime())));
    const newer = await db.message.findMany({
      where: { conversationId, direction: "in", id: { notIn: messageIds }, createdAt: { gt: last } },
      select: { createdAt: true, content: true, messageType: true },
      orderBy: { createdAt: "asc" },
      take: 5,
    });
    const first = newer.find((m) => !isCourtesyOnlyInbound(m.content, m.messageType));
    if (!first?.createdAt) return false;
    const reply = await db.message.findFirst({
      where: {
        conversationId,
        direction: "out",
        isPrivate: false,
        authorType: { in: ["bot", "human"] },
        messageType: { notIn: ["note", SUMMARY_MESSAGE_TYPE] },
        createdAt: { gt: first.createdAt },
      },
      select: { id: true },
    });
    return !!reply;
  } catch {
    return false;
  }
}

/** Mensagem sem pedido: "?", "oi", "alô", "não entendi". */
export function isFillerMessage(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  // "alô?" / "ei": chamando atenção, sem pedido.
  if (/^(?:al[oô]+|ei+|hey)[\s?!.…]*$/i.test(t)) return true;
  return /^[\s?!.…]+$/.test(t) || isGreetingOnlyMessage(t) || isConfusionMessage(t, { includeState: false });
}

/** Tipos das mensagens do turno, em ordem (o turno junta várias bolhas). */
async function turnMessageTypes(messageIds: string[] | undefined): Promise<string[]> {
  if (!messageIds?.length) return [];
  try {
    const db = prisma as unknown as {
      message: { findMany: (args: unknown) => Promise<Array<{ messageType?: string | null }>> };
    };
    const rows = await db.message.findMany({
      where: { id: { in: messageIds }, direction: "in" },
      select: { messageType: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((r) => r.messageType ?? "").filter(Boolean);
  } catch {
    return [];
  }
}

/** Resposta que traz um e-mail ou um número com cara de documento. */
export function looksLikeIdentification(text: string): boolean {
  return /[^\s@]+@[^\s@]+\.[^\s@]+/.test(text) || (text.match(/\d/g)?.length ?? 0) >= 5;
}

/** Texto que o webhook grava para a resposta de um WhatsApp Flow (`parse-flow-response.ts`, `handler.ts`). */
export function isFlowFormReplyText(text: string): boolean {
  return /^\s*(📋\s*)?\*?resposta do formul/i.test(text);
}

/** Chegou mensagem do cliente depois das deste turno. */
/**
 * O cliente clicou de novo na mesma opção que acabou de responder (clique
 * duplo, ou a pergunta saiu em dobro e ele respondeu às duas). O agente já
 * respondeu ao primeiro clique: o segundo não vira turno. Antes o modelo
 * "confirmava de novo" e refazia a pergunta seguinte.
 */
async function isRepeatedInteractiveReply(conversationId: string, text: string, messageIds: string[] | undefined): Promise<boolean> {
  // Resposta de formulário (Flow) nunca é clique duplo: reenviar o mesmo
  // formulário é resposta ao "preencha de novo" do agente (DNAWORK #82167,
  // CEP errado reenviado igual ficava sem resposta).
  if (isFlowFormReplyText(text)) return false;
  try {
    const db = prisma as unknown as {
      message: { findMany: (args: unknown) => Promise<Array<{ direction: string; content: string | null; messageType: string | null }>> };
    };
    const rows = await db.message.findMany({
      where: { conversationId, isPrivate: false, ...(messageIds?.length ? { id: { notIn: messageIds } } : {}) },
      orderBy: { createdAt: "desc" },
      take: 3,
      select: { direction: true, content: true, messageType: true },
    });
    if (rows.length < 2 || rows[0].direction !== "out") return false;
    const prevIn = rows.find((r) => r.direction === "in");
    if (!prevIn || (prevIn.messageType ?? "").toLowerCase() !== "interactive") return false;
    const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
    return fold(prevIn.content ?? "") === fold(text) && fold(text).length > 0;
  } catch {
    return false;
  }
}

/**
 * O agente anterior já respondeu a esta mesma mensagem (turno copiado na
 * transferência entre agentes). Um atalho de palavra-chave do agente novo
 * mandava a resposta fixa em cima da resposta do anterior.
 */
/**
 * O agente que passou a conversa avisou o cliente ao transferir (o turno de
 * transferência dele tem texto)? Transferência transparente não avisa: aí
 * este agente precisa avisar, senão o cliente vai para a equipe sem saber.
 * Sem registro, mantém o comportamento anterior (considera avisado).
 */
async function previousAgentAnnouncedTransfer(conversationId: string, previousAgentId: string | null | undefined): Promise<boolean> {
  if (!previousAgentId) return true;
  try {
    const t = await (prisma as unknown as {
      aISimpleTurnLog: { findFirst: (args: unknown) => Promise<{ reply: string | null } | null> };
    }).aISimpleTurnLog.findFirst({
      where: { conversationId, agentId: previousAgentId, handoff: true },
      orderBy: { createdAt: "desc" },
      select: { reply: true },
    });
    // Texto qualquer não é aviso: o anterior mandou um passo a passo (o
    // aviso tinha sido tirado da resposta) e este transferia calado.
    return !t || (!!t.reply?.trim() && announcesTransfer(t.reply));
  } catch {
    return true;
  }
}

/**
 * Atalho por palavra-chave com resposta fixa numa mensagem longa (35+
 * palavras) que traz vários pedidos: a palavra é um detalhe, não o assunto.
 * Atalho que transfere ou tem outra condição continua valendo.
 */
export function shortcutTooNarrowFor(rule: { conditions?: Array<{ type: string }>; actions: Array<{ type: string }> }, message: string): boolean {
  const byKeyword = (rule.conditions ?? []).some((c) => c.type === "keywords");
  const replyOnly = rule.actions.every((a) => RULE_REPLY_ACTION_TYPES.has(a.type) || a.type === "add_tag" || a.type === "set_variable");
  if (!byKeyword || !replyOnly) return false;
  const words = message.trim().split(/\s+/).filter(Boolean).length;
  const asks = (message.match(/\?/g) ?? []).length + message.split(/[.!]\s+|\n+/).filter((p) => p.trim().split(/\s+/).length >= 4).length;
  return words >= 35 && asks >= 2;
}

async function inboundAlreadyAnswered(conversationId: string, messageIds: string[] | undefined): Promise<boolean> {
  if (!messageIds?.length) return false;
  try {
    const db = prisma as unknown as {
      message: {
        findMany: (args: unknown) => Promise<Array<{ createdAt: Date }>>;
        findFirst: (args: unknown) => Promise<{ id: string } | null>;
      };
    };
    const own = await db.message.findMany({ where: { id: { in: messageIds } }, select: { createdAt: true } });
    if (own.length === 0) return false;
    const last = new Date(Math.max(...own.map((m) => new Date(m.createdAt).getTime())));
    // Só fala de agente/pessoa conta: evento da linha do tempo e resumo
    // interno não são resposta.
    const reply = await db.message.findFirst({
      where: {
        conversationId,
        direction: "out",
        isPrivate: false,
        authorType: { in: ["bot", "human"] },
        messageType: { notIn: ["note", SUMMARY_MESSAGE_TYPE] },
        createdAt: { gt: last },
      },
      select: { id: true },
    });
    return !!reply;
  } catch {
    return false;
  }
}

/**
 * Chegou mensagem nova do cliente depois das deste turno? Agradecimento/ok
 * curto não conta: um "obrigada" à mensagem de transferência não muda a
 * dúvida — descartar a resposta por causa dele deixava o cliente sem
 * resposta nenhuma (o turno do "obrigada" só respondia "por nada").
 */
async function newerInboundArrived(conversationId: string, messageIds: string[] | undefined): Promise<boolean> {
  if (!messageIds?.length) return false;
  try {
    const db = prisma as unknown as {
      message: {
        findMany: (args: unknown) => Promise<Array<{ createdAt?: Date; content?: string | null; messageType?: string | null }>>;
      };
    };
    const own = await db.message.findMany({ where: { id: { in: messageIds } }, select: { createdAt: true } });
    if (own.length === 0) return false;
    const last = new Date(Math.max(...own.map((m) => new Date(m.createdAt ?? 0).getTime())));
    const newer = await db.message.findMany({
      where: { conversationId, direction: "in", id: { notIn: messageIds }, createdAt: { gt: last } },
      select: { content: true, messageType: true },
      orderBy: { createdAt: "asc" },
      take: 5,
    });
    return newer.some((m) => !isCourtesyOnlyInbound(m.content, m.messageType));
  } catch {
    return false;
  }
}


/** Conversa transferida esperando atendente (pendência de distribuição aberta). */
async function isWaitingInQueue(conversationId: string): Promise<boolean> {
  try {
    const pending = await (prisma as unknown as {
      distributionPending: { findFirst: (args: unknown) => Promise<{ id: string } | null> };
    }).distributionPending.findFirst({
      where: { status: "PENDING", conversationId },
      select: { id: true },
    });
    return !!pending;
  } catch {
    return false;
  }
}

/**
 * Pendência de fila aberta a partir do momento dado (a transferência do
 * outro agente para pessoa): a conversa está na fila de pessoas, não foi
 * passada entre agentes. Pendência antiga, sem data ou anterior, não conta.
 */
async function queuedSince(conversationId: string, since: Date | undefined): Promise<boolean> {
  if (!since) return false;
  try {
    const pending = await (prisma as unknown as {
      distributionPending: { findFirst: (args: unknown) => Promise<{ id: string; createdAt?: Date | string | null } | null> };
    }).distributionPending.findFirst({
      where: { status: "PENDING", conversationId },
      select: { id: true, createdAt: true },
    });
    if (!pending?.createdAt) return false;
    return new Date(pending.createdAt).getTime() >= new Date(since).getTime() - 5_000;
  } catch {
    return false;
  }
}

/** Departamento atual da conversa (fila em que ela espera). */
async function conversationDepartmentId(conversationId: string): Promise<string | null> {
  try {
    const row = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { departmentId: true } }) as { departmentId?: string | null } | null;
    return row?.departmentId ?? null;
  } catch {
    return null;
  }
}

/** Campos nativos do negócio: não dizem o que a pessoa quer (curso, produto, plano). */
const NATIVE_DEAL_CONTEXT_KEYS = new Set([
  "id", "number", "title", "value", "status", "stage", "stageId", "stageName", "pipeline", "pipelineId",
  "owner", "ownerId", "ownerName", "expectedClose", "lostReason", "source", "createdAt", "updatedAt",
]);

/**
 * Campo personalizado do negócio, configurado em "Dados do negócio" e já
 * preenchido (ex.: curso de inscrição vindo do formulário): a pessoa já
 * disse o que quer. Devolve o rótulo do primeiro, ou null.
 */
export function knownInterestFromDeal(config: V2AgentConfig, dealRaw: Record<string, unknown> | null | undefined): string | null {
  if (!dealRaw) return null;
  for (const f of config.contextFields?.deal ?? []) {
    if (NATIVE_DEAL_CONTEXT_KEYS.has(f.key)) continue;
    if (!f.permissions?.includes("read") && !f.permissions?.includes("cite")) continue;
    const v = dealRaw[f.key];
    if (v != null && String(v).trim()) return f.label || f.key;
  }
  return null;
}

/** A mensagem chegou de um anúncio Click-to-WhatsApp (referral da Meta): o assunto já vem do anúncio. */
async function inboundCameFromAd(messageIds: string[] | undefined): Promise<boolean> {
  if (!messageIds?.length) return false;
  try {
    const rows = (await prisma.message.findMany({
      where: { id: { in: messageIds } },
      select: { referral: true },
    })) as Array<{ referral?: unknown }> | undefined;
    return (rows ?? []).some((r) => r?.referral != null && typeof r.referral === "object");
  } catch {
    return false;
  }
}

/** Devolve a conversa à fila: sem responsável IA, como no handoff. */
async function releaseToQueue(conversationId: string): Promise<void> {
  await (prisma as unknown as {
    conversation: { updateMany: (args: unknown) => Promise<unknown> };
  }).conversation.updateMany({
    where: { id: conversationId, assignedTo: { type: "AI" } },
    data: { assignedToId: null },
  }).catch(() => undefined);
}

/**
 * "Responder enquanto espera na fila" com a conversa sem responsável: o
 * agente pega a conversa só se ninguém pegou (o envio confere o responsável).
 */
async function claimQueuedConversationForTurn(conversationId: string, agentUserId: string): Promise<boolean> {
  try {
    const res = await (prisma as unknown as {
      conversation: { updateMany: (args: unknown) => Promise<{ count: number }> };
    }).conversation.updateMany({
      where: { id: conversationId, assignedToId: null },
      data: { assignedToId: agentUserId },
    });
    return res.count > 0;
  } catch {
    return false;
  }
}

/**
 * Fim do turno que respondeu com a conversa na fila: ela volta para a fila
 * (sem responsável IA) e o dono continua "pessoa". Se uma pessoa pegou a
 * conversa durante o turno, nada muda; se o turno encerrou o atendimento, o
 * estado de encerramento fica como está.
 */
export async function returnQueuedConversationAfterTurn(conversationId: string): Promise<void> {
  const db = prisma as unknown as {
    conversation: { findUnique: (args: unknown) => Promise<{ closedAt: Date | null } | null> };
    aISimpleConversationState: { updateMany: (args: unknown) => Promise<unknown> };
  };
  try {
    const conv = await db.conversation.findUnique({ where: { id: conversationId }, select: { closedAt: true } });
    if (conv?.closedAt) return;
    await db.aISimpleConversationState.updateMany({
      where: { conversationId, owner: "agente", stage: { not: "closed" } },
      data: { owner: "pessoa" },
    });
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : err, conversationId }, "[ai-v2] dono da conversa na fila não voltou para pessoa");
  }
  await releaseToQueue(conversationId);
}

/** Aviso do "avisar e silenciar". Usa a mensagem de escopo quando configurada. */
function stopWarning(config: V2AgentConfig, reason: string): string {
  if (reason === "loop detectado") return systemMessage(config, "loopWarning");
  return config.scope?.message || "Aqui eu só consigo ajudar com o atendimento. Quando precisar de algo sobre isso, é só me chamar.";
}

/** Uma linha para o rastro: o que o modelo consultou e o que voltou. */
export function describeToolCall(call: { toolName: string; args: unknown; result: unknown }): string {
  const args = (call.args ?? {}) as { query?: unknown };
  const query = typeof args.query === "string" ? ` "${args.query}"` : "";
  const raw = (call.result ?? {}) as Record<string, unknown>;
  if (raw.ok === false) return `${call.toolName}${query} → erro: ${String(raw.error ?? "")}`;
  // Repetição devolvida pelo governador: o resultado vem dentro de
  // `previousResult`. O rastro dizia "nada encontrado" com o produto achado.
  const replayed = raw.alreadyAttempted === true && raw.previousResult && typeof raw.previousResult === "object";
  const r = (replayed ? raw.previousResult : raw) as Record<string, unknown>;
  const tag = replayed ? " (repetida: resultado da chamada anterior)" : "";
  const names = (list: unknown, key: string) =>
    Array.isArray(list) ? (list as Array<Record<string, unknown>>).map((i) => String(i[key] ?? "?")) : [];
  let found: string[] = [];
  if (call.toolName === "knowledge_search") found = [...new Set(names(r.chunks, "docTitle"))];
  else if (call.toolName === "search_products") found = names(r.products, "name");
  else if (call.toolName === "list_message_models") found = names(r.models, "name");
  else if (call.toolName === "search_crm_records") {
    found = [...names(r.contacts, "name"), ...names(r.deals, "title")];
  }
  return `${call.toolName}${query} → ${found.length ? found.join(", ") : "nada encontrado"}${tag}`;
}

/** Variáveis gravadas por ações `set_variable` bem-sucedidas. */
function variablesFromActions(results: V2ActionResult[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const r of results) {
    if (r.action.type !== "set_variable" || !r.ok) continue;
    const key = typeof r.key === "string" ? r.key.trim() : "";
    if (key) out[key] = r.value;
  }
  return out;
}

function messageVariables(config: V2AgentConfig, context: V2CRMContext): Record<string, unknown> {
  return buildVariableMap(
    config.variables,
    context.contact,
    context.selectedDeal,
    context.contactRaw,
    context.selectedDealRaw,
    config,
  );
}

/**
 * Turno do motor v2 com rastro: cada decisão vira um passo no log do turno
 * (tela de conversas de teste e diagnóstico de erro). Turno que termina sem
 * gravar log (agente inativo, fora da lista de teste…) grava um registro
 * com o motivo — senão a conversa de teste mostraria um buraco.
 */
export async function processV2Turn(input: V2TurnInput): Promise<V2TurnResult> {
  return runWithV2Trace(async () => {
    traceStep("entrada", `Mensagem recebida (${input.messageType ?? "texto"})`);
    let result: V2TurnResult;
    try {
      result = await processV2TurnInner(input);
    } finally {
      // Respondeu com a conversa na fila: ela volta para a fila mesmo se o
      // turno falhou no meio.
      if (peekV2Fact("answerWhileQueued")) await returnQueuedConversationAfterTurn(input.conversationId);
    }
    if (result.error && !v2TraceWasLogged()) {
      traceStep("parada", `Turno encerrado sem resposta: ${result.error}`);
      await logTurnWithoutResponse(input, result.error).catch(() => {});
    }
    return result;
  });
}

async function logTurnWithoutResponse(input: V2TurnInput, error: string): Promise<void> {
  const conv = await (prisma as unknown as {
    conversation: {
      findUnique: (args: unknown) => Promise<{
        organizationId: string;
        assignedTo?: { aiAgentConfig?: { id: string } | null } | null;
      } | null>;
    };
  }).conversation.findUnique({
    where: { id: input.conversationId },
    select: { organizationId: true, assignedTo: { select: { aiAgentConfig: { select: { id: true } } } } },
  });
  const agentId = conv?.assignedTo?.aiAgentConfig?.id;
  if (!conv || !agentId) {
    recordAiInboundSkip({
      organizationId: conv?.organizationId ?? input.organizationId ?? null,
      conversationId: input.conversationId,
      reason: engineSkipReason(error),
      detail: { turnId: input.turnId ?? null },
    });
    return;
  }
  await logV2Turn({
    organizationId: conv.organizationId,
    conversationId: input.conversationId,
    agentId,
    turnId: input.turnId,
    inboundText: input.userMessage,
    crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } } as V2CRMContext,
    prompt: "",
    executedActions: [],
    discardedActions: [],
    handoff: false,
    error,
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    owner: "agente",
    stage: "idle",
  });
}

async function processV2TurnInner(input: V2TurnInput): Promise<V2TurnResult> {
  const startedAt = Date.now();
  // DEV não aplica migrations no deploy: garante draftConfig e
  // collectedVariables antes de tocar no estado da conversa.
  try {
    await ensureV2AgentSchema();
  } catch (err) {
    log.error({ err }, "[ai-v2] ensureV2AgentSchema falhou");
  }
  const resolved = await resolveV2AgentForConversation(input.conversationId);
  if (!resolved) {
    return { handoff: false, closed: false, error: "No v2 agent assigned" };
  }

  traceStep("agente", resolved.wasAssigned
    ? "Conversa estava sem responsável e foi atribuída ao agente agora"
    : "Conversa já estava com o agente");
  const agent = await loadAgentConfig(resolved!.agentConfigId);
  if (!agent) {
    return { handoff: false, closed: false, error: "Agent config not found or invalid" };
  }
  if (!agent.active) {
    return { handoff: false, closed: false, error: "Agent inactive" };
  }
  const config = agent.config;
  // Linhagem (E1.1): a versão publicada que ESTE turno carregou, do agente que
  // responde agora — nunca a do estado da conversa, que fica presa ao primeiro
  // agente depois de uma transferência e a conversas antigas. E o rótulo de
  // produção ou teste, anotado antes de qualquer saída antecipada.
  noteV2Fact("source", turnSourceOf(config));
  noteDecisionOperation(config);
  noteV2Fact("loadedVersion", await resolveLoadedVersion({
    agentId: resolved.agentConfigId,
    organizationId: agent.organizationId,
    rawConfig: agent.rawConfig,
    basis: "loaded_in_turn",
  }));
  void import("@/services/ai/knowledge-docs")
    .then(({ healLegacyKnowledgeDocs }) => healLegacyKnowledgeDocs(resolved.agentConfigId))
    .catch(() => undefined);

  const contactId = await getConversationContact(input.conversationId) ?? undefined;
  if (!contactId) {
    return { handoff: false, closed: false, error: "Conversation without contact" };
  }

  // Kill-switch da org: mesmo comportamento do v1 (inbox-handler) — não
  // responde e manda o ticket para a distribuição humana.
  if (!(await isAiAttendanceEnabled())) {
    const { maybeDistributeNewInboundTicket } = await import("@/services/distribution");
    await maybeDistributeNewInboundTicket({
      conversationId: input.conversationId,
      contactId,
      assignedToId: resolved.userId,
    });
    return { handoff: false, closed: false, error: "AI attendance disabled" };
  }

  // Filtro de números de teste: se a config restringe telefones, ignora
  // qualquer outro número mesmo com agente ativo/canal vinculado.
  const phone = await getConversationPhone(input.conversationId);
  if (!isPhoneAllowed(config, phone)) {
    return { handoff: false, closed: false, error: "Phone number not in allowed test list" };
  }
  // Fase de teste (lista de números) = conversa de teste; sem lista, produção.
  // O rótulo (`facts.source`) já foi anotado logo depois da carga do agente.

  // Resolver org pela conversa
  const convOrg = await (prisma as unknown as {
    conversation: {
      findUnique: (args: { where: { id: string }; select: { organizationId: boolean } }) => Promise<{ organizationId: string } | null>;
    };
  }).conversation.findUnique({
    where: { id: input.conversationId },
    select: { organizationId: true },
  });
  if (!convOrg) return { handoff: false, closed: false, error: "Conversation not found" };
  const orgId = convOrg.organizationId;

  // Nova tentativa do mesmo turno depois de uma falha: se a anterior já tinha
  // respondido (o erro veio depois do envio), não responde de novo — o
  // cliente recebia duas respostas, às vezes diferentes.
  if ((input.attempt ?? 0) > 0 && (await arrivedBeforeLastReply(input.conversationId, input.messageIds))) {
    traceStep("entrada", `Tentativa ${(input.attempt ?? 0) + 1} deste turno: a anterior já respondeu antes de falhar → não repete`);
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage,
      crmContext: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
      prompt: "", executedActions: [], discardedActions: [{ type: "no_reply", reason: "already replied in a previous attempt" } as any],
      handoff: false, latencyMs: Date.now() - startedAt, inputTokens: 0, outputTokens: 0, owner: "agente", stage: "active",
    }).catch(() => undefined);
    return { handoff: false, closed: false };
  }

  // Posse do turno: o sweeper devolve para a fila um turno que passou do
  // teto de tempo e outro processo o reprocessa. Quem perdeu a posse para de
  // enviar (senão o cliente recebia a resposta dos dois).
  const ownsTurn = async (): Promise<boolean> => {
    if (!input.turnId || !input.claimedAt) return true;
    try {
      const row = await (prisma as unknown as {
        conversationTurn: { findUnique: (args: unknown) => Promise<{ status: string; claimedAt: Date | null } | null> };
      }).conversationTurn.findUnique({ where: { id: input.turnId }, select: { status: true, claimedAt: true } });
      if (!row) return true;
      return row.status === "PROCESSING" && !!row.claimedAt && new Date(row.claimedAt).getTime() === new Date(input.claimedAt).getTime();
    } catch {
      return true;
    }
  };
  // Resumo para a equipe antes de transferir (quando ligado): quem recebe
  // a conversa — pessoa ou outro agente — lê o que já aconteceu.
  const summarizeBeforeHandoff = (destination: { type: string }, tabulation?: string | null) =>
    writeV2Summary({
      organizationId: orgId,
      conversationId: input.conversationId,
      contactId,
      agentId: resolved!.agentConfigId,
      config,
      moment: "transfer",
      reason: handoffSummaryReason(destination as V2Destination, config),
      tabulation,
    });

  // Uma pessoa assumiu a conversa durante o turno: o agente para de enviar,
  // não transfere e não manda materiais.
  let humanTookOver = false;

  // Posse da conversa, lida do banco sem cache imediatamente antes de CADA
  // efeito do turno (envio, ação, transferência, encerramento, gravação de
  // campo, agendamento). `ownsTurn` só diz de quem é o TURNO na fila; quem é
  // o responsável pela CONVERSA muda quando uma pessoa assume (D2). Perdida a
  // posse por um motivo definitivo, ela fica perdida: o turno para sem efeito.
  // Falha de leitura bloqueia o efeito mas não condena o resto do turno.
  let ownershipLost: OwnershipLoss | null = null;
  // Última conferência que falhou por erro de leitura (não por pessoa que assumiu): o registro diz "unverified".
  let lastGateUnverified = false;
  const skipReason = (): string => (lastGateUnverified && !ownershipLost ? "unverified" : "human took over");
  const ownershipGate = async (effect: string): Promise<OwnershipCheck> => {
    if (ownershipLost) return { ok: false, reason: ownershipLost };
    let check: OwnershipCheck;
    if (!(await ownsTurn())) check = { ok: false, reason: "turn_reclaimed" };
    else check = await readConversationOwnership({ conversationId: input.conversationId, agentUserId: resolved!.userId, since: new Date(startedAt) });
    lastGateUnverified = !check.ok && check.reason === "unverified";
    if (check.ok) return check;
    if (check.reason !== "unverified") ownershipLost = check.reason;
    if (check.reason === "unassigned" || check.reason === "assignee_changed" || check.reason === "human_replied_during_run") humanTookOver = true;
    traceStep("posse", `Antes de "${effect}": ${ownershipLossText(check.reason)} → o agente para sem executar`);
    noteV2Fact("ownershipLoss", { reason: check.reason, effect }, { keepFirst: true });
    return check;
  };
  const ownershipActionGate = (action: V2Action) => ownershipGate(action.type);
  const ownershipLostNow = (): OwnershipLoss | null => ownershipLost;
  /**
   * Ação que o executor não rodou porque a posse mudou: sai do "executado" e
   * entra no "descartado" com o motivo (registro de decisão: `human_took_over`, ou `ownership_unverified` quando a causa foi erro de leitura).
   */
  const settleSkippedByOwnership = (results: V2ActionResult[], discarded: V2Action[]): V2ActionResult[] => {
    const kept: V2ActionResult[] = [];
    for (const r of results) {
      if ((r as { skipped?: unknown }).skipped === true && r.error === OWNERSHIP_LOST_ERROR) {
        discarded.push({ ...r.action, reason: (r as { ownershipLoss?: string }).ownershipLoss === "unverified" ? "unverified" : "human took over" } as unknown as V2Action);
        continue;
      }
      kept.push(r);
    }
    return kept;
  };
  // Encerrar a conversa: a posse é conferida na hora, depois de tudo que veio
  // antes (despedida, tabulação). Sem posse não encerra nem tabula.
  // Tabulação e resumo chamam o modelo (segundos): a posse é lida de novo depois
  // deles e antes de resolver a conversa (`closeState` recebe a conferência).
  const closeStateIfOwned = async (...args: Parameters<typeof closeState> extends [...infer A, unknown?] ? A : never): Promise<boolean> => {
    if (!(await ownershipGate("close_conversation")).ok) return false;
    return closeState(...args, async () => (await ownershipGate("close_conversation")).ok);
  };

  // Estado (necessário antes de ações que precisam de owner/stage/versionId)
  let stateRow = await getV2ConversationState(input.conversationId);
  if (!stateRow) {
    const inherited = await findInheritablePostCloseState({
      contactId,
      conversationId: input.conversationId,
      agentId: resolved.agentConfigId,
    }).catch(() => null);
    if (inherited) {
      traceStep("estado", "Ticket novo herdou a janela pós-encerramento do atendimento anterior do contato");
      stateRow = await upsertV2ConversationState({
        organizationId: orgId,
        conversationId: input.conversationId,
        agentId: resolved.agentConfigId,
        stage: "closed",
        owner: "ninguem",
        postCloseWindowEndAt: inherited.postCloseWindowEndAt ?? null,
        closeReason: inherited.closeReason ?? null,
        selectedDealId: inherited.selectedDealId ?? null,
        counters: { ...parseV2Counters(inherited.counters), waitOffer: undefined },
        collectedVariables: (inherited.collectedVariables as Record<string, unknown> | null) ?? {},
        versionId: inherited.versionId ?? agent.versionId ?? null,
      });
    }
  }
  let stage: V2Stage = (stateRow?.stage as V2Stage) ?? "idle";
  let owner: V2Owner = stateRow ? prismaToOwner(stateRow.owner) : "agente";
  // O "digitando…" desconta o tempo que o turno já levou pensando.
  const humanBehavior = { ...v2HumanBehavior(config), turnStartedAt: startedAt };
  let counters = parseV2Counters(stateRow?.counters);
  // Opções da última resposta (botões/lista/numeradas): o clique ou o número
  // ("2") vira o rótulo da opção, que é o que o modelo e as regras entendem.
  // Valem só para a próxima mensagem do cliente.
  const pendingOptions = counters.pendingOptions ?? [];
  let chosenOption: string | null = null;
  if (pendingOptions.length > 0) {
    counters.pendingOptions = undefined;
    const chosen = matchPendingOption(pendingOptions, input.userMessage);
    chosenOption = chosen;
    if (chosen) {
      traceStep("opções", `Cliente escolheu a opção "${chosen}"`);
      noteDecisionObservation({ key: "option_click", origin: "fact", source: "client_input", independentOfReply: true });
      if (chosen !== input.userMessage.trim()) input = { ...input, userMessage: chosen };
    }
  }
  traceStep("estado", stateRow
    ? `Etapa "${stage}", dono "${owner}"`
    : "Primeiro turno deste atendimento (sem estado anterior)");
  let themeId: string | undefined = stateRow?.themeId ?? undefined;
  // Assunto escolhido por atalho neste turno: vale sobre gatilhos e sentido.
  let themeFromRule = false;
  // Para o fecho das respostas: não repetir a frase da mensagem anterior e alternar.
  let lastAgentMessage: string | null = null;
  let historyLength = 0;
  let clientHistory: string[] = [];
  // Fontes de fato da resposta (llm.ts), as mesmas dos textos do modelo fora dela.
  let groundingSources: string[] = [];
  let conversationHistory: string[] = [];
  let versionId: string | undefined = stateRow?.versionId ?? agent.versionId ?? undefined;
  // Clique numa opção da pergunta que o agente acabou de mandar é resposta,
  // mesmo com o mesmo rótulo do clique anterior: o agente perguntou de novo
  // ("você escolheu as duas, qual delas?") e o cliente respondeu.
  if (!chosenOption && (input.messageType ?? "").toLowerCase() === "interactive" && (await isRepeatedInteractiveReply(input.conversationId, input.userMessage, input.messageIds))) {
    traceStep("opções", "Clique repetido na opção que acabou de ser respondida → sem novo turno");
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage,
      crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
      prompt: "repeat_click", executedActions: [], discardedActions: [], handoff: false, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner, stage, versionId,
    });
    return { handoff: false, closed: false };
  }
  // A conversa está atribuída a este agente v2 com owner=pessoa: ou é estado
  // antigo (humano anterior, handoff que não trocou o responsável) — o motor
  // ficava mudo com o agente como responsável — ou a conversa transferida
  // voltou ao agente enquanto espera na fila (o cliente escreveu de novo).
  // Na fila vale "Chamar a equipe › Enquanto espera na fila": antes o agente
  // reassumia, transferia de novo e a trava anti-repetição engolia o aviso.
  // Conversa que outro agente de IA passou para este: o dono agora é este
  // agente, não uma pessoa na fila. Antes o agente que recebia via "cliente
  // na fila", devolvia a conversa à fila e ela ficava sem responsável.
  const handedByAnotherAgent = !!stateRow && stateRow.agentId !== resolved.agentConfigId;
  if (handedByAnotherAgent) {
    traceStep("agente", "Conversa recebida de outro agente de IA → este agente assume");
    // Quem passou a conversa: não devolver para ele (ping-pong entre agentes).
    counters.receivedFromAgentId = stateRow!.agentId;
    // A conversa já está em atendimento: sem boas-vindas nem confirmação de
    // cadastro de novo — o cliente já disse o que precisa ao agente anterior
    // e a mensagem copiada é essa. Antes o agente novo mandava "Olá! Sou seu
    // assistente… Confirmo que estou falando com…" e ignorava o pedido.
    if (stage === "idle" || stage === "confirming") {
      traceStep("entrada", "Recebida de outro agente: sem boas-vindas nem confirmação de cadastro — responde direto ao pedido");
      stage = "active";
    }
    // A transferência entre agentes copia o turno: o agente novo reprocessa
    // a MESMA mensagem. Com o contador herdado, uma mensagem que passou por
    // três agentes contava como três repetições, e o terceiro, em vez de
    // responder, mandava o aviso de loop.
    if (counters.loopCount > 0 || counters.lastLoopMessage) {
      counters.loopCount = 0;
      counters.lastLoopMessage = undefined;
      traceStep("limites", "Contador de repetição zerado: a mensagem é a mesma que o agente anterior recebeu, não uma repetição do cliente");
    }
  }
  // Volta da fila para este mesmo agente (a atribuição zera o estado para
  // "idle"): com `entry.onQueueReturn = "continue"` não refaz boas-vindas nem
  // confirmação de cadastro. Padrão "present": como antes.
  if (!handedByAnotherAgent && !!stateRow && stage === "idle" && config.entry.onQueueReturn === "continue" && (await agentAlreadySpoke(input.conversationId))) {
    traceStep("entrada", "Conversa voltou da fila para este agente: sem boas-vindas nem confirmação de cadastro — responde direto ao pedido");
    stage = "active";
  }
  // Mensagem nova do cliente (não a cópia de uma transferência): o contador
  // de transferências entre IAs volta a zero. Ele barra LOOP — agentes se
  // passando a conversa no mesmo turno —, não a cadeia legítima de um
  // atendimento em que o cliente muda de assunto. Antes contava a vida
  // toda do ticket e, no teto, mandava para o destino padrão em silêncio.
  if (!handedByAnotherAgent && (counters.aiTransferCount > 0 || (counters.chainAgentIds?.length ?? 0) > 0)) {
    traceStep("limites", `Mensagem nova do cliente: cadeia de transferências entre IAs zerada (era ${counters.aiTransferCount})`);
    counters.aiTransferCount = 0;
    counters.chainAgentIds = [];
  }
  // O outro agente passou a conversa para PESSOA (a pendência de fila nasceu
  // nessa transferência) e ela chegou a este agente pela distribuição, não
  // por transferência entre agentes: é fila de pessoas. Assumir aqui era
  // responder "posso ajudar em mais alguma coisa?" a quem só agradeceu e
  // espera a equipe. Devolve à fila e não responde.
  if (handedByAnotherAgent && owner === "pessoa" && (await queuedSince(input.conversationId, stateRow?.updatedAt))) {
    traceStep("fila", "Conversa na fila de pessoas desde a transferência do outro agente → este agente não assume; devolve à fila");
    await releaseToQueue(input.conversationId);
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage,
      crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
      prompt: "", executedActions: [], discardedActions: [{ type: "no_reply", reason: "queued" } as any],
      handoff: false, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner, stage, versionId,
    });
    return { handoff: false, closed: false };
  }
  // Transferência transparente: este agente segue como se fosse o mesmo
  // assistente (o modelo é instruído a não se apresentar).
  const transparentTransfer = handedByAnotherAgent && config.entry.onAiTransfer === "continue";
  if (transparentTransfer) traceStep("agente", "Transferência transparente: segue o atendimento sem se apresentar");
  // Na fila: pendência de distribuição aberta, ou conversa transferida para
  // pessoas e sem responsável (o resolver só devolve `queueOnly` nesse caso —
  // com a distribuição desligada a transferência não abre pendência e a
  // conversa espera na Entrada do mesmo jeito).
  const waitingInQueue = owner === "pessoa" && !handedByAnotherAgent && (resolved?.queueOnly === true || (await isWaitingInQueue(input.conversationId)));
  // "Chamar a equipe › Enquanto espera na fila" vale também para a conversa
  // sem responsável. Antes ela era forçada a "só avisar": com "responder"
  // configurado, o cliente na fila nunca tinha a pergunta respondida.
  const queueMode = config.handoff.whileQueued ?? "notify";
  if (resolved?.queueOnly && !(waitingInQueue && owner === "pessoa")) {
    traceStep("fila", "Conversa não está mais na fila esperando a equipe → nada a fazer");
    return { handoff: false, closed: false };
  }
  // A oferta de espera vale por ciclo de transferência: sem fila (a IA retomou,
  // a conversa encerrou ou é um ticket novo) ou velha demais, ela é zerada.
  if (counters.waitOffer && (!waitingInQueue || !waitOfferFresh(counters.waitOffer))) counters.waitOffer = undefined;
  if (waitingInQueue) traceStep("fila", resolved?.queueOnly
    ? `Cliente escreveu com a conversa na fila, sem responsável → "${queueMode === "notify" ? "só avisar" : "responder enquanto espera"}"`
    : `Conversa transferida voltou ao agente com o cliente na fila → "${queueMode === "notify" ? "só avisar" : "responder"}"`);
  // Responder enquanto espera, com a conversa sem responsável: o agente pega
  // a conversa só durante o turno (o envio exige que ela esteja com ele) e,
  // no fim, ela volta para a fila com o dono "pessoa" (ver processV2Turn).
  if (resolved?.queueOnly && waitingInQueue && queueMode === "answer") {
    const claimed = await claimQueuedConversationForTurn(input.conversationId, resolved.userId);
    if (!claimed) {
      traceStep("fila", "Uma pessoa pegou a conversa antes do agente responder → sem resposta");
      await logV2Turn({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved.agentConfigId, turnId: input.turnId,
        inboundText: input.userMessage,
        crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
        prompt: "", executedActions: [], discardedActions: [{ type: "no_reply", reason: "human assigned" } as any],
        handoff: false, latencyMs: Date.now() - startedAt,
        inputTokens: 0, outputTokens: 0, owner, stage, versionId,
      });
      return { handoff: false, closed: false };
    }
    noteV2Fact("answerWhileQueued", { organizationId: orgId, agentId: resolved.agentConfigId, agentUserId: resolved.userId });
    traceStep("fila", "O agente responde com a conversa na fila; no fim do turno ela volta para a fila");
    // O estado no banco continua "pessoa": a conversa segue da equipe.
    owner = "agente";
  } else if (owner === "pessoa" && !(waitingInQueue && queueMode === "notify")) {
    owner = "agente";
    await upsertV2ConversationState({
      organizationId: orgId,
      conversationId: input.conversationId,
      agentId: resolved.agentConfigId,
      owner: "agente",
      versionId,
    });
  }

  // Contexto CRM (necessário para regras e mídia)
  let loadedContext = await loadV2Context({
    organizationId: orgId,
    conversationId: input.conversationId,
    contactId,
    config,
    selectedDealId: stateRow?.selectedDealId ?? undefined,
  });
  traceStep("dados", describeV2ContextForTrace(config, loadedContext));

  const context: V2CRMContext = {
    contact: loadedContext.contact,
    contactRaw: loadedContext.contactRaw,
    citableContact: loadedContext.citableContact,
    deals: loadedContext.deals,
    selectedDeal: loadedContext.selectedDeal,
    selectedDealRaw: loadedContext.selectedDealRaw,
    citableDeal: loadedContext.citableDeal,
    fields: config.contextFields,
  };
  // Webchat v2: contexto do site do contato (qualquer canal). Best-effort.
  const siteContext = await loadWebchatAiContextBlock({
    organizationId: orgId,
    contactId,
    timeZone: config.businessHours?.timezone,
  }).catch(() => "");
  if (siteContext) context.siteContext = siteContext;

  const vars = { ...messageVariables(config, context) };
  // Textos das mensagens com opções (lista/botões) definidos pela empresa.
  const optionTexts = { prompt: systemMessage(config, "optionsPrompt"), button: systemMessage(config, "optionsButton") };

  // "?" ou "oi" mandado enquanto ele respondia a mensagem anterior: essa
  // resposta já saiu depois e cobre. Responder de novo duplicava tudo.
  if (
    stage !== "closed" &&
    !(owner === "pessoa" && waitingInQueue) &&
    // Acabou de receber a conversa de outro agente de IA: o que saiu antes
    // foi do outro agente (ou só a passagem); este ainda não respondeu nada.
    !handedByAnotherAgent &&
    (!input.messageType || input.messageType === "text") &&
    isFillerMessage(input.userMessage) &&
    (await arrivedBeforeLastReply(input.conversationId, input.messageIds))
  ) {
    traceStep("entrada", "Mensagem sem pedido novo que chegou enquanto ele respondia a anterior → sem resposta (a resposta já cobriu)");
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage, crmContext: context,
      prompt: "", executedActions: [], discardedActions: [{ type: "no_reply", reason: "answered meanwhile" } as any],
      handoff: false, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner, stage, versionId,
    });
    return { handoff: false, closed: false };
  }

  // Turno de uma mensagem antiga (copiado na transferência entre agentes ou
  // reenfileirado): o cliente já mandou outra depois e ela já foi
  // respondida. Responder a antiga agora duplica a resposta.
  if (stage !== "closed" && (await conversationMovedOn(input.conversationId, input.messageIds))) {
    traceStep("entrada", "O cliente já mandou outra mensagem depois desta e ela já foi respondida → este turno não responde");
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage, crmContext: context,
      prompt: "", executedActions: [], discardedActions: [{ type: "no_reply", reason: "conversation moved on" } as any],
      handoff: false, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner, stage, versionId,
    });
    return { handoff: false, closed: false };
  }

  function renderConfirmationText(): string {
    const rendered = renderMessage(
      config.entry.confirmationMessage ?? "Confirmo que estou falando com você. Como posso ajudar?",
      vars,
      defaultFormatter(),
    );
    return applyConfirmationIdentity(rendered, confirmationIdentityValues({
      fieldKeys: config.entry.confirmationFields ?? [],
      fieldLabels: [...config.contextFields.contact, ...config.contextFields.deal],
      sources: [loadedContext.contactRaw, loadedContext.selectedDealRaw, loadedContext.contact, loadedContext.selectedDeal],
      masks: fieldMasks(config),
      privacy: config.privacy,
    }));
  }

  // Se há vários negócios abertos e o operador configurou "perguntar",
  // tenta interpretar a resposta do cliente como escolha de negócio.
  if (
    !resolved?.queueOnly &&
    config.dealSelection === "ask" &&
    loadedContext.deals.length > 1 &&
    !loadedContext.selectedDeal &&
    contactId
  ) {
    const chosenDealId = tryParseDealChoice(input.userMessage, loadedContext.deals, config);
    if (chosenDealId) {
      await upsertV2ConversationState({
        organizationId: orgId,
        conversationId: input.conversationId,
        agentId: resolved!.agentConfigId,
        selectedDealId: chosenDealId,
        versionId,
      });
      // Recarrega contexto com o negócio escolhido e continua o fluxo normal.
      loadedContext = await loadV2Context({
        organizationId: orgId,
        conversationId: input.conversationId,
        contactId,
        config,
        selectedDealId: chosenDealId,
      });
      context.selectedDeal = loadedContext.selectedDeal;
      context.citableDeal = loadedContext.citableDeal;
      Object.assign(vars, messageVariables(config, context));
    } else {
      const askMessage = buildAskDealMessage(loadedContext.deals, config);
      await sendV2TextMessage({
        conversationId: input.conversationId,
        contactId,
        agentUserId: resolved!.userId,
        text: askMessage,
        channel: input.channel,
        autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
        humanBehavior,
      });
      await logV2Turn({
        organizationId: orgId,
        conversationId: input.conversationId,
        agentId: resolved!.agentConfigId,
        turnId: input.turnId,
        inboundText: input.userMessage,
        crmContext: context,
        prompt: askMessage,
        reply: askMessage,
        executedActions: [],
        discardedActions: [],
        handoff: false,
        closed: false,
        latencyMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        owner,
        stage,
        versionId,
      });
      return { handoff: false, closed: false, sentReply: askMessage };
    }
  }

  // Bridge automação
  const bridge = await loadV2AutomationBridge(contactId);
  const automationVariables = mapAutomationVariables(bridge, config);
  for (const [k, v] of Object.entries(automationVariables)) vars[k] = v;

  // Resposta à previsão de espera ("aguardar" / "chamar depois"): confirma na
  // sessão aberta (nunca proativo). A transferência já aconteceu: quem não
  // responde segue na fila. Sem oferta pendente nada muda.
  const queuedOffer = counters.waitOffer;
  const waitChoice = waitingInQueue && queuedOffer && !queuedOffer.answered ? waitChoiceOf(queuedOffer.labels, matchPendingOption(queuedOffer.labels, input.userMessage)) : null;
  if (waitChoice && queuedOffer) {
    const wePolicy = readWaitEstimatePolicy(config);
    const plannedAction = waitChoice === "later" ? (wePolicy?.laterAction ?? "keep_queue") : "keep_queue";
    // Encerrar muda a conversa para sempre: a posse (sem responsável ou ainda do agente) é conferida ANTES
    // de qualquer efeito (tabulação, cancelar a espera na distribuição, "encerrado" ao cliente). Falha de
    // leitura não libera: a conversa segue na fila e a distribuição continua valendo.
    const unclaimedCheck = plannedAction === "close" ? await readConversationStillUnclaimed({ conversationId: input.conversationId, agentUserId: resolved!.userId }) : null;
    const action = unclaimedCheck && !unclaimedCheck.ok ? "keep_queue" : plannedAction;
    if (unclaimedCheck && !unclaimedCheck.ok) {
      traceStep("previsão", `Antes de encerrar: ${ownershipLossText(unclaimedCheck.reason)} → segue na fila, sem tabular nem cancelar a distribuição`);
      noteV2Fact("ownershipLoss", { reason: unclaimedCheck.reason, effect: "close_conversation" }, { keepFirst: true });
    }
    traceStep("previsão", `Cliente respondeu à previsão: ${waitChoice === "wait" ? "aguardar" : `chamar depois (${action})`}`);
    noteV2Fact("waitEstimateChoice", { choice: waitChoice, action: waitChoice === "later" ? action : null, state: queuedOffer.state });
    const offerDestination = (queuedOffer.planned as V2Destination | undefined) ?? config.handoff.defaultDestination;
    const effects = waitChoice === "later" && action !== "keep_queue"
      ? await runLaterEffects({
          action, organizationId: orgId, conversationId: input.conversationId, contactId, agentUserId: resolved!.userId,
          destination: offerDestination, tabulationId: wePolicy?.laterTabulationId,
        })
      : {};
    // Encerrar só com tudo certo (tabulação aplicada incluída); senão mantém na fila.
    const closing = action === "close" && waitChoice === "later" && !effects.error && effects.tabulated === true;
    const effective = action === "close" && !closing ? "keep_queue" : action;
    const reply = waitChoiceReply(waitChoice, effective);
    const res = await sendV2TextMessage({
      conversationId: input.conversationId, contactId, agentUserId: resolved!.userId, text: reply, channel: input.channel,
      autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode), humanBehavior, bypassDuplicateGuard: true,
      queueNotice: resolved?.queueOnly === true,
    });
    counters.waitOffer = { ...queuedOffer, answered: waitChoice };
    await writeWaitNote({ organizationId: orgId, conversationId: input.conversationId, content: `Cliente respondeu à previsão de espera. Escolha: ${waitChoice === "wait" ? "aguardar" : `chamar depois (${effective === "close" ? "atendimento encerrado" : effective === "callback_task" ? "tarefa de retorno criada" : "segue na fila"})`}.` });
    let closedNow = closing;
    if (closing) {
      // Conversa na fila, sem responsável: a IA não tem posse, mas resolver só vale se continua sem responsável.
      // Tabulação e resumo chamam o modelo: se alguém pegou a conversa nesse meio tempo, ela não é resolvida.
      const lastQueuedCheck: { v: OwnershipCheck } = { v: { ok: true } };
      const stillQueued = async () => { lastQueuedCheck.v = await readConversationStillUnclaimed({ conversationId: input.conversationId, agentUserId: resolved!.userId }); return lastQueuedCheck.v.ok; };
      const closedQueued = await stillQueued() && await closeState(orgId, input.conversationId, resolved!.agentConfigId, loadedContext.dealId, config, versionId, "resolved", contactId, (stateRow?.collectedVariables as Record<string, unknown> | null) ?? {}, null, stillQueued);
      if (!closedQueued) {
        const lostReason: OwnershipLoss = lastQueuedCheck.v.ok ? "assignee_changed" : lastQueuedCheck.v.reason;
        traceStep("previsão", `Durante o encerramento: ${ownershipLossText(lostReason)} → a IA não resolve`);
        noteV2Fact("ownershipLoss", { reason: lostReason, effect: "close_conversation" }, { keepFirst: true });
        closedNow = false;
      }
    } else {
      await releaseToQueue(input.conversationId);
      await upsertV2ConversationState({ organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, owner: "pessoa", counters: counters as V2Counters, versionId });
    }
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage, crmContext: context, prompt: "wait_offer_choice", ...(res.sent ? { reply } : {}),
      executedActions: [], discardedActions: [], handoff: false, closed: closedNow,
      latencyMs: Date.now() - startedAt, inputTokens: 0, outputTokens: 0, owner, stage, versionId,
    });
    return { handoff: false, closed: closedNow, ...(res.sent ? { sentReply: reply } : {}) };
  }

  // Na fila, modo "avisar": responde só o aviso e devolve a conversa à fila.
  if (owner === "pessoa" && waitingInQueue) {
    // O aviso acompanha o que o cliente escreveu (cancelar, reclamação,
    // "alô?") e nunca repete o anterior; antes só o primeiro saía e o resto
    // era barrado pela trava anti-repetição, com o cliente sem resposta.
    const last = await Promise.resolve()
      .then(() =>
        prisma.message.findFirst({
          where: { conversationId: input.conversationId, direction: "out", isPrivate: false, messageType: { not: "note" } },
          orderBy: { createdAt: "desc" },
          select: { content: true, createdAt: true },
        }),
      )
      .catch(() => null);
    // Fora do horário o aviso não promete "em instantes": o padrão muda e as
    // variantes com essa promessa ficam de fora (antes saía "em instantes"
    // seguido de "seguimos no próximo horário").
    const queueWithinHours = isWithinV2BusinessHours(config);
    const picked = pickQueueNotice({
      message: input.userMessage,
      configured: renderMessage(queuedMessageFor(config.handoff.queuedMessage, queueWithinHours, systemMessage(config, "queueOutsideHours")), vars, defaultFormatter()),
      overrides: {
        cancel: customSystemMessage(config, "queueCancel"),
        upset: customSystemMessage(config, "queueUpset"),
        call: customSystemMessage(config, "queueCall"),
        again: customSystemMessage(config, "queueAgain"),
      },
      lastReply: last?.content ?? null,
      lastReplyAt: last?.createdAt ?? null,
      outsideHours: !queueWithinHours,
      courtesy: isShortAckText(input.userMessage),
    });
    const hoursNote = picked?.kind === "first" ? outsideHoursNote(config) : "";
    const notice = picked ? [picked.text, hoursNote].filter(Boolean).join("\n\n") : "";
    if (picked) traceStep("fila", `Aviso de fila (${picked.kind === "first" ? "primeiro" : picked.kind === "cancel" ? "pedido de cancelar" : picked.kind === "upset" ? "cliente insatisfeito" : picked.kind === "call" ? "cliente chamando" : "nova mensagem"})`);
    else traceStep("fila", isShortAckText(input.userMessage) ? "Cliente só agradeceu ou confirmou logo depois do aviso → sem novo aviso" : "Mensagens seguidas em poucos segundos: o aviso anterior vale");
    const res = picked
      ? await sendV2TextMessage({
          conversationId: input.conversationId,
          contactId,
          agentUserId: resolved!.userId,
          text: notice,
          channel: input.channel,
          autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
          humanBehavior,
          bypassDuplicateGuard: picked.kind !== "first",
          queueNotice: resolved?.queueOnly === true,
        })
      : { sent: false, reason: "queued_quiet" };
    await releaseToQueue(input.conversationId);
    await logV2Turn({
      organizationId: orgId,
      conversationId: input.conversationId,
      agentId: resolved!.agentConfigId,
      turnId: input.turnId,
      inboundText: input.userMessage,
      crmContext: context,
      prompt: "queued",
      ...(res.sent ? { reply: notice } : {}),
      executedActions: [],
      discardedActions: res.sent ? [] : [{ type: "no_reply", reason: "queued" } as any],
      handoff: false,
      latencyMs: Date.now() - startedAt,
      inputTokens: 0,
      outputTokens: 0,
      owner,
      stage,
      versionId,
    });
    return { handoff: false, closed: false, ...(res.sent ? { sentReply: notice } : {}) };
  }

  // Se dono é pessoa, só registra e não responde
  if (owner === "pessoa") {
    await logV2Turn({
      organizationId: orgId,
      conversationId: input.conversationId,
      agentId: resolved!.agentConfigId,
      turnId: input.turnId,
      inboundText: input.userMessage,
      crmContext: context,
      prompt: "",
      executedActions: [],
      discardedActions: [{ type: "no_reply", reason: "human owner" } as any],
      handoff: false,
      latencyMs: Date.now() - startedAt,
      inputTokens: 0,
      outputTokens: 0,
      owner,
      stage,
      versionId,
    });
    return { handoff: false, closed: false };
  }

  // Pós-encerramento
  if (stage === "closed" && stateRow?.postCloseWindowEndAt && new Date() < new Date(stateRow.postCloseWindowEndAt)) {
    // Imagem, documento ou áudio depois do encerramento é algo para o agente
    // ver: era classificado como "ambíguo" antes de ser lido e o cliente
    // recebia "precisa de ajuda com algo novo?" em vez da leitura.
    const mediaTurn = detectV2MediaKinds(input.messageType).length > 0
      || input.userMessage.split(/\r?\n/).some((l) => l.trim() && isMediaPlaceholderText(l));
    const caseType = answerToPostCloseQuestion(config, pendingOptions, chosenOption)
      ?? (mediaTurn ? "new_demand" : classifyPostCloseMessage(config, input.userMessage));
    if (mediaTurn) traceStep("pós-encerramento", "Cliente mandou imagem, documento ou áudio → trata como pedido novo");
    let behavior = getPostCloseBehavior(config, caseType);
    // A pergunta sai uma vez por janela: repetida, a conversa andava em
    // círculo ("??" → pergunta de novo). Depois dela, o ambíguo volta para o
    // agente, que pergunta do jeito dele; agradecimento vira resposta curta.
    if (behavior === "ask_with_options" && counters.postCloseAsked) {
      behavior = caseType === "courtesy" ? "short_reply" : "reopen_and_route";
      traceStep("pós-encerramento", "A pergunta já foi feita nesta janela → não repete");
    }
    traceStep("pós-encerramento", `Dentro da janela pós-encerramento: mensagem classificada como "${caseType}" → comportamento "${behavior}"`);

    // O contador de cortesia só vale dentro da janela e precisa ser salvo em
    // todo ramo que encerra o turno aqui — antes nunca era, e o limite de
    // respostas de cortesia não disparava ("Por nada!" em loop).
    const persistPostCloseCounters = () =>
      upsertV2ConversationState({
        organizationId: orgId,
        conversationId: input.conversationId,
        agentId: resolved!.agentConfigId,
        counters,
        versionId,
      });
    // Cortesia sem nova demanda: o ticket aberto pelo "obrigado" não fica
    // pendurado aberto com a IA na Entrada.
    const reResolveCourtesyTicket = async () => {
      const { resolveConversationsInline } = await import("@/services/conversations");
      await resolveConversationsInline({
        ids: [input.conversationId],
        keepAgent: true,
        keepDepartment: true,
        tabulation: null,
        // Sempre avisa; cada fluxo "Conversa encerrada" decide pelo filtro
        // (`includeAiCloses`) ou pela chave da org (`aiCloseFlowsEnabled`).
        closedBy: "ai",
        aiCloseFlowsEnabled: await flowsOnAiClose(),
      });
    };

    if (caseType === "courtesy") {
      counters.courtesyReplies += 1;
      if (counters.courtesyReplies > config.limits.maxCourtesyReplies) {
        await persistPostCloseCounters();
        await reResolveCourtesyTicket();
        await logV2Turn({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
          inboundText: input.userMessage,
          crmContext: context,
          prompt: "", executedActions: [], discardedActions: [], handoff: false, latencyMs: Date.now() - startedAt,
          inputTokens: 0, outputTokens: 0, owner, stage, versionId,
        });
        return { handoff: false, closed: true };
      }
    }

    if (behavior === "no_reply") {
      // Padrão para cortesia pós-encerramento ("obrigado", "valeu"). Não
      // tinha ramo: caía no fluxo normal e o LLM respondia de novo.
      await persistPostCloseCounters();
      await reResolveCourtesyTicket();
      await logV2Turn({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
        inboundText: input.userMessage,
        crmContext: context,
        prompt: "", executedActions: [], discardedActions: [{ type: "no_reply", reason: "post-close no_reply" } as any],
        handoff: false, closed: true, latencyMs: Date.now() - startedAt,
        inputTokens: 0, outputTokens: 0, owner, stage, versionId,
      });
      return { handoff: false, closed: true };
    } else if (behavior === "handoff") {
      // "Transferir para a equipe" depois de encerrar, com o aviso do caso.
      counters.postCloseAsked = false;
      await handoffAndReply(
        resolved, orgId, contactId, loadedContext, input, config, stateRow, versionId,
        renderMessage(postCloseHandoffMessage(config, caseType), vars, defaultFormatter()),
        counters, themeId,
      );
      return { handoff: true, closed: false };
    } else if (behavior === "reopen_and_route") {
      stage = "active";
      owner = "agente";
      counters.courtesyReplies = 0;
      counters.postCloseAsked = false;
      await upsertV2ConversationState({
        organizationId: orgId,
        conversationId: input.conversationId,
        agentId: resolved!.agentConfigId,
        stage,
        owner,
        postCloseWindowEndAt: null,
        counters,
        versionId: versionId,
      });
    } else if (behavior === "short_reply") {
      const short = renderMessage(postCloseShortReply(config, caseType), vars, defaultFormatter());
      await sendV2TextMessage({
        conversationId: input.conversationId,
        contactId,
        agentUserId: resolved!.userId,
        text: short,
        channel: input.channel,
        autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
        humanBehavior,
      });
      await persistPostCloseCounters();
      await reResolveCourtesyTicket();
      await logV2Turn({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
        inboundText: input.userMessage,
        crmContext: context,
        prompt: "", reply: short, executedActions: [], discardedActions: [], handoff: false, closed: true,
        latencyMs: Date.now() - startedAt, inputTokens: 0, outputTokens: 0, owner, stage, versionId,
      });
      return { handoff: false, closed: true, sentReply: short };
    } else if (behavior === "ask_with_options") {
      // Botões (ou opções numeradas onde não há botão); a resposta volta
      // pelas opções pendentes e decide o caso no próximo turno.
      const q = postCloseQuestion(config);
      const built = buildV2Interactive(renderMessage(q.message, vars, defaultFormatter()), [q.yes, q.no], optionTexts);
      const reply = built.fallbackText;
      const sent = await sendV2TextMessage({
        conversationId: input.conversationId,
        contactId,
        agentUserId: resolved!.userId,
        text: reply,
        channel: input.channel,
        autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
        humanBehavior,
        interactive: built.payload,
      });
      if (sent.sent) {
        counters.pendingOptions = built.labels;
        counters.postCloseAsked = true;
      }
      await persistPostCloseCounters();
      await logV2Turn({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
        inboundText: input.userMessage,
        crmContext: context,
        prompt: "", reply, executedActions: [], discardedActions: [], handoff: false, closed: true,
        latencyMs: Date.now() - startedAt, inputTokens: 0, outputTokens: 0, owner, stage, versionId,
      });
      return { handoff: false, closed: true, sentReply: reply };
    }
  }

  // Fora da janela pós-encerramento o limite de cortesia não se aplica —
  // sem zerar, uma cortesia antiga bloquearia toda resposta futura. A
  // pergunta pós-encerramento volta a valer no próximo encerramento.
  counters.courtesyReplies = 0;
  counters.postCloseAsked = false;

  // Mídia recebida
  // A política vale para a mídia do turno, em qualquer bolha: antes só o tipo
  // da última decidia (imagem e depois "aparece isso" ignorava a imagem).
  const turnTypes = await turnMessageTypes(input.messageIds);
  const turnMediaType = turnTypes.find((t) => detectV2MediaKinds(t).length > 0);
  // Documento sem legenda chega com o nome do arquivo como texto: não é
  // mensagem do cliente.
  const turnHasDocument = [...turnTypes, input.messageType ?? ""].some((t) => t.toLowerCase() === "document");
  const isClientText = (l: string) => !isMediaPlaceholderText(l) && !(turnHasDocument && isBareFileName(l));
  const media = evaluateV2Media(config, turnMediaType ?? input.messageType);
  if (media) traceStep("mídia", `Recebeu ${media.kind} → política "${media.action}"`);

  // "Pedir para escrever" e "não entendi": responde e espera o cliente, sem
  // transferir e sem chamar o modelo.
  const replyAndWait = async (text: string, reason: string): Promise<V2TurnResult> => {
    const reply = renderMessage(text, vars, defaultFormatter());
    await sendV2TextMessage({
      conversationId: input.conversationId,
      contactId,
      agentUserId: resolved!.userId,
      text: reply,
      channel: input.channel,
      autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
      humanBehavior,
    });
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage, crmContext: context, prompt: reason, reply,
      executedActions: [], discardedActions: [], handoff: false, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner, stage, versionId,
    });
    return { handoff: false, closed: false, sentReply: reply };
  };

  // O turno junta as bolhas seguidas; só o tipo da última decidia. Texto +
  // áudio com "pedir texto" respondia "não consigo ouvir" ignorando o texto,
  // e áudio + texto nem transcrevia o áudio.
  // A marca de leitura de mídia é só do motor: digitada pelo cliente, sai.
  input = { ...input, userMessage: neutralizeMediaMarks(input.userMessage) };
  const turnLines = input.userMessage.split(/\r?\n/).filter((l) => l.trim());
  const turnHasText = turnLines.some(isClientText);
  // Imagem com legenda chega só com a legenda no texto (sem "[Imagem]").
  const understandsMedia = (["transcribe", "describe"] as string[]).some(
    (a) => a === config.media.audio?.action || a === config.media.image?.action || a === config.media.document?.action,
  );
  const turnHasMedia = understandsMedia && (turnLines.some((l) => isMediaPlaceholderText(l)) || !!turnMediaType);
  if (media && media.action === "ask_text") {
    if (!turnHasText) return replyAndWait(media.message || MEDIA_ASK_TEXT_DEFAULT[media.kind], "media ask_text");
    traceStep("mídia", "Mídia veio junto com texto → responde o texto e avisa que a mídia não foi vista");
    // O cliente não sabia que a mídia ficou de fora.
    const note = MEDIA_IGNORED_NOTE[media.kind];
    const kept = turnLines.filter(isClientText);
    input = { ...input, userMessage: [...kept, note].join("\n") };
  }
  if (turnHasMedia && (input.messageIds?.length ?? 0) > 0) {
    const enriched = await enrichTurnWithMedia({
      organizationId: orgId,
      agentUserId: resolved!.userId,
      agentConfigId: resolved!.agentConfigId,
      config,
      userMessage: input.userMessage,
      messageIds: input.messageIds ?? [],
    });
    if (enriched.understood > 0) {
      input = { ...input, userMessage: enriched.userMessage };
    } else if (enriched.failed > 0 && !turnHasText && media) {
      const kindCfg = media.kind === "audio" ? config.media.audio : media.kind === "image" ? config.media.image : config.media.document;
      return replyAndWait(kindCfg.notUnderstoodMessage || MEDIA_NOT_UNDERSTOOD_DEFAULT[media.kind], "media not understood");
    }
  }
  // Resposta por áudio: o cliente falou neste turno? (dispensa a permissão)
  const clientAudioThisTurn = input.userMessage.includes(CLIENT_AUDIO_MARK);
  if (clientAudioThisTurn) counters.voiceClientAudio = true;
  const voiceKeyPresent = voiceConfigured(config) ? !!(await tryGetAgentVoiceKey(resolved!.agentConfigId)) : false;
  const voiceSection = voicePromptSection({
    config,
    counters,
    clientAudioThisTurn,
    autonomous: config.autonomyMode === "auto",
    hasKey: voiceKeyPresent,
  });
  if (media && media.action === "handoff") {
    noteV2Fact("handoffCause", "media", { keepFirst: true });
    const mediaDestinationPlanned = resolveHandoffDestination(config, config.handoff.defaultDestination, counters, resolved!.agentConfigId);
    const handoffMessage = withTeamHours(renderMessage(media.message ?? config.handoff.message, vars, defaultFormatter()), config, mediaDestinationPlanned.type);
    await sendV2TextMessage({
      conversationId: input.conversationId,
      contactId,
      agentUserId: resolved!.userId,
      text: handoffMessage,
      channel: input.channel,
      autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
      humanBehavior,
    });
    const mediaDestination = mediaDestinationPlanned;
    if (mediaDestination.type === "ai_agent") {
      counters.aiTransferCount += 1;
      rememberChainAgent(counters, resolved!.agentConfigId);
    }
    await summarizeBeforeHandoff(mediaDestination);
    const mediaOutcome = await simpleHandoff({
      conversationId: input.conversationId,
      contactId,
      dealId: loadedContext.dealId,
      destination: mediaDestination,
      turnId: input.turnId,
      ...handoffRoutingOptions(config, mediaDestination),
      moveToStageId: config.handoff?.moveToStageId,
    });
    const mediaRec = handoffTurnRecord(mediaOutcome);
    const mediaSla = handoffSlaMinutes(config, mediaDestination, mediaOutcome);
    await upsertV2ConversationState({
      organizationId: orgId,
      conversationId: input.conversationId,
      agentId: resolved!.agentConfigId,
      owner: mediaRec.owner,
      counters: counters as V2Counters,
      versionId: versionId,
      ...(mediaSla ? { handoffSla: { minutes: mediaSla } } : {}),
    });
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage, crmContext: context, prompt: "media handoff", reply: handoffMessage,
      executedActions: [mediaRec.ok ? { action: { type: "handoff" }, ok: true } : { action: { type: "handoff" }, ok: false, error: HANDOFF_FAILED }],
      discardedActions: [], handoff: mediaRec.handoff, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner: mediaRec.owner, stage, versionId,
      ...(mediaRec.error ? { error: mediaRec.error } : {}),
    });
    return { handoff: mediaRec.handoff, closed: false, sentReply: handoffMessage };
  }

  // Regras determinísticas
  const withinBusinessHours = isWithinV2BusinessHours(config);
  // As condições comparam pela CHAVE do campo (tags, stageName,
  // field_equals). O contexto do prompt é indexado pelo rótulo exibido,
  // então com ele essas regras nunca casavam — usa o dado bruto.
  const ruleContext: V2CRMContext = {
    ...context,
    contact: loadedContext.contactRaw ?? null,
    selectedDeal: loadedContext.selectedDealRaw ?? null,
  };
  // Palavra-chave de atalho vale só para o que o cliente escreveu ou falou,
  // não para o texto lido de imagem ou documento.
  // Disparo a que o cliente responde: só resolve com a opção ligada (texto do
  // disparo, `dispatch` ou regra `reply_to_template`); sem elas, nada muda.
  const turnDispatch = dispatchTrackingEnabled(config) ? await resolveTurnDispatch(config, input, contactId) : null;
  if (turnDispatch) noteV2Fact("dispatch", turnDispatch.fact);
  let rule = evaluateV2Rules(config, {
    userMessage: clientWordsOnly(input.userMessage),
    messageType: input.messageType,
    isFirstMessage: !stateRow || (stateRow.stage as V2Stage) === "idle",
    contactTags: (loadedContext.contactRaw?.tags as string[] | undefined) ?? [],
    dealStageName: loadedContext.selectedDealRaw?.stageName as string | undefined,
    dealStageId: loadedContext.selectedDealRaw?.stageId as string | undefined,
    dealPipelineName: loadedContext.selectedDealRaw?.pipelineName as string | undefined,
    withinBusinessHours,
    mediaKinds: media ? [media.kind] : [],
    surveyReceived: counters.surveyPending,
    ...(turnDispatch ? { replyToTemplate: turnDispatch.replyToTemplate } : {}),
  }, ruleContext);

  // Atalho com mensagem fixa responde uma vez por conversa. Casando de novo
  // (a palavra-chave continua na mensagem), a resposta fixa não sai: a
  // mensagem segue para o agente, que já viu o que foi mandado — e, se o
  // cliente disser que não deu certo, transfere com o contexto.
  // Comando ("#corrigir …"): responde toda vez e nunca vai ao modelo — é
  // recado para a configuração, não pergunta do cliente (28/11: do 2º
  // "#corrigir" em diante o agente respondia como se fosse o cliente).
  if (rule && isCommandRule(rule)) {
    traceStep("regra", `Comando do atalho "${rule.name ?? rule.id}" → responde sempre, sem passar pelo agente`);
  } else if (rule && rule.actions.some((a) => RULE_REPLY_ACTION_TYPES.has(a.type))) {
    const fired = await recentlyAppliedRuleIds(input.conversationId).catch(() => new Set<string>());
    if (shortcutTooNarrowFor(rule, input.userMessage)) {
      // Mensagem longa, com vários pedidos, que só cita a palavra do atalho:
      // a resposta fixa cobria um detalhe e ignorava o resto (cobrança,
      // avaliação, acesso…). Segue para o agente, que responde tudo.
      traceStep("regra", `Atalho "${rule.name ?? rule.id}" casou numa mensagem longa com vários pedidos → a resposta fixa não sai; o agente responde tudo`);
      rule = null;
    } else if (fired.has(rule.id)) {
      traceStep("regra", `Atalho "${rule.name ?? rule.id}" já respondeu nesta conversa → não repete; a mensagem segue para o agente`);
      counters.guidanceGiven = true;
      rule = null;
    } else if (handedByAnotherAgent && (await inboundAlreadyAnswered(input.conversationId, input.messageIds))) {
      traceStep("regra", `Atalho "${rule.name ?? rule.id}" casou, mas o agente anterior já respondeu a esta mensagem → não repete; segue para o agente`);
      rule = null;
    }
  }
  let appliedRuleId = rule?.id;
  traceStep("regra", rule
    ? `Regra "${rule.name ?? rule.id}" casou → ações: ${(rule.actions as Array<{ type: string }>).map((a) => a.type).join(", ") || "nenhuma"}`
    : "Nenhuma regra automática casou", rule ? { ruleId: rule.id } : undefined);

  // Limites de parada: avaliados UMA vez por turno (a detecção de loop soma
  // a cada chamada; antes contava duas vezes quando uma regra casava).
  const stop = evaluateV2StopLimits(config, counters, input.userMessage);
  if (stop.blocksReply) traceStep("limites", `Limite de parada atingido: ${stop.reason} → ${stop.action}`);

  // Depois de "me conta em uma frase o que você precisa": a frase chegou →
  // transfere com ela, como prometido. Antes voltava para o agente, que
  // perguntava tudo de novo e o cliente rodava em círculo.
  if (counters.humanRequestPending) {
    counters.humanRequestPending = false;
    if (!isShortAckText(input.userMessage) && !isGreetingOnlyMessage(input.userMessage)) {
      noteV2Fact("handoffCause", "human_request", { keepFirst: true });
      traceStep("transferência", "Cliente disse o que precisa depois do pedido de atendente → transfere com o assunto");
      await handoffAndReply(resolved, orgId, contactId, loadedContext, input, config, stateRow, versionId, renderMessage(config.handoff.message, vars, defaultFormatter()), counters, themeId);
      return { handoff: true, closed: false };
    }
  }
  // Depois de uma orientação (passo a passo, mensagem pronta, material), o
  // cliente diz que já tentou e não deu certo — ou clica em "preciso de
  // ajuda". Repetir material ou menu é a pior resposta: transfere com o
  // contexto (o resumo, quando ligado, vai junto).
  const systemError = counters.guidanceGiven && looksLikeSystemError(input.userMessage);
  // Aviso temporário em vigor explica a falha (sistema em manutenção, fora
  // do ar): uma pessoa não resolve. Diz o aviso uma vez e espera; se o
  // cliente insistir, segue o caminho normal (transfere).
  if (counters.guidanceGiven && (systemError || saysTriedAndFailed(input.userMessage))) {
    const notice = noticeExplainingFailure(config, { themeId, message: input.userMessage, alreadyShown: counters.noticesShown });
    if (notice) {
      counters.noticesShown = [...(counters.noticesShown ?? []), notice.id];
      traceStep("aviso", `Aviso em vigor${notice.title ? ` "${notice.title}"` : ""} explica a falha relatada → informa e não transfere`);
      await upsertV2ConversationState({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
        owner, counters: counters as V2Counters, versionId,
      });
      return replyAndWait(notice.message, "notice");
    }
  }
  if (counters.guidanceGiven && (systemError || saysTriedAndFailed(input.userMessage) || (chosenOption && mentionsHumanRequest(config, chosenOption)))) {
    noteV2Fact("handoffCause", "tried_and_failed", { keepFirst: true });
    traceStep("transferência", chosenOption
      ? "Pedido de ajuda depois de uma orientação → transfere com o contexto, sem perguntar de novo"
      : systemError
        ? "Cliente mandou a mensagem de erro da tela depois da orientação → a tentativa falhou; transfere com o contexto"
        : "Cliente já tentou e não deu certo → sem reenviar orientação; transfere com o contexto");
    await handoffAndReply(resolved, orgId, contactId, loadedContext, input, config, stateRow, versionId, renderMessage(systemMessage(config, "triedAndFailedHandoff"), vars, defaultFormatter()), counters, themeId);
    return { handoff: true, closed: false };
  }

  // Resumo do atendimento anterior (ou o corrente): contexto para o modelo.
  let priorSummary: Awaited<ReturnType<typeof loadPriorV2Summary>> = null;
  try {
    priorSummary = (await loadPriorV2Summary({ contactId, conversationId: input.conversationId, runningSummary: counters.runningSummary })) ?? null;
  } catch {
    priorSummary = null;
  }
  if (priorSummary) traceStep("resumo", priorSummary.current ? "Resumo corrente desta conversa entra no contexto" : "Resumo do último atendimento do cliente entra no contexto");

  // Fluxo de entrada / onboarding
  let prompt = "";
  let llmOutput: V2LLMOutput | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let latencyMs = 0;
  let toolCalls: Array<{ toolName: string; args: unknown; result: unknown }> | undefined;
  let governorStats: { totalCalls: number; replays: number; denials: number; limitHit: boolean } | undefined;
  let sentReply: string | undefined;
  let executedActions: V2ActionResult[] = [];
  let discardedActions: V2Action[] = [];
  let anyHandoff = false;
  // Transferência sem destino: a IA manteve a conversa em vez de transferir (quem chama não marca "pessoa").
  let handoffKeptWithAi = false;
  // Resultado da última transferência do turno (rota que falhou não pode virar "ok" no registro).
  let handoffResult: { outcome: HandoffOutcome; destination: V2Destination } | null = null;
  let anyClose = false;
  // Memória da conversa: o que já foi coletado em turnos anteriores +
  // variáveis da automação de origem (estas têm precedência).
  let collectedVariables: Record<string, unknown> = {
    ...((stateRow?.collectedVariables as Record<string, unknown> | null | undefined) ?? {}),
    ...automationVariables,
  };
  // Resposta automática de empresa ("Agradecemos seu contato! Em breve
  // retornaremos…"): não é lead nem pedido. Responder gerava conversa entre
  // dois robôs.
  if ((!input.messageType || input.messageType === "text") && isAutomatedBusinessReply(input.userMessage)) {
    traceStep("entrada", "Mensagem automática de empresa (\"agradecemos seu contato…\") → sem resposta");
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage,
      crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
      prompt: "", executedActions: [], discardedActions: [{ type: "no_reply", reason: "automated business reply" } as any],
      handoff: false, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner, stage, versionId,
    });
    return { handoff: false, closed: false };
  }

  // Retomada combinada ("me chama às 19h") e a pessoa voltou antes com algo
  // que não é só cortesia ("voltei", uma pergunta): a retomada cai agora. Na
  // hora do envio ela já seria cancelada pela mesma regra, mas ficava como
  // pendente na agenda até lá. Se a pessoa pedir de novo, o modelo agenda.
  if (input.userMessage.trim() && !isCourtesyOnly(input.userMessage)) {
    const cancelled = await import("./agenda-store")
      .then(({ cancelOpenScheduledSends }) => cancelOpenScheduledSends(input.conversationId, "client_replied"))
      .catch(() => 0);
    if (cancelled > 0) traceStep("agenda", "O cliente voltou antes da retomada combinada → retomada cancelada");
  }

  // Adiamento ("chamo depois", "agora não posso", "estou no trabalho"):
  // não é pedido nem cortesia pura. Responde curto, sem fecho nem botões,
  // e encerra — a volta entra pela janela pós-encerramento (cortesia /
  // nova demanda). Antes virava "posso ajudar em mais alguma coisa?" com
  // botões para quem acabou de dizer que não pode agora.
  if (stage !== "closed" && !chosenOption && (!input.messageType || input.messageType === "text") && isDeferralText(input.userMessage)) {
    traceStep("entrada", "Cliente adiou (“chamo depois”) → resposta curta, sem fecho, e encerra");
    const deferralText = renderMessage(systemMessage(config, "deferralReply"), vars, defaultFormatter());
    const deferralRes = deferralText.trim() ? await sendReply(deferralText) : { sent: false, reason: "empty" };
    const deferralClosed = await closeStateIfOwned(orgId, input.conversationId, resolved!.agentConfigId, loadedContext.dealId, config, versionId, "deferred", loadedContext.contactId, collectedVariables, getV2ThemeById(config, themeId));
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage, crmContext: context, prompt: "deferral", reply: deferralRes.sent ? deferralText : undefined,
      executedActions: deferralClosed ? [{ action: { type: "close_conversation" }, ok: true, reason: "deferred" } as any] : [],
      discardedActions: deferralClosed ? [] : [{ type: "close_conversation", reason: skipReason() } as any],
      handoff: false, closed: deferralClosed, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner: deferralClosed ? owner : "pessoa", stage, versionId, themeId,
    });
    return { handoff: false, closed: deferralClosed };
  }

  // O cliente pediu uma pessoa e fez uma pergunta na mesma mensagem: o modelo
  // responde a pergunta e só marca transferência se não conseguir.
  let humanRequestWithSubject = false;

  // Regra determinística: executa ações; se for terminal (handoff/close/mensagem),
  // encerra o turno; se for set_theme/set_variable, segue para o LLM com estado atualizado.
  if (rule) {
    const actionCtx = { ...buildActionCtx(resolved!.userId, resolved!.agentConfigId, orgId, config, loadedContext, input, contactId, mapV2AutonomyToPrisma(config.autonomyMode), (v) => { counters.surveyPending = v; }), ownershipGate: ownershipActionGate };

    let ruleActions = rule.actions as unknown as V2Action[];
    // Comando: a resposta fixa sai toda vez (o anti-spam barrava a 2ª igual).
    if (isCommandRule(rule)) ruleActions = ruleActions.map((a) => (a.type === "send_message" ? { ...a, repeatable: true } : a));
    const replyActionTypes = new Set(["send_message", "send_message_model", "send_whatsapp_template"]);
    if (stop.blocksReply && ruleActions.some((a) => replyActionTypes.has(a.type))) {
      ruleActions = ruleActions.filter((a) => !replyActionTypes.has(a.type));
      if (stop.action === "handoff") {
        noteV2Fact("handoffCause", "limit", { keepFirst: true });
        ruleActions.push({ type: "handoff" });
      }
      else if (stop.action === "close") ruleActions.push({ type: "close_conversation" });
      else if (stop.action === "silence" || stop.action === "none") {
        // A resposta da regra foi bloqueada pelos limites de parada. Encerra o
        // turno sem enviar nada e sem chamar o LLM, evitando duas mensagens do
        // agente seguidas.
        await logV2Turn({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
          inboundText: input.userMessage, crmContext: context, prompt: "rule", reply: undefined,
          executedActions, discardedActions: [], handoff: false, closed: false, latencyMs: Date.now() - startedAt,
          inputTokens: 0, outputTokens: 0, owner, stage, appliedRuleId, versionId,
        } as any);
        await upsertV2ConversationState({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
          owner, counters: counters as V2Counters, versionId: versionId, collectedVariables,
        });
        return { handoff: false, closed: false };
      }
    }

    // Handoff da regra sai do executor genérico: primeiro roda o resto,
    // depois avisa o cliente e só então transfere. Transferir antes fazia a
    // mensagem de transferência morrer na checagem de responsável.
    let ruleHandoff = ruleActions.find((a) => a.type === "handoff");
    const otherRuleActions = ruleActions.filter((a) => a.type !== "handoff");
    // Pedido de pessoa: com pergunta ou assunto junto, o agente responde
    // primeiro e só transfere se não conseguir (ou se o cliente insistir).
    // Só o pedido, sem assunto: pergunta uma vez o que a pessoa precisa e
    // transfere na mensagem seguinte.
    const humanRequestMode = config.handoff.humanRequestWithSubject ?? "answer_first";
    if (ruleHandoff && mentionsHumanRequest(config, input.userMessage) && counters.humanRequestOffered) {
      // Já respondeu e ofereceu a equipe; o cliente pediu de novo: transfere.
      traceStep("regra", "Pediu pessoa de novo depois da resposta e da oferta → transfere");
    } else if (ruleHandoff && mentionsHumanRequest(config, input.userMessage) && humanRequestMode === "transfer") {
      // Configurado para transferir: com ou sem assunto, a regra do atalho vale
      // como está (mensagem e transferência). Antes, sem assunto, o motor
      // perguntava "me conta o que você precisa" por cima da configuração.
      traceStep("regra", humanRequestSubject(config, input.userMessage)
        ? "Pedido de pessoa junto com o assunto → transfere direto (configurado: transferir sem tentar responder)"
        : "Pedido de pessoa sem assunto → transfere direto (configurado: transferir sem tentar responder)");
    } else if (ruleHandoff && mentionsHumanRequest(config, input.userMessage)) {
      if (humanRequestSubject(config, input.userMessage)) {
        humanRequestWithSubject = true;
        counters.humanRequestAsked = true;
        ruleHandoff = undefined;
        traceStep("regra", "Pedido de pessoa junto com uma pergunta → responde primeiro; transfere só se não conseguir");
      } else if (!counters.humanRequestAsked) {
        counters.humanRequestAsked = true;
        counters.humanRequestPending = true;
        traceStep("regra", "Pedido de pessoa sem dizer o assunto → pergunta uma vez o que precisa; transfere na próxima mensagem");
        const ask = renderMessage(systemMessage(config, "humanRequestAsk"), vars, defaultFormatter());
        await sendReply(ask);
        await upsertV2ConversationState({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
          owner, counters: counters as V2Counters, versionId: versionId, collectedVariables,
        });
        await logV2Turn({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
          inboundText: input.userMessage, crmContext: context, prompt: "rule", reply: ask,
          executedActions: [], discardedActions: [], handoff: false, closed: false, latencyMs: Date.now() - startedAt,
          inputTokens: 0, outputTokens: 0, owner, stage, appliedRuleId, versionId,
        });
        return { handoff: false, closed: false, sentReply: ask };
      }
    }
    const res = await executeV2Actions(otherRuleActions, actionCtx);
    executedActions = res.results;
    // Resposta fixa do atalho conta como orientação dada.
    if (res.results.some((r) => r.ok && RULE_REPLY_ACTION_TYPES.has(r.action.type as string))) counters.guidanceGiven = true;
    anyClose = res.anyClose;
    if (res.themeId) {
      themeId = res.themeId;
      themeFromRule = true;
    }
    Object.assign(collectedVariables, variablesFromActions(res.results));

    let ruleReply: string | undefined;
    let ruleKeptWithAi = false;
    if (ruleHandoff) {
      // Atalho que casa as palavras de "pedir atendente" é pedido de pessoa.
      noteV2Fact("handoffCause", mentionsHumanRequest(config, input.userMessage) ? "human_request" : "rule", { keepFirst: true });
      const ruleAlreadyReplied = otherRuleActions.some((a) => replyActionTypes.has(a.type));
      ruleReply = await performHandoff(ruleHandoff.destination as V2Destination | undefined, { skipMessage: ruleAlreadyReplied });
      const ruleFailed = failedHandoffRecord();
      executedActions.push(ruleFailed ? { action: ruleHandoff, ok: false, error: HANDOFF_FAILED } : { action: ruleHandoff, ok: true });
      // Falhou e a IA segue com a conversa: não houve transferência, o turno continua com o agente.
      ruleKeptWithAi = !!ruleFailed && ruleFailed.owner === "agente";
      anyHandoff = !ruleKeptWithAi;
    }

    // Silêncio de regra que solta a conversa (opcional, `releaseTo`): sai da IA
    // e entra na fila humana pela rota da transferência, sem mensagem ao cliente.
    // Sem a opção nada disto roda. A conversa deixa de ser da IA, então o
    // silêncio não se repete no próximo turno. Conversa já na fila (inclusive a
    // que o agente pegou só durante o turno em "responder enquanto espera") não
    // é solta de novo: vai para a fila uma vez.
    if (!ruleHandoff && !anyClose && !resolved?.queueOnly && !peekV2Fact("answerWhileQueued")) {
      const releaseTo = noReplyReleaseDestination(otherRuleActions, config);
      if (releaseTo) {
        try {
          noteV2Fact("handoffCause", "no_reply_release", { keepFirst: true });
          await performHandoff(releaseTo, { skipMessage: true, silent: true });
          if (!humanTookOver && !handoffKeptWithAi) {
            executedActions.push({ action: { type: "handoff", destination: releaseTo, source: "no_reply_release" }, ok: true });
            anyHandoff = true;
            traceStep("regra", `Silêncio da regra com soltura → conversa foi para a fila humana (${releaseTo.type}${releaseTo.id ? ` ${releaseTo.id}` : ""}), sem mensagem ao cliente`);
            const { createConversationEvent } = await import("@/services/conversation-events");
            await createConversationEvent({
              conversationId: input.conversationId,
              action: "transferencia",
              text: "IA em silêncio por regra: conversa enviada para a fila da equipe",
              actor: "Agente IA",
              authorType: "bot",
              dedupeStartsWith: ["IA em silêncio por regra"],
              dedupeWindowMs: 2 * 60 * 1000,
            }).catch(() => null);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          traceStep("regra", `Soltar a conversa depois do silêncio falhou (${msg}) → segue como silêncio`);
        }
      }
    }

    const terminalTypes = new Set(["handoff", "close_conversation", "no_reply", "send_message", "send_message_model", "send_whatsapp_template"]);
    // Só encerra o turno a ação terminal que deu certo. Uma ação salva sem
    // parâmetro (mensagem vazia, modelo não escolhido) falhava e o cliente
    // ficava sem resposta; agora o turno segue para o agente.
    const isTerminal = executedActions.some((r) => r.ok && terminalTypes.has(r.action.type as string));
    const failedTerminal = executedActions.filter((r) => !r.ok && terminalTypes.has(r.action.type as string));
    if (failedTerminal.length > 0) {
      traceStep("regra", `Ação da regra falhou (${failedTerminal.map((r) => `${r.action.type}${r.error ? `: ${r.error}` : ""}`).join("; ")}) → segue para o agente`);
    }

    // Encerramento antes do log: é ele que tabula, e a tabulação precisa
    // entrar no registro do turno (relatório de ações).
    if (anyClose && !anyHandoff) {
      if (!(await closeStateIfOwned(orgId, input.conversationId, resolved!.agentConfigId, loadedContext.dealId, config, versionId, "rule", loadedContext.contactId, collectedVariables, getV2ThemeById(config, themeId)))) {
        anyClose = false;
        executedActions = executedActions.filter((r) => r.action.type !== "close_conversation");
        discardedActions.push({ type: "close_conversation", reason: skipReason() } as any);
      }
    }

    // Logs e saída
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage, crmContext: context, prompt: "rule", reply: ruleReply,
      executedActions, discardedActions: [], handoff: anyHandoff && !failedHandoffRecord(), closed: anyClose, latencyMs: Date.now() - startedAt,
      inputTokens: 0, outputTokens: 0, owner, stage, appliedRuleId, versionId,
      ...(failedHandoffRecord() ? { error: HANDOFF_FAILED } : {}),
    });

    if (anyHandoff) {
      await upsertV2ConversationState({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
        owner: "pessoa", counters: counters as V2Counters, versionId: versionId, collectedVariables, ...slaArm(),
      });
      return { handoff: true, closed: false, sentReply: ruleReply };
    }
    // Transferência do atalho falhou e a IA segue com a conversa: o aviso já
    // saiu, então não vai ao modelo (evita resposta dupla). A IA responde no
    // próximo turno.
    if (ruleKeptWithAi && !anyClose) {
      await upsertV2ConversationState({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
        counters: counters as V2Counters, versionId: versionId, collectedVariables,
      });
      return { handoff: false, closed: false, sentReply: ruleReply };
    }
    if (anyClose) {
      return { handoff: false, closed: true };
    }
    if (isTerminal) {
      await upsertV2ConversationState({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
        counters: counters as V2Counters, versionId: versionId, collectedVariables,
      });
      return { handoff: false, closed: false };
    }
  }

  // Pedido que já veio na primeira mensagem: o assunto fica escolhido para o
  // turno que responde depois da confirmação (o "sim" sozinho não diz nada).
  const pendingTheme = async (): Promise<string | undefined> => {
    if ((config.themes ?? []).length === 0) return undefined;
    const sel = await selectV2ThemeSemantic({
      config,
      message: input.userMessage,
      apiKey: await tryGetAgentApiKey(resolved!.agentConfigId),
    }).catch(() => null);
    if (!sel?.theme) return undefined;
    traceStep("assunto", `Pedido na primeira mensagem → assunto "${sel.theme.name}" guardado para depois da confirmação`, { method: sel.method, themeId: sel.theme.id });
    noteV2Fact("theme", { method: sel.method, themeId: sel.theme.id, similarity: sel.similarity ?? null });
    return sel.theme.id;
  };

  // Fluxo de entrada (boas-vindas / confirmação / identificação)
  if (stage === "idle" || stage === "confirming" || stage === "identifying") {
    // Identificando: vale também com negócio carregado. Quem disse "não sou
    // eu" não pode ser atendido com os dados do cadastro do número.
    if (!loadedContext.selectedDeal || stage === "identifying") {
      const onDealNotFound = config.entry.onDealNotFound;
      traceStep("entrada", stage === "identifying"
        ? "Aguardando o cliente se identificar"
        : `Nenhum negócio do contato encontrado → "${onDealNotFound}"`);
      if (stage !== "identifying" && onDealNotFound === "handoff") {
        noteV2Fact("handoffCause", "identification", { keepFirst: true });
        await handoffAndReply(resolved, orgId, contactId, loadedContext, input, config, stateRow, versionId, renderMessage(config.handoff.message, vars, defaultFormatter()), counters);
        return { handoff: true, closed: false };
      } else if (stage !== "identifying" && onDealNotFound === "create_deal") {
        const created = await createInitialDeal(contactId);
        if (!created) {
          noteV2Fact("handoffCause", "identification", { keepFirst: true });
          // Sem funil/etapa para criar o negócio: melhor um humano do que um
          // turno que falha e é reprocessado até virar FAILED sem resposta.
          await handoffAndReply(resolved, orgId, contactId, loadedContext, input, config, stateRow, versionId, renderMessage(config.handoff.message, vars, defaultFormatter()), counters);
          return { handoff: true, closed: false };
        }
        // Recarrega: o resto do turno (prompt, ações) precisa enxergar o
        // negócio recém-criado.
        loadedContext = await loadV2Context({
          organizationId: orgId,
          conversationId: input.conversationId,
          contactId,
          config,
          selectedDealId: created,
        });
        context.contact = loadedContext.contact;
        context.contactRaw = loadedContext.contactRaw;
        context.citableContact = loadedContext.citableContact;
        context.deals = loadedContext.deals;
        context.selectedDeal = loadedContext.selectedDeal;
        context.selectedDealRaw = loadedContext.selectedDealRaw;
        context.citableDeal = loadedContext.citableDeal;
        Object.assign(vars, messageVariables(config, context));
        stage = "active";
      } else {
        // O motor não vincula cadastro pelo dado que o cliente digita: quem
        // digita o documento de outra pessoa receberia os dados dela. A equipe
        // localiza o cadastro. Resposta com e-mail/documento → transfere; sem
        // nada disso, pede de novo até `entry.maxAttempts` vezes.
        const asked = stage === "identifying" ? Math.max(1, stateRow?.identificationAttempts ?? 1) : 0;
        const answered = asked > 0 && looksLikeIdentification(input.userMessage);
        if (answered) traceStep("entrada", "Cliente mandou e-mail/documento → a equipe localiza o cadastro");
        if (answered || asked >= (config.entry.maxAttempts ?? 2)) {
          noteV2Fact("handoffCause", "identification", { keepFirst: true });
          await handoffAndReply(resolved, orgId, contactId, loadedContext, input, config, stateRow, versionId, renderMessage(config.handoff.message, vars, defaultFormatter()), counters);
          return { handoff: true, closed: false };
        }
        const parts: string[] = [];
        if (asked === 0) {
          // A resposta fixa de um atalho já foi o primeiro contato: as
          // boas-vindas no meio da conversa pareciam um recomeço.
          if (config.entry.openingEnabled && config.entry.openingMessage && !counters.guidanceGiven) {
            parts.push(renderMessage(config.entry.openingMessage, vars, defaultFormatter()));
          } else if (counters.guidanceGiven) {
            traceStep("entrada", "O agente já respondeu nesta conversa (atalho) → pede a identificação sem as boas-vindas");
          }
          parts.push(renderMessage(config.entry.identificationMessage ?? "Preciso confirmar seus dados. Qual o seu e-mail ou CPF?", vars, defaultFormatter()));
        } else {
          parts.push(renderMessage(systemMessage(config, "identificationRetry"), vars, defaultFormatter()));
        }
        const identMsg = parts.filter(Boolean).join("\n\n");
        await sendReply(identMsg);
        await upsertV2ConversationState({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
          stage: "identifying", versionId: versionId, identificationAttempts: asked + 1,
        });
        await logV2Turn({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
          inboundText: input.userMessage, crmContext: context, prompt: "identification", reply: identMsg,
          executedActions: [], discardedActions: [], handoff: false, latencyMs: Date.now() - startedAt,
          inputTokens: 0, outputTokens: 0, owner, stage: "identifying", versionId,
        });
        return { handoff: false, closed: false, sentReply: identMsg };
      }
    } else if (config.entry.confirmContact && stage === "idle") {
      const mode = config.entry.confirmationMode ?? "combined";
      traceStep("entrada", `Primeiro contato: boas-vindas e confirmação de identidade (${mode === "combined" ? "na mesma mensagem" : "em turnos separados"})`);
      const entryTheme = await pendingTheme();
      if (mode === "separate_turn") {
        const welcomeMsg = config.entry.openingEnabled && config.entry.openingMessage
          ? renderMessage(config.entry.openingMessage, vars, defaultFormatter())
          : "";
        if (welcomeMsg) {
          await sendReply(welcomeMsg);
        }
        await upsertV2ConversationState({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
          stage: "confirming", versionId: versionId, entryConfirmationPending: true,
          ...(entryTheme ? { themeId: entryTheme } : {}),
        });
        await logV2Turn({
          organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
          inboundText: input.userMessage, crmContext: context, prompt: "welcome", reply: welcomeMsg,
          executedActions: [], discardedActions: [], handoff: false, latencyMs: Date.now() - startedAt,
          inputTokens: 0, outputTokens: 0, owner, stage: "confirming", versionId, themeId: entryTheme,
        });
        return { handoff: false, closed: false, sentReply: welcomeMsg };
      }

      const parts: string[] = [];
      if (config.entry.openingEnabled && config.entry.openingMessage) {
        parts.push(renderMessage(config.entry.openingMessage, vars, defaultFormatter()));
      }
      parts.push(renderConfirmationText());
      const confirmMsg = parts.filter(Boolean).join("\n\n");
      await sendReply(confirmMsg);
      await upsertV2ConversationState({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
        stage: "confirming", versionId: versionId, entryConfirmationPending: false,
        ...(entryTheme ? { themeId: entryTheme } : {}),
      });
      await logV2Turn({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
        inboundText: input.userMessage, crmContext: context, prompt: "confirmation", reply: confirmMsg,
        executedActions: [], discardedActions: [], handoff: false, latencyMs: Date.now() - startedAt,
        inputTokens: 0, outputTokens: 0, owner, stage: "confirming", versionId, themeId: entryTheme,
      });
      return { handoff: false, closed: false, sentReply: confirmMsg };
    } else if (stage === "idle") {
      stage = "active";
      const dispatchReply = config.useDispatchText
        ? turnDispatch
          ? turnDispatch.context
          : await loadLastCampaignDispatchContext(input.conversationId, contactId, { chatOnly: true })
        : null;
      // Boas-vindas sem confirmação: antes só saíam junto da confirmação ou
      // da identificação — com "Confirmar" desligado, nunca, e o modelo
      // improvisava o cumprimento. Saem quando a primeira mensagem é só
      // cumprimento; se já traz o pedido, ele responde direto (perguntar
      // "como posso ajudar?" a quem já disse parece que não leu).
      // Resposta a um disparo não recomeça: o texto do modelo entra no prompt.
      if (dispatchReply?.body) {
        traceStep("entrada", "Resposta a um disparo → segue sem boas-vindas");
      } else if (config.entry.openingEnabled && config.entry.openingMessage?.trim()) {
        if (counters.guidanceGiven) {
          traceStep("entrada", "O agente já respondeu nesta conversa (atalho) → segue sem as boas-vindas");
        } else if (!isGreetingOnlyMessage(input.userMessage)) {
          traceStep("entrada", "Primeira mensagem já traz o pedido → responde direto, sem as boas-vindas");
        } else if (knownInterestFromDeal(config, context.selectedDealRaw)) {
          // As boas-vindas perguntam o que a pessoa quer; o negócio já diz
          // (formulário, importação). O modelo cumprimenta e segue dali.
          traceStep("entrada", `O negócio já traz "${knownInterestFromDeal(config, context.selectedDealRaw)}" → responde direto, sem as boas-vindas`);
        } else if (await inboundCameFromAd(input.messageIds)) {
          traceStep("entrada", "A mensagem veio de um anúncio (o assunto já é conhecido) → responde direto, sem as boas-vindas");
        } else {
          const superseded = await newerInboundArrived(input.conversationId, input.messageIds);
          const rendered = superseded ? "" : renderMessage(config.entry.openingMessage, vars, defaultFormatter());
          traceStep("entrada", superseded
            ? "O cliente já mandou outra mensagem: as boas-vindas não saem — a próxima resposta cobre"
            : "Primeira mensagem só com cumprimento → boas-vindas configuradas");
          // Confere de novo depois do "digitando…": o pedido pode chegar nele.
          const welcome = rendered && (await sendReply(rendered, null, { dropIfSuperseded: true })).sent ? rendered : "";
          await upsertV2ConversationState({
            organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
            stage: "active", versionId: versionId,
          });
          await logV2Turn({
            organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
            inboundText: input.userMessage, crmContext: context, prompt: "welcome", ...(welcome ? { reply: welcome } : {}),
            executedActions: [], discardedActions: [], handoff: false, latencyMs: Date.now() - startedAt,
            inputTokens: 0, outputTokens: 0, owner, stage: "active", versionId,
          });
          return { handoff: false, closed: false, ...(welcome ? { sentReply: welcome } : {}) };
        }
      }
    }
  }

  // Confirmação adiada: no turno seguinte às boas-vindas, pergunta a confirmação.
  if (stage === "confirming" && stateRow?.entryConfirmationPending && config.entry.confirmContact) {
    const confirmMsg = renderConfirmationText();
    if (confirmMsg.trim()) {
      await sendReply(confirmMsg);
    }
    await upsertV2ConversationState({
      organizationId: orgId,
      conversationId: input.conversationId,
      agentId: resolved!.agentConfigId,
      stage: "confirming",
      versionId: versionId,
      entryConfirmationPending: false,
    });
    await logV2Turn({
      organizationId: orgId,
      conversationId: input.conversationId,
      agentId: resolved!.agentConfigId,
      turnId: input.turnId,
      inboundText: input.userMessage,
      crmContext: context,
      prompt: "confirmation",
      reply: confirmMsg,
      executedActions: [],
      discardedActions: [],
      handoff: false,
      latencyMs: Date.now() - startedAt,
      inputTokens: 0,
      outputTokens: 0,
      owner,
      stage: "confirming",
      versionId,
    });
    return { handoff: false, closed: false, sentReply: confirmMsg };
  }

  // Onboarding
  let onboardingActive = false;
  if (config.flow === "onboarding" && config.onboarding && stage === "active") {
    const prevState = parseV2OnboardingState(collectedVariables.onboarding_state);
    const step = currentV2OnboardingStep(config.onboarding, prevState);
    // Sem passo pendente o onboarding acabou: segue para o LLM normal. Antes
    // `onboardingActive` ficava true sem LLM e todo turno virava handoff.
    if (step) {
      onboardingActive = true;
      const llmForStep = await callLLMWithTheme(config, context, input, resolved, themeId, collectedVariables, rule, owner, stage, false, priorSummary, transparentTransfer, voiceSection);
      llmOutput = llmForStep.llmOutput;
      prompt = llmForStep.prompt;
      inputTokens = llmForStep.inputTokens;
      outputTokens = llmForStep.outputTokens;
      latencyMs = llmForStep.latencyMs;
      toolCalls = llmForStep.toolCalls;
      governorStats = llmForStep.governorStats;

      if (llmOutput && isV2OnboardingStepCompleted(step, context, llmOutput)) {
        const nextState = advanceV2OnboardingState(config.onboarding, prevState, step.id);
        collectedVariables.onboarding_state = nextState as unknown as Record<string, unknown>;
      } else {
        const nextState = incrementStepAttempt(prevState, step.id);
        collectedVariables.onboarding_state = nextState as unknown as Record<string, unknown>;
        if (shouldHandoffOnboardingStep(step, nextState)) {
          noteV2Fact("handoffCause", "onboarding", { keepFirst: true });
          const sent = await performHandoff(step.handoffOnStuck);
          const stuckFailed = failedHandoffRecord();
          const stuckOwner = stuckFailed?.owner ?? "pessoa";
          await upsertV2ConversationState({ organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, owner: stuckOwner, counters: counters as V2Counters, versionId: versionId, collectedVariables, ...slaArm() });
          await logV2Turn({
            organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
            inboundText: input.userMessage, crmContext: context, prompt, llmOutput, reply: sent,
            executedActions: [stuckFailed ? { action: { type: "handoff" }, ok: false, error: HANDOFF_FAILED } : { action: { type: "handoff" }, ok: true }], discardedActions: [], handoff: !stuckFailed,
            latencyMs, inputTokens, outputTokens, owner: stuckOwner, stage, themeId, appliedRuleId, versionId, toolCalls, governorStats,
            ...(stuckFailed ? { error: HANDOFF_FAILED } : {}),
          });
          return { handoff: !stuckFailed, closed: false, sentReply: sent };
        }
      }
    }
  }

  // LLM normal
  if (!onboardingActive) {
    // Teto diário de tokens do agente. Existia na tela/schema mas o
    // cost-guard nunca era chamado.
    const cap = await checkV2CostCap({
      config,
      agentId: resolved.agentConfigId,
      organizationId: orgId,
      inputTokens: 0,
      outputTokens: 0,
    }).catch(() => ({ allowed: true as const }));
    if (!cap.allowed) {
      noteV2Fact("handoffCause", "cost_cap", { keepFirst: true });
      await handoffAndReply(resolved, orgId, contactId, loadedContext, input, config, stateRow, versionId, renderMessage(config.handoff.message, vars, defaultFormatter()), counters, themeId);
      return { handoff: true, closed: false };
    }

    // Atalho > gatilho > significado > assunto atual (ver theme-semantic).
    // Resposta a uma pergunta do agente fica no assunto em andamento.
    const lastOut = !themeFromRule
      ? await Promise.resolve()
          .then(() =>
            prisma.message.findFirst({
              where: { conversationId: input.conversationId, direction: "out", isPrivate: false, messageType: { not: "note" } },
              orderBy: { createdAt: "desc" },
              select: { content: true, createdAt: true },
            }),
          )
          .catch(() => null)
      : null;
    const answeringQuestion = agentAskedQuestion(lastOut?.content ?? null, config);
    // Resposta curta ("Sim", "o segundo") a uma pergunta, sem assunto ainda: escolhe
    // junto com a mensagem do cliente que veio antes da pergunta.
    let themeText = input.userMessage;
    if (!themeFromRule && !themeId && answeringQuestion && lastOut?.createdAt) {
      const prevIn = await Promise.resolve()
        .then(() =>
          prisma.message.findFirst({
            where: {
              conversationId: input.conversationId, direction: "in", isPrivate: false, messageType: { not: "note" },
              createdAt: { lt: lastOut.createdAt },
              ...(input.messageIds?.length ? { id: { notIn: input.messageIds } } : {}),
            },
            orderBy: { createdAt: "desc" },
            select: { content: true },
          }),
        )
        .catch(() => null);
      const prevText = prevIn?.content && !isMediaPlaceholderText(prevIn.content) ? prevIn.content : null;
      const t = themeTextForSelection({
        message: input.userMessage, previousClientMessage: prevText, answeringQuestion, hasCurrentTheme: false,
        shortMessageWords: themeThresholdsOf(config).shortMessageWords,
      });
      if (t.combined) {
        themeText = t.text;
        traceStep("assunto", "Resposta curta a uma pergunta → assunto escolhido junto com a mensagem anterior do cliente");
      }
    }
    const selection: V2ThemeSelection = themeFromRule
      ? { theme: getV2ThemeById(config, themeId), method: "kept" }
      : await selectV2ThemeSemantic({
          config,
          message: themeText,
          currentThemeId: themeId,
          apiKey: await tryGetAgentApiKey(resolved.agentConfigId),
          answeringQuestion: !!themeId && answeringQuestion,
        });
    themeId = selection.theme?.id ?? themeId;
    traceStep("assunto", selection.theme
      ? `Assunto "${selection.theme.name}" — ${
          selection.method === "trigger"
            ? "um gatilho casou com a mensagem"
            : selection.method === "semantic"
              ? `mais próximo em significado (similaridade ${selection.similarity?.toFixed(2)})`
              : selection.answer
                ? "mantido: o cliente respondia a uma pergunta do agente"
                : "mantido o assunto da conversa"
        }`
      : `Nenhum assunto${selection.similarity !== undefined ? ` (mais próximo teve similaridade ${selection.similarity.toFixed(2)}, abaixo do mínimo)` : ""}`,
      { method: selection.method, themeId: selection.theme?.id ?? null });
    noteV2Fact("theme", { method: selection.method, themeId: selection.theme?.id ?? null, similarity: selection.similarity ?? null });
    if (selection.theme?.directHandoff) {
      // "Passar direto para o destino sem responder": transfere para o
      // destino do assunto sem chamar o modelo.
      traceStep("assunto", `"${selection.theme.name}" vai direto para o destino, sem resposta do agente`);
      noteV2Fact("handoffCause", "direct_theme", { keepFirst: true });
      llmOutput = {
        reply: "",
        handoff: true,
        concluded: false,
        confirmed: null,
        outOfScope: false,
        sentiment: "neutral",
        collected: {},
        reason: "Assunto com transferência direta.",
        actions: [],
      };
    } else {
      const llmResult = await callLLMWithTheme(config, context, input, resolved, themeId, collectedVariables, rule, owner, stage, humanRequestWithSubject, priorSummary, transparentTransfer, voiceSection);
      llmOutput = llmResult.llmOutput;
      prompt = llmResult.prompt;
      inputTokens = llmResult.inputTokens;
      outputTokens = llmResult.outputTokens;
      latencyMs = llmResult.latencyMs;
      toolCalls = llmResult.toolCalls;
      governorStats = llmResult.governorStats;
      lastAgentMessage = llmResult.lastAgentMessage ?? null;
      historyLength = llmResult.historyLength ?? 0;
      clientHistory = llmResult.clientTexts ?? [];
      groundingSources = llmResult.groundingSources ?? [];
      conversationHistory = llmResult.conversationTexts ?? [];
    }
  }

  // O modelo demorou e o turno foi retomado por outro processo: esta
  // execução não envia mais nada (a outra responde).
  if (!(await ownsTurn())) {
    traceStep("parada", "Turno retomado por outro processo (passou do teto de tempo) → esta execução não envia");
    return { handoff: false, closed: false, error: "Turno retomado por outro processo (passou do teto de tempo)" };
  }

  // Guarda "sem material": nada nos materiais cobre a mensagem e a resposta
  // afirma fatos (número, prazo, passo, caminho, link) que não vêm do
  // cadastro do cliente. Aplica a saída configurada.
  let noSourceApplied = false;
  // A conferência respondeu só com a frase de "sem fonte": sem fecho nem anexo do material.
  if ((peekV2Fact("verification") as { onlyFallback?: boolean } | undefined)?.onlyFallback) noSourceApplied = true;
  if (llmOutput) {
    const guarded = applyNoSourceGuard({
      config,
      output: llmOutput,
      context,
      toolCalls,
      queriedEmpty: allQueryToolResultsEmpty(toolCalls),
      prefetch: peekV2Fact("prefetch") as V2PrefetchFact | undefined,
      themeId,
      conversationTexts: [input.userMessage, ...conversationHistory],
    });
    if (guarded.applied && guarded.trimmed) {
      traceStep("verificação", "Nada nos materiais cobre a mensagem: saiu só a frase sem apoio da explicação antes da transferência");
    } else if (guarded.applied && guarded.explanationDropped) {
      traceStep("verificação", "Nada nos materiais cobre a mensagem e a explicação antes da transferência afirmava fatos → só o aviso de transferência sai");
    } else if (guarded.applied) {
      noSourceApplied = !guarded.handoff;
      if (guarded.handoff) noteV2Fact("handoffCause", "no_source", { keepFirst: true });
      traceStep("verificação", guarded.handoff
        ? "Nada nos materiais cobre a mensagem e a resposta afirmava fatos → transfere"
        : "Nada nos materiais cobre a mensagem e a resposta afirmava fatos → mensagem \"sem material\"");
    }
  }

  // Governor: se estourou o limite de chamadas e não tem material nem dado do
  // cliente, não pode responder de memória.
  if (
    llmOutput &&
    !llmOutput.handoff &&
    !llmOutput.concluded &&
    governorStats?.limitHit &&
    (!toolCalls?.length || allQueryToolResultsEmpty(toolCalls)) &&
    !context.contact &&
    !context.selectedDeal
  ) {
    // Frase de "sem fonte" que promete a equipe: com destino, transfere de verdade.
    const noSourceMessage = noSourceReplyMessage(config);
    const promised = !!noSourceMessage && promisesTeam(noSourceMessage) && hasHandoffDestination(config);
    if (noSourceMessage && !promised) {
      noSourceApplied = true;
      llmOutput.handoff = false;
      llmOutput.reply = safeNoSourceMessage(config);
      llmOutput.reason = "Limite de chamadas de ferramenta atingido sem resultados — saída 'sem material de consulta' configurada";
    } else {
      llmOutput.handoff = true;
      llmOutput.reply = config.handoff.message;
      llmOutput.reason = "Limite de chamadas de ferramenta atingido sem resultados";
      noteV2Fact("handoffCause", "no_source", { keepFirst: true });
      noteTurnError("limit_tools");
    }
  }

  for (const call of toolCalls ?? []) {
    if ((call as { args?: { prefetch?: boolean } }).args?.prefetch) continue;
    traceStep("ferramenta", describeToolCall(call));
  }
  if (llmOutput) {
    const modelTools = (toolCalls ?? [])
      .filter((c) => !(c as { args?: { prefetch?: boolean } }).args?.prefetch)
      .map((c) => c.toolName);
    traceStep("llm", `Decisão do modelo: ${llmOutput.reason?.trim() || "(sem motivo informado)"}${
      llmOutput.handoff ? " · pediu transferência" : ""}${llmOutput.concluded ? " · encerrou" : ""}${
      modelTools.length ? ` · consultou: ${modelTools.join(", ")}` : ""}`,
      { confirmed: llmOutput.confirmed, outOfScope: llmOutput.outOfScope, tokens: inputTokens + outputTokens });
  } else {
    traceStep("llm", `O modelo não respondeu (erro: ${prompt || "desconhecido"}) → transferência`);
  }

  // Pedido novo nesta mensagem não encerra (a despedida ia no lugar da resposta).
  if (llmOutput && keepOpenOnNewRequest(config, input.userMessage, llmOutput)) {
    traceStep("encerramento", "O modelo quis encerrar, mas o cliente fez um pedido nesta mensagem → a resposta vai e o atendimento segue aberto");
  }

  if (!llmOutput) {
    noteV2Fact("handoffCause", "error", { keepFirst: true });
    // "Erro técnico" configurado na tela só valia no modo de teste.
    const fallback = config.fallback?.error?.message || config.handoff.message;
    await handoffAndReply(resolved, orgId, contactId, loadedContext, input, config, stateRow, versionId, fallback, counters, themeId);
    return { handoff: true, closed: false, sentReply: fallback };
  }

  // Nenhum assunto por atalho, palavras ou sentido: vale o que o modelo
  // indicou (a Conversa de teste já fazia assim). Fica para os próximos turnos.
  if (!themeId && llmOutput.theme && config.themes.some((t) => t.id === llmOutput!.theme)) {
    themeId = llmOutput.theme;
    traceStep("assunto", `O modelo indicou o assunto "${getV2ThemeById(config, themeId)?.name ?? themeId}"`);
    noteV2Fact("theme", { method: "model", themeId, similarity: null });
  }

  // Memória: o que o LLM coletou neste turno fica para os próximos.
  Object.assign(collectedVariables, llmOutput.collected ?? {});
  // Áudio: o "sim" só vale se a pergunta de permissão foi feita; o "não", sempre.
  applyVoiceConsent(counters, llmOutput.voiceConsent);

  // Ações permitidas. Sem assunto ativo valem as ferramentas habilitadas na
  // config (antes só handoff/close/tema/variável passavam e até o
  // `messageModel` do próprio LLM era descartado sem aviso).
  const activeTheme = getV2ThemeById(config, themeId);
  const allowedModelIds = allowedMessageModelIdsFor(config, activeTheme);
  const allowedFlowIds = allowedFlowIdsFor(config);
  const allowedTools = allowedActionTypes(config, activeTheme);

  // Handoff não passa pelo executor: vira sinal e roda uma vez só, depois
  // do aviso ao cliente (ver `performHandoff`).
  let wantsHandoff = llmOutput.handoff;
  let requestedDestination: V2Destination | undefined;
  const noteModelHandoff = () =>
    noteV2Fact("handoffCause", mentionsHumanRequest(config, input.userMessage) ? "human_request" : "model", { keepFirst: true });
  if (wantsHandoff) noteModelHandoff();
  const allowedActions: V2Action[] = [];
  for (const a of llmOutput.actions) {
    if (a.type === "handoff") {
      wantsHandoff = true;
      noteModelHandoff();
      const dest = (a as { destination?: V2Destination }).destination;
      // `ownership` que o modelo traga é descartado: o modo vem só da configuração.
      // O `message` (aviso de transferência) também: texto do modelo não chega ao
      // cliente sem a guarda de saída, e o aviso não passa por ela. Sai o aviso
      // configurado do agente ou o padrão (D1).
      if (dest && typeof dest === "object" && typeof dest.type === "string") {
        const checked = destinationFromModelChecked(config, dest);
        requestedDestination = checked.destination;
        if (checked.noticeDropped) {
          noteDecisionDiscard({ kind: "action", type: "handoff", reason: "model_notice_not_allowed", layer: "guard" });
          traceStep("guarda", "Aviso de transferência escrito pelo modelo descartado: sai o aviso configurado do agente (ou o padrão)");
        }
      }
      continue;
    }
    if (!allowedTools.has(a.type) || !actionValueAllowed(config, a)) {
      discardedActions.push(a);
      noteDecisionDiscard({ kind: "action", type: a.type, reason: allowedTools.has(a.type) ? "value_not_allowed" : "tool_not_allowed", layer: "config_policy" });
      continue;
    }
    // Modelo fora da lista liberada = o LLM inventou/escolheu um modelo que
    // o operador não autorizou para este agente/assunto.
    if (a.type === "send_message_model" && !allowedModelIds.includes(String((a as { modelId?: unknown }).modelId ?? ""))) {
      discardedActions.push(a);
      noteDecisionDiscard({ kind: "action", type: a.type, reason: "message_model_not_allowed", layer: "config_policy" });
      continue;
    }
    if (a.type === "send_whatsapp_flow" && !allowedFlowIds.includes(String((a as { flowId?: unknown }).flowId ?? ""))) {
      discardedActions.push(a);
      noteDecisionDiscard({ kind: "action", type: a.type, reason: "flow_not_allowed", layer: "config_policy" });
      continue;
    }
    // Cartão de produto fora da lista liberada no catálogo do agente.
    if (a.type === "send_product" && !productAllowedByPolicy(config, String((a as { productId?: unknown }).productId ?? ""))) {
      discardedActions.push(a);
      noteDecisionDiscard({ kind: "action", type: a.type, reason: "product_not_allowed", layer: "config_policy" });
      continue;
    }
    allowedActions.push(a);
  }
  // Registro de decisão (E1.4): o que a política permitia neste turno.
  noteDecisionEligible([...allowedTools, "handoff"], allowedTools.has("close_conversation") ? ["reply", "handoff", "close"] : ["reply", "handoff"]);

  if (discardedActions.length > 0) {
    traceStep("ações", `Descartadas (fora do permitido neste assunto/config): ${discardedActions.map((a) => a.type).join(", ")}`);
  }

  // Cliente confuso ("?", "não entendi"): "Quando não souber › Cliente
  // confuso" = refazer (padrão) — refaz a última pergunta em vez de
  // transferir. Pedido de pessoa continua transferindo.
  if (
    wantsHandoff &&
    (config.fallback?.confusion?.action ?? "rephrase") === "rephrase" &&
    peekV2Fact("handoffCause") === "model" &&
    isConfusionMessage(input.userMessage)
  ) {
    wantsHandoff = false;
    requestedDestination = undefined;
    llmOutput.handoff = false;
    llmOutput.reply = rephraseAfterConfusion(lastAgentMessage, config);
    traceStep("resposta", "Cliente mostrou que não entendeu → refaz a pergunta em vez de transferir");
    noteDecisionDiscard({ kind: "strategy", type: "handoff", reason: "confusion_rephrase", layer: "engine_policy" });
  }

  // "Se continuar divergente, encaminho": a resposta condiciona a
  // transferência ao que o cliente vai conferir. Transferir já deixava o
  // cliente na fila sem ter conferido; ele responde e o próximo turno decide.
  let conditionalWait = false;
  if (wantsHandoff && peekV2Fact("handoffCause") === "model" && !llmOutput.concluded && conditionalHandoff(llmOutput.reply)) {
    wantsHandoff = false;
    requestedDestination = undefined;
    llmOutput.handoff = false;
    conditionalWait = true;
    traceStep("transferência", "A resposta condiciona a transferência (“se … encaminho”) → espera o cliente responder");
    noteDecisionDiscard({ kind: "strategy", type: "handoff", reason: "conditional_handoff_wait", layer: "engine_policy" });
  }
  // Pediu pessoa com o assunto e a configuração é "tentar resolver antes":
  // o modelo respondia E transferia no mesmo turno (passo a passo seguido
  // de "vou te passar para o time"). Responde, oferece a equipe e espera.
  let humanRequestOffer = false;
  if (wantsHandoff && humanRequestWithSubject && answersBeforeHandoff(llmOutput.reply)) {
    const kept = handoffExplanation(llmOutput.reply);
    if (kept) {
      wantsHandoff = false;
      requestedDestination = undefined;
      llmOutput.handoff = false;
      llmOutput.reply = `${kept}\n\n${renderMessage(systemMessage(config, "humanRequestOffer"), vars, defaultFormatter())}`;
      counters.humanRequestOffered = true;
      humanRequestOffer = true;
      traceStep("transferência", "Pediu pessoa com o assunto: respondeu primeiro e ofereceu a equipe se não resolver → não transfere agora");
      noteDecisionDiscard({ kind: "strategy", type: "handoff", reason: "human_request_offer", layer: "engine_policy" });
    }
  }

  // Sentimento
  const sentiment = detectV2Sentiment(config, input.userMessage);
  // Só com a detecção ligada: desligada, o "neutro" é valor fixo, não observação.
  if (config.sentiment.enabled) noteDecisionObservation({ key: "sentiment", origin: "inference", source: "keywords", independentOfReply: true, ref: sentiment });
  if (shouldActOnSentiment(config, sentiment)) {
    // "Notificar e continuar" e "Apenas registrar" também transferiam.
    if (config.sentiment.action === "handoff") {
      if (!wantsHandoff) noteDecisionDiscard({ kind: "strategy", type: "reply", reason: "sentiment_handoff", layer: "engine_policy" });
      wantsHandoff = true;
      noteV2Fact("handoffCause", "sentiment", { keepFirst: true });
      traceStep("sentimento", `Cliente classificado como "${sentiment}" → transferência`);
    } else {
      traceStep("sentimento", `Cliente classificado como "${sentiment}" → registrado, atendimento continua`);
    }
  }

  // Mensagens sem sentido/fora de escopo seguidas (limite `nonsenseLimit`).
  counters.nonsenseMessages = llmOutput.outOfScope ? counters.nonsenseMessages + 1 : 0;

  // A resposta do modelo não é mais trocada por trecho cru da base quando
  // "não cita o material": isso mandava ao cliente o material bruto em vez
  // da resposta. Invenção é tratada na checagem de nomes/valores/palpites.
  // Conteúdo da empresa que a resposta pode citar: trechos lidos e o texto das
  // mensagens prontas (links delas saem mesmo fora dos endereços liberados) —
  // a escolhida e, quando a resposta traz link, as liberadas no assunto: o
  // modelo vê o texto delas e às vezes o copia sem pedir o envio ou com o id
  // errado; o link saía como não liberado e sobrava "Android:" vazio.
  const chosenModelIds = (llmOutput.actions ?? [])
    .filter((a) => a.type === "send_message_model" && typeof a.modelId === "string")
    .map((a) => a.modelId as string);
  const ownerModelIds = [...new Set([...chosenModelIds, ...(/https?:\/\//i.test(llmOutput.reply) ? allowedModelIds : [])])];
  const chosenModelTexts = ownerModelIds.length > 0
    ? ((await Promise.resolve()
        .then(() => prisma.messageTemplate.findMany({ where: { id: { in: ownerModelIds }, organizationId: orgId }, select: { content: true } }))
        .catch(() => [])) ?? []).map((r) => r.content ?? "")
    : [];
  const guardContext = {
    contact: context.contact,
    citableContact: context.citableContact ?? null,
    selectedDeal: context.selectedDeal,
    citableDeal: context.citableDeal ?? null,
    // O que o cliente já disse na conversa e o que veio das consultas
    // (catálogo, CRM) e dos dados coletados não é segredo: o curso que o
    // próprio lead escolheu e o agente gravou no negócio não some da resposta.
    publicTexts: [
      input.userMessage,
      ...clientHistory,
      ...lookupResultTexts(toolCalls),
      ...Object.values(collectedVariables ?? {}).filter((v): v is string => typeof v === "string"),
    ],
    ownerTexts: [...knowledgeChunkTexts(toolCalls), ...chosenModelTexts],
    // Privacidade (sempre): dado pessoal do próprio contato que o cliente não escreveu não sai.
    contactPii: contactPiiOf(context.contactRaw),
    customerTexts: [input.userMessage, ...clientHistory],
  };
  const guard = guardV2Output(llmOutput.reply, config.allowedDomains, guardContext, systemMessage(config, "returnPromiseHandoff"));
  // Negrito conforme "Quem é o agente › Destaques em negrito".
  let replyText = applyBoldPolicy(guard.text, config.bold);
  // "Vou te enviar a orientação" sem mensagem pronta deixava o cliente sem
  // nada. Se o assunto tem uma que combina com o pedido, ela sai neste turno.
  if (
    announcesSending(replyText) &&
    !llmOutput.actions.some((a) => a.type === "send_message_model" || a.type === "send_material_attachment") &&
    allowedModelIds.length > 0 &&
    allowedTools.has("send_message_model")
  ) {
    const rows = await Promise.resolve()
      .then(() =>
        prisma.messageTemplate.findMany({
          where: { id: { in: allowedModelIds }, organizationId: orgId },
          select: { id: true, name: true, content: true },
        }),
      )
      .catch(() => [] as Array<{ id: string; name: string; content: string | null }>);
    const promisedId = pickPromisedModelId(replyText, input.userMessage, rows ?? []);
    if (promisedId) {
      allowedActions.push({ type: "send_message_model", modelId: promisedId });
      traceStep("ações", "Prometeu enviar e não escolheu mensagem pronta — enviada a do assunto que combina com o pedido");
    }
  }
  if (guard.warnings.length > 0) traceStep("guarda", guard.warnings.join("; "));
  // Só contagem, nunca o conteúdo.
  if (guard.piiEchoBlocked) noteV2Fact("pii_echo_blocked", guard.piiEchoBlocked);
  if (guard.forceHandoff) {
    if (!wantsHandoff) noteDecisionDiscard({ kind: "strategy", type: "reply", reason: "guard_handoff", layer: "guard" });
    wantsHandoff = true;
    noteV2Fact("handoffCause", "guard", { keepFirst: true });
  }

  // Texto do modelo que chega ao cliente fora da resposta (variáveis de mensagem
  // pronta, parâmetros de modelo do WhatsApp, rótulos de opção, memória usada para
  // renderizar): passa pela MESMA guarda de saída da resposta. O que ela alteraria
  // não sai "limpo": o valor cai e o motivo vai para o registro de decisão (D1).
  const fragmentClientTexts = [input.userMessage, ...clientHistory];
  // Mesmas fontes de fato da resposta (llm.ts: base lida, calendário, horário, data de hoje,
  // avisos, cartões de produto), mais as que só o motor conhece. A mensagem e o histórico do
  // cliente NÃO entram aqui: texto dele não vira afirmação da empresa (preço, percentual, promessa).
  const fragmentSources = [
    ...groundingSources,
    ...knowledgeChunkTexts(toolCalls),
    ...lookupResultTexts(toolCalls),
    ...chosenModelTexts,
    ...config.globalRules,
    config.tone ?? "",
    ...config.variables.map((v) => `${v.key}: ${v.value}`),
    JSON.stringify([context.contact, context.selectedDeal, context.citableContact ?? null, context.citableDeal ?? null]),
  ].map(canonSource);
  const passesOutputGuard = (text: string): boolean => {
    if (!text.trim()) return true;
    const g = guardV2Output(text, config.allowedDomains, guardContext, systemMessage(config, "returnPromiseHandoff"));
    if (g.text !== text || g.warnings.length > 0 || g.forceHandoff) return false;
    // Conferência de fatos sem chamada ao modelo. Valor e percentual só valem com fonte da
    // empresa (cliente que escreve "R$ 30" não cria preço). Data, telefone e e-mail que o
    // próprio cliente disse (mensagem atual ou histórico dele) valem: é dado dele. Prazo segue
    // a regra da resposta (número que o cliente escreveu). Sem número/fato, nada a conferir.
    return unsupportedFigures(text, fragmentSources, []).length === 0 && unsupportedFacts(text, fragmentSources, fragmentClientTexts, { clientData: true }).length === 0;
  };
  const textGuard = sanitizeModelTextActions(allowedActions, passesOutputGuard);
  if (textGuard.drops.length > 0) {
    allowedActions.splice(0, allowedActions.length, ...textGuard.actions);
    for (const d of textGuard.drops) noteDecisionDiscard({ kind: "action", type: d.type, reason: "model_text_not_allowed", layer: "guard" });
    for (const a of textGuard.discarded) discardedActions.push(a);
    traceStep("guarda", `Texto do modelo fora da resposta barrado pela guarda de saída: ${textGuard.drops.map((d) => `${d.type}.${d.field}`).join(", ")}`);
  }
  const safeCollected = guardedCollected(llmOutput.collected, passesOutputGuard);
  if (safeCollected.dropped > 0) {
    noteDecisionDiscard({ kind: "action", type: "set_variable", reason: "model_text_not_allowed", layer: "guard" });
    traceStep("guarda", `Memória do modelo com texto barrado pela guarda de saída (${safeCollected.dropped}) não entra nas mensagens`);
  }

  // Registro de decisão (E1.4): desfecho e ações deste caminho fixados aqui,
  // depois da política e das guardas e antes de executar.
  noteDecisionMoment(allowedActions.map((a) => a.type));

  // Executa ações
  const actionCtx = { ...buildActionCtx(resolved!.userId, resolved!.agentConfigId, orgId, config, loadedContext, input, contactId, mapV2AutonomyToPrisma(config.autonomyMode), (v) => { counters.surveyPending = v; }), ownershipGate: ownershipActionGate };
  actionCtx.llmOutput = safeCollected.dropped > 0 ? { ...llmOutput, collected: safeCollected.collected as typeof llmOutput.collected } : llmOutput;
  // Ações que mandam mensagem ao cliente saem DEPOIS da reply (a reply
  // apresenta, a mensagem pronta/produto/modelo vem em seguida). As demais
  // (tag, campo, nota…) rodam agora.
  const OUTBOUND_ACTIONS = new Set(["send_message_model", "send_product", "send_whatsapp_template", "send_whatsapp_flow", "send_message", "send_material_attachment"]);
  let outboundActions = allowedActions.filter((a) => OUTBOUND_ACTIONS.has(a.type));
  // Resposta trocada pela mensagem "sem material": anexo de material não cabe.
  if (noSourceApplied) outboundActions = outboundActions.filter((a) => a.type !== "send_material_attachment");
  // Mensagem pronta enviada há pouco (cliente repetiu o pedido): não sai de
  // novo. Antes a introdução ("vou te enviar…") saía, o texto era barrado
  // pela trava anti-repetição e o cliente ficava sem nada.
  const requestedModelIds = outboundActions
    .filter((a) => a.type === "send_message_model" && typeof a.modelId === "string")
    .map((a) => a.modelId as string);
  if (requestedModelIds.length > 0) {
    const alreadySent = await recentlySentMessageModels(input.conversationId, requestedModelIds).catch(() => new Set<string>());
    if (alreadySent.size > 0) {
      // "Não recebi o vídeo": decide pelo que saiu de fato (a entrega). Antes
      // a resposta era "te enviei logo acima 👆" com o envio marcado como falha.
      let plan: ReturnType<typeof mediaResendPlan> = null;
      if (saysNotReceived(input.userMessage)) {
        const since = resendWindowStart(Date.now(), await lastV2ResetAt(input.conversationId).catch(() => null));
        plan = mediaResendPlan(await recentMediaDeliveries(input.conversationId, since).catch(() => []), config);
      }
      if (plan?.resend) {
        outboundActions = outboundActions.map((a) =>
          a.type === "send_message_model" && alreadySent.has(a.modelId as string) ? ({ ...a, mediaOnly: true } as V2Action) : a,
        );
        replyText = plan.reply;
        traceStep("mídia", plan.trace);
      } else {
        outboundActions = outboundActions.filter((a) => !(a.type === "send_message_model" && alreadySent.has(a.modelId as string)));
        traceStep("ações", `Mensagem pronta já enviada nesta conversa há pouco — não reenviada (${[...alreadySent].join(", ")})`);
        if (plan) {
          replyText = plan.reply;
          traceStep("mídia", plan.trace);
          if (plan.handoff) {
            wantsHandoff = true;
            noteV2Fact("handoffCause", "media_failed", { keepFirst: true });
          }
        } else if (!outboundActions.some((a) => a.type === "send_message_model") && replyText.trim().split(/\s+/).length <= 30) {
          // Resposta que só apresentava o material vira o aviso de que ele está acima.
          replyText = systemMessage(config, "materialAlreadySent");
        }
      }
    }
  }
  // Resposta longa + mensagem pronta escolhida pelo modelo:
  // - a mensagem pronta traz o que a resposta explica → a resposta vira só a
  //   introdução (o cliente não lê o mesmo conteúdo duas vezes);
  // - traz outra coisa (ou é só arquivo) → saem as duas: a resposta completa e,
  //   depois, a mensagem pronta. Antes a resposta virava "Faça assim:" com um
  //   conteúdo que não era o pedido; depois a mensagem pronta era descartada e
  //   o vídeo configurado não chegava.
  // O administrador escolhe o que vale (Mensagens prontas › quando também há
  // material; exceção por assunto): automático, as duas, só uma ou combinar.
  const mmMode = messageModelModeFor(config, themeId);
  if (messageModelFilesOnly(mmMode) && outboundActions.some((a) => a.type === "send_message_model")) {
    outboundActions = outboundActions.map((a) =>
      a.type === "send_message_model" && (a as { mediaOnly?: unknown }).mediaOnly !== true ? ({ ...a, filesOnly: true } as V2Action) : a,
    );
    traceStep("ações", mmMode === "combine"
      ? "Mensagem pronta combinada na resposta; dela seguem só os arquivos"
      : "Modo “só a resposta”: da mensagem pronta seguem só os arquivos");
  }
  let messageModelCoversReply = mmMode === "message_model";
  if (mmMode === "auto" && replyText.trim().split(/\s+/).length > 40) {
    const modelActions = outboundActions.filter(
      (a) => a.type === "send_message_model" && typeof a.modelId === "string" && (a as { mediaOnly?: unknown }).mediaOnly !== true,
    );
    if (modelActions.length > 0) {
      const rows = await Promise.resolve()
        .then(() =>
          prisma.messageTemplate.findMany({
            where: { id: { in: modelActions.map((a) => a.modelId as string) }, organizationId: orgId },
            select: { id: true, name: true, content: true },
          }),
        )
        .catch(() => [] as Array<{ id: string; name: string; content: string | null }>);
      messageModelCoversReply = (rows ?? []).some(
        (r) => (r.content ?? "").trim() && messageModelCoverage(replyText, r.content ?? "") >= MESSAGE_MODEL_MIN_COVERAGE,
      );
      if (!messageModelCoversReply && (rows ?? []).length > 0) {
        traceStep("ações", `Mensagem pronta ${(rows ?? []).map((r) => `"${r.name}"`).join(", ")} traz outro conteúdo — vai a resposta completa e, em seguida, a mensagem pronta`);
      }
    }
  }
  // Anexo de material que já saiu dentro da trava dele: não sai de novo, e a
  // resposta não pode dizer "segue o vídeo" sem nada chegar.
  const requestedAttachmentIds = [...new Set(outboundActions
    .filter((a) => a.type === "send_material_attachment")
    .flatMap((a) => (Array.isArray((a as { attachmentIds?: unknown }).attachmentIds) ? (a as unknown as { attachmentIds: unknown[] }).attachmentIds : []))
    .filter((x): x is string => typeof x === "string"))];
  if (requestedAttachmentIds.length > 0 && input.conversationId) {
    const blocked = await attachmentsBlockedByResend(resolved!.agentConfigId, input.conversationId, requestedAttachmentIds).catch(() => new Set<string>());
    if (blocked.size > 0) {
      outboundActions = outboundActions
        .map((a) => a.type === "send_material_attachment"
          ? ({ ...a, attachmentIds: ((a as { attachmentIds?: string[] }).attachmentIds ?? []).filter((id) => !blocked.has(id)) } as V2Action)
          : a)
        .filter((a) => a.type !== "send_material_attachment" || ((a as { attachmentIds?: string[] }).attachmentIds ?? []).length > 0);
      traceStep("mídia", `Anexo(s) já enviado(s) nesta conversa dentro da trava de repetição — não reenviado(s) (${[...blocked].join(", ")})`);
      const nothingFollows = !outboundActions.some((a) => a.type === "send_message_model" || a.type === "send_material_attachment");
      if (nothingFollows && announcesSending(replyText)) {
        replyText = replyText.trim().split(/\s+/).length <= 30 ? systemMessage(config, "materialAlreadySent") : `${replyText.trim()}\n\n${systemMessage(config, "attachmentAbove")}`;
      }
    }
  }
  const actionRes = await executeV2Actions(allowedActions.filter((a) => !OUTBOUND_ACTIONS.has(a.type)), actionCtx);
  if (actionRes.results.length > 0) {
    traceStep("ações", actionRes.results
      .map((r) => `${r.action.type}${r.ok ? " ✓" : ` ✗ (${r.error ?? "erro"})`}`)
      .join(", "));
  }
  executedActions = settleSkippedByOwnership(actionRes.results, discardedActions);
  // Retomada agendada: a resposta só promete o retorno que ficou gravado.
  replyText = scheduleReplyNote(replyText, executedActions);
  if (actionRes.results.some((r) => r.ok && ["send_message_model", "send_product", "send_material_attachment"].includes(r.action.type))) {
    counters.guidanceGiven = true;
  }
  Object.assign(collectedVariables, variablesFromActions(actionRes.results));
  anyHandoff = wantsHandoff;
  // O modelo só encerra com confirmação explícita do cliente ("resolvido",
  // "não preciso de mais nada") ou clique num botão. "Ok" / "certo" / 👍
  // depois de uma orientação é confirmação de leitura: encerrar aí deixava o
  // cliente que voltava com a dúvida um minuto depois sem agente e com os
  // botões "mortos". Quem encerra esse caso é a inatividade.
  if (llmOutput.concluded && !actionRes.anyClose && !chosenOption && isShortAckText(input.userMessage) && !isExplicitResolution(input.userMessage)) {
    traceStep("encerramento", "Modelo quis encerrar após confirmação curta (\"ok\") → segue aberto; a inatividade encerra se o cliente não voltar");
    llmOutput.concluded = false;
  }
  anyClose = actionRes.anyClose || llmOutput.concluded;
  if (actionRes.themeId) themeId = actionRes.themeId;

  // ask_with_options: o executor só devolve as opções; saem com a resposta
  // como botões/lista do WhatsApp (ou numeradas no texto, onde não dá).
  const askOptions = normalizeAskOptions(actionRes.askOptions);
  let replyOptions = askOptions.map((o) => o.label);

  // Confirmação negativa
  if ((stage as V2Stage) === "confirming" && llmOutput.confirmed === false) {
    const identMsg = renderMessage(config.entry.identificationMessage ?? "Entendi. Vou precisar confirmar seus dados. Qual o e-mail ou CPF?", vars, defaultFormatter());
    await sendReply(identMsg);
    await upsertV2ConversationState({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
      stage: "identifying", themeId, versionId: versionId, identificationAttempts: 1, collectedVariables,
    });
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage, crmContext: context, prompt, llmOutput, reply: identMsg,
      executedActions, discardedActions, handoff: false, latencyMs, inputTokens, outputTokens,
      owner, stage: "identifying", themeId, appliedRuleId, versionId,
      toolCalls, governorStats,
    });
    return { handoff: false, closed: false, sentReply: identMsg };
  }

  // Limites de parada (a detecção de loop já contou este turno lá em cima;
  // aqui entra o contador de mensagens sem sentido atualizado agora).
  // Fora do escopo: o limite do início do turno usa o contador antes desta
  // mensagem. Reavalia com o contador novo — o aviso saía duas vezes, e um
  // cliente que voltou ao assunto ficava sem resposta.
  let stopLimits = stop.blocksReply && stop.reason !== NONSENSE_LIMIT_REASON
    ? stop
    : evaluateV2StopLimits(config, counters, input.userMessage, { countLoop: false });
  // Pergunta com conteúdo e o modelo respondeu: a resposta vale mais que o
  // aviso de loop. O aviso é para mensagem curta/sem sentido repetida; uma
  // pergunta real repetida é sinal de que o cliente ainda não teve resposta.
  if (
    stopLimits.blocksReply &&
    stopLimits.reason === "loop detectado" &&
    replyText.trim() &&
    input.userMessage.includes("?") &&
    hasSearchableQuestion(input.userMessage)
  ) {
    traceStep("limites", "Mensagem repetida é uma pergunta com conteúdo e o modelo respondeu → a resposta sai no lugar do aviso de loop");
    counters.loopCount = 0;
    counters.lastLoopMessage = undefined;
    stopLimits = { blocksReply: false, action: "none", reason: "" };
  }
  if (stopLimits.blocksReply) {
    if (stopLimits !== stop) traceStep("limites", `Limite de parada atingido: ${stopLimits.reason} → ${stopLimits.action}`);
    replyText = stopLimits.warn ? stopWarning(config, stopLimits.reason) : "";
    if (stopLimits.warn) traceStep("limites", "Aviso enviado; nas próximas mensagens iguais o agente fica em silêncio");
    if (stopLimits.action === "handoff") {
      anyHandoff = true;
      llmOutput.handoff = true;
      noteV2Fact("handoffCause", "limit", { keepFirst: true });
    } else if (stopLimits.action === "close") {
      anyClose = true;
      llmOutput.concluded = true;
    }
  }

  // Transferir e encerrar no mesmo turno: encerrar vencia, a transferência
  // não acontecia e o cliente ficava sem resposta e sem atendente.
  if (anyHandoff && anyClose) {
    traceStep("encerramento", "Transferência e encerramento no mesmo turno → transfere");
    anyClose = false;
    llmOutput.concluded = false;
  }

  // Mensagem pronta pedida e descartada: a reply seria só a introdução
  // ("segue o material") e nada chegaria. Uma pessoa envia.
  if (
    !anyHandoff &&
    discardedActions.some((a) => a.type === "send_message_model") &&
    !allowedActions.some((a) => a.type === "send_message_model")
  ) {
    traceStep("ações", "Mensagem pronta pedida não está liberada → transferência para enviar o material");
    noteV2Fact("handoffCause", "message_model_not_allowed", { keepFirst: true });
    anyHandoff = true;
  }

  // Fecho configurado ("me avise se funcionou"): o motor põe, não o modelo.
  // Não vai em transferência, encerramento, confirmação, botões nem na
  // resposta de fora do escopo (ela já diz com o que ele pode ajudar).
  // Com material a seguir (mensagem pronta/produto), vai depois dele: na
  // apresentação, "posso ajudar em algo mais?" chegava antes do tutorial.
  const materialFollows = !stopLimits.blocksReply && outboundActions.some((a) => a.type === "send_message_model" || a.type === "send_product" || a.type === "send_material_attachment");
  // A mensagem "sem material" não ganha fecho ("Posso ajudar em algo mais?"
  // colado em "não tenho essa informação").
  // Transferência condicional ("se continuar diferente, encaminho"): a resposta
  // já termina pedindo que o cliente confira e volte; o fecho de passo a passo
  // com "Deu certo / Preciso de ajuda" contradizia o "posso encaminhar".
  // Cortesia ("ok", "obrigado") não ganha "posso ajudar em mais alguma
  // coisa?" com botões: o cliente acabou de dizer que não precisa.
  if (replyText.trim() && classifyReply(replyText) === "procedure") counters.guidanceGiven = true;
  const courtesyInbound = isShortAckText(input.userMessage);
  const endingAllowed = !anyHandoff && !anyClose && askOptions.length === 0 && (stage as V2Stage) !== "confirming" && !llmOutput.outOfScope && !noSourceApplied && !conditionalWait && !courtesyInbound && !humanRequestOffer;
  // Passo a passo que termina com "pelo aplicativo ou pelo site?": a escolha
  // sai e o fecho de passo a passo ("deu certo?") entra no lugar.
  if (endingAllowed && replyText.trim()) {
    const trimmedQuestion = withoutChoiceQuestionAfterSteps(replyText);
    if (trimmedQuestion) {
      traceStep("resposta", "Passo a passo terminava perguntando qual caminho o cliente usa → pergunta tirada; entra o fecho de passo a passo");
      replyText = trimmedQuestion;
    }
  }
  if (endingAllowed && !materialFollows && replyText.trim()) {
    const ending = applyReplyEnding({
      reply: replyText,
      ending: effectiveReplyEnding(config, activeTheme),
      lastAgentMessage,
      turnSeed: historyLength,
    });
    if (ending.added) {
      replyText = ending.text;
      traceStep("resposta", `Fecho acrescentado (${ending.kind === "procedure" ? "passo a passo" : "informação"}): "${ending.added}"`);
      replyOptions = replyEndingButtons(effectiveReplyEnding(config, activeTheme), ending.kind);
    }
  }
  // Aviso de limite no lugar da resposta: sem opções.
  if (stopLimits.blocksReply) replyOptions = [];

  // Resposta vazia do modelo (sem transferir, encerrar, material ou botões):
  // o cliente ficava sem nada. Pergunta o que ele precisa.
  // Etapa, campo, etiqueta ou nota já gravados neste turno: a pessoa acabou
  // de concluir o pedido. "Estou por aqui, me conta o que você precisa"
  // ignora isso. Sem frase, fica em silêncio — não pergunta de novo.
  const stateActionDone = executedActions.some(
    (r) => r.ok && (r.action.type === "move_stage" || r.action.type === "update_field" || r.action.type === "add_tag" || r.action.type === "add_note"),
  );
  if (!anyHandoff && !anyClose && !replyText.trim() && outboundActions.length === 0 && replyOptions.length === 0 && !stopLimits.blocksReply) {
    if (stateActionDone) {
      traceStep("resposta", "A resposta ficou vazia depois de gravar a ação → não pergunta de novo o que o cliente precisa");
    } else {
      replyText = repeatFallback(lastAgentMessage, config);
      traceStep("resposta", "O modelo devolveu uma resposta vazia → pede ao cliente que diga o que precisa");
    }
  }

  // Saudação que ficou para trás: o cliente mandou "Oi" e logo o pedido, e o
  // pedido chegou enquanto este turno pensava. Mandar "Como posso ajudar?"
  // depois do pedido parece que o agente não leu; o próximo turno responde.
  const greetingOnlyReply =
    !anyHandoff &&
    !anyClose &&
    replyOptions.length === 0 &&
    outboundActions.length === 0 &&
    isGreetingOnlyReply(replyText);
  // Pergunta (com ou sem botões) só sai se o cliente não escreveu nada
  // enquanto o agente pensava. Se escreveu — muitas vezes é a resposta à
  // própria pergunta, clicada numa versão anterior —, o turno seguinte
  // decide com tudo em mãos. Antes a pergunta saía em dobro e o cliente
  // respondia às duas.
  // Só PERGUNTA DE TRIAGEM espera (curta, ou com os botões que o modelo
  // pediu). Resposta com conteúdo sai sempre, mesmo que o fecho diga "me
  // avise se deu certo" ou "posso ajudar em mais alguma coisa?" — a versão
  // anterior contava o fecho como pergunta e descartava respostas inteiras
  // quando o cliente mandava um "ok" no meio.
  const coreReply = withoutReplyEndings(replyText, replyEndingPhrases(config)).trim();
  const isTriageQuestion =
    askOptions.length > 0 ||
    (asksClient(coreReply) && coreReply.split(/\s+/).length <= 40 && classifyReply(coreReply) !== "procedure");

  // Trocas sem avanço: o agente respondeu só com outra pergunta (sem
  // orientação, material, ação nem dado coletado) a uma mensagem que não
  // era pergunta — o cliente respondeu e ele insistiu. Passado o limite
  // configurado, a próxima pergunta não sai: a conversa segue pela saída
  // do assunto (destino escolhido) ou encerra. Pergunta de esclarecimento
  // a uma pergunta do cliente não conta; orientação ou dado novo zera.
  if (themeId && themeId !== (stateRow?.themeId ?? undefined)) counters.stalledExchanges = 0;
  // Terminar em "?" não basta: resposta que informa (valor, explicação) e
  // fecha com pergunta avança a conversa — a regra de venda manda fechar
  // quase toda resposta assim, e o limite transferia conversa de venda.
  // A reserva da conferência (resposta cortada que não ficou de pé) não é
  // troca sem avanço: não conta para o limite nem transfere por ele.
  const conferenceFact = peekV2Fact("verification") as { fragmentDiscarded?: boolean; onlyFallback?: boolean } | undefined;
  const conferenceReserve = conferenceFact?.fragmentDiscarded === true || conferenceFact?.onlyFallback === true;
  const probingOnly =
    !anyHandoff && !anyClose && !stopLimits.blocksReply && replyText.trim().length > 0 && !conferenceReserve &&
    (askOptions.length > 0 || coreReply.trimEnd().endsWith("?")) &&
    !hasContentBeyondQuestion(coreReply) &&
    classifyReply(coreReply) !== "procedure" &&
    !materialFollows && outboundActions.length === 0 &&
    Object.keys(llmOutput.collected ?? {}).length === 0;
  // A pergunta só conta depois de sair: a que não foi enviada (o cliente
  // mandou outra mensagem enquanto o agente pensava, envio barrado) não é
  // troca sem avanço — antes duas perguntas que nem chegaram estouravam o limite.
  let stallPending = false;
  // Limite estourado: a resposta já gerada não é apagada — sai o que ela
  // informa (sem a pergunta do fim, que ninguém do agente vai seguir) antes
  // da transferência ou do encerramento.
  let stalledStop = false;
  if (probingOnly && !asksClient(input.userMessage)) {
    if (shouldStopStalled(config, counters)) {
      const stalledAction = config.limits.stalledExchangesAction;
      traceStep("limites", `Limite de trocas sem avanço: ${counters.stalledExchanges} pergunta(s) seguida(s) sem resolver → ${stalledAction === "close" ? "encerra" : "sai pela saída do assunto, sem insistir"}`);
      counters.stalledExchanges = 0;
      stalledStop = true;
      replyText = withoutTrailingQuestion(replyText);
      replyOptions = [];
      if (stalledAction === "close") {
        anyClose = true;
        llmOutput.concluded = true;
      } else {
        anyHandoff = true;
        llmOutput.handoff = true;
        noteV2Fact("handoffCause", "limit", { keepFirst: true });
      }
    } else {
      stallPending = true;
    }
  } else if (!probingOnly && !conferenceReserve) {
    counters.stalledExchanges = 0;
  }
  const asksSomething = !anyHandoff && !anyClose && !stopLimits.blocksReply && isTriageQuestion;
  if ((greetingOnlyReply || asksSomething) && (await newerInboundArrived(input.conversationId, input.messageIds))) {
    traceStep("resposta", greetingOnlyReply
      ? "O cliente já mandou outra mensagem; a saudação não sai — a próxima resposta cobre as duas"
      : "O cliente já mandou outra mensagem enquanto o agente pensava; a pergunta não sai — o próximo turno decide com tudo em mãos");
    replyText = "";
    replyOptions = [];
  }

  // Mensagem pronta a seguir: a resposta só apresenta. Resposta completa +
  // mensagem pronta (adaptada) mandava o mesmo conteúdo duas vezes.
  if (!anyHandoff && messageModelCoversReply && outboundActions.some((a) => a.type === "send_message_model") && replyText.trim().split(/\s+/).length > 40) {
    const intro = introBeforeMaterial(replyText);
    traceStep("resposta", intro ? `Mensagem pronta a seguir: a resposta vira só a introdução (“${intro.slice(0, 80)}”)` : "Mensagem pronta a seguir: a resposta completa não sai (o material já responde)");
    replyText = intro;
  }

  // Resposta por áudio: outro jeito de entregar a mesma resposta, já
  // conferida. Qualquer impedimento (permissão, limite, falha do provedor ou
  // da conversão) deixa a resposta seguir em texto, logo abaixo.
  let voiceDelivered = false;
  const wantsVoice = clientAudioThisTurn || llmOutput.voice === true;
  if (wantsVoice && voiceConfigured(config) && !anyHandoff && !anyClose && replyText.trim() && !humanTookOver && !stopLimits.blocksReply) {
    const cap = config.voice?.dailyCharCap ?? 0;
    const charsToday = cap > 0
      ? await voiceCharsSince(resolved!.agentConfigId, startOfPeriod("day", config.businessHours?.timezone || "America/Sao_Paulo"))
      : 0;
    // Roteiro falado do modelo: só vale se diz o mesmo que a resposta
    // conferida (mesmos números, sem link) e passa pela guarda de saída.
    // Senão, o motor fala a própria resposta.
    // Roteiro que passa: mesmos números e sem link, e a guarda de saída não
    // muda nada nele. Senão o motor faz outro a partir da resposta conferida.
    const speechPasses = (candidate: string): boolean => {
      if (!candidate.trim() || !speechMatchesReply(candidate, replyText)) return false;
      const g = guardV2Output(stripAudioTags(candidate), config.allowedDomains, guardContext, systemMessage(config, "returnPromiseHandoff"));
      return g.warnings.length === 0 && !g.forceHandoff;
    };
    // "rewrite": o roteiro do modelo costuma copiar o texto escrito; a
    // reescrita dedicada à fala sai mais natural e é conferida do mesmo jeito.
    let speech = config.voice?.speechFrom === "rewrite" ? "" : llmOutput.speech?.trim() || "";
    if (speech && !speechPasses(speech)) {
      traceStep("voz", "O roteiro falado trazia algo que não está na resposta conferida → refaz a partir da resposta");
      speech = "";
    }
    const voiceArgs = {
      config,
      counters,
      modelWantsVoice: llmOutput.voice === true,
      clientAudioThisTurn,
      autonomous: config.autonomyMode === "auto",
      hasKey: voiceKeyPresent,
      replyText,
      speech,
      hasOptions: replyOptions.length > 0,
      charsToday,
    };
    let decision = decideVoice(voiceArgs);
    if (decision.action === "speak" && !speech && replyText.trim()) {
      const apiKey = await tryGetAgentApiKey(resolved!.agentConfigId);
      const remade = apiKey
        ? await spokenVersion({ model: config.model, apiKey, reply: stripAudioTags(replyText), style: config.voice?.guidance, audioTags: voiceModelInfo(config.voice?.model).audioTags })
        : "";
      if (speechPasses(remade)) {
        speech = remade;
        decision = decideVoice({ ...voiceArgs, speech });
        traceStep("voz", "Roteiro falado refeito a partir da resposta conferida");
      } else if (remade) {
        traceStep("voz", "O roteiro refeito não passou na conferência → o áudio usa a própria resposta");
      }
    }
    if (decision.action === "ask") {
      // A resposta e o material ficam para depois do "sim" do cliente.
      counters.voiceAsked = true;
      replyText = decision.question;
      outboundActions = [];
      traceStep("voz", "O cliente ainda não autorizou áudio → o agente pergunta antes; a resposta fica para depois do sim");
    } else if (decision.action === "speak" && (await ownershipGate("send_voice")).ok) {
      const voiceRes = await deliverVoiceReply({
        organizationId: orgId,
        agentId: resolved!.agentConfigId,
        agentUserId: resolved!.userId,
        conversationId: input.conversationId,
        contactId: contactId!,
        config,
        spoken: decision.spoken,
        plain: decision.plain,
        // Na mensagem fica o texto escrito e conferido, não o roteiro.
        record: stripAudioTags(replyText),
      });
      if (voiceRes.sent) {
        voiceDelivered = true;
        counters.voiceCount = (counters.voiceCount ?? 0) + 1;
        // Linha escrita junto (o que tem número ou link, ou a linha padrão), se a configuração pedir.
        const companion = voiceCompanionLine(config, replyText);
        const line = companion ? await sendReply(companion, undefined, { bypassDuplicateGuard: true }) : { sent: false };
        sentReply = [`[Áudio] ${decision.plain}`, line.sent && companion ? companion : ""].filter(Boolean).join("\n\n");
        noteV2Fact("send", { sent: true, reason: null });
        traceStep("voz", `Resposta enviada por áudio (${decision.plain.length} caracteres falados${speech ? ", com o roteiro falado" : ""})${line.sent ? " + linha escrita" : ""}`);
      } else {
        traceVoiceSkipped(voiceRes.reason ?? "o áudio não saiu");
      }
    } else if (decision.action === "none") {
      traceVoiceSkipped(decision.reason);
    }
  }

  // A mesma pergunta da mensagem anterior não sai de novo (rajada "Não
  // consigo agora" / "Só amanhã" / "Estou no trabalho" recebia a pergunta
  // do horário três vezes): fica o resto da resposta.
  if (!anyHandoff && !anyClose && replyOptions.length === 0 && replyText.trim() && !isFillerMessage(input.userMessage)) {
    const trimmedQuestion = withoutRepeatedQuestion(replyText, lastAgentMessage);
    if (trimmedQuestion !== replyText) {
      traceStep("resposta", "A resposta repetia a pergunta da mensagem anterior → a pergunta não sai de novo");
      replyText = trimmedQuestion;
    }
  }

  // Envia reply se houver e não for handoff/close
  if (!voiceDelivered && !anyHandoff && !anyClose && replyText.trim()) {
    const withOptions = replyOptions.length > 0 ? buildV2Interactive(replyText, replyOptions, optionTexts) : null;
    let outText = withOptions ? withOptions.fallbackText : replyText;
    // Balões: as primeiras partes saem antes, cada uma com o seu "digitando…";
    // a última segue o envio de sempre (opções, trava de repetição).
    const bubbles = !withOptions && config.replyBubbles === "split" ? splitReplyBubbles(outText) : [];
    const sentBubbles: string[] = [];
    // Cartão de produto no meio, como a equipe faz: apresentação → cartão →
    // pergunta. Antes o cartão chegava depois da pergunta e o "aqui embaixo"
    // apontava para ela.
    const cardSlot = outboundActions.some((a) => a.type === "send_product") && !stopLimits.blocksReply && !humanTookOver
      ? productCardSlot(bubbles)
      : null;
    if (bubbles.length > 1) {
      for (const part of bubbles.slice(0, -1)) {
        const partRes = await sendReply(part, null, { dropIfSuperseded: true });
        if (!partRes.sent) break;
        sentBubbles.push(part);
        if (cardSlot !== null && sentBubbles.length === cardSlot) {
          const cards = outboundActions.filter((a) => a.type === "send_product");
          const cardRes = await executeV2Actions(cards, actionCtx);
          executedActions = [...executedActions, ...cardRes.results];
          outboundActions = outboundActions.filter((a) => a.type !== "send_product");
          traceStep("ações", `Cartão de produto entre as mensagens (depois da ${cardSlot}ª): ${cardRes.results.map((r) => `${r.action.type}${r.ok ? " ✓" : ` ✗ (${r.error ?? "erro"})`}`).join(", ")}`);
        }
      }
      if (sentBubbles.length === bubbles.length - 1) {
        outText = bubbles[bubbles.length - 1];
        traceStep("resposta", `Resposta em ${bubbles.length} mensagens curtas`);
      } else if (sentBubbles.length > 0) {
        outText = bubbles.slice(sentBubbles.length).join("\n\n");
      }
    }
    // A saudação é conferida de novo depois do "digitando…".
    const res = await sendReply(outText, withOptions?.payload, { dropIfSuperseded: greetingOnlyReply || asksSomething });
    noteV2Fact("send", { sent: res.sent, reason: res.sent ? null : (res.reason ?? "unknown") });
    if (res.sent) {
      sentReply = [...sentBubbles, outText].join("\n\n");
      if (withOptions && withOptions.labels.length > 0) {
        counters.pendingOptions = withOptions.labels;
        traceStep("opções", `${withOptions.payload ? (withOptions.payload.kind === "buttons" ? "Botões" : "Lista") : "Opções numeradas"}: ${withOptions.labels.join(" | ")}`);
      }
    } else if (res.reason === "near_duplicate") {
      // A trava anti-repetição do envio olha as últimas mensagens do agente;
      // a do motor, só a anterior. Barrada, o cliente ficava sem nada.
      // A saída se mede também pela resposta barrada (sem o fecho): ela
      // repetia uma explicação, mesmo quando a mensagem anterior era só uma
      // pergunta curta — e "me conta o que você precisa" chegava logo depois
      // de o cliente dizer o que precisava.
      const blocked = withoutReplyEndings(replyText, replyEndingPhrases(config));
      const basis = blocked.length > (lastAgentMessage ?? "").length ? blocked : lastAgentMessage;
      const fallback = repeatFallback(basis, config);
      const clientSaidSomething =
        !chosenOption && !isFillerMessage(input.userMessage) && !isShortAckText(input.userMessage) && !isGreetingOnlyMessage(input.userMessage);
      const nothingToSay = fallback === systemMessage(config, "stillHere");
      // Só imagem/arquivo, sem palavra do cliente, e a resposta repetiria a
      // anterior: ele reenviou o mesmo recibo/print. A resposta anterior
      // já cobre; "ficou alguma dúvida sobre o que te passei?" em cima de um
      // reenvio soava como se ele tivesse perguntado algo.
      const mediaOnlyResend = !chosenOption && input.userMessage.trim() !== "" && clientWordsOnly(input.userMessage) === "";
      if (mediaOnlyResend) {
        traceStep("resposta", "Cliente reenviou imagem/arquivo sem texto e a resposta repetiria a anterior → nada a mandar (a anterior já cobre)");
      } else if (clientSaidSomething && nothingToSay && !anyHandoff && !anyClose) {
        // O cliente disse o que precisa e o agente só repetiria a pergunta:
        // "Estou por aqui! Me conta o que você precisa" em cima disso é
        // surdez. Sai pela saída do assunto (ou encerra), como no limite de
        // trocas sem avanço, com o contexto. Explicação repetida continua
        // com "ficou alguma dúvida sobre o que te passei?".
        const stalledAction = config.limits.stalledExchangesAction;
        traceStep("resposta", `Só repetiria a pergunta depois de o cliente dizer o que precisa → ${stalledAction === "close" ? "encerra" : "transfere pela saída do assunto, com o contexto"}`);
        if (stalledAction === "close") {
          anyClose = true;
          llmOutput.concluded = true;
        } else {
          anyHandoff = true;
          llmOutput.handoff = true;
          noteV2Fact("handoffCause", "limit", { keepFirst: true });
        }
      } else {
        const alt = await sendReply(fallback);
        if (alt.sent) sentReply = fallback;
        else if (!anyHandoff && !anyClose) {
          // A saída também foi barrada (o cliente repete o mesmo pedido e o
          // agente só teria o mesmo a dizer): o cliente ficava sem nada e a
          // conversa parada, porque o encerramento por inatividade espera a
          // última mensagem ser do agente. Sai pela saída do assunto.
          const stalledAction = config.limits.stalledExchangesAction;
          traceStep("resposta", `Resposta e saída barradas por repetição → ${stalledAction === "close" ? "encerra" : "transfere pela saída do assunto, com o contexto"}`);
          if (stalledAction === "close") {
            anyClose = true;
            llmOutput.concluded = true;
          } else {
            anyHandoff = true;
            llmOutput.handoff = true;
            noteV2Fact("handoffCause", "limit", { keepFirst: true });
          }
        }
      }
    }
    // Não enviada fica fora do log do turno: antes o log dizia que o agente
    // respondeu e o cliente não tinha recebido nada.
  }
  if (stallPending && sentReply) counters.stalledExchanges = (counters.stalledExchanges ?? 0) + 1;

  // Prometeu confirmar ("isso eu te confirmo aqui") sem transferir: a dúvida
  // vira nota para a equipe. Antes a promessa ficava sem dono.
  if (sentReply && !anyHandoff && !anyClose && promisesConfirmation(sentReply, noSourceReplyMessage(config), vocabularyOf(config).processSteps)
    && !executedActions.some((r) => r.ok && r.action.type === "add_note")) {
    const note = `Dúvida para a equipe confirmar com o cliente (o agente disse que ia confirmar): "${input.userMessage.trim().slice(0, 500)}"`;
    const noteRes = await executeV2Actions([{ type: "add_note", content: note } as V2Action], actionCtx);
    executedActions = [...executedActions, ...noteRes.results];
    traceStep("ações", noteRes.results[0]?.ok
      ? "Prometeu confirmar sem transferir → nota para a equipe com a dúvida"
      : `Prometeu confirmar sem transferir → nota não gravada (${noteRes.results[0]?.error ?? "erro"})`);
  }

  // Mensagens prontas/produtos/modelos: depois da reply. Não saem quando o
  // turno transfere ou quando um limite de parada bloqueou a resposta.
  if (outboundActions.length > 0 && !anyHandoff && !stopLimits.blocksReply && !humanTookOver) {
    const outRes = await executeV2Actions(outboundActions, actionCtx);
    traceStep("ações", outRes.results
      .map((r) => `${r.action.type}${r.ok ? " ✓" : ` ✗ (${r.error ?? "erro"})`}`)
      .join(", "));
    executedActions = [...executedActions, ...outRes.results];
    // A reply já anunciou o material; se ele não saiu, uma pessoa envia.
    // Barrado só por repetir uma mensagem recente: o cliente já tem o material.
    if (outRes.results.some((r) => !r.ok && r.action.type === "send_message_model" && r.error !== MESSAGE_MODEL_REPEATED)) {
      traceStep("ações", "A mensagem pronta anunciada não foi enviada → transferência");
      noteV2Fact("handoffCause", "message_model_failed", { keepFirst: true });
      anyHandoff = true;
      anyClose = false;
    }

    // Fecho depois do material, em mensagem própria (com os botões, se houver).
    const material = outRes.results
      .filter((r) => r.ok && typeof r.text === "string")
      .map((r) => r.text as string)
      .join("\n\n");
    // "Só a resposta"/"combinar": da mensagem pronta saíram só arquivos; o fecho
    // vem depois deles, pelo tipo da resposta (antes ficava sem fecho nem botões).
    const filesOnlySent = outRes.results.some((r) => r.ok && r.action.type === "send_message_model" && (r.action as { filesOnly?: unknown }).filesOnly === true);
    if (endingAllowed && materialFollows && !anyHandoff && (material.trim() || filesOnlySent)) {
      // O tipo de fecho vem do conjunto que o cliente recebeu (a introdução
      // "siga as instruções abaixo" + a mensagem pronta), não só do texto dela.
      const ending = applyReplyEnding({
        reply: material.trim() ? material : replyText,
        ending: effectiveReplyEnding(config, activeTheme),
        lastAgentMessage: material.trim() ? replyText : null,
        turnSeed: historyLength,
        kindFrom: `${replyText}\n\n${material}`,
      });
      if (ending.added) {
        const buttons = replyEndingButtons(effectiveReplyEnding(config, activeTheme), ending.kind);
        const built = buttons.length > 0 ? buildV2Interactive(ending.added, buttons, optionTexts) : null;
        const text = built ? built.fallbackText : ending.added;
        if ((await sendReply(text, built?.payload)).sent) {
          sentReply = [sentReply, text].filter(Boolean).join("\n\n");
          if (built && built.labels.length > 0) counters.pendingOptions = built.labels;
          traceStep("resposta", `Fecho enviado depois do material: "${ending.added}"`);
        }
      }
    }
  }

  // Handoff: aviso + transferência, uma vez. Destino: o pedido na ação >
  // o do assunto ativo > o padrão da config.
  // Já está na fila da equipe (modo "responder enquanto espera"): transferir
  // de novo só repetia o mesmo aviso fixo a cada mensagem. Responde o que o
  // cliente disse (sem o anúncio de transferência) e devolve à fila. Destino
  // outro agente de IA continua transferindo.
  const queuedDestination = requestedDestination ?? activeTheme?.handoffDestination ?? config.handoff.defaultDestination;
  // Só vira resposta quando o destino é a mesma fila (departamento sem id ou
  // o departamento atual da conversa). Outro setor, uma pessoa ou outro
  // agente de IA: transfere, senão a conversa ficava na fila errada.
  const sameQueue = anyHandoff && !anyClose && waitingInQueue && queuedDestination?.type === "department" &&
    (!queuedDestination.id || queuedDestination.id === (await conversationDepartmentId(input.conversationId)));
  if (sameQueue) {
    const cause = peekV2Fact("handoffCause");
    const fallbackOnly = cause === "verification" || cause === "no_source";
    const answer = fallbackOnly ? noSourceReplyMessage(config) : handoffExplanation(replyText);
    const text = answer || renderMessage(queuedMessageFor(config.handoff.queuedMessage, isWithinV2BusinessHours(config), systemMessage(config, "queueOutsideHours")), vars, defaultFormatter());
    if (text && (await sendReply(text)).sent) sentReply = sentReply ? `${sentReply}\n${text}` : text;
    traceStep("fila", answer
      ? "Conversa já está na fila da equipe → não transfere de novo; responde e devolve à fila"
      : "Conversa já está na fila da equipe → não transfere de novo; só o aviso de fila");
    await releaseToQueue(input.conversationId);
    owner = "pessoa";
    anyHandoff = false;
    llmOutput.handoff = false;
  }

  if (anyHandoff && !anyClose) {
    // Citava algo sem fonte: vale a mensagem "sem material" configurada (o
    // modelo já a montou), não a de transferência padrão.
    const cause = peekV2Fact("handoffCause");
    // Um caminho só de mensagem: explicação curta do modelo (sem as frases
    // que avisam a transferência) + mensagem configurada. O "não encontrei
    // resposta segura" fica só quando não há resposta validada nenhuma
    // (a checagem barrou ou nada nos materiais cobre a mensagem). Antes a
    // mesma situação saía de três jeitos diferentes.
    // "Sem material" transfere só com o aviso. A conferência ("verification")
    // já tirou a frase sem apoio: o que sobrou é explicação conferida e sai
    // antes do aviso — a frase de "sem fonte" não substitui mais o aviso de
    // transferência (saía "Isso eu te confirmo aqui, tá?" sozinha).
    const fallbackOnly = cause === "no_source";
    // Só quando a resposta do modelo é uma explicação de verdade (transferiu
    // por decisão, cliente irritado, anexo que não chega, pedido de pessoa);
    // "segue o material:" de uma mensagem pronta barrada não é explicação.
    const explains = cause === "model" || cause === "verification" || cause === "sentiment" || cause === "media_failed" || cause === "human_request" || (cause === "limit" && stalledStop);
    let explanation = explains && !fallbackOnly && !waitingInQueue ? handoffExplanation(replyText) : "";
    // A conferência cortou a resposta inteira: em vez de só o aviso, diz o
    // que acontece agora (sem afirmar fato). Pedido de boleto respondido só
    // com "Já te retorno por aqui" deixava a cliente sem o "sim".
    // Vale também quando o modelo já pedia a transferência: a causa registrada
    // fica a dele, mas foi a conferência que cortou a frase.
    const verificationCut = cause === "verification" || (peekV2Fact("verification") as { forcedHandoff?: boolean } | undefined)?.forcedHandoff === true;
    let explanationIsAck = false;
    if (!explanation && verificationCut && !fallbackOnly && !waitingInQueue) {
      explanationIsAck = true;
      explanation = renderMessage(systemMessage(config, "verificationHandoffAck"), vars, defaultFormatter());
      traceStep("resposta", "A conferência cortou a resposta inteira → diz que anotou o pedido e que a equipe responde");
    }
    // A explicação diz o mesmo que o aviso que vem logo depois: sai só o aviso.
    const upcomingNotice = renderMessage((requestedDestination ?? activeTheme?.handoffDestination)?.message?.trim() || config.handoff.message, vars, defaultFormatter());
    if (explanation && upcomingNotice && isNearDuplicateReply(explanation, upcomingNotice)) {
      traceStep("resposta", "A explicação repetia o aviso de transferência → sai só o aviso");
      explanation = "";
    }
    if (explanation) {
      const answered = await sendReply(explanation);
      if (answered.sent) {
        sentReply = explanation;
        traceStep("resposta", cause === "sentiment"
          ? "Cliente irritado: responde antes de transferir"
          : cause === "limit"
            ? "Limite de trocas sem avanço: a resposta gerada sai (sem a pergunta do fim) antes de transferir"
          : cause === "media_failed"
            ? "Explica que o anexo não está chegando e chama a equipe"
            : "Explica antes de transferir; a mensagem configurada vem em seguida");
        // Os anexos do material (vídeo, imagem…) acompanham a orientação.
        const attachments = cause === "model" ? outboundActions.filter((a) => a.type === "send_material_attachment") : [];
        if (attachments.length > 0 && !stopLimits.blocksReply) {
          const attRes = await executeV2Actions(attachments, actionCtx);
          executedActions = [...executedActions, ...attRes.results];
          traceStep("mídia", attRes.results.some((r) => r.ok) ? "Anexo enviado junto da orientação, antes de transferir" : "Anexo não enviado antes de transferir");
        }
      }
    }
    // Já estava na fila: o aviso é o de fila (a transferência de novo só redistribui).
    const queuedMsg = waitingInQueue ? queuedMessageFor(config.handoff.queuedMessage, isWithinV2BusinessHours(config), systemMessage(config, "queueOutsideHours")) : "";
    const handoffNote = queuedMsg;
    const hoursNote = outsideHoursNote(config);
    // A explicação que saiu já fecha com pergunta ou já diz que retorna:
    // o aviso logo depois ("Já te retorno por aqui") dobrava o texto.
    // Só a promessa de retorno dispensa o aviso. Resposta que só termina em
    // pergunta ("…por lá, tá?") transferia sem avisar a passagem.
    const explanationCloses = !!sentReply && !queuedMsg && promisesReturn(sentReply);
    if (explanationCloses) traceStep("transferência", "A resposta já diz que a equipe/o agente retorna → transfere sem o aviso");
    // "A IA segue" (transferência sem destino) só vale quando foi o modelo que decidiu
    // transferir; limite, guarda, humor, pedido de pessoa e falhas transferem como sempre.
    // Também não vale depois de uma explicação que já promete retorno ("a equipe te responde")
    // nem do "anotei, a equipe responde" da conferência: manter a IA quebraria a promessa.
    const keepAiAllowed = cause === "model" && !explanationCloses && !(explanationIsAck && !!sentReply);
    const sent = await performHandoff(
      requestedDestination ?? activeTheme?.handoffDestination,
      explanationCloses
        ? (hoursNote ? { message: hoursNote, allowKeepAi: keepAiAllowed } : { skipMessage: true, allowKeepAi: keepAiAllowed })
        : handoffNote || hoursNote
          ? { message: [handoffNote || renderMessage((requestedDestination ?? activeTheme?.handoffDestination)?.message?.trim() || config.handoff.message, vars, defaultFormatter()), hoursNote].filter(Boolean).join("\n\n"), allowKeepAi: keepAiAllowed }
          : { allowKeepAi: keepAiAllowed },
    );
    if (sent) sentReply = sentReply ? `${sentReply}\n${sent}`.trim() : sent;
    if (handoffKeptWithAi) {
      // Sem quem atenda (plano "keep_ai") ou sem rota humana após falha: a conversa continua com a IA.
      owner = "agente";
      anyHandoff = false;
      llmOutput.handoff = false;
    } else {
      owner = "pessoa";
    }
  }

  // Encerramento. A posse da conversa é conferida antes da despedida e de novo
  // imediatamente antes de encerrar: a pessoa que assume entre a resposta e o
  // encerramento não tem a conversa fechada pela IA (D2).
  if (anyClose && !(await ownershipGate("close_conversation")).ok) {
    anyClose = false;
    discardedActions.push({ type: "close_conversation", reason: skipReason() } as unknown as V2Action);
    traceStep("encerramento", "A conversa deixou de ser do agente antes do encerramento → não encerra");
  }
  if (anyClose) {
    const goodbye = config.closure.goodbyeMessage;
    if (goodbye && !anyHandoff && stalledStop && replyText.trim()) {
      if ((await sendReply(replyText)).sent) sentReply = replyText;
      traceStep("encerramento", "Limite de trocas sem avanço: a resposta gerada sai (sem a pergunta do fim) antes da despedida");
    }
    if (goodbye && !anyHandoff) {
      const goodbyeRendered = renderMessage(goodbye, vars, defaultFormatter());
      if ((await sendReply(goodbyeRendered)).sent) sentReply = sentReply ? `${sentReply}\n${goodbyeRendered}` : goodbyeRendered;
    } else if (!anyHandoff && replyText.trim()) {
      // Sem despedida configurada, sai a resposta do modelo ("Combinado!
      // Qualquer coisa, é só chamar."). Antes era descartada e o cliente
      // ficava sem nada, com o atendimento encerrado.
      if ((await sendReply(replyText)).sent) sentReply = replyText;
      traceStep("encerramento", "Sem despedida configurada → envia a resposta do modelo e encerra");
    }
    if (!(await closeStateIfOwned(orgId, input.conversationId, resolved!.agentConfigId, loadedContext.dealId, config, versionId, llmOutput.concluded ? "resolved" : "transferred", loadedContext.contactId, collectedVariables, activeTheme))) {
      anyClose = false;
      discardedActions.push({ type: "close_conversation", reason: skipReason() } as unknown as V2Action);
      traceStep("encerramento", "A conversa deixou de ser do agente na hora de encerrar → não encerra");
      await upsertV2ConversationState({
        organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId,
        stage: "active", themeId, owner: humanTookOver ? "pessoa" : owner, counters: counters as V2Counters, versionId, collectedVariables,
      });
    }
  } else {
    if (summaryEnabled(config)?.everyTurn && sentReply && !anyHandoff) {
      const running = await updateRunningSummary({ conversationId: input.conversationId, agentId: resolved!.agentConfigId, config });
      if (running) {
        counters.runningSummary = running;
        traceStep("resumo", "Resumo corrente atualizado");
      }
    }
    // Atualiza estado
    await upsertV2ConversationState({
      organizationId: orgId,
      conversationId: input.conversationId,
      agentId: resolved!.agentConfigId,
      stage: anyHandoff ? stage : "active",
      themeId,
      owner: humanTookOver ? "pessoa" : owner,
      counters: counters as V2Counters,
      versionId: versionId,
      collectedVariables,
      ...(anyHandoff ? slaArm() : {}),
    });
  }

  const mainHandoffFailed = failedHandoffRecord();
  await logV2Turn({
    organizationId: orgId,
    conversationId: input.conversationId,
    agentId: resolved!.agentConfigId,
    turnId: input.turnId,
    inboundText: input.userMessage,
    crmContext: context,
    prompt,
    llmOutput,
    executedActions,
    discardedActions,
    reply: sentReply,
    handoff: anyHandoff && !mainHandoffFailed,
    ...(mainHandoffFailed ? { error: HANDOFF_FAILED } : {}),
    closed: anyClose,
    latencyMs,
    inputTokens,
    outputTokens,
    owner,
    stage,
    themeId,
    appliedRuleId,
    versionId,
    toolCalls,
    governorStats,
  });

  return { handoff: anyHandoff, closed: anyClose, sentReply };

  // --- helpers internos ---

  /**
   * Previsão de espera para o destino final. null = sem previsão (opção desligada,
   * destino sem cálculo, abaixo do limite, oferta já feita ou erro: falha aberta).
   */
  async function planWaitOffer(planned: V2Destination) {
    return planWaitOfferFor({ config, input, orgId, counters }, planned);
  }

  /**
   * Único caminho de handoff do turno: avisa o cliente, depois transfere
   * (uma vez só). A ordem importa: `sendV2TextMessage` exige que a IA ainda
   * seja a responsável, então transferir antes descartava o aviso. Antes o
   * handoff vindo como ação do LLM/sentimento rodava no executor E de novo
   * aqui — duas distribuições seguidas, possivelmente para atendentes
   * diferentes.
   */
  async function performHandoff(
    requested: V2Destination | undefined,
    opts: { skipMessage?: boolean; message?: string; allowKeepAi?: boolean; silent?: boolean } = {},
  ): Promise<string | undefined> {
    let sent: string | undefined;
    handoffKeptWithAi = false;
    let planned = resolveHandoffDestination(config, requested ?? config.handoff.defaultDestination, counters, resolved!.agentConfigId);
    let queueNoticeText: string | undefined;
    // Transferência sem destino (opcional): confere se o destino tem quem atenda.
    // Sem plano configurado não consulta nada e nada muda.
    const gate = await gateHandoffDestination({ config, planned, conversationId: input.conversationId, allowKeepAi: opts.allowKeepAi === true, counters }, orgId);
    if (gate.fact) noteV2Fact("handoffReadiness", gate.fact);
    if (gate.decision.kind === "redirect") {
      traceStep("transferência", `Destino sem quem atenda (${gate.fact?.reason}) → destino alternativo configurado (${gate.decision.destination.type})`);
      planned = gate.decision.destination;
    } else if (gate.decision.kind === "keep_ai") {
      traceStep("transferência", `Destino sem quem atenda (${gate.fact?.reason}) → a IA segue com a conversa e avisa que entendeu o pedido (uma vez)`);
      const res = await sendReply(gate.decision.notice, null, { bypassDuplicateGuard: true });
      if (res.sent) {
        sent = gate.decision.notice;
        counters.noDestinationNoticeSent = true;
        handoffKeptWithAi = true;
        return sent;
      }
      // Sem o aviso a conversa ficaria parada sem o cliente saber: transfere como sempre.
      counters.noDestinationKept = 0;
      traceStep("transferência", `Aviso não saiu (${res.reason ?? "motivo desconhecido"}) → transfere como sempre`);
    } else if (gate.decision.kind === "queue_notice" && !opts.skipMessage) {
      traceStep("transferência", `Destino sem quem atenda (${gate.fact?.reason}) → fila com aviso neutro (uma vez)`);
      opts = { ...opts, message: gate.decision.notice };
      queueNoticeText = gate.decision.notice;
    }
    // Transferência entre agentes de IA em modo transparente (opção em
    // qualquer um dos dois): o cliente não percebe a troca — sem "vou te
    // passar para…"; o outro agente responde direto.
    if (!opts.skipMessage && planned.type === "ai_agent" && planned.id) {
      const who = config.entry.onAiTransfer === "continue" ? "Este agente" : (await aiAgentReceivesTransparently(planned.id)) ? "Agente de destino" : null;
      if (who) {
        traceStep("transferência", `${who} em modo transparente → sem aviso de transferência`);
        opts = { ...opts, skipMessage: true };
      }
    }
    // Transferência em cadeia: recebeu de outro agente e transfere de novo
    // no primeiro turno sem ter respondido nada. O aviso do agente anterior
    // ("vou te passar para…") já cobriu — repetir soa como ninguém atender.
    // Se o anterior foi transparente (sem aviso), este aviso sai.
    if (!opts.skipMessage && handedByAnotherAgent && !sentReply && (await inboundAlreadyAnswered(input.conversationId, input.messageIds))) {
      if (await previousAgentAnnouncedTransfer(input.conversationId, stateRow?.agentId)) {
        traceStep("transferência", "Transferência em cadeia logo após receber a conversa: o aviso do agente anterior já cobriu → sem novo aviso");
        opts = { ...opts, skipMessage: true };
      } else {
        traceStep("transferência", "Transferência em cadeia, mas o agente anterior passou a conversa sem avisar → este avisa");
      }
    }
    if (!opts.skipMessage) {
      // Mensagem do destino (assunto/regra) quando configurada; a tela já
      // tinha o campo, mas valia sempre a mensagem padrão.
      // A mensagem do assunto só vale para o destino que ele pediu: com o
      // destino trocado (ping-pong, autotransferência, limite), o texto dele
      // anunciaria o lugar errado ("setor de X" com a conversa indo para Y).
      const redirected = !!requested && (planned.type !== requested.type || (planned.id ?? null) !== (requested.id ?? null));
      if (redirected && typeof requested?.message === "string" && requested.message.trim()) {
        traceStep("transferência", "Destino trocado: a mensagem do assunto não vale — sai a mensagem padrão de transferência");
      }
      const destinationMessage = !redirected && typeof requested?.message === "string" ? requested.message.trim() : "";
      // Previsão de espera (opcional, desligada por padrão): depois do plano "sem
      // destino" e sobre o destino final. Com aviso de fila (queue_notice) ela não
      // sai; sem a opção ligada nada é consultado e a mensagem é a de sempre.
      const waitOffer = queueNoticeText ? null : await planWaitOffer(planned);
      const handoffMsg = waitOffer ? waitOffer.message.text : withTeamHours(renderMessage(opts.message || destinationMessage || config.handoff.message, vars, defaultFormatter()), config, planned.type);
      // O aviso de transferência nunca passa pelo guarda de repetição: o
      // agente anterior (ou este, minutos antes) pode ter mandado o mesmo
      // texto ao transferir, e o cliente ficava sem saber que mudou de mão.
      if (handoffMsg.trim()) {
        const built = waitOffer?.message.labels ? buildV2Interactive(handoffMsg, waitOffer.message.labels, optionTexts) : null;
        const res = await sendReply(built ? built.fallbackText : handoffMsg, built?.payload ?? null, { bypassDuplicateGuard: true });
        if (res.sent) {
          sent = built ? built.fallbackText : handoffMsg;
          if (queueNoticeText && handoffMsg.includes(queueNoticeText)) counters.noDestinationNoticeSent = true;
          if (waitOffer) {
            counters.waitOffer = {
              at: new Date().toISOString(),
              labels: built ? built.labels : [],
              ...(waitOffer.result.minutes !== undefined ? { minutes: waitOffer.result.minutes } : {}),
              state: waitOffer.result.state,
              planned: { type: planned.type, ...(planned.id ? { id: planned.id } : {}) },
            };
            traceStep("previsão", `Previsão enviada (${waitOffer.result.state}${waitOffer.result.range ? `: ${waitOffer.result.range}` : ""}) no lugar do aviso de transferência`);
            await writeWaitNote({ organizationId: orgId, conversationId: input.conversationId, content: waitOfferNote(waitOffer.result) });
          }
        } else traceStep("transferência", `Aviso de transferência não saiu (${res.reason ?? "motivo desconhecido"})`);
      }
    } else if (planned.type !== "ai_agent" && !opts.silent) {
      // Sem aviso de transferência (o anterior ou o atalho já falou), mas o
      // cliente vai para pessoas fora do horário: o horário sai sozinho.
      const note = outsideHoursNote(config);
      if (note && !(sentReply ?? "").includes(note)) {
        const res = await sendReply(note, null, { bypassDuplicateGuard: true });
        if (res.sent) {
          sent = note;
          traceStep("transferência", "Fora do horário da equipe: sem aviso de transferência, mas o horário vai ao cliente");
        }
      }
    }
    // Uma pessoa assumiu durante o turno (ou outro processo retomou o turno):
    // transferir agora tiraria a conversa de quem já está atendendo.
    if (humanTookOver || !(await ownershipGate("handoff")).ok) {
      traceStep("transferência", humanTookOver ? "Uma pessoa assumiu a conversa durante o turno → sem transferência" : "A conversa não está mais com o agente → sem transferência");
      return sent;
    }
    const destination = planned;
    if (destination.type === "ai_agent") {
      counters.aiTransferCount += 1;
      rememberChainAgent(counters, resolved!.agentConfigId);
    }
    const tabulation = await applyV2Tabulation({ config, theme: getV2ThemeById(config, themeId), moment: "transfer", organizationId: orgId, conversationId: input.conversationId, contactId, agentId: resolved!.agentConfigId, destinationType: destination.type, stillOwned: async () => (await ownershipGate("handoff")).ok });
    await summarizeBeforeHandoff(destination, tabulation);
    // Tabulação e resumo chamam o modelo: confere de novo antes de tirar a conversa de quem a tem.
    if (!(await ownershipGate("handoff")).ok) {
      traceStep("transferência", "A posse mudou durante a tabulação/resumo → sem transferência");
      return sent;
    }
    const outcome = await simpleHandoff({
      conversationId: input.conversationId,
      contactId,
      dealId: loadedContext.dealId,
      destination,
      turnId: input.turnId,
      ...handoffRoutingOptions(config, destination),
      moveToStageId: config.handoff?.moveToStageId,
    });
    handoffResult = { outcome, destination };
    if (!outcome.ok) {
      // Sem rota humana a IA segue com a conversa (mesmo caminho do plano "keep_ai"); com fila, vai para a equipe.
      handoffKeptWithAi = outcome.keptWithAi;
      return sent;
    }
    traceStep("transferência", `Transferido para ${destination.type}${destination.id ? ` (${destination.id})` : ""}`);
    return sent;
  }

  /** Alerta de prazo da transferência: só quando a opção está ligada e a conversa chegou à equipe. */
  function slaArm(): { handoffSla?: { minutes: number } } {
    const minutes = handoffResult ? handoffSlaMinutes(config, handoffResult.destination, handoffResult.outcome) : undefined;
    return minutes ? { handoffSla: { minutes } } : {};
  }

  /** Falhou a transferência do turno: o registro não diz que transferiu. */
  function failedHandoffRecord(): ReturnType<typeof handoffTurnRecord> | null {
    if (!handoffResult || handoffResult.outcome.ok) return null;
    return handoffTurnRecord(handoffResult.outcome);
  }

  async function sendReply(
    text: string,
    interactive?: V2InteractivePayload | null,
    opts?: { dropIfSuperseded?: boolean; bypassDuplicateGuard?: boolean },
  ): Promise<{ sent: boolean; reason?: string }> {
    if (!text.trim()) return { sent: false, reason: "empty" };
    if (humanTookOver) return { sent: false, reason: "human_took_over" };
    const owns = await ownershipGate("send_message");
    if (!owns.ok) {
      if (owns.reason === "turn_reclaimed") traceStep("resposta", "Turno retomado por outro processo (passou do teto de tempo) → esta execução não envia mais nada");
      return { sent: false, reason: owns.reason };
    }
    const res = await sendV2TextMessage({
      interactive,
      conversationId: input.conversationId,
      contactId: contactId!,
      agentUserId: resolved!.userId,
      text,
      dedupeIgnore: replyEndingPhrases(config),
      ...(opts?.bypassDuplicateGuard ? { bypassDuplicateGuard: true } : {}),
      channel: input.channel,
      autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
      humanBehavior: opts?.dropIfSuperseded
        ? { ...humanBehavior, abortIf: () => newerInboundArrived(input.conversationId, input.messageIds) }
        : humanBehavior,
    });
    if (!res.sent && res.reason && HUMAN_TOOK_OVER.has(res.reason)) {
      humanTookOver = true;
      traceStep("resposta", "Uma pessoa assumiu a conversa durante o turno → o agente para por aqui (sem transferência nem materiais)");
    }
    return res;
  }
}

async function callLLMWithTheme(
  config: V2AgentConfig,
  context: V2CRMContext,
  input: V2TurnInput,
  resolved: { userId: string; agentConfigId: string; wasAssigned: boolean },
  themeId: string | undefined,
  collectedVariables: Record<string, unknown>,
  rule: ReturnType<typeof evaluateV2Rules> | null,
  owner: string,
  stage: V2Stage,
  humanRequestWithQuestion = false,
  priorSummary: Awaited<ReturnType<typeof loadPriorV2Summary>> = null,
  transparentTransfer = false,
  voiceSection = "",
): Promise<{
  llmOutput?: V2LLMOutput;
  prompt: string;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  toolCalls?: Array<{ toolName: string; args: unknown; result: unknown }>;
  governorStats?: { totalCalls: number; replays: number; denials: number; limitHit: boolean };
  /** Última mensagem do agente na conversa (o fecho não se repete). */
  lastAgentMessage?: string | null;
  historyLength?: number;
  /** O que o cliente escreveu antes nesta conversa (para a guarda de saída). */
  clientTexts?: string[];
  /** Fontes de fato da resposta (sem mensagem do cliente). */
  groundingSources?: string[];
  /** Todas as mensagens da conversa (cliente e agente) que foram ao modelo. */
  conversationTexts?: string[];
}> {
  const theme = getV2ThemeById(config, themeId);
  let themeInstructions = theme
    ? themePromptText(theme)
    : undefined;
  if (config.useDispatchText) {
    const dispatch = dispatchTrackingEnabled(config)
      ? (await resolveTurnDispatch(config, input).catch(() => null))?.context ?? null
      : await loadLastCampaignDispatchContext(input.conversationId, null, { chatOnly: true }).catch(() => null);
    const block = formatCampaignDispatchBlock(dispatch);
    if (block) themeInstructions = [themeInstructions, block].filter(Boolean).join("\n");
  }

  const previousMessages: Array<{ role: "user" | "assistant"; content: string }> = [];
  // Carrega últimas mensagens do histórico
  try {
    const rows = await (prisma as unknown as {
      message: {
        findMany: (args: { where: Record<string, unknown>; orderBy: { createdAt: "desc" }; take: number; select: Record<string, boolean> }) => Promise<Array<{ id: string; direction: string; content: string; authorType: string; messageType: string; organizationId: string; templateConfigId: string | null; senderName: string | null }>>;
      };
    }).message.findMany({
      where: { conversationId: input.conversationId, messageType: { not: "note" }, isPrivate: false },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { id: true, direction: true, content: true, authorType: true, messageType: true, organizationId: true, templateConfigId: true, senderName: true },
    });
    // Áudio/imagem já entendidos entram com o conteúdo, não com "[Áudio]".
    const mediaRows = rows.filter((m) => m.direction === "in" && understoodKindOf(m.messageType));
    const mediaTexts = mediaRows.length > 0 ? await getMediaTexts(mediaRows[0].organizationId, mediaRows.map((m) => m.id)) : new Map<string, string>();
    // Comando de atalho ("#corrigir …") e a resposta fixa dele não entram no
    // histórico: são recado do testador, não conversa com o cliente.
    const commandReplies = new Set((config.rules ?? [])
      .filter((r) => isCommandRule(r))
      .flatMap((r) => (r.actions ?? []).map((a) => (a as { message?: string; text?: string }).message ?? (a as { text?: string }).text ?? ""))
      .map((t) => t.trim())
      .filter(Boolean));
    for (const m of rows.reverse()) {
      const role = m.direction === "out" || m.authorType === "bot" ? "assistant" : "user";
      if (role === "user" && messageIsRuleCommand(config, m.content ?? "")) continue;
      if (role === "assistant" && commandReplies.size > 0 && commandReplies.has((m.content ?? "").trim())) continue;
      const kind = understoodKindOf(m.messageType);
      const understood = kind ? mediaTexts.get(m.id) : undefined;
      let content = understood && kind ? mediaTextLine(kind, understood, m.content) : role === "user" ? neutralizeMediaMarks(m.content ?? "") : m.content ?? "";
      if (config.useDispatchText && role === "assistant") {
        content = await hydrateOutboundTemplateContent({
          content,
          messageType: m.messageType,
          templateConfigId: m.templateConfigId,
          senderName: m.senderName,
        });
      }
      previousMessages.push({ role, content });
    }
    // Tira do histórico só as bolhas do turno atual (já vão agregadas em
    // `userMessage`). Mensagem do cliente que ficou sem resposta num turno
    // anterior NÃO é do turno atual e precisa continuar visível.
    while (previousMessages.length > 0) {
      const last = previousMessages[previousMessages.length - 1];
      if (last.role !== "user") break;
      const text = last.content.trim();
      if (text && !input.userMessage.includes(text)) break;
      previousMessages.pop();
    }
  } catch { /* ignore */ }

  try {
    const result = await callV2LLM({
      priorSummary,
      agentId: resolved!.agentConfigId,
      config,
      context,
      userMessage: input.userMessage,
      stage,
      themeId,
      themeInstructions,
      collectedVariables,
      previousMessages,
      humanRequestWithQuestion,
      transparentTransfer,
      voiceSection,
    });
    return {
      llmOutput: result.output,
      prompt: "", // prompt ficou interno ao llm.ts
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      latencyMs: result.latencyMs,
      toolCalls: result.toolCalls,
      governorStats: result.governorStats,
      lastAgentMessage: [...previousMessages].reverse().find((m) => m.role === "assistant")?.content ?? null,
      historyLength: previousMessages.length,
      clientTexts: previousMessages.filter((m) => m.role === "user").map((m) => m.content),
      groundingSources: (result as { groundingSources?: string[] }).groundingSources,
      conversationTexts: previousMessages.map((m) => m.content),
    };
  } catch (err) {
    noteTurnError(classifyLlmError(err), { terminal: true });
    return {
      prompt: err instanceof Error ? err.message : String(err),
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
    };
  }
}

async function planWaitOfferFor(
  ctx: { config: V2AgentConfig; input: V2TurnInput; orgId: string; counters: V2Counters },
  planned: V2Destination,
) {
  const { config, input, orgId, counters } = ctx;
  if (!readWaitEstimatePolicy(config)) return null;
  try {
    const gated = await gateWaitEstimate({ config, destination: planned, conversationId: input.conversationId, organizationId: orgId });
    if (!gated) {
      traceStep("previsão", "Sem previsão (destino sem cálculo ou consulta falhou) → aviso de transferência de sempre");
      return null;
    }
    const decision = decideWaitOffer(gated.policy, gated.result, !!counters.waitOffer);
    noteV2Fact("waitEstimate", buildWaitEstimateFact(gated.policy, gated.result, decision.kind));
    traceStep("previsão", `fila à frente ${gated.result.ahead}, disponíveis ${gated.result.agents}, atendimentos simultâneos ${gated.result.concurrent}, respostas na janela ${gated.result.samples}/${gated.result.windowMinutes} min` +
      (gated.result.method ? `, método ${gated.result.method}, bruto ${gated.result.raw} min, limitado ${gated.result.minutes} min, faixa "${gated.result.range}"` : `, estado ${gated.result.state}`) +
      `, origem ${gated.result.origin}${decision.kind === "none" ? ` → sem aviso (${decision.reason})` : ""}`);
    if (decision.kind === "none") return null;
    return { result: gated.result, message: buildWaitMessage(gated.policy, decision, gated.result, config) };
  } catch {
    return null;
  }
}

async function handoffAndReply(
  resolved: { userId: string; agentConfigId: string },
  orgId: string,
  contactId: string,
  loadedContext: V2LoadedContext,
  input: V2TurnInput,
  config: V2AgentConfig,
  stateRow: Awaited<ReturnType<typeof getV2ConversationState>>,
  versionId: string | undefined,
  message: string,
  counters: V2Counters,
  themeId?: string,
): Promise<void> {
  let fallbackDestination = resolveHandoffDestination(config, config.handoff.defaultDestination, counters, resolved.agentConfigId);
  let queueNoticeText: string | undefined;
  // Transferência sem destino (opcional): trocar o destino ou trocar o aviso por
  // um neutro. Aqui a IA não "mantém" a conversa: o motivo da transferência
  // (identificação, limite, "tentei e não deu") não some por falta de gente.
  const gate = await gateHandoffDestination({ config, planned: fallbackDestination, conversationId: input.conversationId, allowKeepAi: false, counters }, orgId);
  if (gate.fact) noteV2Fact("handoffReadiness", gate.fact);
  if (gate.decision.kind === "redirect") {
    traceStep("transferência", `Destino sem quem atenda (${gate.fact?.reason}) → destino alternativo configurado (${gate.decision.destination.type})`);
    fallbackDestination = gate.decision.destination;
  } else if (gate.decision.kind === "queue_notice") {
    traceStep("transferência", `Destino sem quem atenda (${gate.fact?.reason}) → fila com aviso neutro (uma vez)`);
    message = gate.decision.notice;
    queueNoticeText = gate.decision.notice;
  }
  // Mesmas regras do aviso da transferência pedida pelo modelo
  // (performHandoff): a identificação, o teto de custo, o "tentei e não
  // deu" e o pedido de atendente passavam por aqui e avisavam sempre — o
  // agente que recebia a conversa repetia "vou te passar para…" logo depois
  // do aviso do anterior.
  let skipNotice = false;
  const receivedNow = !!stateRow && stateRow.agentId !== resolved.agentConfigId;
  if (receivedNow && (await inboundAlreadyAnswered(input.conversationId, input.messageIds)) && (await previousAgentAnnouncedTransfer(input.conversationId, stateRow?.agentId))) {
    traceStep("transferência", "Transferência em cadeia logo após receber a conversa: o aviso do agente anterior já cobriu → sem novo aviso");
    skipNotice = true;
  } else if (fallbackDestination.type === "ai_agent" && fallbackDestination.id) {
    const who = config.entry.onAiTransfer === "continue" ? "Este agente" : (await aiAgentReceivesTransparently(fallbackDestination.id)) ? "Agente de destino" : null;
    if (who) {
      traceStep("transferência", `${who} em modo transparente → sem aviso de transferência`);
      skipNotice = true;
    }
  }
  // Para pessoas fora do horário: o aviso leva o horário; sem aviso (cadeia),
  // o horário sai sozinho.
  const hoursOnly = skipNotice && fallbackDestination.type !== "ai_agent" ? outsideHoursNote(config) : "";
  if (hoursOnly) traceStep("transferência", "Fora do horário da equipe: sem aviso de transferência, mas o horário vai ao cliente");
  // Previsão de espera (opcional, desligada por padrão): mesma regra do
  // performHandoff, sobre o destino final; com aviso de fila ou sem aviso ela não sai.
  const waitOffer = queueNoticeText || skipNotice ? null : await planWaitOfferFor({ config, input, orgId, counters }, fallbackDestination);
  const waitBuilt = waitOffer?.message.labels
    ? buildV2Interactive(waitOffer.message.text, waitOffer.message.labels, { prompt: systemMessage(config, "optionsPrompt"), button: systemMessage(config, "optionsButton") })
    : null;
  const notice = waitOffer ? (waitBuilt ? waitBuilt.fallbackText : waitOffer.message.text) : skipNotice ? hoursOnly : withTeamHours(message, config, fallbackDestination.type);
  // Posse conferida ANTES do aviso: "vou te transferir" não sai se a conversa já não é do agente.
  const ownsBeforeNotice = async (): Promise<boolean> =>
    (await readConversationOwnership({ conversationId: input.conversationId, agentUserId: resolved.userId, ...(input.claimedAt ? { since: new Date(input.claimedAt) } : {}) })).ok;
  const res = !notice
    ? { sent: false as const, reason: undefined as string | undefined }
    : !(await ownsBeforeNotice())
    ? { sent: false as const, reason: "human_took_over" as string | undefined }
    : await sendV2TextMessage({
        ...(waitBuilt ? { interactive: waitBuilt.payload } : {}),
        conversationId: input.conversationId,
        contactId,
        agentUserId: resolved!.userId,
        text: notice,
        channel: input.channel,
        autonomyMode: mapV2AutonomyToPrisma(config.autonomyMode),
        humanBehavior: v2HumanBehavior(config),
        // Aviso de transferência: nunca barrado como repetido.
        bypassDuplicateGuard: true,
      });
  if (res.sent && queueNoticeText && notice.includes(queueNoticeText)) counters.noDestinationNoticeSent = true;
  if (res.sent && waitOffer) {
    counters.waitOffer = {
      at: new Date().toISOString(),
      labels: waitBuilt ? waitBuilt.labels : [],
      ...(waitOffer.result.minutes !== undefined ? { minutes: waitOffer.result.minutes } : {}),
      state: waitOffer.result.state,
      planned: { type: fallbackDestination.type, ...(fallbackDestination.id ? { id: fallbackDestination.id } : {}) },
    };
    traceStep("previsão", `Previsão enviada (${waitOffer.result.state}${waitOffer.result.range ? `: ${waitOffer.result.range}` : ""}) no lugar do aviso de transferência`);
    await writeWaitNote({ organizationId: orgId, conversationId: input.conversationId, content: waitOfferNote(waitOffer.result) });
  }
  // Uma pessoa assumiu a conversa enquanto isso: sem transferência.
  if ((!res.sent && res.reason && HUMAN_TOOK_OVER.has(res.reason)) || !(await readConversationOwnership({ conversationId: input.conversationId, agentUserId: resolved.userId, ...(input.claimedAt ? { since: new Date(input.claimedAt) } : {}) })).ok) {
    traceStep("transferência", "Uma pessoa assumiu a conversa durante o turno → sem transferência");
    await upsertV2ConversationState({ organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, owner: "pessoa", counters: counters as V2Counters, versionId, ...(themeId ? { themeId } : {}) });
    await logV2Turn({
      organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, turnId: input.turnId,
      inboundText: input.userMessage,
      crmContext: { contact: loadedContext.contact, contactRaw: loadedContext.contactRaw, deals: loadedContext.deals, selectedDeal: loadedContext.selectedDeal, fields: config.contextFields },
      themeId, prompt: "handoff", executedActions: [], discardedActions: [{ type: "handoff", reason: "human took over" } as any],
      handoff: false, latencyMs: 0, inputTokens: 0, outputTokens: 0, owner: "pessoa", stage: (stateRow?.stage as V2Stage) ?? "idle", versionId,
    });
    return;
  }
  if (fallbackDestination.type === "ai_agent") {
    counters.aiTransferCount += 1;
    rememberChainAgent(counters, resolved.agentConfigId);
  }
  const tabulation = await applyV2Tabulation({ config, theme: getV2ThemeById(config, themeId), moment: "transfer", organizationId: orgId, conversationId: input.conversationId, contactId, agentId: resolved!.agentConfigId, destinationType: fallbackDestination.type, stillOwned: ownsBeforeNotice });
  await writeV2Summary({ organizationId: orgId, conversationId: input.conversationId, contactId, agentId: resolved.agentConfigId, config, moment: "transfer", reason: handoffSummaryReason(fallbackDestination, config), tabulation });
  // Tabulação e resumo chamam o modelo: confere de novo antes de tirar a conversa de quem a tem.
  if (!(await ownsBeforeNotice())) {
    traceStep("transferência", "A posse mudou durante a tabulação/resumo → sem transferência");
    await upsertV2ConversationState({ organizationId: orgId, conversationId: input.conversationId, agentId: resolved!.agentConfigId, owner: "pessoa", counters: counters as V2Counters, versionId, ...(themeId ? { themeId } : {}) });
    return;
  }
  const fallbackOutcome = await simpleHandoff({
    conversationId: input.conversationId,
    contactId,
    dealId: loadedContext.dealId,
    destination: fallbackDestination,
    turnId: input.turnId,
    ...handoffRoutingOptions(config, fallbackDestination),
    moveToStageId: config.handoff?.moveToStageId,
  });
  const fallbackRec = handoffTurnRecord(fallbackOutcome);
  if (fallbackRec.ok) traceStep("transferência", `Transferido para ${fallbackDestination.type}${fallbackDestination.id ? ` (${fallbackDestination.id})` : ""}`);
  const fallbackSla = handoffSlaMinutes(config, fallbackDestination, fallbackOutcome);
  await upsertV2ConversationState({
    organizationId: orgId,
    conversationId: input.conversationId,
    agentId: resolved!.agentConfigId,
    owner: fallbackRec.owner,
    counters: counters as V2Counters,
    versionId,
    ...(themeId ? { themeId } : {}),
    ...(fallbackSla ? { handoffSla: { minutes: fallbackSla } } : {}),
  });
  await logV2Turn({
    organizationId: orgId,
    conversationId: input.conversationId,
    agentId: resolved!.agentConfigId,
    turnId: input.turnId,
    inboundText: input.userMessage,
    // contactRaw vai junto: é dele que o log tira nome e telefone para mascarar.
    crmContext: {
      contact: loadedContext.contact,
      contactRaw: loadedContext.contactRaw,
      deals: loadedContext.deals,
      selectedDeal: loadedContext.selectedDeal,
      fields: config.contextFields,
    },
    themeId,
    prompt: "handoff",
    ...(notice ? { reply: notice } : {}),
    executedActions: [fallbackRec.ok ? { action: { type: "handoff" }, ok: true } : { action: { type: "handoff" }, ok: false, error: HANDOFF_FAILED }],
    discardedActions: [],
    handoff: fallbackRec.handoff,
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    owner: fallbackRec.owner,
    stage: (stateRow?.stage as V2Stage) ?? "idle",
    versionId,
    ...(fallbackRec.error ? { error: fallbackRec.error } : {}),
  });
}

/** Cria o negócio inicial no funil padrão (ou no mais antigo). null = não deu. */
async function createInitialDeal(contactId: string): Promise<string | null> {
  const pipelines = prisma as unknown as {
    pipeline: {
      findFirst: (args: { where: Record<string, unknown>; orderBy: { createdAt: "asc" } }) => Promise<{ id: string } | null>;
    };
  };
  const firstPipeline =
    (await pipelines.pipeline.findFirst({ where: { isDefault: true }, orderBy: { createdAt: "asc" } })) ??
    (await pipelines.pipeline.findFirst({ where: {}, orderBy: { createdAt: "asc" } }));
  const stage = firstPipeline
    ? await (prisma as unknown as {
        stage: {
          findFirst: (args: { where: { pipelineId: string }; orderBy: { position: "asc" } }) => Promise<{ id: string } | null>;
        };
      }).stage.findFirst({
        where: { pipelineId: firstPipeline.id },
        orderBy: { position: "asc" },
      })
    : null;
  if (!stage) return null;
  try {
    const deal = await createDeal({
      title: "Novo atendimento",
      contactId,
      stageId: stage.id,
      status: "OPEN",
    } as any);
    return (deal as { id?: string } | null)?.id ?? null;
  } catch (err) {
    log.error({ err }, "[ai-v2] createInitialDeal falhou");
    return null;
  }
}

/** Chave da org: encerramento pelo agente dispara fluxos "Conversa encerrada"? Padrão: não. */
export const RUN_FLOWS_ON_AI_CLOSE_KEY = "automations.runOnAiClose";

/**
 * Fluxos "Conversa encerrada" são do encerramento humano/por fluxo. O agente
 * tem o próprio pós-encerramento (cortesia, retorno, nova demanda) e os
 * fluxos disputavam a conversa: tiravam o agente, moviam etapa, ficavam
 * esperando resposta. Ligar na org quando houver fluxo pós-atendimento
 * pensado para o agente.
 */
async function flowsOnAiClose(): Promise<boolean> {
  try {
    const { getOrgSettingBool } = await import("@/lib/org-settings");
    return await getOrgSettingBool(RUN_FLOWS_ON_AI_CLOSE_KEY, false);
  } catch {
    return false;
  }
}

export async function closeState(
  orgId: string,
  conversationId: string,
  agentConfigId: string,
  dealId: string | undefined,
  config: V2AgentConfig,
  versionId: string | undefined,
  reason: string,
  contactId?: string,
  collectedVariables?: Record<string, unknown>,
  theme?: V2Theme | null,
  /** Conferência de posse depois da tabulação e do resumo (chamadas ao modelo) e antes de resolver. Falso: não resolve. */
  stillOwned?: () => Promise<boolean>,
): Promise<boolean> {
  // Tabulação (se ligada) antes de resolver: o encerramento não sobrescreve.
  // E antes do resumo: a folha escolhida entra nele.
  const tabulation = await applyV2Tabulation({ config, theme, moment: "close", organizationId: orgId, conversationId, contactId, agentId: agentConfigId, stillOwned });
  // Resumo para a equipe (quando ligado), com a conversa ainda inteira.
  await writeV2Summary({ organizationId: orgId, conversationId, contactId, agentId: agentConfigId, config, moment: "close", reason, tabulation });
  if (stillOwned && !(await stillOwned())) return false;
  if (config.closure.fieldUpdates && config.closure.fieldUpdates.length > 0) {
    await applyV2ClosureFieldUpdates(config, contactId, dealId);
  }
  if (config.closure.nextAutomationStepId && contactId) {
    await continueV2AutomationOnClose({ config, contactId, collectedVariables: collectedVariables ?? {} });
  }
  const windowHours = config.closure.postCloseWindowHours;
  const postCloseWindowEndAt = new Date(Date.now() + windowHours * 60 * 60 * 1000);
  // Mesmo caminho do encerramento pelo inbox: status + closedAt, restauração
  // do negócio, eventos e automações. Antes era um update só de status —
  // sem closedAt a conversa continuava contando como aberta no inbox.
  // keepAgent: o agente segue dono durante a janela pós-encerramento.
  const { resolveConversationsInline } = await import("@/services/conversations");
  await resolveConversationsInline({
    ids: [conversationId],
    keepAgent: true,
    keepDepartment: true,
    tabulation: null,
    // Sempre avisa; cada fluxo "Conversa encerrada" decide pelo filtro
    // (`includeAiCloses`) ou pela chave da org (`aiCloseFlowsEnabled`).
    closedBy: "ai",
    aiCloseFlowsEnabled: await flowsOnAiClose(),
  });
  await upsertV2ConversationState({
    organizationId: orgId,
    conversationId,
    agentId: agentConfigId,
    stage: "closed",
    owner: "ninguem",
    postCloseWindowEndAt,
    closeReason: reason,
    versionId,
    collectedVariables: collectedVariables ?? {},
  });
  return true;
}

function buildActionCtx(
  agentUserId: string,
  agentId: string,
  organizationId: string,
  config: V2AgentConfig,
  loadedContext: V2LoadedContext,
  input: V2TurnInput,
  contactId: string,
  autonomyMode: "AUTONOMOUS" | "DRAFT",
  setSurveyPending?: (pending: boolean) => void,
) {
  return {
    agentUserId,
    agentId,
    organizationId,
    config,
    context: loadedContext,
    conversationId: input.conversationId,
    contactId,
    dealId: loadedContext.dealId,
    llmOutput: {} as any,
    channel: input.channel,
    autonomyMode,
    setSurveyPending,
    userMessage: input.userMessage,
    turnId: input.turnId,
  };
}
