import { randomUUID } from "node:crypto";
import { sendFlowWithWabaFallback } from "@/lib/meta-whatsapp/resolve-flow-for-waba";
import {
  Prisma,
  type ActivityType,
  type Contact,
  type Deal,
  type DealStatus,
  type LifecycleStage,
} from "@prisma/client";

import { conversationHasRealAttendance } from "@/lib/ai-agents/tabulation-classify-policy";
import {
  loadDealProductsForWebhook,
  webhookUsesDealProducts,
} from "@/services/automation-deal-products";
import {
  loadActivityCompanyForWebhook,
  webhookUsesActivityCompany,
} from "@/services/automation-activity-company";
import { webhookUsesOwnerNames, withOwnerNames } from "@/services/automation-owner-names";
import {
  webhookUsesLastInboundMessage,
  withLastInboundMessage,
} from "@/services/automation-last-inbound-message";
import { matchTagRoute, readTagRoutes } from "@/lib/automation-tag-routes";
import { logAutomationRoute } from "@/lib/automation-route-log";
import { rewriteStorageUrlsForWebhook, toPublicMediaUrl } from "@/lib/public-media-url";
import {
  effectiveTagRuleOp,
  evaluateChannelNumberRule,
  normalizeConditionConfig,
} from "@/lib/automation-condition";
import { createSiteConditionReader, evaluateSiteRule, isSiteRule } from "@/lib/webchat/automation-conditions";
import {
  runWithAutomationOrigin,
  type AutomationOrigin,
} from "@/lib/automation-origin";
import {
  normalizeRoundRobinConfig,
  roundRobinOptionsSignature,
} from "@/lib/automation-round-robin";
import {
  readSendEmailAccountIds,
  distributionSkipNote,
  readStepAllowedChannelIds,
  readStepKeepDealOwner,
  readStepReassign,
  resolveStepDistributionScope,
  triggerTypeLabel,
  automationOptedIntoAiAttendance,
  START_FLOWS_WHILE_AI_ATTENDS_KEY,
  automationTalksToClient,
  automationHandsOffConversation,
  readStepIfAiAttending,
} from "@/lib/automation-workflow";
import {
  AI_ATTENDING_PROTECTED,
  AI_ATTENDING_PROTECTED_MESSAGE,
  guardAutomaticOwnershipChange,
} from "@/services/ai/ownership-protection";
import { defaultDealTitleForContact } from "@/lib/display-name";
import { getLogger } from "@/lib/logger";
import { companyMessageVars, primaryCompanyForDeal, type DealCompanyDto } from "@/services/deal-companies";
import { nestProductValues, productVariablesForDeal } from "@/services/product-messages";
import {
  CompanyGroupSendError,
  readCompanyGroupConfig,
  resolveCompanyGroupTargets,
  sendToCompanyGroups,
} from "@/services/company-group-send";
import { logAudit } from "@/lib/audit/log";
import {
  metaWhatsApp,
  metaClientFromConfig,
  envFallbackAllowedForOrg,
  formatMetaSendError,
  isMetaGraphError,
  MetaWhatsAppClient,
} from "@/lib/meta-whatsapp/client";
import {
  renderTemplatePreview,
  templateVariablesFromSendComponents,
  templateVariablesOfComponent,
} from "@/lib/meta-whatsapp/build-template-components";
import { enrichTemplateComponentsForFlowSend } from "@/lib/meta-whatsapp/enrich-template-flow";
import { templateChatContentFromGraph } from "@/lib/meta-whatsapp/template-chat-content";
import { isMetaFlowEnrichError } from "@/lib/meta-whatsapp/meta-flow-enrich-error";
import {
  buildOutboundTemplateMessageContent,
  buttonLabelsFromConfig,
} from "@/lib/whatsapp-outbound-template-label";
import {
  injectTemplateHeaderMediaComponent,
  TemplateHeaderMediaError,
} from "@/lib/meta-whatsapp/template-header-media";
import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { getOrgIdOrNull, getRequestContext, runWithActor } from "@/lib/request-context";
import { ROUTING_STEP_TYPES, SILENT_STEP_TYPES } from "@/services/automation-silent-steps";
import { touchConversationLastMessageAt } from "@/lib/conversation-last-message";
import { botOutboundReplyMark } from "@/lib/conversation-reply-marking";
import type { AutomationJobPayload } from "@/lib/queue";
import { safeFetch } from "@/lib/safe-fetch";
import {
  publishConversationTimelineUpdated,
  publishConversationUpdated,
  publishNewMessage,
} from "@/lib/realtime-events";
import {
  assertStageEntryFields,
  assignDealOwner,
  buildStatusSyncPatch,
  createDeal,
  activeDealMovedSelect,
  createDealEvent,
  logConversationAssigneeChanges,
  markDealLost,
  markDealWon,
  propagateOwnerToContactAndChat,
  repriceOnReopen,
  syncBoardsAfterDealChanges,
  type ActiveDealMovedRow,
  type DealBoardChange,
} from "@/services/deals";
import { noteDealStatusForOutcome } from "@/services/deal-outcome/record";
import {
  fireTrigger,
  hasActiveAutomations,
  notifyDealStageChanged,
} from "@/services/automation-triggers";
import { notifyCustomFieldsFilled } from "@/services/custom-field-filled-trigger";
import { loadIntentionalStageClusterIds } from "@/services/intentional-stage-cluster";
import { updateContactScore } from "@/services/lead-scoring";
import { executeDistribution } from "@/services/distribution";
import { executeLeadsDistribution } from "@/services/distribution/leads/engine";
import { assignConversationOnly } from "@/services/distribution/deal-owner-scope";
import { ASSIGN_OWNER_VIA, getOrgDistributionMode } from "@/services/distribution/mode";
import { logEvent, userIdForFk } from "@/services/activity-log";
import { sendEmail } from "@/services/emails";
import { createInternalNoteOnConversation } from "@/services/outbound-messaging";
import { tabulationLogMeta } from "@/services/tabulations";
import {
  createContext,
  advanceContext,
  closeStrandedContext,
  ensureExecutionContext,
  getActiveContext,
  releaseOtherAutomationContexts,
  interpolateVariables,
  markArmedAt,
  markPausedTtl,
  pausedStepTimeoutMs,
  shouldPersistDelay,
  AWAITING_FLOW_VAR,
  flowWaitVars,
  DOCUMENT_USED_AT_VAR,
  documentSearchSince,
  findReceivedDocument,
  replyVariableName,
  menuHandsWaitToNextStep,
  nextStepOwnsReplyWait,
  flowTemplateRowHasFlowButton,
  readStepRef,
  sessionFlowWindowOpen,
  PROACTIVE_HOLD_VAR,
  PROACTIVE_HOLD_SINCE_VAR,
  parseHoldSince,
  GUARD_CAP_HOLD_VAR,
  WAIT_CONVERSATION_VAR,
  GUARD_CAP_TRIES_VAR,
  GUARD_CAP_MAX_TRIES,
} from "@/services/automation-context";
import {
  AUTOMATION_VERSION_VAR,
  automationForRun,
  runsArePinned,
  versionForNewRun,
} from "@/services/automation-pinned-run";
import {
  checkProactiveSend,
  currentProactiveSendScope,
  isProactiveSendHeldError,
  noteProactiveHoldExpired,
  PROACTIVE_HOLD_DEFAULT_MS,
  proactiveHoldExpired,
  withProactiveSendScope,
  type ProactiveOrigin,
  type ProactiveSendDecision,
} from "@/lib/proactive-send-guard";
import { holdRequeueDelayMs, readHoldBackoffMaxMs } from "@/lib/proactive-release";
import { automationStepProactiveOrigin } from "@/lib/proactive-send-classify";
import { getPublishedFlowForSend } from "@/services/whatsapp-flow-definitions";
import {
  ensureWhatsAppConversationForContact,
  maybeResolveUnansweredOutboundTicket,
} from "@/services/whatsapp-conversation";
import { activeConversationOnAccountWhere } from "@/services/conversations";
import { noteMessageChange, noteMessageRowChange } from "@/lib/cache/message-versions";
import {
  isOutboundGuardBlockedError,
  withOutboundGuardScope,
  type OutboundGuardBlocked,
} from "@/lib/outbound-guard-scope";
import { isWebchatChannelRef, isWebchatConversation } from "@/lib/webchat/outbound-guard";
import { webhookHeaderEntries } from "@/lib/webhook-headers";

const log = getLogger("automation");

/** Passos Meta com saída síncrona "Falha ao enviar" (`failureAction` / `failureGotoStepId`). */
const META_SEND_FAILURE_STEP_TYPES = new Set([
  "send_whatsapp_message",
  "send_whatsapp_template",
  "send_whatsapp_media",
  "send_whatsapp_interactive",
  "send_whatsapp_list",
  "send_whatsapp_flow",
  "question",
  // SMTP: conta ausente, destinatário inválido ou recusa do servidor.
  "send_email",
  // Grupo da empresa: sem empresa/grupo ou número QR desconectado.
  "send_company_group",
]);

/**
 * Falha classificada de tentativa de envio Meta.
 * Somente esta classe entra no fallback `failureGotoStepId`.
 * Erros internos inesperados continuam como `Error` genérico e abortam.
 */
export class MetaSendFailureError extends Error {
  readonly name = "MetaSendFailureError";
  override readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.cause = cause;
  }
}

function isMetaSendFailureError(err: unknown): err is MetaSendFailureError {
  return err instanceof MetaSendFailureError;
}

/** Converte rejeição Graph / enrich / timeout / canal em falha classificada. */
function toMetaSendFailure(err: unknown): MetaSendFailureError {
  // Retenção da trava de última milha não é falha de envio: sobe intacta
  // (com o code) para o tratamento de retenção do executor.
  if (isOutboundGuardBlockedError(err)) throw err;
  if (isMetaSendFailureError(err)) return err;
  return new MetaSendFailureError(formatMetaSendError(err), err);
}

/**
 * Classifica erros já lançados como falha de envio (Graph, enrich, timeout,
 * canal/destino, header/template recusado). Retorna null para erros internos.
 */
function metaGraphCodeOf(err: unknown): number | null {
  if (isMetaGraphError(err)) return err.code;
  if (isMetaSendFailureError(err)) return metaGraphCodeOf(err.cause);
  return null;
}

function formatOutboundChannelLabel(
  ch: { name: string | null; phoneNumber: string | null } | null,
): string {
  if (!ch) return "este WhatsApp";
  const name = ch.name?.trim() || "WhatsApp";
  const phone = ch.phoneNumber?.trim();
  return phone ? `${name} (${phone})` : name;
}

function classifyMetaSendFailure(err: unknown): MetaSendFailureError | null {
  if (isOutboundGuardBlockedError(err)) throw err;
  if (isMetaSendFailureError(err)) return err;
  if (err instanceof TemplateHeaderMediaError) return toMetaSendFailure(err);
  if (isMetaGraphError(err) || isMetaFlowEnrichError(err)) return toMetaSendFailure(err);
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /nenhum canal META_CLOUD_API/i.test(msg) ||
    /sem destino/i.test(msg) ||
    /telefone inválido/i.test(msg) ||
    /Tempo limite ao comunicar com a Meta/i.test(msg) ||
    /headerMediaUrl inválida/i.test(msg) ||
    /header de template:/i.test(msg) ||
    /exige header\b/i.test(msg) ||
    /arquivo do header não encontrado/i.test(msg) ||
    /arquivo nao encontrado em storage/i.test(msg) ||
    /toAbsolutePublicMediaUrl:/i.test(msg) ||
    /^Meta WhatsApp:/i.test(msg)
  ) {
    return toMetaSendFailure(err);
  }
  return null;
}

/** Destino do fallback síncrono; `null` = stop (comportamento legado). */
function resolveFailureGotoStepId(cfg: Record<string, unknown>): string | null {
  const action = typeof cfg.failureAction === "string" ? cfg.failureAction : "stop";
  if (action !== "goto") return null;
  const id =
    typeof cfg.failureGotoStepId === "string" ? cfg.failureGotoStepId.trim() : "";
  if (!id || id === "__none__") return null;
  return id;
}

/** Aresta "Sem resposta" desenhada no canvas (`timeoutGotoStepId`). */
function resolveTimeoutGotoStepId(cfg: Record<string, unknown>): string | null {
  const id =
    typeof cfg.timeoutGotoStepId === "string" ? cfg.timeoutGotoStepId.trim() : "";
  if (!id || id === "__none__") return null;
  return id;
}

/** Aresta "Enviado" / saída padrão (`nextStepId`). */
function resolveNextStepId(cfg: Record<string, unknown>): string | null {
  const id = typeof cfg.nextStepId === "string" ? cfg.nextStepId.trim() : "";
  if (!id || id === "__none__") return null;
  return id;
}

/**
 * Pausa pós-envio só faz sentido se "Sem resposta" leva a um destino
 * diferente de "Enviado" E o próximo passo não é um wait dedicado.
 * Template → wait_for_reply (30 min no canvas) pausava no envio com
 * TTL de 24h e o wait nunca rodava — DNAWORK "ativar perdidos".
 */
function shouldPauseAfterSendForTimeout(
  cfg: Record<string, unknown>,
  nextStepType?: string | null,
): boolean {
  const timeoutGoto = resolveTimeoutGotoStepId(cfg);
  if (!timeoutGoto) return false;
  const nextGoto = resolveNextStepId(cfg);
  if (nextGoto && nextGoto === timeoutGoto) return false;
  if (nextGoto && nextStepOwnsReplyWait(nextStepType)) return false;
  return true;
}

const DEFAULT_WAIT_TIMEOUT_MS = 86_400_000;

/**
 * Pausa o fluxo no step atual aguardando resposta (ou timeout).
 * Usado por message/template quando a aresta "Sem resposta" está conectada,
 * e por template com botões roteados.
 */
async function pauseAwaitingReply(
  cfg: Record<string, unknown>,
  rt: ChannelBindSource & { automationId: string; contactId?: string | null },
  timeoutMs: number | undefined,
): Promise<StepResult> {
  const stepId = cfg.__stepId as string | undefined;
  if (stepId && rt.contactId) {
    await persistPausedContext(rt, stepId, timeoutMs);
  }
  return { skipRemaining: true };
}

/**
 * Ordem da lista do inbox (`conversations.lastMessageAt`) para os envios da
 * automação que não atualizam a conversa depois de gravar a mensagem
 * (mídia, botões, lista, flow, pergunta, falha) e também depois do update
 * de marcação. A coluna só anda com GREATEST. Falha aqui não derruba o passo.
 */
async function touchAutomationLastMessageAt(
  conversationId: string,
  at: Date,
): Promise<void> {
  await touchConversationLastMessageAt({ conversationId, at }).catch((err) =>
    log.warn("Falha ao gravar lastMessageAt (não-fatal):", err),
  );
}

/** Persiste tentativa falha no inbox + marca conversa com erro. */
async function persistFailedAutomationOutbound(opts: {
  conversationId: string | undefined | null;
  content: string;
  messageType: string;
  senderName: string;
  triggeredByName?: string | null;
  error: unknown;
  mediaUrl?: string | null;
  /** Canal (WhatsApp/e-mail) resolvido para este envio — ver `resolveOutboundChannelId`. */
  channelId?: string | null;
}): Promise<void> {
  if (!opts.conversationId) return;
  const sendError = formatMetaSendError(opts.error).slice(0, 500);
  const failedRow = await prisma.message
    .create({
      data: withOrgFromCtx({
        conversationId: opts.conversationId,
        content: opts.content,
        direction: "out",
        messageType: opts.messageType,
        senderName: opts.senderName,
        authorType: "bot",
        ...(opts.triggeredByName ? { triggeredByName: opts.triggeredByName } : {}),
        sendStatus: "failed",
        sendError,
        ...(opts.mediaUrl ? { mediaUrl: opts.mediaUrl } : {}),
        ...(opts.channelId ? { channelId: opts.channelId } : {}),
      }),
    })
    .catch((e) => {
      log.warn("Falha ao persistir mensagem de erro:", e);
      return null;
    });
  void noteMessageRowChange(failedRow, "new");
  if (failedRow) {
    await touchAutomationLastMessageAt(opts.conversationId, failedRow.createdAt);
  }

  const { markConversationHasError } = await import(
    "@/services/conversation-error-flag"
  );
  await markConversationHasError(opts.conversationId);
}

/**
 * Janela máxima de espera pelo veredito de entrega da Meta, e intervalo de
 * consulta. Configuráveis por env para ajuste em produção sem redeploy de
 * código (`AUTOMATION_META_DELIVERY_WAIT_MS`).
 */
const META_DELIVERY_WAIT_MS = Math.max(
  0,
  Number(process.env.AUTOMATION_META_DELIVERY_WAIT_MS ?? 15_000),
);
const META_DELIVERY_POLL_MS = 700;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A Meta pode aceitar o envio (devolve wamid) e só depois reportar falha pelo
 * webhook — cód. 131042 (conta sem método de pagamento), número bloqueado,
 * etc. Sem esperar esse veredito, o passo retornaria sucesso e o fluxo seguiria
 * pelo ramo "Enviado" mesmo com a mensagem não entregue.
 *
 * Roda apenas quando o nó tem a saída "Falha ao enviar" conectada: quem não
 * configurou o desvio não paga a espera. Encerra no primeiro status terminal;
 * a janela é só o teto para quando nenhum status chega.
 *
 * Lança `MetaSendFailureError` no veredito `failed` — o `catch` do loop de
 * execução cuida do desvio. NÃO persiste mensagem de erro: o webhook já gravou
 * `sendError` na mensagem original e marcou a conversa com `hasError`.
 */
async function awaitMetaDeliveryVerdict(
  messageId: string,
  label: string,
): Promise<void> {
  if (META_DELIVERY_WAIT_MS <= 0) return;
  const deadline = Date.now() + META_DELIVERY_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(META_DELIVERY_POLL_MS);
    const row = await prisma.message
      .findUnique({
        where: { id: messageId },
        select: { sendStatus: true, sendError: true },
      })
      .catch(() => null);
    if (!row) return;
    const status = (row.sendStatus ?? "").toLowerCase();
    if (status === "failed") {
      throw new MetaSendFailureError(
        row.sendError?.trim() || "Falha no envio reportada pela Meta",
      );
    }
    // `sent` NÃO encerra a espera: é o default do schema, gravado na criação
    // da mensagem, e o webhook nem chega a reescrevê-lo (mesma prioridade).
    // Sair nele faria a espera terminar sempre no primeiro poll. Confirmação
    // real de entrega é `delivered`/`read`.
    if (status === "delivered" || status === "read") return;
  }
  log.info(
    `${label}: sem confirmação da Meta em ${META_DELIVERY_WAIT_MS}ms — seguindo pelo caminho de sucesso`,
  );
}

/**
 * Resolve a conversa WhatsApp de DESTINO para um envio de automação (robô).
 *
 * Modelo de ticket (decisão do operador 17/jul/26): quando o robô envia uma
 * mensagem e a última conversa do contato está ENCERRADA (RESOLVED), a
 * conversa é REABERTA como um NOVO ticket (#N+1) — assim o card nunca fica
 * "resolvido com robô ativo". `ensureWhatsAppConversationForContact` já faz
 * isso: reusa a conversa não-RESOLVED ou cria um ticket novo (com tratamento
 * de corrida e disparo de `conversation_created`).
 *
 * Em `campaign_trigger`, o ticket novo NÃO herda `contact.assignedToId` —
 * senão a aba Entrada enche com disparos em massa (assignee HUMAN +
 * hasHumanReply=false ignora o filtro de contexto RUNNING).
 *
 * Retorna `{ id } | null` de propósito, para manter compatível o uso
 * downstream (`conv?.id`, `conv.id`, `if (conv)`) dos sites de envio.
 * Fallback best-effort (sem canal/telefone): usa a conversa mais recente,
 * preservando o comportamento antigo.
 */
async function resolveAutomationSendConv(
  contactId: string | null | undefined,
  opts?: {
    inheritAssignee?: boolean;
    conversationId?: string | null;
    channelId?: string | null;
    skipTriggers?: boolean;
  },
): Promise<{ id: string } | null> {
  if (!contactId) return null;
  const preferredId =
    typeof opts?.conversationId === "string" ? opts.conversationId.trim() : "";
  // Gatilho vindo do webchat: não abre/procura ticket de WhatsApp para o
  // visitante (o envio é recusado em `resolveAutomationMetaClient`).
  if (
    await isWebchatAutomationTarget({ conversationId: preferredId, channelId: opts?.channelId })
  ) {
    return preferredId ? { id: preferredId } : null;
  }
  if (preferredId) {
    const pinned = await prisma.conversation.findFirst({
      where: { id: preferredId, contactId },
      select: { id: true, status: true, channelId: true },
    });
    // Envio por outro número (ex.: o da última mensagem do cliente) vai para
    // o ticket desse número — é lá que a resposta do cliente entra.
    const wantChannelId =
      typeof opts?.channelId === "string" ? opts.channelId.trim() : "";
    const otherNumber = Boolean(
      pinned?.channelId && wantChannelId && pinned.channelId !== wantChannelId,
    );
    // Ticket encerrado não recebe o template de reativação: o timeout
    // via `already_resolved` abortava o ramo (deal parado em Ativação —
    // DNAWORK "ativação perdidos"). Cai no ensure, que abre ticket novo.
    if (pinned && pinned.status !== "RESOLVED" && !otherNumber) return { id: pinned.id };
    if (pinned) {
      log.info(
        otherNumber
          ? `resolveAutomationSendConv: conversa ${pinned.id} é de outro número — usando o ticket de ${wantChannelId}`
          : `resolveAutomationSendConv: conversa ${pinned.id} encerrada — abrindo ticket novo`,
      );
    }
  }
  try {
    const ensured = await ensureWhatsAppConversationForContact(contactId, {
      inheritAssignee: opts?.inheritAssignee,
      channelId: opts?.channelId,
      skipTriggers: opts?.skipTriggers,
    });
    if ("conversationId" in ensured) return { id: ensured.conversationId };
  } catch (err) {
    log.warn(`resolveAutomationSendConv: ensure falhou p/ contato ${contactId}:`, err);
  }
  // Fallback: só chega aqui quando o `ensure` acima NÃO resolveu (contato sem
  // telefone/BSUID, org sem canal Meta CONNECTED — caso Baileys —, ou erro).
  // Preferir o ticket ATIVO evita gravar o outbound num ticket encerrado
  // enquanto a resposta do cliente entra no aberto (outbound e inbound em
  // tickets diferentes: o envio some da timeline do ticket que o cliente usa).
  const preferredChannelId =
    typeof opts?.channelId === "string" ? opts.channelId.trim() : "";
  const active = await prisma.conversation.findFirst({
    where: preferredChannelId
      ? activeConversationOnAccountWhere({
          contactId,
          channel: "whatsapp",
          channelId: preferredChannelId,
        })
      : { contactId, channel: "whatsapp", status: { not: "RESOLVED" } },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true },
  });
  if (active) return { id: active.id };
  // Sem ticket ativo, usa o encerrado mais recente em vez de abortar: deixar
  // de enviar a mensagem é pior que o split de ticket que estamos corrigindo.
  const resolved = await prisma.conversation.findFirst({
    where: {
      contactId,
      channel: "whatsapp",
      ...(preferredChannelId ? { channelId: preferredChannelId } : {}),
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true },
  });
  if (resolved) {
    log.warn(
      `resolveAutomationSendConv: contato ${contactId} sem conversa ativa; ` +
        `gravando envio na conversa encerrada ${resolved.id}`,
    );
    return { id: resolved.id };
  }
  return null;
}

/** Conversa de destino do passo; guarda onde o fluxo falou por último (`WAIT_CONVERSATION_VAR`). */
async function resolveStepSendConv(
  rt: RuntimeContext,
  channelId: string | null | undefined,
): Promise<{ id: string } | null> {
  const conv = await resolveAutomationSendConv(rt.contactId, sendConvOptsFromRt(rt, channelId));
  if (conv) rt.sentConversationId = conv.id;
  return conv;
}

/** O wait seguinte grava `variables.conversationId` a partir do runtime. */
function bindRuntimeToSendConversation(
  rt: RuntimeContext,
  conversationId: string,
): void {
  rt.data = { ...rt.data, conversationId };
  if (rt.conversation) {
    rt.conversation = {
      ...rt.conversation,
      id: conversationId,
      status: "OPEN",
      isClosed: false,
    };
    return;
  }
  rt.conversation = {
    id: conversationId,
    status: "OPEN",
    channel: "whatsapp",
    channelId: rt.activeChannelId ?? null,
    isClosed: false,
    hasAgentReply: false,
    hasError: false,
    unreadCount: 0,
    assignedToId: null,
    departmentId: null,
  };
}

/** Campanha AUTOMATION: não herdar dono do contato no ticket novo (ver ensure opts). */
function sendConvOptsForRuntime(rt: { event?: string | null }): {
  inheritAssignee?: boolean;
  skipTriggers?: boolean;
} {
  return rt.event === "campaign_trigger"
    ? { inheritAssignee: false, skipTriggers: true }
    : {};
}

/**
 * Melhor esforço para herdar o canal ativo através de uma pausa
 * (question/wait_for_reply): `continueFromStep` monta um `RuntimeContext`
 * novo, sem o `activeChannelId` acumulado na execução original. Como o
 * canal de cada envio fica gravado em `Message.channelId`, recuperamos o
 * último aqui — mesma fonte que já alimenta o "via {canal}" do inbox.
 */
async function loadLastAutomationChannelId(
  contactId: string,
  opts?: { conversationId?: string | null; channelId?: string | null },
): Promise<string | null> {
  const explicit = opts?.channelId?.trim();
  if (explicit) return explicit;

  const preferredId = opts?.conversationId?.trim();
  const conv = preferredId
    ? await prisma.conversation.findFirst({
        where: { id: preferredId, contactId },
        select: { id: true, channelId: true },
      })
    : await prisma.conversation.findFirst({
        where: { contactId, channel: "whatsapp" },
        orderBy: { updatedAt: "desc" },
        select: { id: true, channelId: true },
      });
  if (!conv) return null;
  // Canal do ticket (último inbound) — não o último outbound, que pode
  // ter sido um disparo antigo em outra conexão da mesma conversa.
  if (conv.channelId) return conv.channelId;
  const lastMsg = await prisma.message.findFirst({
    where: { conversationId: conv.id, direction: "out", channelId: { not: null } },
    orderBy: { createdAt: "desc" },
    select: { channelId: true },
  });
  return lastMsg?.channelId ?? null;
}

/**
 * Quem assina o outbound da automação no inbox.
 * - `bot` (padrão): authorType bot — não marca hasHumanReply (fica em Entrada).
 * - `assignee`: se a conversa tem consultor HUMAN, grava como resposta dele
 *   (hasHumanReply=true → Respondidas). Sem responsável humano → fallback bot.
 */
async function resolveOutboundAuthor(
  conversationId: string | undefined,
  sendAsRaw: string | undefined,
  fallbackSenderName: string,
): Promise<{
  authorType: "bot" | "human";
  senderName: string;
  asHuman: boolean;
  userId?: string | null;
}> {
  const sendAs = sendAsRaw === "assignee" ? "assignee" : "bot";
  if (sendAs !== "assignee" || !conversationId) {
    return { authorType: "bot", senderName: fallbackSenderName, asHuman: false };
  }

  const conv = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      assignedTo: { select: { id: true, name: true, type: true } },
    },
  });
  const assignee = conv?.assignedTo;
  if (assignee?.type === "HUMAN" && assignee.id) {
    return {
      authorType: "human",
      senderName: assignee.name?.trim() || fallbackSenderName,
      asHuman: true,
      userId: assignee.id,
    };
  }

  log.warn(
    `sendAs=assignee sem consultor humano na conversa ${conversationId} — fallback bot`,
  );
  return { authorType: "bot", senderName: fallbackSenderName, asHuman: false };
}

/** Tabulação já resolvida/validada, pronta pra gravar. */
type ResolvedTabulation = {
  tabulationId: string;
  ancestorIds: string[];
  departmentId: string;
  name: string;
  number: number;
};

/**
 * Loga `CONVERSATION_TABULATED` — a fonte do dashboard de motivos de
 * encerramento. `departmentId` é o da própria tabulação (não o da conversa),
 * pra o registro cair na árvore a que a opção pertence mesmo quando a conversa
 * está sem departamento.
 */
function logTabulated(
  conv: { id: string; externalId: string | null },
  contactId: string,
  tab: Omit<ResolvedTabulation, "departmentId"> & {
    departmentId: string | null;
  },
  extraMeta: Record<string, unknown>,
): void {
  void logEvent({
    type: "CONVERSATION_TABULATED",
    entityType: "CONVERSATION",
    entityId: conv.id,
    entityLabel: conv.externalId ?? null,
    conversationId: conv.id,
    contactId,
    meta: tabulationLogMeta(tab, { source: "automation", ...extraMeta }),
  });
}

async function conversationHasRealAttendanceById(
  conversationId: string,
): Promise<boolean> {
  const messages = await prisma.message.findMany({
    where: { conversationId },
    select: {
      direction: true,
      isPrivate: true,
      content: true,
      messageType: true,
      mediaUrl: true,
      authorType: true,
      senderName: true,
      aiAgentUserId: true,
    },
    orderBy: { createdAt: "desc" },
    take: 80,
  });
  return conversationHasRealAttendance(messages);
}

/**
 * Encerra as conversas abertas do contato. Compartilhado por
 * `finish_conversation` e por `tabulate_conversation` com encerramento junto —
 * neste caso a tabulação escolhida no passo entra na MESMA operação do
 * fechamento, o que importa porque encerrar limpa o departamento da conversa
 * (salvo `conversation.keepDepartmentOnEnd`).
 *
 * Sem `chosen`, mantém o comportamento antigo: cai na tabulação de
 * encerramento automático do departamento, se houver. Folha autoClose do
 * depto só entra quando houve atendimento real (demanda inbound + resposta
 * de humano/IA) — ack sozinho não vira Sem Resposta.
 */
/** Encerramento por automação dispara "Conversa encerrada" até esta profundidade. */
const MAX_CLOSE_TRIGGER_DEPTH = 3;

async function finishConversationsForContact(
  rt: RuntimeContext,
  chosen?: ResolvedTabulation | null,
): Promise<void> {
  if (!rt.contactId) return;
  const { getOrgSettingBool } = await import("@/lib/org-settings");
  const { updateConversationStatusInDb } = await import("@/services/conversations");

  const [keepAgent, keepDepartment] = await Promise.all([
    getOrgSettingBool("conversation.keepAgentOnEnd", false),
    getOrgSettingBool("conversation.keepDepartmentOnEnd", false),
  ]);
  const clearAssignedTo = !keepAgent;
  const clearDepartment = !keepDepartment;

  const convs = await prisma.conversation.findMany({
    where: { contactId: rt.contactId, status: { not: "RESOLVED" } },
    select: {
      id: true,
      status: true,
      externalId: true,
      organizationId: true,
      departmentId: true,
      tabulationId: true,
    },
  });

  const orgId = getOrgIdOrNull();
  const { resolveAutoCloseTabulation, resolveTabulationForStep } = await import(
    "@/services/tabulations"
  );
  for (const c of convs) {
    const rowOrg = c.organizationId ?? orgId;
    // Passo explícito > folha já gravada pelo classificador > padrão do depto.
    // Sem isso, Encerrar conversa depois do Tabulador apagava a escolha da IA
    // (ou encerrava sem motivo).
    const alreadyApplied =
      !chosen && rowOrg && c.tabulationId
        ? await resolveTabulationForStep({
            organizationId: rowOrg,
            tabulationId: c.tabulationId,
          }).catch(() => null)
        : null;
    const canAutoCloseTab =
      Boolean(rowOrg) && (await conversationHasRealAttendanceById(c.id));
    const autoTab =
      chosen ??
      alreadyApplied ??
      (rowOrg && canAutoCloseTab
        ? await resolveAutoCloseTabulation({
            organizationId: rowOrg,
            departmentId: c.departmentId,
          }).catch(() => null)
        : null);

    const updated = await updateConversationStatusInDb(c.id, "RESOLVED", {
      ...(autoTab ? { tabulationId: autoTab.tabulationId } : {}),
      clearAssignedTo,
      clearDepartment,
      // O hook de espera encerra as esperas do contato; esta automação fica de fora.
      closedBy: "automation",
      closingAutomationId: rt.automationId,
    });

    if (autoTab) {
      logTabulated(
        c,
        rt.contactId,
        {
          tabulationId: autoTab.tabulationId,
          ancestorIds: autoTab.ancestorIds,
          name: autoTab.name,
          number: autoTab.number,
          // Sem escolha explícita, `autoTab` veio da árvore do próprio
          // departamento da conversa — os dois valores coincidem.
          departmentId: chosen?.departmentId ?? alreadyApplied?.departmentId ?? c.departmentId,
        },
        chosen ? { step: "tabulate_conversation" } : { auto: true },
      );
    }

    void logEvent({
      type: "CONVERSATION_CLOSED",
      entityType: "CONVERSATION",
      entityId: c.id,
      entityLabel: c.externalId ?? null,
      conversationId: c.id,
      contactId: rt.contactId,
      field: "status",
      oldValue: c.status,
      newValue: updated.status,
      meta: { from: c.status, to: "RESOLVED", source: "automation" },
    });

    // "Conversa encerrada" também para encerramento por automação — só casa
    // com fluxos que marcaram `includeAutomationCloses`. A própria automação
    // não reentra (trava de execução ativa em fireTrigger) e a profundidade
    // limita cadeias fluxo → fluxo.
    if (rt.depth < MAX_CLOSE_TRIGGER_DEPTH) {
      fireTrigger("conversation_tabulated", {
        contactId: rt.contactId,
        dealId: rt.dealId,
        depth: rt.depth + 1,
        data: {
          tabulationId: autoTab?.tabulationId ?? null,
          ancestorIds: autoTab?.ancestorIds ?? [],
          departmentId: c.departmentId ?? null,
          conversationId: c.id,
          closedBy: "automation",
          closedByAutomationId: rt.automationId,
        },
      }).catch(() => {});
    }

    try {
      if (rowOrg) {
        publishConversationUpdated({
          organizationId: rowOrg,
          conversationId: c.id,
          contactId: rt.contactId,
          status: "RESOLVED",
        });
        publishConversationTimelineUpdated({
          organizationId: rowOrg,
          conversationId: c.id,
          type: "CONVERSATION_CLOSED",
        });
      }
    } catch {
      /* best-effort */
    }
  }

  if (convs.length > 0) {
    // Só `consume`/`release`: com `end` quem encerra a espera é o hook de
    // `updateConversationStatusInDb` (o menu fica para o clique).
    await releaseOtherAutomationContexts({
      contactId: rt.contactId,
      exceptAutomationId: rt.automationId,
      skipEndPolicy: true,
    }).catch(() => {});
  }
}

/** Conversa ou canal de envio do passo é do webchat? */
async function isWebchatAutomationTarget(opts: {
  conversationId?: string | null;
  channelId?: string | null;
}): Promise<boolean> {
  const channelId = typeof opts.channelId === "string" ? opts.channelId.trim() : "";
  if (channelId) {
    const ch = await prisma.channel.findFirst({
      where: { id: channelId },
      select: { provider: true },
    });
    if (isWebchatChannelRef(ch)) return true;
  }
  const conversationId =
    typeof opts.conversationId === "string" ? opts.conversationId.trim() : "";
  if (conversationId) {
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { channel: true, channelRef: { select: { provider: true } } },
    });
    if (isWebchatConversation(conv)) return true;
  }
  return false;
}

/**
 * Resolve o cliente Meta WhatsApp correto para uma automação multi-tenant.
 *
 * Estrategia:
 *   1. Se ja temos um `conversationId`, puxa `channelRef.config` da
 *      conversa — este eh o caminho preferencial pq garante 100% que o
 *      envio sai pelo canal certo da org corrente.
 *   2. Caso contrario (sem conv pra esse contato), procura o primeiro
 *      canal META_CLOUD_API ativo da org (via getOrgIdOrNull) — fallback
 *      pra triggers que disparam ANTES de existir conversa.
 *   3. Como ultimo recurso, usa o singleton global `metaWhatsApp` (env).
 *      Isso so deveria acontecer em ambientes legados sem canal cadastrado;
 *      logamos um warning para detectar.
 *
 * Antes (24/abr/26) o executor SEMPRE usava o singleton — automacoes da
 * org B saiam pelo numero da Eduit (env vars de uma org especifica). Bug
 * critico de multi-tenancy fixado aqui junto com o resto da Fase 1.
 */
async function resolveAutomationMetaClient(opts: {
  automationId?: string | null;
  conversationId?: string | null;
  contactId?: string | null;
  dealId?: string | null;
  /** Quando o passo escolhe um canal Cloud API explícito (ex.: template por WABA). */
  channelId?: string | null;
}): Promise<MetaWhatsAppClient> {
  // Conversa/canal webchat nunca sai por WhatsApp: sem isto o passo caía no
  // 1º canal Meta da org e mandava WhatsApp para o telefone que o
  // visitante digitou (gatilho message_received do webchat sem filtro de
  // canal). Devolve cliente NÃO configurado (nunca lança): o resolve do
  // início do run (marcar como lida) também passa por aqui e não pode
  // derrubar passos que não enviam; cada passo de envio já lança
  // `MetaSendFailureError` com cliente não configurado (ramo "Falha ao
  // enviar").
  if (await isWebchatAutomationTarget(opts)) {
    log.warn(
      `Envio por WhatsApp bloqueado: conversa/canal do webchat (automation=${opts.automationId ?? "—"}, conv=${opts.conversationId ?? "—"}, canal=${opts.channelId ?? "—"}).`,
    );
    // Sem credencial: `configured === false`, nenhuma chamada à Graph.
    return new MetaWhatsAppClient("", "", "");
  }
  let resolvedOrgId: string | null = null;

  const preferredChannelId =
    typeof opts.channelId === "string" ? opts.channelId.trim() : "";
  if (preferredChannelId) {
    const preferred = await prisma.channel.findFirst({
      where: {
        id: preferredChannelId,
        provider: "META_CLOUD_API",
      },
      select: { config: true, organizationId: true },
    });
    if (preferred?.config) {
      resolvedOrgId = preferred.organizationId;
      const client = metaClientFromConfig(
        preferred.config as Record<string, unknown>,
      );
      if (client.configured) return client;
    }
  }

  if (opts.conversationId) {
    const conv = await prisma.conversation.findUnique({
      where: { id: opts.conversationId },
      select: {
        organizationId: true,
        channelRef: { select: { config: true, provider: true } },
      },
    });
    resolvedOrgId = conv?.organizationId ?? null;
    const provider = conv?.channelRef?.provider;
    if (provider === "META_CLOUD_API") {
      const cfg = conv?.channelRef?.config as
        | Record<string, unknown>
        | null
        | undefined;
      const client = metaClientFromConfig(cfg);
      if (client.configured) return client;
    }
  }

  // Ordem de resolução do tenant quando não há RequestContext:
  // 1) ALS atual (rotas HTTP)
  // 2) deal -> org
  // 3) contact -> org
  // 4) automation -> org
  if (!resolvedOrgId) {
    resolvedOrgId = getOrgIdOrNull();
  }
  if (!resolvedOrgId && opts.dealId) {
    const deal = await prisma.deal.findUnique({
      where: { id: opts.dealId },
      select: { organizationId: true },
    });
    resolvedOrgId = deal?.organizationId ?? null;
  }
  if (!resolvedOrgId && opts.contactId) {
    const contact = await prisma.contact.findUnique({
      where: { id: opts.contactId },
      select: { organizationId: true },
    });
    resolvedOrgId = contact?.organizationId ?? null;
  }
  if (!resolvedOrgId && opts.automationId) {
    const automation = await prisma.automation.findUnique({
      where: { id: opts.automationId },
      select: { organizationId: true },
    });
    resolvedOrgId = automation?.organizationId ?? null;
  }

  if (resolvedOrgId) {
    const channel = await prisma.channel.findFirst({
      where: {
        organizationId: resolvedOrgId,
        provider: "META_CLOUD_API",
        status: "CONNECTED",
      },
      select: { config: true },
      orderBy: { createdAt: "asc" },
    });
    if (channel?.config) {
      const client = metaClientFromConfig(
        channel.config as Record<string, unknown>,
      );
      if (client.configured) return client;
    }
  }

  // Falha fechada: sem canal da PRÓPRIA org não há número para enviar. Antes
  // caía no singleton do .env e a mensagem saía pelo número de outra org.
  // Exceção parametrizada por org: `META_ENV_FALLBACK_ORG_IDS`.
  if (resolvedOrgId && envFallbackAllowedForOrg(resolvedOrgId)) {
    log.warn(
      `Nenhum canal META_CLOUD_API da org (automation=${opts.automationId ?? "—"}, conv=${opts.conversationId ?? "—"}, org=${resolvedOrgId}) — fallback de ambiente liberado para esta org (META_ENV_FALLBACK_ORG_IDS).`,
    );
    return metaWhatsApp;
  }
  log.warn(
    `Nenhum canal META_CLOUD_API da org (automation=${opts.automationId ?? "—"}, conv=${opts.conversationId ?? "—"}, org=${resolvedOrgId ?? "—"}) — envio bloqueado (no_org_channel).`,
  );
  const blocked = new MetaWhatsAppClient("", "", "");
  noOrgChannelClients.set(blocked, {
    organizationId: resolvedOrgId,
    automationId: opts.automationId ?? null,
    conversationId: opts.conversationId ?? null,
  });
  return blocked;
}

/** Clientes vazios devolvidos por falta de canal da org (e não por webchat). */
const noOrgChannelClients = new WeakMap<
  MetaWhatsAppClient,
  {
    organizationId: string | null;
    automationId: string | null;
    conversationId: string | null;
  }
>();

/**
 * Erro do passo de envio quando o cliente não está configurado. Se o motivo é
 * falta de canal da org, grava auditoria `no_org_channel` e prefixa a mensagem
 * (o passo fica com status de erro claro; nada é enviado).
 */
async function metaNotConfiguredError(
  client: MetaWhatsAppClient,
  stepType: string,
): Promise<MetaSendFailureError> {
  const ctx = noOrgChannelClients.get(client);
  if (!ctx) {
    return new MetaSendFailureError(
      `${stepType}: nenhum canal META_CLOUD_API configurado para esta organização.`,
    );
  }
  await logAudit({
    entity: "outbound",
    action: "no_org_channel",
    organizationId: ctx.organizationId ?? undefined,
    metadata: {
      stepType,
      automationId: ctx.automationId,
      conversationId: ctx.conversationId,
      reason: "org sem canal META_CLOUD_API conectado; fallback de ambiente bloqueado",
    },
  });
  return new MetaSendFailureError(
    `no_org_channel: ${stepType}: a organização não tem canal META_CLOUD_API conectado; envio bloqueado (não usa o número de outra org).`,
  );
}

/**
 * Gatilhos em que o envio deve sair pelo mesmo número do inbound.
 * `config.channelId` do 1º passo (obrigatório na UI com 2+ canais) NÃO
 * pode sobrescrever — senão a Meta devolve 131047 na sessão do outro número.
 */
const INBOUND_BOUND_EVENTS = new Set([
  "message_received",
  "message_sent",
  "continue",
]);

type ChannelBindSource = {
  event?: string | null;
  data?: Record<string, unknown>;
  conversation?: { id?: string; channelId?: string | null } | null;
  activeChannelId?: string | null;
  sentConversationId?: string | null;
  automationVersion?: number | null;
};

function resolveBoundChannelId(rt: ChannelBindSource): string | null {
  const data = rt.data ?? {};
  const fromData = readString(data, "channelId")?.trim();
  if (fromData) return fromData;
  const fromConv = rt.conversation?.channelId?.trim();
  if (fromConv) return fromConv;
  const fromActive = rt.activeChannelId?.trim();
  return fromActive || null;
}

function channelBindVars(rt: ChannelBindSource): Record<string, unknown> {
  const data = rt.data ?? {};
  const channelId = resolveBoundChannelId(rt);
  const conversationId =
    readString(data, "conversationId")?.trim() || rt.conversation?.id || "";
  return {
    ...(channelId ? { channelId } : {}),
    ...(conversationId ? { conversationId } : {}),
  };
}

async function persistPausedContext(
  rt: ChannelBindSource & { automationId: string; contactId?: string | null },
  stepId: string,
  timeoutMs: number | undefined,
  extraVars?:
    | Record<string, unknown>
    | ((existing: Record<string, unknown>) => Record<string, unknown>),
): Promise<void> {
  if (!rt.contactId) return;
  const existingCtx = await getActiveContext(rt.automationId, rt.contactId);
  const existingVars = (existingCtx?.variables as Record<string, unknown>) ?? {};
  const extra = typeof extraVars === "function" ? extraVars(existingVars) : extraVars;
  // Sem `timeoutMs` do canvas o contexto ficava RUNNING pra sempre (o sweeper
  // só varre `timeoutAt` preenchido), travando o re-disparo da automação e o
  // 1º atendimento da IA. `pausedStepTimeoutMs` arma o TTL de segurança e o
  // marcador diz ao `processTimeout` para apenas encerrar, sem seguir ramo.
  const effectiveTimeoutMs = pausedStepTimeoutMs(timeoutMs);
  // `__armedAt` separa a espera armada ANTES do encerramento da conversa
  // (termina com ela) da armada DEPOIS (legítima): `staleConversationPolicy: end`.
  const vars = markArmedAt(
    markPausedTtl(
      {
        ...existingVars,
        ...channelBindVars(rt),
        ...(extra ?? {}),
      },
      stepId,
      timeoutMs,
    ),
  );
  // O último envio foi para outro ticket (número da última mensagem do
  // cliente): a resposta entra lá, e é com ele que a espera termina.
  if (rt.sentConversationId) {
    if (rt.sentConversationId === vars.conversationId) delete vars[WAIT_CONVERSATION_VAR];
    else vars[WAIT_CONVERSATION_VAR] = rt.sentConversationId;
  }
  // Seguiu os passos no ar: perde a marca, para não voltar à versão antiga depois.
  if (rt.automationVersion) vars[AUTOMATION_VERSION_VAR] = rt.automationVersion;
  else if (rt.automationVersion === null) delete vars[AUTOMATION_VERSION_VAR];
  if (existingCtx) {
    await advanceContext(existingCtx.id, stepId, vars, effectiveTimeoutMs);
  } else {
    await createContext(
      rt.automationId,
      rt.contactId,
      stepId,
      effectiveTimeoutMs,
      vars,
    );
  }
}

function sendConvOptsFromRt(
  rt: RuntimeContext,
  channelId?: string | null,
): {
  inheritAssignee?: boolean;
  conversationId?: string | null;
  channelId?: string | null;
  skipTriggers?: boolean;
} {
  return {
    ...sendConvOptsForRuntime(rt),
    conversationId:
      rt.conversation?.id ?? readString(rt.data, "conversationId") ?? null,
    channelId: channelId ?? resolveBoundChannelId(rt),
  };
}

/**
 * Número da última mensagem do cliente (inbound público com canal) entre os
 * tickets de WhatsApp do contato, se esse número estiver CONNECTED. Mesma
 * regra do seletor de canal do composer. Falha de consulta → `null`.
 */
async function loadCustomerLastInboundChannelId(
  contactId: string,
): Promise<string | null> {
  try {
    const convs = await prisma.conversation.findMany({
      where: { contactId, channel: "whatsapp" },
      orderBy: { updatedAt: "desc" },
      take: 20,
      select: { id: true },
    });
    if (convs.length === 0) return null;
    const last = await prisma.message.findFirst({
      where: {
        conversationId: { in: convs.map((c) => c.id) },
        direction: "in",
        isPrivate: false,
        channelId: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { channelId: true },
    });
    // Sem filtro de status: regra do CRM é responder sempre pelo número em
    // que o lead falou por último — nunca cair para outro número.
    return last?.channelId ?? null;
  } catch (err) {
    log.warn({ err }, "[automation] último canal do cliente indisponível");
    return null;
  }
}

/**
 * `resolveOutboundChannelId` para todo envio da automação (texto, mídia,
 * botões, lista, pergunta, template e Flow): sai pelo número da última
 * mensagem do cliente (`loadCustomerLastInboundChannelId`).
 */
async function resolveSessionOutboundChannelId(
  cfg: Record<string, unknown>,
  rt: RuntimeContext,
): Promise<string | null> {
  if (rt.customerChannelId === undefined) {
    rt.customerChannelId = rt.contactId
      ? await loadCustomerLastInboundChannelId(rt.contactId)
      : null;
  }
  return resolveOutboundChannelId(cfg, rt, { preferCustomerChannel: true });
}

/**
 * Resolve o canal usado num passo de envio.
 *
 * Em gatilho de inbound (`message_received` etc.) o canal da conversa
 * ganha de `config.channelId` do passo — o picker do 1º passo era
 * obrigatório e gerava envio no número errado (sessão 24h fechada).
 * Campanha / stage_changed / demais: passo explícito, depois o canal
 * herdado do payload (`rt.activeChannelId` / conversa).
 * `preferCustomerChannel`: regra do CRM — o envio sai SEMPRE pelo número da
 * última mensagem do cliente (`rt.customerChannelId`), em qualquer gatilho
 * menos campanha, ganhando do número fixo do passo e do ticket da tela
 * (deal 76748: lead no Comercial 2, disparo manual de Flow saiu pelo
 * Comercial, fora da janela). Se o passo não permite esse número, não envia.
 */
export function resolveOutboundChannelId(
  cfg: Record<string, unknown>,
  rt: RuntimeContext,
  opts?: { preferCustomerChannel?: boolean },
): string | null {
  const cfgChannelId = readString(cfg, "channelId")?.trim() || null;
  const bound = resolveBoundChannelId(rt);
  const allowed = readStepAllowedChannelIds(cfg);
  // Campanha escolhe o número no wizard; o resto responde pelo do cliente.
  const customer =
    opts?.preferCustomerChannel && rt.event !== "campaign_trigger"
      ? rt.customerChannelId?.trim() || null
      : null;
  if (customer) {
    if (allowed && !allowed.includes(customer)) {
      throw new MetaSendFailureError(
        "O número em que o cliente mandou a última mensagem não está entre os canais selecionados neste passo.",
      );
    }
    if (cfgChannelId && cfgChannelId !== customer) {
      log.info(
        `Envio no número da última mensagem do cliente ${customer} (passo pedia ${cfgChannelId}; event=${rt.event})`,
      );
    }
    return customer;
  }
  // Disparo que nasceu de um canal (payload com `channelId`: contato criado,
  // conversa criada…) também sai por ele — não pelo canal fixo do passo.
  const payloadBound = Boolean(readString(rt.data ?? {}, "channelId")?.trim());
  if (((rt.event && INBOUND_BOUND_EVENTS.has(rt.event)) || payloadBound) && bound) {
    if (allowed && !allowed.includes(bound)) {
      throw new MetaSendFailureError(
        "Canal da conversa não está entre os canais selecionados neste passo.",
      );
    }
    if (cfgChannelId && cfgChannelId !== bound) {
      log.info(
        `Envio no canal da conversa ${bound} (passo pedia ${cfgChannelId}; event=${rt.event})`,
      );
    }
    return bound;
  }
  if (allowed?.length === 1) return allowed[0] ?? null;
  if (allowed && allowed.length > 1) {
    if (bound && allowed.includes(bound)) return bound;
    return allowed[0] ?? null;
  }
  return cfgChannelId || bound || null;
}

const EMAIL_ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HTML_TAG_RE = /<\/?[a-z][^>]*>/i;

/**
 * Corpo do `send_email` é um textarea de texto puro. Pra que a quebra de
 * linha sobreviva em clientes que só renderizam a parte HTML, geramos a
 * versão HTML escapada com `pre-wrap`. Operador que já escreveu HTML
 * (tem tag) manda como está.
 */
function plainTextToEmailHtml(text: string): string {
  if (!text.trim()) return "";
  if (HTML_TAG_RE.test(text)) return text;
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  return `<div style="white-space:pre-wrap">${escaped}</div>`;
}

/**
 * Tenant do run — ALS (rotas HTTP / worker com contexto), depois os
 * snapshots já carregados no runtime, por fim a própria automação.
 */
async function resolveRuntimeOrgId(rt: RuntimeContext): Promise<string | null> {
  const fromCtx = getOrgIdOrNull();
  if (fromCtx) return fromCtx;
  if (rt.contact?.organizationId) return rt.contact.organizationId;
  if (rt.deal?.organizationId) return rt.deal.organizationId;
  const automation = await prisma.automation.findUnique({
    where: { id: rt.automationId },
    select: { organizationId: true },
  });
  return automation?.organizationId ?? null;
}

/**
 * Conta SMTP que o `send_email` usa. O picker "Canais" do passo grava
 * `EmailAccount.id` (ver `readSendEmailAccountIds`); na ordem marcada,
 * a primeira que ainda existe na org vence. Sem seleção ("Selecionar
 * tudo"), a conta compartilhada mais antiga da org; sem compartilhada,
 * qualquer uma. Nunca cruza tenant.
 */
async function resolveSendEmailAccount(
  cfg: Record<string, unknown>,
  rt: RuntimeContext,
): Promise<{ id: string; email: string } | null> {
  const organizationId = await resolveRuntimeOrgId(rt);
  if (!organizationId) return null;
  const select = { id: true, email: true } as const;
  const candidates = readSendEmailAccountIds(cfg);
  if (candidates.length > 0) {
    const rows = await prisma.emailAccount.findMany({
      where: { organizationId, id: { in: candidates } },
      select,
    });
    for (const id of candidates) {
      const hit = rows.find((r) => r.id === id);
      if (hit) return hit;
    }
    return null;
  }
  const shared = await prisma.emailAccount.findFirst({
    where: { organizationId, visibility: "SHARED" },
    orderBy: { createdAt: "asc" },
    select,
  });
  if (shared) return shared;
  return prisma.emailAccount.findFirst({
    where: { organizationId },
    orderBy: { createdAt: "asc" },
    select,
  });
}

const ACTIVITY_TYPES: ActivityType[] = ["CALL", "EMAIL", "MEETING", "TASK", "NOTE", "WHATSAPP", "OTHER"];
const LIFECYCLE_STAGES: LifecycleStage[] = ["SUBSCRIBER", "LEAD", "MQL", "SQL", "OPPORTUNITY", "CUSTOMER", "EVANGELIST", "OTHER"];

function asRecord(v: unknown): Record<string, unknown> | null {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return null;
}

function readString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" ? v : undefined;
}

function readNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Header IMAGE/VIDEO/DOCUMENT: ver `injectTemplateHeaderMediaComponent` em
 * `@/lib/meta-whatsapp/template-header-media` (HTTPS → upload `{ id }`,
 * evita Meta 132012 "expected IMAGE, received UNKNOWN" do caminho `{ link }`).
 */

// ─────────────────────────────────────────────────────────────────
// Webhook — interpolação de variáveis dotted-path no body/headers
//
// O step `webhook` aceita um `body` (string JSON) e `headers` custom com
// tokens `{{caminho.pontilhado}}` (ex.: `{{contact.name}}`,
// `{{contact.adCtwaClid}}`, `{{deal.id}}`, `{{event}}`, `{{timestamp}}`).
// Resolvemos cada token contra um root montado a partir do RuntimeContext
// e substituímos pelo valor escapado para JSON (sem aspas externas — o
// template já as fornece em `"{{...}}"`). Token ausente vira string vazia.
//
// Backward-compat: se `body` não for configurado, mantemos o payload
// legado `{ event, contactId, dealId, data }`.
// ─────────────────────────────────────────────────────────────────

function resolveDottedPath(root: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".").map((p) => p.trim()).filter(Boolean);
  let cur: unknown = root;
  for (const p of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

function webhookValueToString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString();
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function jsonEscapeFragment(s: string): string {
  return s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

const WEBHOOK_TOKEN_RE = /\{\{\s*([\w.]+)\s*\}\}/g;

function interpolateWebhookString(template: string, root: Record<string, unknown>): string {
  return template.replace(WEBHOOK_TOKEN_RE, (_m, path: string) => {
    const val = resolveDottedPath(root, path);
    return jsonEscapeFragment(rewriteStorageUrlsForWebhook(webhookValueToString(val)));
  });
}

const AUTOMATION_DATE_TZ = "America/Sao_Paulo";

/** `YYYY-MM-DD` da data local no fuso — formato que o campo DATE armazena. */
function isoDateInTimeZone(d: Date, timeZone: string): string {
  // en-CA formata como YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function timeInTimeZone(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function brDateFromIso(isoDate: string): string {
  const [y, m, day] = isoDate.split("-");
  return y && m && day ? `${day}/${m}/${y}` : isoDate;
}

/**
 * Valor de campo DATE vindo de variável (`{{now}}`, `{{hoje}}`, ISO,
 * `dd/mm/aaaa`) → `YYYY-MM-DD`, que é o que o `<input type="date">` do
 * CRM lê. Não reconheceu → devolve como veio (não inventa data).
 */
function normalizeDateFieldValue(raw: string): string {
  const v = raw.trim();
  if (!v) return v;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const br = v.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s.*)?$/);
  if (br) return `${br[3]}-${br[2]}-${br[1]}`;
  const parsed = new Date(v);
  if (!Number.isNaN(parsed.getTime())) {
    return isoDateInTimeZone(parsed, AUTOMATION_DATE_TZ);
  }
  return v;
}

function buildWebhookRoot(rt: RuntimeContext): Record<string, unknown> {
  // 03/jun/26 — root expandido pra cobrir o que o construtor visual de
  // body do step `webhook` lista no catálogo (ver
  // `automation-webhook-variables.ts` no front). Antes só tinha
  // `contact`/`deal`/`event`/`data`, então tokens como `{{contactTagNames}}`,
  // `{{conversation.id}}` e `{{contactCustomFields.<nome>}}` apareciam na
  // UI mas resolviam pra string vazia. Mantemos os campos existentes
  // intactos pra não quebrar bodies salvos.
  const nowDate = new Date();
  const todayIso = isoDateInTimeZone(nowDate, AUTOMATION_DATE_TZ);
  return {
    event: rt.event,
    automationId: rt.automationId,
    timestamp: nowDate.toISOString(),
    // Data/hora do momento em que o passo executa — para `update_field`
    // em campos de data ({{now}}/{{today}}) e texto ({{hoje}}/{{agora}}).
    now: nowDate.toISOString(),
    today: todayIso,
    hoje: brDateFromIso(todayIso),
    agora: `${brDateFromIso(todayIso)} ${timeInTimeZone(nowDate, AUTOMATION_DATE_TZ)}`,
    contactId: rt.contactId ?? null,
    dealId: rt.dealId ?? null,
    contact: rt.contact ?? null,
    deal: rt.deal ?? null,
    conversation: rt.conversation ?? null,
    data: rt.data ?? {},
    contactTagIds: rt.contactTagIds ?? [],
    contactTagNames: rt.contactTagNames ?? [],
    dealTagIds: rt.dealTagIds ?? [],
    dealTagNames: rt.dealTagNames ?? [],
    contactCustomFields: rt.contactCustomFields ?? {},
    dealCustomFields: rt.dealCustomFields ?? {},
  };
}

/**
 * Interpola tokens `{{...}}` de uma MENSAGEM de texto livre enviada ao
 * cliente (send_whatsapp_message, question, interactive).
 *
 * Diferente do `interpolateVariables` legado (que só aceita chaves planas
 * `[a-zA-Z0-9_]+` e mantém o literal `{{x}}` quando a variável não existe),
 * aqui usamos o MESMO root do Webhook (`buildWebhookRoot`) + as flow
 * variables, resolvendo caminhos com ponto (`contact.name`,
 * `contactCustomFields.cpf`, `conversation.id`, ...). Assim o atalho `[`
 * lista exatamente os mesmos campos do Webhook. Token ausente vira string
 * VAZIA — comportamento pedido pelo operador: "se o cliente não tem o
 * campo, envia vazio". Suporta o filtro `|first_name`.
 */
function interpolateContextVariables(
  template: string,
  rt: RuntimeContext,
  flowVars: Record<string, unknown> | undefined,
): string {
  const root: Record<string, unknown> = {
    ...buildWebhookRoot(rt),
    ...(flowVars ?? {}),
    // O snapshot recarregado do banco vence uma variável de fluxo com o
    // mesmo nome. Sem isso, `dealCustomFields` grudado na pausa substitui
    // o reload e a mensagem repete preço/modalidade da consulta anterior.
    contactCustomFields: rt.contactCustomFields ?? {},
    dealCustomFields: rt.dealCustomFields ?? {},
  };
  return template.replace(
    /\{\{\s*([\w.]+)(?:\s*\|\s*([a-zA-Z0-9_]+))?\s*\}\}/g,
    (_m, path: string, transform?: string) => {
      const value = webhookValueToString(resolveDottedPath(root, path));
      if (!transform) return value;
      const t = transform.trim().toLowerCase();
      if (t === "first" || t === "first_name" || t === "primeiro_nome") {
        return value.trim().split(/\s+/)[0] ?? "";
      }
      return value;
    },
  );
}

/**
 * Conversa alvo do `transfer_to_ai_agent`: a do evento, se está aberta; senão
 * a aberta mais recente do contato. Gatilho de negócio (mudança de etapa, tag)
 * não traz conversa, e a "mais recente" do contato pode ser um ticket já
 * encerrado enquanto a pessoa escreve num ticket novo: o agente tem de receber
 * o ticket aberto. Sem nenhuma aberta, fica a do evento, como antes.
 */
async function resolveTransferConversationId(rt: RuntimeContext): Promise<string | null> {
  const fromEvent = rt.conversation ?? null;
  if (fromEvent && !fromEvent.isClosed) return fromEvent.id;
  if (!rt.contactId) return fromEvent?.id ?? null;
  const conv = await prisma.conversation.findFirst({
    where: { contactId: rt.contactId, status: { not: "RESOLVED" } },
    orderBy: { updatedAt: "desc" },
    select: { id: true },
  });
  return conv?.id ?? fromEvent?.id ?? null;
}

/**
 * `resumeIfIdle`: configuração do agente com a retomada ligada, ou null
 * (chave ausente, desligada ou configuração ilegível).
 */
async function loadStepResumeConfig(simpleConfig: unknown) {
  const { normalizeV2Config } = await import("@/lib/ai-v2/config");
  try {
    const config = normalizeV2Config(simpleConfig);
    return config.resume?.enabled ? config : null;
  } catch {
    return null;
  }
}

type StepResume = {
  config: NonNullable<Awaited<ReturnType<typeof loadStepResumeConfig>>>;
  agentId: string;
  agentUserId: string;
  conversationId: string;
  contactId: string | null;
  dealId: string | null;
  reason: string;
};

/** Retomada que não pode sair sozinha vira tarefa para a equipe, nunca silêncio. */
async function resumeTeamTask(args: StepResume, why: string): Promise<StepResult> {
  if (!args.contactId) {
    log.warn(`transfer_to_ai_agent: retomada sem contato, sem tarefa (${why})`);
    return { note: `Retomada não enviada (${why}); sem contato para criar tarefa.` };
  }
  const { createAgentTask } = await import("@/services/ai-v2/agent-task");
  await createAgentTask({
    contactId: args.contactId,
    dealId: args.dealId,
    agentUserId: args.agentUserId,
    destination: args.config.handoff?.defaultDestination,
    content: `Retomada pendente: ${args.reason || "sem motivo informado"}\n\n${why}`,
    appendIfOpen: true,
  });
  return { note: `Retomada não enviada (${why}); tarefa criada para a equipe.` };
}

/**
 * Depois de transferir: com mensagem da pessoa sem resposta, turno normal;
 * sem ela, um evento na agenda (a chave segura o gatilho repetido).
 */
async function resumeAfterTransfer(
  args: StepResume & { stepId: string; lastInboundAt: Date | null },
): Promise<StepResult> {
  const { conversationId } = args;
  const { enqueueTurnForUnansweredInbound } = await import("@/services/ai/turn-manager");
  if (await enqueueTurnForUnansweredInbound(conversationId)) {
    return { note: "Agente vai responder agora a última mensagem do cliente." };
  }
  // Sem turno novo também quando já há um em andamento ou o contato está fora
  // da lista do agente: havendo mensagem sem resposta, não se cria evento.
  const visible = { conversationId, messageType: { not: "note" } };
  const lastOut = await prisma.message.findFirst({
    where: { ...visible, direction: "out", isPrivate: false },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const unanswered = await prisma.message.findFirst({
    where: { ...visible, direction: "in", authorType: "human", ...(lastOut ? { createdAt: { gt: lastOut.createdAt } } : {}) },
    select: { id: true },
  });
  if (unanswered) return { note: "Há mensagem do cliente sem resposta: fica com o turno normal." };
  if (!args.contactId) return resumeTeamTask(args, "conversa sem contato");

  const [{ createEventSend, stepEventKey }, { loadSignalNote }, { agendaTimezone }] = await Promise.all([
    import("@/services/ai-v2/agenda-event"),
    import("@/services/ai-v2/resume-context"),
    import("@/services/ai-v2/agenda"),
  ]);
  const note = await loadSignalNote({ contactId: args.contactId, dealId: args.dealId, prefixes: args.config.resume?.notePrefixes });
  const now = new Date();
  const event = await createEventSend({
    conversationId,
    contactId: args.contactId,
    agentId: args.agentId,
    agentUserId: args.agentUserId,
    dealId: args.dealId,
    key: stepEventKey({ conversationId, stepId: args.stepId, noteId: note?.id, now, timeZone: agendaTimezone(args.config) }),
    reason: args.reason,
    config: args.config,
    lastInboundAt: args.lastInboundAt,
    now,
  });
  if (!event.ok) return resumeTeamTask(args, "já havia outra retomada sendo enviada");
  return { note: event.deduped ? "Retomada já registrada para este gatilho." : "Retomada registrada na agenda." };
}

/**
 * Responsável da conversa atual — sem fallback para dono do negócio.
 * Se o runtime já tem snapshot, usa `assignedToId` dele (null = sem dono).
 * Sem snapshot (gatilho de deal/contato), busca a conversa aberta mais recente.
 */
async function resolveConversationAssigneeId(
  rt: RuntimeContext,
): Promise<string | null> {
  if (rt.conversation) return rt.conversation.assignedToId ?? null;
  if (!rt.contactId) return null;
  const conv = await prisma.conversation.findFirst({
    where: {
      contactId: rt.contactId,
      status: { not: "RESOLVED" },
      assignedToId: { not: null },
    },
    orderBy: { updatedAt: "desc" },
    select: { assignedToId: true },
  });
  return conv?.assignedToId ?? null;
}

/**
 * Responsável do lead para os tokens `{{assignee.*}}` / `{{responsavel.*}}`.
 * Prioridade: consultor da conversa (quem está atendendo) → dono do negócio.
 * Sem responsável, os tokens resolvem para string vazia como qualquer outro.
 *
 * O snapshot do runtime é do começo do job. Distribuição e atribuir
 * responsável gravam o dono no banco e não atualizam essa cópia; um delay
 * curto segue no mesmo processo. Por isso a conversa deste ticket e, no
 * fallback, o dono do negócio são relidos aqui.
 */
async function resolveLeadAssigneeVars(
  rt: RuntimeContext,
): Promise<Record<string, unknown>> {
  let userId: string | null = null;

  const conversationId = rt.conversation?.id;
  if (conversationId) {
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { assignedToId: true },
    });
    userId = conv?.assignedToId ?? null;
  }

  // Gatilhos de deal/contato não carregam snapshot de conversa — busca a
  // conversa aberta mais recente do contato antes de cair no dono do deal.
  if (!userId && rt.contactId) {
    const conv = await prisma.conversation.findFirst({
      where: {
        contactId: rt.contactId,
        status: { not: "RESOLVED" },
        assignedToId: { not: null },
      },
      orderBy: { updatedAt: "desc" },
      select: { assignedToId: true },
    });
    userId = conv?.assignedToId ?? null;
  }
  if (!userId && rt.dealId) {
    const deal = await prisma.deal.findUnique({
      where: { id: rt.dealId },
      select: { ownerId: true },
    });
    userId = deal?.ownerId ?? null;
  }
  if (!userId) userId = rt.deal?.ownerId ?? null;
  if (!userId) return {};

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true },
  });
  if (!user) return {};

  const name = user.name?.trim() ?? "";
  const firstName = name.split(/\s+/)[0] ?? "";
  return {
    assignee: { id: user.id, name, firstName, email: user.email ?? "" },
    // Alias pt-BR para quem digita o token na mão.
    responsavel: { nome: name, primeiroNome: firstName, email: user.email ?? "" },
  };
}

const ASSIGNEE_TOKEN_RE = /\{\{\s*(assignee|responsavel)\s*\./i;
/** `{{empresa.*}}` / `{{company.*}}`: empresa principal do negócio. */
const COMPANY_TOKEN_RE = /\{\{\s*(empresa|company)\s*\./i;
/** `{{produto.*}}` / `{{product.*}}`: último produto adicionado ao negócio. */
const PRODUCT_TOKEN_RE = /\{\{\s*(produto|product)\s*\./i;
/** Condição que lê o produto: campo `produto.<chave>` ou valor `{{produto.*}}`. */
const PRODUCT_CONDITION_RE = /"produto\.|\{\{\s*(produto|product)\s*\./i;
/** Chaves do produto que a condição compara como número (maior que, menor que…). */
const PRODUCT_NUMERIC_KEYS = new Set(["preco", "preco_promocional", "desconto", "quantidade", "parcelas"]);

/**
 * Produto do negócio para a condição: preço, desconto, quantidade e parcelas
 * viram número ("164,70" → 164.7) para "Maior que"/"Menor que" funcionarem.
 * O `produto` do "Enviar produto" (variável do fluxo) vence o do negócio.
 */
function conditionProductValues(
  dealValues: Record<string, string> | null,
  stepProduct: Record<string, unknown> | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...nestProductValues(dealValues ?? {}), ...(stepProduct ?? {}) };
  for (const key of PRODUCT_NUMERIC_KEYS) {
    const raw = out[key];
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const n = parseBrNumber(raw);
    if (n !== null) out[key] = n;
  }
  return out;
}

/** "1.250,50" / "164,70" / "R$ 99,9" / "30" → número; texto → null. */
function parseBrNumber(raw: string): number | null {
  let v = raw.replace(/R\$|\s/g, "");
  if (v.includes(",")) v = v.replace(/\./g, "").replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(v)) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * `interpolateContextVariables` + responsável do lead. Só consulta o banco
 * quando o texto realmente usa `{{assignee.*}}`/`{{responsavel.*}}`, então o
 * caminho comum de envio continua sem query extra.
 */
async function interpolateMessageVariables(
  template: string,
  rt: RuntimeContext,
  flowVars: Record<string, unknown> | undefined,
  /** Empresa de `{{empresa.*}}` no lugar da principal do negócio (Enviar para empresa). */
  companyOverride?: DealCompanyDto["company"] | null,
): Promise<string> {
  const wantsAssignee = ASSIGNEE_TOKEN_RE.test(template);
  const wantsCompany = COMPANY_TOKEN_RE.test(template);
  // {{deal.ownerName}} / {{contact.assignedToName}} (mesmo catálogo do Webhook).
  const wantsOwnerNames = webhookUsesOwnerNames({ template });
  const wantsProduct = PRODUCT_TOKEN_RE.test(template);
  if (!wantsAssignee && !wantsCompany && !wantsOwnerNames && !wantsProduct) {
    return interpolateContextVariables(template, rt, flowVars);
  }
  const ownerNameVars = wantsOwnerNames
    ? await withOwnerNames(buildWebhookRoot(rt)).catch(() => ({}))
    : {};
  const assigneeVars = wantsAssignee ? await resolveLeadAssigneeVars(rt) : {};
  // Empresa principal do negócio: {{empresa.nome}}, {{empresa.endereco}}…
  const companyVars = wantsCompany
    ? companyMessageVars(
        companyOverride !== undefined
          ? companyOverride
          : rt.dealId
            ? await primaryCompanyForDeal(rt.dealId).catch(() => null)
            : null,
      )
    : {};
  // Produto do negócio: {{produto.nome}}, {{produto.sku}}, {{produto.preco}}…
  const productValues =
    wantsProduct && rt.dealId
      ? await productVariablesForDeal(rt.dealId).catch(() => null)
      : null;
  // No "Enviar produto" o passo já traz `produto` do produto escolhido: ele
  // vence o do negócio, que só completa as chaves que faltam.
  const stepProduct = asRecord(flowVars?.produto) ?? {};
  const dealProduct = nestProductValues(productValues ?? {});
  const productVars = wantsProduct
    ? {
        produto: { ...dealProduct, ...stepProduct },
        product: { ...dealProduct, ...(asRecord(flowVars?.product) ?? stepProduct) },
      }
    : {};
  return interpolateContextVariables(template, rt, {
    ...(flowVars ?? {}),
    ...assigneeVars,
    ...companyVars,
    ...ownerNameVars,
    ...productVars,
  });
}

/**
 * A Cloud API rejeita parâmetro de template com quebra de linha, tab ou
 * corrida longa de espaços (132000/132012). Campo customizado preenchido
 * por formulário costuma trazer justamente isso, então achatamos antes de
 * enviar em vez de deixar a Meta recusar a mensagem inteira.
 */
function sanitizeTemplateParameterText(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim();
}

/**
 * Resolve tokens `{{...}}` nos parâmetros de texto que vão para a Meta no
 * `send_whatsapp_template`.
 *
 * Este era o único passo de envio que NÃO passava pelo interpolador: o
 * operador escrevia `{{dealCustomFields.titulovaga1}}` (grafia que o próprio
 * atalho de variáveis do editor sugere) e o aluno recebia a expressão
 * literal. Usa o mesmo `interpolateMessageVariables` dos passos de texto,
 * então caminho com ponto (`contact.name`, `dealCustomFields.<campo>`,
 * `conversation.id`), filtro `|first_name` e token ausente virando string
 * vazia se comportam igual em todo o motor.
 */
/**
 * Garante que todo parâmetro de botão URL dinâmico ficou com texto depois de
 * resolver os tokens do CRM. Campo do negócio vazio vira string vazia no
 * interpolador; mandar isso à Meta volta 132000 sem dizer qual campo faltou.
 */
export function assertTemplateButtonParamsFilled(
  templateName: string,
  configured: unknown[] | undefined,
  resolved: unknown[] | undefined,
): void {
  const before = templateVariablesOfComponent(
    templateVariablesFromSendComponents(configured),
    "button",
  );
  const after = templateVariablesOfComponent(
    templateVariablesFromSendComponents(resolved),
    "button",
  );
  for (const v of after) {
    const text = (v.value ?? "").trim();
    if (text && !/\{\{/.test(text)) continue;
    const raw = before.find(
      (b) => b.buttonIndex === v.buttonIndex && b.key === v.key,
    )?.value;
    const origin = raw?.trim() ? ` ao resolver ${raw.trim()}` : "";
    throw new MetaSendFailureError(
      `send_whatsapp_template "${templateName}": o final da URL do botão ${(v.buttonIndex ?? 0) + 1} ficou vazio${origin}. Preencha esse campo no negócio/contato ou ajuste o valor do botão no passo.`,
    );
  }
}

async function interpolateTemplateComponents(
  components: unknown[] | undefined,
  rt: RuntimeContext,
  flowVars: Record<string, unknown> | undefined,
): Promise<unknown[] | undefined> {
  if (!Array.isArray(components) || components.length === 0) return components;

  const out: unknown[] = [];
  for (const component of components) {
    const comp = asRecord(component);
    if (!comp || !Array.isArray(comp.parameters)) {
      out.push(component);
      continue;
    }
    const parameters: unknown[] = [];
    for (const parameter of comp.parameters) {
      const param = asRecord(parameter);
      if (!param || typeof param.text !== "string" || !param.text.includes("{{")) {
        parameters.push(parameter);
        continue;
      }
      const resolved = await interpolateMessageVariables(param.text, rt, flowVars);
      parameters.push({ ...param, text: sanitizeTemplateParameterText(resolved) });
    }
    out.push({ ...comp, parameters });
  }
  return out;
}

function readBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const v = obj[key];
  if (typeof v === "boolean") return v;
  return undefined;
}

function isDealStatus(v: string): v is DealStatus {
  return v === "OPEN" || v === "WON" || v === "LOST";
}
function isActivityType(v: string): v is ActivityType {
  return ACTIVITY_TYPES.includes(v as ActivityType);
}
function isLifecycleStage(v: string): v is LifecycleStage {
  return LIFECYCLE_STAGES.includes(v as LifecycleStage);
}

function inboundEventPayload(
  event: string,
  data: Record<string, unknown>,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const channelId =
    typeof data.channelId === "string" && data.channelId.trim()
      ? data.channelId.trim()
      : undefined;
  // Só o tamanho: o texto do cliente não vai para `automation_logs`.
  const contentLength =
    typeof data.content === "string" && data.content.trim()
      ? data.content.length
      : undefined;
  return {
    evento: event,
    event,
    ...(contentLength ? { mensagemTamanho: contentLength } : {}),
    ...(data.channel ? { canal: data.channel } : {}),
    ...(channelId ? { channelId } : {}),
    ...extra,
  };
}

/**
 * Passos com mais de uma saída no canvas. Só neles vale gravar a saída
 * tomada (`ROUTED`) — passo de saída única é 100% "Próximo passo" e só
 * engordaria `automation_logs`.
 */
const ROUTE_TRACKED_STEP_TYPES = new Set([
  "condition",
  "business_hours",
  "check_agent_status",
  "execute_distribution",
  "round_robin",
  "webhook",
  "send_whatsapp_message",
  "send_whatsapp_template",
  "send_whatsapp_media",
  "send_whatsapp_flow",
  "send_whatsapp_interactive",
  "send_whatsapp_list",
  "send_email",
  "send_company_group",
  "question",
]);

/**
 * Saída tomada por um passo que terminou sem pausar. Pausa (`skipRemaining`
 * sem goto) não conta: a retomada (`automation-context`) grava a saída real
 * quando o contato responde ou o tempo esgota.
 */
function routeKeyAfterStep(stepType: string, result: StepResult): string | null {
  if (!ROUTE_TRACKED_STEP_TYPES.has(stepType)) return null;
  if (result.skipRemaining && !result.gotoStepId) return null;
  return result.gotoStepId ? `to:${result.gotoStepId}` : "next";
}

async function logStep(args: {
  automationId: string;
  contactId?: string | null;
  dealId?: string | null;
  stepId?: string | null;
  stepType?: string | null;
  status: string;
  message: string;
  payload?: Record<string, unknown> | null;
  metaWebhookEventId?: string | null;
}) {
  const base = {
    automationId: args.automationId,
    contactId: args.contactId ?? null,
    dealId: args.dealId ?? null,
    status: args.status,
    message: args.message,
  };

  const payloadJson = args.payload ? (args.payload as Prisma.InputJsonValue) : undefined;
  const metaWebhookEventId = args.metaWebhookEventId ?? null;

  try {
    await prisma.automationLog.create({
      data: withOrgFromCtx({
        ...base,
        stepId: (args.stepId as string) ?? null,
        stepType: (args.stepType as string) ?? null,
        ...(payloadJson !== undefined ? { payload: payloadJson } : {}),
        ...(metaWebhookEventId ? { metaWebhookEventId } : {}),
      }),
    });
  } catch (firstErr) {
    try {
      await prisma.automationLog.create({
        data: withOrgFromCtx({
          ...base,
          ...(payloadJson !== undefined ? { payload: payloadJson } : {}),
          ...(metaWebhookEventId ? { metaWebhookEventId } : {}),
        }),
      });
    } catch (secondErr) {
      try {
        // Apos a migration multi-tenancy, "organizationId" e NOT NULL em
        // automation_logs. O fallback de fallback precisa injetar o orgId
        // do ctx; se nao houver ctx, melhor desistir e logar do que estourar
        // erro 500 numa rota que ja estava degradada.
        const orgId = getOrgIdOrNull();
        if (!orgId) {
          throw new Error(
            "logStep raw fallback sem organizationId no contexto",
          );
        }
        await prisma.$executeRawUnsafe(
          `INSERT INTO "automation_logs" ("id", "organizationId", "automationId", "contactId", "dealId", "status", "message", "executedAt")
           VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, NOW())`,
          orgId,
          args.automationId,
          args.contactId ?? null,
          args.dealId ?? null,
          args.status,
          args.message,
        );
      } catch (rawErr) {
        log.error(
          `Falha ao gravar log no banco — primeira=${firstErr instanceof Error ? firstErr.message : firstErr} segunda=${secondErr instanceof Error ? secondErr.message : secondErr} raw=${rawErr instanceof Error ? rawErr.message : rawErr}`,
        );
      }
    }
  }
}

/**
 * Snapshot da conversa usada em conditions. Capturamos o snapshot aqui
 * pra o avaliador do `condition` poder comparar contra `conversation.status`,
 * `conversation.channel`, `conversation.isClosed` etc. — sem precisar
 * reconsultar o banco a cada regra.
 *
 * Atenção: `status` segue o enum `ConversationStatus` do Prisma (`OPEN`,
 * `RESOLVED`, `PENDING`, `SNOOZED`). O alias `isClosed` é `true` quando
 * `status === "RESOLVED"` — é o que o operador entende por "conversa
 * fechada" no produto.
 */
type ConversationSnapshot = {
  id: string;
  status: string;
  channel: string;
  channelId: string | null;
  isClosed: boolean;
  hasAgentReply: boolean;
  hasError: boolean;
  unreadCount: number;
  assignedToId: string | null;
  departmentId: string | null;
};

/**
 * Deal + campos derivados (nome do estágio e do pipeline) — usamos nome
 * em vez de ID nas conditions por dois motivos: (1) evita que o operador
 * precise copiar/colar cuids no form, (2) sobrevive a recriação de
 * estágio/pipeline quando o nome é preservado. O ID continua disponível
 * (`deal.stageId`, `deal.pipelineId`) para quem preferir.
 */
type DealWithNames = Deal & {
  contactId: string | null;
  stageName: string;
  pipelineId: string;
  pipelineName: string;
};

type RuntimeContext = {
  automationId: string;
  /** Nome da automação em execução — usado como `senderName` nas
      mensagens postadas pelos steps, pra que a UI exiba a badge
      "AUTOMAÇÃO — <nome>" e o operador identifique qual regra
      disparou. `null`/undefined mantém fallback "Automação" no front. */
  automationName?: string | null;
  /** Nome do agente que disparou a automação MANUALMENTE (via /run). Quando
      presente, as mensagens enviadas pelos steps são tagueadas com
      `triggeredByName` — o inbox exibe o selo "Manual" + avatar do agente
      (colab) na própria mensagem enviada, sem card de status separado. */
  triggeredByName?: string | null;
  contactId?: string;
  dealId?: string;
  event: string;
  data: Record<string, unknown>;
  contact: Contact | null;
  deal: DealWithNames | null;
  conversation: ConversationSnapshot | null;
  // 27/mai/26 — Tags carregadas junto com contact/deal pra avaliação
  // de `has_tag`/`not_has_tag` nas conditions. Mantemos id e nome em
  // arrays paralelos pra suportar match por qualquer um dos dois (o
  // operador escolhe um nome no picker da UI; salvar por id continua
  // disponível pra retrocompat e robustez a renomes).
  contactTagIds: string[];
  contactTagNames: string[];
  dealTagIds: string[];
  dealTagNames: string[];
  // 03/jun/26 — Snapshot de custom fields do contato/negócio. Usado
  // pelo construtor visual do step `webhook` pra emitir tokens como
  // `{{contactCustomFields.<nome>}}`. Chave é o `name` (slug) do
  // CustomField; valor é o `String` armazenado em
  // `*_custom_field_values.value` (todos os tipos serializam pra
  // string no banco).
  contactCustomFields: Record<string, string>;
  dealCustomFields: Record<string, string>;
  /**
   * Profundidade de encadeamento herdada do job (anti-loop). Passos que
   * disparam gatilhos como efeito (mover etapa) propagam `depth+1` via
   * `notifyDealStageChanged`. Ver `AutomationJobContext.depth`.
   */
  depth: number;
  /**
   * Canal (WhatsApp/e-mail) usado pelo ÚLTIMO passo de mensagem no
   * caminho de execução atual. Setado por `resolveOutboundChannelId`
   * após cada envio — passos de mensagem seguintes SEM `channelId`
   * próprio herdam este valor. `null`/undefined = nenhum envio ainda
   * (ou canal não identificado).
   */
  activeChannelId?: string | null;
  /** Versão em que a execução começou (`automations.pinRunsToVersion`). Nula = passos no ar. */
  automationVersion?: number | null;
  /** Conversa do último envio desta execução (ver `resolveStepSendConv`). */
  sentConversationId?: string | null;
  /**
   * Número (Channel CONNECTED) da última mensagem do cliente, em qualquer
   * ticket de WhatsApp do contato — onde a janela de 24h está aberta.
   * Carregado sob demanda por `resolveSessionOutboundChannelId`
   * (`undefined` = ainda não carregado; `null` = não há).
   */
  customerChannelId?: string | null;
  /**
   * Tipo do passo apontado por `nextStepId` do step atual. Usado para
   * não pausar o envio quando o próximo já é `wait_for_reply`.
   */
  nextStepType?: string | null;
};

function matchedStageDealIds(data: Record<string, unknown>): string[] {
  return Array.isArray(data.stageMatchedDealIds)
    ? data.stageMatchedDealIds.filter(
        (id): id is string => typeof id === "string" && id.trim() !== "",
      )
    : [];
}

/** Etapa do conjunto de duplicata de propósito, se este fluxo é de `stage_changed`. */
function intentionalClusterStageId(rt: RuntimeContext): string | null {
  const marked = readString(rt.data, "intentionalStageClusterStageId");
  if (marked) return marked;
  if (rt.event !== "stage_changed") return null;
  return readString(rt.data, "toStageId") ?? readString(rt.data, "stageId") ?? null;
}

/** Negócios que um passo de automação pode alterar.
 *  Fora de `stage_changed`, um só: o `dealId` do gatilho.
 *  No gatilho de etapa, duplicatas de propósito na etapa seguem juntas.
 *  Card comum no gatilho de etapa continua o conjunto casado. */
async function resolveAutomationDealIds(rt: RuntimeContext): Promise<string[]> {
  const clusterStageId = intentionalClusterStageId(rt);
  if (clusterStageId && rt.contactId) {
    const cluster = await loadIntentionalStageClusterIds(rt.contactId, clusterStageId);
    const marked = Boolean(readString(rt.data, "intentionalStageClusterStageId"));
    const inCluster = Boolean(rt.dealId && cluster.includes(rt.dealId));
    if (cluster.length > 0 && (marked || inCluster)) return cluster;
  }

  const matched = matchedStageDealIds(rt.data);
  if (rt.event !== "stage_changed") {
    if (rt.dealId) return [rt.dealId];
    if (matched.length > 0) return [matched[0]!];
  } else if (matched.length > 0) {
    return matched;
  } else if (rt.dealId) {
    return [rt.dealId];
  }

  if (!rt.contactId) return [];
  const open = await prisma.deal.findMany({
    where: { contactId: rt.contactId, status: "OPEN" },
    select: { id: true },
    take: 2,
  });
  return open.length === 1 ? [open[0]!.id] : [];
}

/**
 * Negócio fechado mais recente do contato, só quando não há nenhum aberto.
 * `update_field` grava nele. `move_stage` também move esse card: se o
 * destino não for Ganho nem Perdido, o status volta para aberto.
 */
async function latestClosedDealId(contactId: string): Promise<string | null> {
  const openCount = await prisma.deal.count({
    where: { contactId, status: "OPEN" },
  });
  if (openCount > 0) return null;
  const closed = await prisma.deal.findFirst({
    where: { contactId, status: { in: ["LOST", "WON"] } },
    orderBy: { updatedAt: "desc" },
    select: { id: true },
  });
  return closed?.id ?? null;
}

/**
 * Carrega tags do contato e do deal em arrays paralelos (ids + nomes).
 *
 * Usado por `resolveRuntimeContext` (primeira execução) e por
 * `continueFromStep` (continuação após `wait_for_reply`/`question`),
 * além de ser invocado dentro do loop após cada `add_tag`/`remove_tag`
 * pra que a próxima `condition` enxergue o estado atualizado das tags.
 */
/**
 * Snapshot dos custom fields do contato e do negócio (chave = `name` do
 * CustomField, valor = string armazenada). Usado tanto na execução
 * inicial quanto em `continueFromStep` pra que o webhook tenha a versão
 * mais atual quando o operador montou um body que referencia
 * `{{contactCustomFields.celular_55}}`, `{{dealCustomFields.observacao}}`
 * etc. via construtor visual.
 *
 * Recarregamos depois de `update_field` (no loop principal) pra evitar
 * que um webhook subsequente envie a versão antiga, e depois de um
 * `delay` inline: o n8n grava os campos durante a espera, e sem reload
 * a condição/mensagem seguintes reutilizam o snapshot da passagem
 * anterior (ex.: "ver outros cursos" manda preço e modalidade velhos).
 */
async function loadAutomationCustomFieldsSnapshot(
  contactId: string | undefined,
  dealId: string | undefined,
): Promise<{
  contactCustomFields: Record<string, string>;
  dealCustomFields: Record<string, string>;
}> {
  const contactCustomFields: Record<string, string> = {};
  const dealCustomFields: Record<string, string> = {};

  if (contactId) {
    const rows = await prisma.contactCustomFieldValue.findMany({
      where: { contactId },
      select: { value: true, customField: { select: { name: true } } },
    });
    for (const r of rows) {
      const name = r.customField?.name;
      if (name) contactCustomFields[name] = r.value ?? "";
    }
  }

  if (dealId) {
    const rows = await prisma.dealCustomFieldValue.findMany({
      where: { dealId },
      select: { value: true, customField: { select: { name: true } } },
    });
    for (const r of rows) {
      const name = r.customField?.name;
      if (name) dealCustomFields[name] = r.value ?? "";
    }
  }

  return { contactCustomFields, dealCustomFields };
}

/**
 * Relê do banco o responsável do negócio (`deal.ownerId`), do contato
 * (`contact.assignedToId`) e da conversa do snapshot do `rt`.
 *
 * O `rt` é montado no disparo do fluxo; passos como "Executar
 * distribuição" e "Atribuir responsável" gravam o dono no banco mas não
 * mexem no snapshot. Sem este refresh, um Webhook depois da distribuição
 * mandava `{{deal.ownerId}}`/`{{deal.ownerName}}` vazios (o negócio ainda
 * não tinha dono quando o fluxo começou), e conditions sobre o dono
 * liam o valor antigo.
 */
async function refreshAutomationOwnerSnapshot(rt: RuntimeContext): Promise<void> {
  const conversationId = rt.conversation?.id ?? null;
  const [deal, contact, conversation] = await Promise.all([
    rt.dealId && rt.deal
      ? prisma.deal.findUnique({ where: { id: rt.dealId }, select: { ownerId: true } })
      : null,
    rt.contactId && rt.contact
      ? prisma.contact.findUnique({ where: { id: rt.contactId }, select: { assignedToId: true } })
      : null,
    conversationId
      ? prisma.conversation.findUnique({ where: { id: conversationId }, select: { assignedToId: true } })
      : null,
  ]);
  if (deal && rt.deal) rt.deal = { ...rt.deal, ownerId: deal.ownerId };
  if (contact && rt.contact) rt.contact = { ...rt.contact, assignedToId: contact.assignedToId };
  if (conversation && rt.conversation) {
    rt.conversation = { ...rt.conversation, assignedToId: conversation.assignedToId };
  }
}

async function loadAutomationTagSnapshot(
  contactId: string | undefined,
  dealId: string | undefined,
): Promise<{
  contactTagIds: string[];
  contactTagNames: string[];
  dealTagIds: string[];
  dealTagNames: string[];
}> {
  let contactTagIds: string[] = [];
  let contactTagNames: string[] = [];
  let dealTagIds: string[] = [];
  let dealTagNames: string[] = [];

  if (contactId) {
    const rows = await prisma.tagOnContact.findMany({
      where: { contactId },
      select: { tagId: true, tag: { select: { name: true } } },
    });
    contactTagIds = rows.map((r) => r.tagId);
    contactTagNames = rows
      .map((r) => r.tag?.name)
      .filter((n): n is string => typeof n === "string");
  }

  if (dealId) {
    const rows = await prisma.tagOnDeal.findMany({
      where: { dealId },
      select: { tagId: true, tag: { select: { name: true } } },
    });
    dealTagIds = rows.map((r) => r.tagId);
    dealTagNames = rows
      .map((r) => r.tag?.name)
      .filter((n): n is string => typeof n === "string");
  }

  return { contactTagIds, contactTagNames, dealTagIds, dealTagNames };
}

async function loadConversationSnapshot(
  contactId: string,
  payloadData: Record<string, unknown>,
): Promise<ConversationSnapshot | null> {
  // Quando o evento carrega um conversationId explícito (webhook da Meta,
  // SSE, etc.) preferimos essa conversa específica. Senão, pegamos a mais
  // recente do contato — é a que o operador vê como "atual" na inbox.
  const explicitId =
    typeof payloadData.conversationId === "string" ? payloadData.conversationId : null;

  const conv = explicitId
    ? await prisma.conversation.findUnique({
        where: { id: explicitId },
        select: {
          id: true,
          status: true,
          channel: true,
          channelId: true,
          hasAgentReply: true,
          hasError: true,
          unreadCount: true,
          assignedToId: true,
          departmentId: true,
          contactId: true,
        },
      })
    : await prisma.conversation.findFirst({
        where: { contactId },
        orderBy: [{ updatedAt: "desc" }],
        select: {
          id: true,
          status: true,
          channel: true,
          channelId: true,
          hasAgentReply: true,
          hasError: true,
          unreadCount: true,
          assignedToId: true,
          departmentId: true,
        },
      });

  if (!conv) return null;

  const statusStr = String(conv.status);
  return {
    id: conv.id,
    status: statusStr,
    channel: conv.channel,
    channelId: conv.channelId ?? null,
    isClosed: statusStr === "RESOLVED",
    hasAgentReply: conv.hasAgentReply,
    hasError: conv.hasError,
    unreadCount: conv.unreadCount,
    assignedToId: conv.assignedToId,
    departmentId: conv.departmentId,
  };
}

// Cache do check da coluna `messages.triggeredByName`. Em ambientes onde a
// migração ainda não rodou, tentar gravar a coluna faria o insert dos steps
// de envio quebrar (P2022). Só tagueamos o disparo manual quando a coluna
// existe — degradação graciosa (mensagem ainda é enviada, apenas sem o selo
// "Manual"/avatar do agente até a migração aplicar).
let _msgTriggeredByNameColumn: boolean | null = null;
async function messageSupportsTriggeredBy(): Promise<boolean> {
  if (_msgTriggeredByNameColumn !== null) return _msgTriggeredByNameColumn;
  try {
    const rows = await prisma.$queryRaw<Array<{ exists: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'messages' AND column_name = 'triggeredByName'
      ) AS "exists"`;
    _msgTriggeredByNameColumn = Boolean(rows?.[0]?.exists);
  } catch {
    _msgTriggeredByNameColumn = false;
  }
  return _msgTriggeredByNameColumn;
}

async function resolveRuntimeContext(
  automationId: string,
  payload: AutomationJobPayload,
  automationName?: string | null,
): Promise<RuntimeContext | null> {
  const ctx = payload.context;
  const data = asRecord(ctx.data) ?? {};
  let contactId = ctx.contactId;
  let dealId = ctx.dealId;

  // Sem dealId explícito mas com contato (ex.: execução manual disparada
  // pela conversa, ou gatilhos de contato): resolve o negócio ABERTO mais
  // recente do contato pra que `{{deal.*}}` e os passos de negócio tenham
  // contexto. Mesmo padrão já usado por `consume_stock`/distribuição.
  const presetMatched = Array.isArray(data.stageMatchedDealIds)
    ? data.stageMatchedDealIds.filter(
        (id): id is string => typeof id === "string" && id.trim() !== "",
      )
    : [];
  if (!dealId && presetMatched.length === 1) dealId = presetMatched[0];
  if (!dealId && presetMatched.length === 0 && contactId) {
    const openDeals = await prisma.deal.findMany({
      where: { contactId, status: "OPEN" },
      select: { id: true },
      take: 2,
    });
    if (openDeals.length === 1) {
      dealId = openDeals[0]!.id;
    } else if (openDeals.length === 0 && ctx.event === "manual") {
      // 03/ago/26 — Execução manual é ação explícita do operador sobre a
      // conversa que ele está vendo (negócio visível no painel). Sem
      // fallback, `update_field` em deal abortava com "dealId ausente"
      // quando o único negócio do contato estava LOST/WON. Escopo só
      // `manual`: em gatilhos automáticos, cair no fechado faria
      // `move_stage` reabrir LOST — o que não queremos.
      const anyDeal = await prisma.deal.findFirst({
        where: { contactId },
        orderBy: { updatedAt: "desc" },
        select: { id: true },
      });
      if (anyDeal) dealId = anyDeal.id;
    }
  }

  let deal: DealWithNames | null = null;
  let dealTagIds: string[] = [];
  let dealTagNames: string[] = [];
  if (dealId) {
    const rawDeal = await prisma.deal.findUnique({
      where: { id: dealId },
      include: {
        stage: { select: { name: true, pipelineId: true, pipeline: { select: { name: true } } } },
        // 27/mai/26 — Carrega tags do deal junto pra avaliação de
        // `has_tag` em conditions. Selecionamos só id+name pra não
        // inflar payload com color etc.
        tags: { select: { tagId: true, tag: { select: { name: true } } } },
      },
    });
    if (!rawDeal) {
      await logStep({ automationId, contactId, dealId, status: "FAILED", message: "Negócio não encontrado." });
      return null;
    }
    if (!contactId && rawDeal.contactId) contactId = rawDeal.contactId;
    const { stage, tags, ...dealOnly } = rawDeal;
    deal = {
      ...(dealOnly as Deal & { contactId: string | null }),
      stageName: stage?.name ?? "",
      pipelineId: stage?.pipelineId ?? "",
      pipelineName: stage?.pipeline?.name ?? "",
    };
    dealTagIds = tags.map((t) => t.tagId);
    dealTagNames = tags
      .map((t) => t.tag?.name)
      .filter((n): n is string => typeof n === "string");
  }

  let contact: Contact | null = null;
  let contactTagIds: string[] = [];
  let contactTagNames: string[] = [];
  if (contactId) {
    // Em vez de uma findUnique + uma segunda query pras tags, fazemos
    // uma única query com include — `Contact` no `rt` continua sendo
    // o tipo base do Prisma (tags são desestruturadas em campos
    // separados no RuntimeContext pra não vazar pro evalRoot quem não
    // quer).
    const rawContact = await prisma.contact.findUnique({
      where: { id: contactId },
      include: {
        tags: { select: { tagId: true, tag: { select: { name: true } } } },
      },
    });
    if (rawContact) {
      const { tags, ...contactOnly } = rawContact;
      contact = contactOnly as Contact;
      contactTagIds = tags.map((t) => t.tagId);
      contactTagNames = tags
        .map((t) => t.tag?.name)
        .filter((n): n is string => typeof n === "string");
    }
  }

  const conversation = contactId ? await loadConversationSnapshot(contactId, data) : null;

  const customFieldsSnapshot = await loadAutomationCustomFieldsSnapshot(
    contactId,
    dealId,
  );

  const rawTriggeredByName =
    typeof data.triggeredByName === "string" && data.triggeredByName.trim()
      ? data.triggeredByName.trim()
      : null;
  // Só propaga (e, portanto, grava nas mensagens) se a coluna existir.
  const triggeredByName =
    rawTriggeredByName && (await messageSupportsTriggeredBy())
      ? rawTriggeredByName
      : null;

  return {
    automationId,
    automationName: automationName ?? null,
    triggeredByName,
    contactId,
    dealId,
    event: ctx.event,
    data,
    contact,
    deal,
    conversation,
    contactTagIds,
    contactTagNames,
    dealTagIds,
    dealTagNames,
    contactCustomFields: customFieldsSnapshot.contactCustomFields,
    dealCustomFields: customFieldsSnapshot.dealCustomFields,
    depth: typeof ctx.depth === "number" ? ctx.depth : 0,
    // Campanha: wizard em `data.channelId`. Inbound: canal da mensagem.
    // Sem payload, herda o canal do ticket — nunca o 1º CONNECTED da org.
    activeChannelId:
      typeof data.channelId === "string" && data.channelId.trim()
        ? data.channelId.trim()
        : conversation?.channelId ?? null,
  };
}

function getByPath(root: Record<string, unknown>, path: string): unknown {
  const parts = path.split(".").filter(Boolean);
  let cur: unknown = root;
  for (const p of parts) {
    const rec = asRecord(cur);
    if (!rec) return undefined;
    cur = rec[p];
  }
  return cur;
}

function coerceForCompare(
  left: unknown,
  right: unknown
): { l: unknown; r: unknown } {
  // `right` quase sempre vem do form como string. Se o `left` for
  // number e o `right` parecer número, converte pros dois serem number
  // — evita falsos negativos tipo "5" === 5.
  if (typeof left === "number" && typeof right === "string" && right.trim() !== "") {
    const n = Number(right);
    if (!Number.isNaN(n)) return { l: left, r: n };
    // Valor digitado com vírgula ("150,50", "1.250,00").
    const br = parseBrNumber(right);
    if (br !== null) return { l: left, r: br };
  }
  if (typeof right === "number" && typeof left === "string" && left.trim() !== "") {
    const n = Number(left);
    if (!Number.isNaN(n)) return { l: n, r: right };
  }
  // Boolean vs string "true"/"false" — a UI salva o valor do `SelectNative`
  // como string, mas o runtime produz boolean real (ex. `conversation.isClosed`,
  // `conversation.hasError`). Normaliza para boolean dos dois lados.
  if (typeof left === "boolean" && typeof right === "string") {
    const s = right.trim().toLowerCase();
    if (s === "true" || s === "false") return { l: left, r: s === "true" };
  }
  if (typeof right === "boolean" && typeof left === "string") {
    const s = left.trim().toLowerCase();
    if (s === "true" || s === "false") return { l: s === "true", r: right };
  }
  // Strings → comparação case-insensitive pra `eq`/`ne`/`includes` é
  // tratada no switch; aqui só normalizo whitespace nas duas pontas.
  if (typeof left === "string" && typeof right === "string") {
    return { l: left.trim(), r: right.trim() };
  }
  return { l: left, r: right };
}

/**
 * Avalia se `now` (default: agora) cai dentro de alguma faixa da schedule.
 * Aceita schedule como array direto OU envelopado em { schedule, timezone }.
 * Usado pelo step `business_hours` e pela regra `in_business_hours` do
 * bloco Condição.
 */
function evaluateBusinessHoursValue(raw: unknown, now: Date = new Date()): boolean {
  let schedule: Array<{ days?: number[]; from?: string; to?: string }> = [];
  let tz = "America/Sao_Paulo";

  // Aceita: array direto, objeto { schedule, timezone }, ou JSON string.
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  }
  if (Array.isArray(parsed)) {
    schedule = parsed as typeof schedule;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.schedule)) schedule = obj.schedule as typeof schedule;
    if (typeof obj.timezone === "string" && obj.timezone.trim()) tz = obj.timezone.trim();
  }
  if (schedule.length === 0) return false;

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
  });
  const parts = formatter.formatToParts(now);
  const hh = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const mm = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  const dayName = parts.find((p) => p.type === "weekday")?.value ?? "";
  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dayOfWeek = dayMap[dayName] ?? now.getDay();
  const nowMinutes = hh * 60 + mm;

  for (const slot of schedule) {
    if (!slot.days?.includes(dayOfWeek)) continue;
    const [fh, fm] = (slot.from ?? "00:00").split(":").map(Number);
    const [th, tm] = (slot.to ?? "23:59").split(":").map(Number);
    const fromMin = fh * 60 + fm;
    const toMin = th * 60 + tm;
    if (nowMinutes >= fromMin && nowMinutes <= toMin) return true;
  }
  return false;
}

function evalCondition(leftRaw: unknown, op: string, rightRaw: unknown): boolean {
  const { l: left, r: right } = coerceForCompare(leftRaw, rightRaw);
  const lStr = typeof left === "string" ? left.toLowerCase() : left;
  const rStr = typeof right === "string" ? right.toLowerCase() : right;

  switch (op) {
    case "eq":
      if (typeof lStr === "string" && typeof rStr === "string") return lStr === rStr;
      return left === right;
    case "ne":
      if (typeof lStr === "string" && typeof rStr === "string") return lStr !== rStr;
      return left !== right;
    case "gt":
      return typeof left === "number" && typeof right === "number" && left > right;
    case "gte":
      return typeof left === "number" && typeof right === "number" && left >= right;
    case "lt":
      return typeof left === "number" && typeof right === "number" && left < right;
    case "lte":
      return typeof left === "number" && typeof right === "number" && left <= right;
    case "includes":
      if (typeof left === "string" && typeof right === "string")
        return left.toLowerCase().includes(right.toLowerCase());
      if (Array.isArray(left)) return left.includes(right);
      return false;
    case "starts_with":
      return typeof left === "string" && typeof right === "string"
        && left.toLowerCase().startsWith(right.toLowerCase());
    case "ends_with":
      return typeof left === "string" && typeof right === "string"
        && left.toLowerCase().endsWith(right.toLowerCase());
    case "empty":
      if (left == null) return true;
      if (typeof left === "string") return left.trim() === "";
      if (Array.isArray(left)) return left.length === 0;
      return false;
    case "not_empty":
      if (left == null) return false;
      if (typeof left === "string") return left.trim() !== "";
      if (Array.isArray(left)) return left.length > 0;
      return true;
    case "exists":
      return left !== undefined && left !== null;
    case "not_exists":
      return left === undefined || left === null;
    case "has_tag":
    case "not_has_tag": {
      // `left` é sempre um array (`contact.tags`, `contact.tagIds`,
      // `deal.tags`, `deal.tagIds`) — o evalRoot garante isso. `right`
      // pode ser nome OU id (a UI escolhe via picker, mas a checagem
      // case-insensitive contra ambos é resiliente). Se o lado esquerdo
      // não for array, devolvemos `false` (configuração inválida).
      if (!Array.isArray(left)) return op === "not_has_tag";
      const needle = typeof right === "string" ? right.trim().toLowerCase() : String(right ?? "").trim().toLowerCase();
      if (!needle) return op === "not_has_tag"; // value vazio = "sem tag escolhida" → trata como "nenhuma match"
      const haystack = left.map((v) => String(v ?? "").trim().toLowerCase());
      const hit = haystack.includes(needle);
      return op === "has_tag" ? hit : !hit;
    }
    default:
      return false;
  }
}

type StepResult = {
  skipRemaining?: boolean;
  gotoStepId?: string;
  setVariable?: { name: string; value: unknown };
  /** Várias variáveis de uma vez (aguardar documento com arquivo já recebido). */
  setVariables?: Record<string, unknown>;
  /** Quando presente, substitui o "OK" na mensagem de SUCCESS do log. */
  note?: string;
  /** Passo retido pelo kill switch de envio proativo (E0.1): nada saiu. */
  proactiveHeld?: boolean;
  /** Retido além da validade (ou sem contato para reter): descartado. */
  proactiveExpired?: boolean;
  /**
   * Passo que entregaria a conversa barrado pela proteção `ai.ownershipProtection`
   * (agente de IA conduz): o fluxo desta execução PARA aqui, sem ramo "sem atendente"
   * e sem os passos seguintes.
   */
  ownershipProtected?: boolean;
};

/** Nova leitura de um passo retido pelo kill switch de envio proativo. */
export const AUTOMATION_PROACTIVE_HOLD_MS = 5 * 60_000;

/**
 * Kill switch de envio proativo (E0.1) num passo de automação. Passo que não
 * é proativo (reativo, ou que não fala com ninguém) roda como sempre. O
 * proativo lê a chave antes; retido, o contexto para NESTE passo com timer
 * curto e o sweeper executa o mesmo passo de novo (nada é descartado). Dentro
 * do passo o escopo faz o provedor reler a chave (acionamento no meio).
 */
/** Exportado para os testes. */
export async function runStepWithProactiveGuard(args: {
  event: string | null | undefined;
  step: { id: string; type: string };
  rt: RuntimeContext;
  flowVariables: Record<string, unknown>;
  run: () => Promise<StepResult>;
}): Promise<StepResult> {
  const origin = automationStepProactiveOrigin({
    event: args.event,
    stepType: args.step.type,
    inProactiveScope: currentProactiveSendScope() !== undefined,
  });
  if (!origin) return args.run();
  // Org explícita no escopo: contexto da execução ou, sem ele, a do
  // contato/negócio/automação (todas NOT NULL). Nunca depende só do ALS.
  const organizationId = await resolveAutomationGuardOrgId(args.rt);
  const gate = await checkProactiveSend({ organizationId, origin });
  if (!gate.allowed) return holdAutomationStep(args, gate, origin, organizationId);
  try {
    // Execução disparada por campanha: duplicata conta como "campaign" na trava.
    const run = () => withProactiveSendScope(origin, args.run, organizationId);
    return await (args.event === "campaign_trigger" || args.rt.event === "campaign_trigger"
      ? withOutboundGuardScope({ campaignTrigger: true }, run)
      : run());
  } catch (err) {
    if (!isProactiveSendHeldError(err)) throw err;
    // O provedor recusou: retém. Se a chave já foi retirada nesse meio, a
    // próxima tentativa (5 min) sai; a validade conta da 1ª retenção.
    const again = await checkProactiveSend({ organizationId, origin });
    const decision = again.allowed
      ? { allowed: false as const, reason: "stopped" as const, stoppedAt: null, maxHoldMs: PROACTIVE_HOLD_DEFAULT_MS }
      : again;
    return holdAutomationStep(args, decision, origin, organizationId);
  }
}

async function resolveAutomationGuardOrgId(rt: RuntimeContext): Promise<string | null> {
  const fromCtx = getOrgIdOrNull();
  if (fromCtx) return fromCtx;
  try {
    return await resolveRuntimeOrgId(rt);
  } catch {
    return null;
  }
}

async function holdAutomationStep(
  args: { step: { id: string; type: string }; rt: RuntimeContext; flowVariables: Record<string, unknown> },
  decision: Extract<ProactiveSendDecision, { allowed: false }>,
  origin: ProactiveOrigin,
  organizationId: string | null,
): Promise<StepResult> {
  const { rt, step, flowVariables } = args;
  // Sem contato não há contexto para reter: o passo não sai, fica no log e conta como descarte.
  if (!rt.contactId) {
    noteProactiveHoldExpired(origin, decision.reason, organizationId);
    return {
      skipRemaining: true,
      proactiveHeld: true,
      proactiveExpired: true,
      note: "não enviado: envios proativos parados (kill switch); sem contato para reter",
    };
  }
  const existing = await getActiveContext(rt.automationId, rt.contactId);
  const vars = (existing?.variables as Record<string, unknown> | null) ?? {};
  // Início da retenção do MESMO passo (sobrevive às novas tentativas).
  const prior = existing?.currentStepId === step.id ? parseHoldSince(vars[PROACTIVE_HOLD_SINCE_VAR]) : null;
  const since = prior ?? new Date();
  if (proactiveHoldExpired(decision, since)) {
    noteProactiveHoldExpired(origin, decision.reason, organizationId);
    if (existing) {
      const cleaned = { ...vars };
      delete cleaned[PROACTIVE_HOLD_VAR];
      delete cleaned[PROACTIVE_HOLD_SINCE_VAR];
      await advanceContext(existing.id, null, cleaned);
    }
    return {
      skipRemaining: true,
      proactiveHeld: true,
      proactiveExpired: true,
      note: "não enviado: retido pelo kill switch além da validade (expired_on_hold); fluxo encerrado",
    };
  }
  // Backoff opcional por org (`proactive.hold.backoffMaxMinutes`): a nova
  // leitura dobra de 5 min até o teto. Sem a chave, 5 min fixos (como antes).
  const holdDelayMs = holdRequeueDelayMs({
    sinceMs: prior ? prior.getTime() : null,
    nowMs: Date.now(),
    capMs: await readHoldBackoffMaxMs(organizationId),
    deadlineMs: since.getTime() + decision.maxHoldMs,
  });
  await persistPausedContext(rt, step.id, holdDelayMs, {
    ...flowVariables,
    [PROACTIVE_HOLD_VAR]: step.id,
    [PROACTIVE_HOLD_SINCE_VAR]: since.toISOString(),
  });
  return {
    skipRemaining: true,
    proactiveHeld: true,
    note: "retido: envios proativos parados (kill switch); nova tentativa automática",
  };
}

/**
 * Passo barrado pelo teto por conversa da trava de envio (muitas mensagens
 * automáticas em 1 min): em vez de encerrar o fluxo, deixa o contexto parado
 * NESTE passo e o executa de novo quando a janela esvazia (sweeper), de onde
 * parou. Devolve a nota do log, ou null quando não retém (outro motivo da
 * trava, sem contato ou tentativas esgotadas) e o fluxo encerra como antes.
 */
async function holdStepForGuardCap(
  rt: RuntimeContext,
  step: { id: string },
  err: OutboundGuardBlocked,
  flowVariables: Record<string, unknown>,
): Promise<string | null> {
  if (err.reason !== "conversation_cap" || !rt.contactId) return null;
  try {
    const existing = await getActiveContext(rt.automationId, rt.contactId);
    const vars = (existing?.variables as Record<string, unknown> | null) ?? {};
    const prior = existing?.currentStepId === step.id ? Number(vars[GUARD_CAP_TRIES_VAR]) : 0;
    const tries = (Number.isFinite(prior) && prior > 0 ? prior : 0) + 1;
    if (tries > GUARD_CAP_MAX_TRIES) return null;
    const waitMs = Math.max(
      5_000,
      typeof err.retryAfterMs === "number" && err.retryAfterMs > 0 ? err.retryAfterMs : 60_000,
    );
    await persistPausedContext(rt, step.id, waitMs, {
      ...flowVariables,
      [GUARD_CAP_HOLD_VAR]: step.id,
      [GUARD_CAP_TRIES_VAR]: tries,
    });
    return `nova tentativa automática em ${Math.round(waitMs / 1000)} s (${tries}/${GUARD_CAP_MAX_TRIES})`;
  } catch (holdErr) {
    log.warn("Falha ao reter passo para nova tentativa (trava de envio):", holdErr);
    return null;
  }
}

/**
 * Monta a origem gravada em `meta.automationOrigin` dos eventos de
 * timeline produzidos pelo passo.
 *
 * `stepNumber` é o índice 1-based na lista ordenada por `position` — o
 * MESMO número que o editor de automações mostra no badge do card
 * (`workflow-canvas.tsx`, `stepIndex: index + 1`), então o operador
 * consegue ir direto ao card citado na timeline.
 */
function buildStepOrigin(
  rt: RuntimeContext,
  automationName: string | null | undefined,
  step: { id: string; type: string },
  orderedSteps: { id: string }[],
): AutomationOrigin {
  const idx = orderedSteps.findIndex((s) => s.id === step.id);
  return {
    automationId: rt.automationId,
    automationName: automationName ?? rt.automationName ?? null,
    stepId: step.id,
    stepType: step.type,
    stepNumber: idx >= 0 ? idx + 1 : null,
    stepLabel: STEP_TYPE_LABELS[step.type] ?? step.type,
  };
}

export async function executeStep(
  stepType: string,
  rawConfig: Prisma.JsonValue | Record<string, unknown>,
  rt: RuntimeContext
): Promise<StepResult> {
  const cfg = asRecord(rawConfig as Prisma.JsonValue) ?? {};

  switch (stepType) {
    case "send_email": {
      const vars = (cfg as Record<string, unknown>)["__variables"] as
        | Record<string, unknown>
        | undefined;
      const toRaw = readString(cfg, "to")?.trim() || "";
      const toResolved = toRaw
        ? await interpolateMessageVariables(toRaw, rt, vars)
        : (rt.contact?.email ?? "");
      const recipients = toResolved
        .split(/[,;]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const subjectRaw = readString(cfg, "subject")?.trim() || "";
      const bodyRaw = readString(cfg, "body") ?? "";
      const subject = subjectRaw
        ? await interpolateMessageVariables(subjectRaw, rt, vars)
        : "(sem assunto)";
      const body = bodyRaw ? await interpolateMessageVariables(bodyRaw, rt, vars) : "";

      if (recipients.length === 0) {
        throw new MetaSendFailureError(
          `send_email: sem destino — contato ${rt.contactId ?? "—"} não tem e-mail e o passo não define "Para"`,
        );
      }
      const invalid = recipients.find((r) => !EMAIL_ADDRESS_RE.test(r));
      if (invalid) {
        throw new MetaSendFailureError(`send_email: destinatário inválido "${invalid}"`);
      }

      const account = await resolveSendEmailAccount(cfg, rt);
      if (!account) {
        throw new MetaSendFailureError(
          readSendEmailAccountIds(cfg).length > 0
            ? "send_email: a conta de e-mail marcada neste passo não existe mais — escolha outra em Canais."
            : "send_email: nenhuma conta de e-mail conectada nesta organização (conecte uma em E-mail).",
        );
      }

      const to = recipients.join(", ");
      log.debug(
        { contactId: rt.contactId ?? null, accountId: account.id, recipientCount: recipients.length, subjectLength: subject.length },
        "Enviando e-mail",
      );
      try {
        await sendEmail({
          accountId: account.id,
          to,
          subject,
          bodyText: body,
          bodyHtml: plainTextToEmailHtml(body) || undefined,
        });
      } catch (err) {
        throw new MetaSendFailureError(
          `send_email: ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }
      return { note: `enviado para ${to} via ${account.email}` };
    }

    case "send_company_group": {
      // Grupo(s) de WhatsApp da empresa, pelo número QR do grupo.
      const vars = (cfg as Record<string, unknown>)["__variables"] as
        | Record<string, unknown>
        | undefined;
      const groupCfg = readCompanyGroupConfig(cfg);
      try {
        const dealId =
          groupCfg.companyMode === "deal_primary"
            ? (rt.dealId ?? (await resolveAutomationDealIds(rt))[0] ?? null)
            : null;
        const target = await resolveCompanyGroupTargets(groupCfg, dealId);
        const res = await sendToCompanyGroups({
          cfg: groupCfg,
          target,
          interpolate: (text) => interpolateMessageVariables(text, rt, vars, target.company),
          senderName: rt.automationName?.trim() || "Automação",
        });
        const skipped = res.skipped.length > 0 ? ` (pulados: ${res.skipped.join(", ")})` : "";
        return { note: `${res.companyName}: enviado em ${res.sent.join(", ")}${skipped}` };
      } catch (err) {
        if (err instanceof CompanyGroupSendError) {
          throw new MetaSendFailureError(`send_company_group: ${err.message}`, err);
        }
        throw err;
      }
    }

    case "move_stage":
    case "move_to_stage": {
      const stageId = readString(cfg, "stageId") ?? readString(cfg, "value");
      if (!stageId) throw new Error("move_stage: stageId obrigatório");
      const dealIds = [...new Set(await resolveAutomationDealIds(rt))];
      if (dealIds.length === 0) {
        const cfgDealId = readString(cfg, "dealId");
        if (cfgDealId) dealIds.push(cfgDealId);
      }
      // Sem negócio aberto (ex.: card em Perdido). O passo tem estágio de
      // destino: move o fechado mais recente. Destino que não é Ganho nem
      // Perdido reabre o card no statusPatch abaixo.
      if (dealIds.length === 0 && rt.contactId) {
        const closedId = await latestClosedDealId(rt.contactId);
        if (closedId) dealIds.push(closedId);
      }
      if (dealIds.length === 0) {
        // Opt-in: sem negócio aberto, seguir o fluxo em vez de abortar.
        // Padrão continua sendo throw (ex.: Dna Work não pode mudar).
        if (cfg.continueIfNoDeal === true) {
          return { note: "ignorado (contato sem negócio aberto)" };
        }
        throw new Error("move_stage: dealId ausente no contexto");
      }
      // Estágios terminais fixos (Ganho/Perdido) sincronizam Deal.status
      // — mesma regra do moveDeal manual no Kanban.
      const targetStage = await prisma.stage.findUnique({
        where: { id: stageId },
        select: { isWon: true, isLost: true, name: true, pipelineId: true },
      });
      let moved = 0;
      // Negócios movidos neste passo, para o board (cache + deal_moved) DEPOIS
      // do loop: uma invalidação por funil e um evento por card (até o teto do
      // lote). Vale para qualquer destino, inclusive Ganho/Perdido.
      const boardChanges: DealBoardChange[] = [];
      const boardRows = new Map<string, ActiveDealMovedRow>();
      for (const dealId of dealIds) {
      const currentDeal = await prisma.deal.findUnique({
        where: { id: dealId },
        select: {
          status: true,
          closedAt: true,
          stageId: true,
          contactId: true,
          stage: { select: { name: true, pipelineId: true, isWon: true, isLost: true } },
        },
      });
      const statusPatch = targetStage?.isWon
        ? currentDeal?.status === "WON"
          ? {}
          : { status: "WON" as const, closedAt: new Date(), lostReason: null }
        : targetStage?.isLost
          ? currentDeal?.status === "LOST"
            ? {}
            : { status: "LOST" as const, closedAt: new Date() }
          : currentDeal?.status === "OPEN" || !currentDeal
            ? {}
            : { status: "OPEN" as const, closedAt: null, lostReason: null };
      await assertStageEntryFields(dealId, stageId);
      const updated = await prisma.deal.update({
        where: { id: dealId },
        data: { stageId, ...statusPatch },
        select: activeDealMovedSelect,
      });
      // Etapa Ganho/Perdido muda o status sem STATUS_CHANGED: desfecho aqui (depois do commit).
      noteDealStatusForOutcome(dealId, currentDeal?.status, updated.status, "automation_move_stage");
      if (currentDeal && "status" in statusPatch && statusPatch.status === "OPEN") {
        repriceOnReopen([{ dealId, closedAt: currentDeal.closedAt }]);
      }
      // Só sincroniza Deal.status. NÃO encerrar conversa: fila ≠ funil.
      // Loga STAGE_CHANGED na timeline do negócio (paridade com o move
      // manual/kanban/bulk). Antes o move por automação não registrava o
      // evento — só disparava o trigger encadeado abaixo.
      //
      // O `actorOverride` faz a timeline exibir "por Automação: <nome>"
      // em vez de "por Sistema" — sem isso o operador não distingue
      // movimentação automática de intervenção manual (ver incidente
      // Dna Work 2026-08-05: deals sumindo em "Formalização feita" sem
      // rastro visível). `automationId`/`automationName` também vão no
      // meta pra permitir filtros/consultas.
      if (currentDeal?.stageId && currentDeal.stageId !== stageId) {
        moved += 1;
        createDealEvent(
          dealId,
          null,
          "STAGE_CHANGED",
          {
            from: { id: currentDeal.stageId, name: currentDeal.stage?.name ?? currentDeal.stageId },
            to: { id: stageId, name: targetStage?.name ?? stageId },
            automationId: rt.automationId,
            ...(rt.automationName ? { automationName: rt.automationName } : {}),
          },
          {
            type: "AUTOMATION",
            label: rt.automationName ? `Automação: ${rt.automationName}` : "Automação",
            ref: rt.automationId,
          },
        ).catch(() => {});
        void notifyDealStageChanged(dealId, currentDeal.stageId, stageId, {
          contactId: rt.contactId ?? currentDeal.contactId ?? undefined,
          depth: (rt.depth ?? 0) + 1,
        });
        boardChanges.push({
          dealId,
          fromStageId: currentDeal.stageId,
          fromPipelineId: currentDeal.stage?.pipelineId ?? null,
        });
        boardRows.set(dealId, updated as ActiveDealMovedRow);
      }
      }
      if (boardChanges.length > 0) {
        await syncBoardsAfterDealChanges({
          changes: boardChanges,
          rows: boardRows,
          extraPipelineIds: [targetStage?.pipelineId],
        });
      }
      return moved > 1 ? { note: `OK (${moved} negócios)` } : {};
    }

    case "mark_deal_won":
    case "mark_deal_lost": {
      const isLost = stepType === "mark_deal_lost";
      const pipelineId = readString(cfg, "pipelineId");
      if (!pipelineId) {
        throw new Error(`${stepType}: pipelineId obrigatório`);
      }
      const lostReason = isLost ? readString(cfg, "lostReason") : undefined;
      if (isLost && !lostReason?.trim()) {
        throw new Error("mark_deal_lost: lostReason obrigatório");
      }

      const wonDealIds = [...new Set(await resolveAutomationDealIds(rt))];
      if (wonDealIds.length === 0) {
        const cfgDealId = readString(cfg, "dealId");
        if (cfgDealId) wonDealIds.push(cfgDealId);
      }
      if (wonDealIds.length === 0) {
        if (cfg.continueIfNoDeal === true) {
          return { note: "ignorado (contato sem negócio aberto)" };
        }
        throw new Error(`${stepType}: dealId ausente no contexto`);
      }

      for (const targetDealId of wonDealIds) {
      const before = await prisma.deal.findUnique({
        where: { id: targetDealId },
        select: {
          status: true,
          stageId: true,
          contactId: true,
          stage: { select: { pipelineId: true } },
        },
      });
      if (!before) throw new Error(`${stepType}: negócio não encontrado`);

      const updated = isLost
        ? await markDealLost(targetDealId, lostReason, { pipelineId })
        : await markDealWon(targetDealId, { pipelineId });

      const contactIdForEvents = rt.contactId ?? before.contactId ?? undefined;

      // Board: markDealWon/Lost já invalidam o cache; falta avisar o quadro em
      // tempo real (o card vai para a etapa Ganho/Perdido do funil).
      await syncBoardsAfterDealChanges({
        changes: [
          {
            dealId: targetDealId,
            fromStageId: before.stageId,
            fromPipelineId: before.stage?.pipelineId ?? null,
          },
        ],
        rows: new Map([[targetDealId, updated as unknown as ActiveDealMovedRow]]),
      });

      createDealEvent(
        targetDealId,
        null,
        "STATUS_CHANGED",
        {
          from: before.status,
          to: isLost ? "LOST" : "WON",
          ...(isLost ? { lostReason } : {}),
          automationId: rt.automationId,
          ...(rt.automationName ? { automationName: rt.automationName } : {}),
        },
        {
          type: "AUTOMATION",
          label: rt.automationName ? `Automação: ${rt.automationName}` : "Automação",
          ref: rt.automationId,
        },
      ).catch(() => {});

      if (before.stageId !== updated.stageId) {
        createDealEvent(
          targetDealId,
          null,
          "STAGE_CHANGED",
          {
            from: { id: before.stageId },
            to: { id: updated.stageId },
            automationId: rt.automationId,
            ...(rt.automationName ? { automationName: rt.automationName } : {}),
          },
          {
            type: "AUTOMATION",
            label: rt.automationName ? `Automação: ${rt.automationName}` : "Automação",
            ref: rt.automationId,
          },
        ).catch(() => {});
      }

      fireTrigger(isLost ? "deal_lost" : "deal_won", {
        dealId: targetDealId,
        contactId: contactIdForEvents,
        data: { fromStatus: before.status, ...(isLost ? { lostReason } : {}) },
      }).catch(() => {});

      if (before.stageId !== updated.stageId) {
        void notifyDealStageChanged(targetDealId, before.stageId, updated.stageId, {
          contactId: contactIdForEvents,
          depth: (rt.depth ?? 0) + 1,
        });
      }
      }

      return {};
    }

    case "assign_owner": {
      // userId vazio/whitespace = desatribuir (ownerId null), não erro.
      const rawUserId = readString(cfg, "userId");
      const ownerId = rawUserId?.trim() ? rawUserId.trim() : null;
      const target = readString(cfg, "target") ?? (rt.dealId ? "deal" : "contact");
      const targetDealId = rt.dealId ?? readString(cfg, "dealId");
      const targetContactId = rt.contactId ?? readString(cfg, "contactId");

      // Agente de IA conduz a conversa (proteção ligada, sem `ifAiAttending: "take"`):
      // não troca o responsável e o fluxo para aqui. Atribuir ao próprio agente não é troca.
      const assignGuard = await guardAutomaticOwnershipChange({
        origin: stepOwnershipOrigin(rt),
        ifAiAttending: readStepIfAiAttending(cfg),
        conversationId: rt.conversation?.id ?? null,
        contactId: targetContactId ?? null,
        dealId: targetDealId ?? null,
      });
      if (assignGuard.blocked && assignGuard.agentUserId !== ownerId) {
        return { skipRemaining: true, ownershipProtected: true, note: assignGuard.message };
      }

      // Snapshot do responsável ANTES da troca — vira `meta.from` do
      // OWNER_CHANGED. Sem isso a timeline não explicava atribuições
      // feitas por automação (o passo não registrava nenhum evento).
      const dealIdForEvent =
        target === "deal" || target === "both" ? targetDealId : null;
      const ownerBefore = dealIdForEvent
        ? (
            await prisma.deal.findUnique({
              where: { id: dealIdForEvent },
              select: { owner: { select: { id: true, name: true } } },
            })
          )?.owner ?? null
        : null;

      // Bloco "Atribuir responsável" não é distribuição. A marca impede o
      // inbound do motor inteligente de reavaliar expediente/fila/status.
      const directVia = ownerId ? ASSIGN_OWNER_VIA : null;
      if (target === "deal") {
        if (!targetDealId) throw new Error("assign_owner: dealId ausente");
        // Responsável único: muda o owner do deal e propaga para o
        // contato + conversas do contato (helper no service).
        await assignDealOwner(targetDealId, ownerId, { via: directVia });
      } else if (target === "contact") {
        if (!targetContactId) throw new Error("assign_owner: contactId ausente");
        // Mesma regra de herança do deal: ao atribuir pelo contato,
        // propagamos pras conversas abertas — isso é o que faz o agente
        // de IA assumir automaticamente quando o `userId` aponta pra um
        // User type=AI (`maybeReplyAsAIAgent` lê `conversation.assignedToId`).
        // O dono também entra em todos os negócios OPEN do contato.
        const chatAssigneeChanges = await prisma.$transaction(async (tx) => {
          const changes = await propagateOwnerToContactAndChat(tx, targetContactId, ownerId, { via: directVia });
          await tx.deal.updateMany({
            where: { contactId: targetContactId, status: "OPEN" },
            data: { ownerId, assignedVia: directVia },
          });
          return changes;
        });
        if (chatAssigneeChanges.length > 0) {
          await logConversationAssigneeChanges(chatAssigneeChanges);
        }
      } else if (target === "both") {
        if (!targetDealId && !targetContactId) {
          throw new Error("assign_owner: nem dealId nem contactId disponíveis");
        }
        if (targetDealId) {
          // assignDealOwner já cobre deal + contato do deal + chats. Se o
          // rt.contactId vier de outra origem (ex.: divergente do contato
          // do deal), propagamos também — idempotente se for o mesmo contato.
          await assignDealOwner(targetDealId, ownerId, { via: directVia });
          if (rt.contactId) {
            const extraChanges = await prisma.$transaction((tx) =>
              propagateOwnerToContactAndChat(tx, rt.contactId, ownerId, { via: directVia }),
            );
            if (extraChanges.length > 0) {
              await logConversationAssigneeChanges(extraChanges);
            }
          }
        } else if (targetContactId) {
          const chatAssigneeChanges = await prisma.$transaction(async (tx) => {
            const changes = await propagateOwnerToContactAndChat(tx, targetContactId, ownerId, { via: directVia });
            await tx.deal.updateMany({
              where: { contactId: targetContactId, status: "OPEN" },
              data: { ownerId, assignedVia: directVia },
            });
            return changes;
          });
          if (chatAssigneeChanges.length > 0) {
            await logConversationAssigneeChanges(chatAssigneeChanges);
          }
        }
      } else {
        throw new Error(`assign_owner: target inválido "${target}"`);
      }

      if (dealIdForEvent && (ownerBefore?.id ?? null) !== ownerId) {
        const ownerAfter = ownerId
          ? await prisma.user.findUnique({
              where: { id: ownerId },
              select: { id: true, name: true },
            })
          : null;
        // O `automationOrigin` (automação + nº do card) entra no meta
        // automaticamente via `withAutomationOriginMeta`.
        createDealEvent(
          dealIdForEvent,
          null,
          "OWNER_CHANGED",
          {
            from: ownerBefore
              ? { id: ownerBefore.id, name: ownerBefore.name ?? ownerBefore.id }
              : null,
            to: ownerId
              ? { id: ownerId, name: ownerAfter?.name ?? ownerId }
              : null,
          },
          {
            type: "AUTOMATION",
            label: rt.automationName ? `Automação: ${rt.automationName}` : "Automação",
            ref: rt.automationId,
          },
        ).catch(() => {});
      }

      return {};
    }

    case "transfer_department": {
      // Transfere a conversa para um departamento (seta conversation.departmentId).
      // Alvo: a conversa do evento (rt.conversation) ou, na ausência, a mais
      // recente do contato. No-op se não houver conversa resolvível.
      const departmentId = readString(cfg, "departmentId");
      if (!departmentId) throw new Error("transfer_department: departmentId obrigatório");

      const convId =
        (rt.conversation && typeof rt.conversation === "object"
          ? (rt.conversation as { id?: string }).id
          : undefined) ??
        (rt.contactId
          ? (
              await prisma.conversation.findFirst({
                where: { contactId: rt.contactId },
                orderBy: [{ updatedAt: "desc" }],
                select: { id: true },
              })
            )?.id
          : undefined);

      if (!convId) return {};
      const before = await prisma.conversation.findUnique({
        where: { id: convId },
        select: { departmentId: true, assignedToId: true, contactId: true, externalId: true },
      });
      await prisma.conversation.update({
        where: { id: convId },
        data: { departmentId },
        select: { id: true },
      });
      if (before) {
        // Histórico da transferência (antes não havia): o passo
        // "Devolver atendimento" lê origem e quem atendia daqui.
        const { logConversationDepartmentChange } = await import(
          "@/services/conversation-department-event"
        );
        await logConversationDepartmentChange({
          conversationId: convId,
          contactId: before.contactId,
          externalId: before.externalId,
          fromDepartmentId: before.departmentId,
          toDepartmentId: departmentId,
          fromAssigneeId: before.assignedToId,
        });
      }
      return {};
    }

    case "restore_attendance": {
      // Devolver o atendimento troca o responsável: com agente de IA conduzindo e
      // proteção ligada (sem `ifAiAttending: "take"`), o fluxo para aqui.
      const restoreGuard = await guardAutomaticOwnershipChange({
        origin: stepOwnershipOrigin(rt),
        ifAiAttending: readStepIfAiAttending(cfg),
        conversationId: rt.conversation?.id ?? readString(rt.data, "conversationId") ?? null,
        contactId: rt.contactId ?? null,
      });
      if (restoreGuard.blocked) {
        return { skipRemaining: true, ownershipProtected: true, note: restoreGuard.message };
      }
      const { runRestoreAttendance } = await import("@/services/automation-restore-attendance");
      const res = await runRestoreAttendance({
        config: cfg,
        contactId: rt.contactId ?? null,
        conversationId: rt.conversation?.id ?? readString(rt.data, "conversationId") ?? null,
        endedDepartmentId: readString(rt.data, "departmentId") ?? null,
      });
      return { note: res.note };
    }

    case "execute_distribution": {
      // Distribuição Inteligente como ação de automação. Funciona como um IF
      // (estilo n8n) de DUAS saídas, baseado em "havia agente disponível?":
      //   • SIM  → distribuiu com sucesso → segue o fluxo linear (nextStepId).
      //   • NÃO  → nenhum responsável elegível (ou módulo desabilitado) →
      //            roteia pro ramo `elseStepId` (handle "false" no canvas).
      // Usa SOMENTE o motor único (`executeDistribution`) — mesma regra da
      // tela/simulação. Quando NÃO há elegível, o motor já enfileira o lead
      // em `distribution_pending` (rede de segurança p/ redistribuir depois);
      // aqui só decidimos qual ramo do fluxo seguir. Não lançamos erro: a
      // ausência de agente é um resultado de negócio esperado, não falha.
      const distributionType = readString(cfg, "distributionType") ?? null;
      // "O que distribuir": null = segue `Department.keepDealOwner`.
      const keepDealOwner = readStepKeepDealOwner(cfg);
      const conversationId =
        rt.conversation && typeof rt.conversation === "object"
          ? ((rt.conversation as { id?: string }).id ?? null)
          : null;

      // ── Modo "leads" (escolha EXPLÍCITA no bloco; ausência = smart) ──
      // Rodízio próprio: participantes com status administrativo + peso 0–5.
      // Sem olhar presença/expediente/departamento. Sem elegível, o card
      // fica sem responsável. Não entra em fila (fila é só do modo smart).
      // Idempotência: outcome gravado em DistributionLeadsExecution por
      // (contexto, step, occurrence) — retry antes do avanço durável do
      // fluxo reencontra o resultado; a occurrence avança após a execução.
      const blockMode = readString(cfg, "mode");
      const distributionMode =
        blockMode === "leads" || blockMode === "smart"
          ? blockMode
          : await getOrgDistributionMode();
      if (distributionMode === "leads") {
        const stepId = (cfg as Record<string, unknown>).__stepId as
          | string
          | undefined;
        let automationContextId: string | null = null;
        let occurrence = 1;
        if (rt.contactId && stepId) {
          const activeCtx = await getActiveContext(rt.automationId, rt.contactId);
          if (activeCtx) {
            automationContextId = activeCtx.id;
            const vars =
              (activeCtx.variables as Record<string, unknown> | null) ?? {};
            const occMap =
              (vars.__distOcc as Record<string, number> | undefined) ?? {};
            occurrence = occMap[stepId] ?? 1;
          }
        }

        const modeOutcome = await executeLeadsDistribution({
          dealId: rt.dealId ?? null,
          contactId: rt.contactId ?? null,
          conversationId,
          triggerSource: "AUTOMATION",
          reassign: readBoolean(cfg, "reassign") === true,
          automationContextId,
          stepId: stepId ?? null,
          occurrence,
          keepDealOwner,
          explicitStepMode: blockMode === "leads",
          ifAiAttending: readStepIfAiAttending(cfg),
          ownershipOrigin: stepOwnershipOrigin(rt),
        });

        // Avanço da occurrence: persistido DEPOIS do engine. Morte entre o
        // commit do engine e este update → o retry lê a occurrence antiga e
        // reencontra a execution gravada (idempotente, sem consumir slot).
        if (automationContextId && stepId) {
          try {
            const fresh = await prisma.automationContext.findUnique({
              where: { id: automationContextId },
              select: { variables: true },
            });
            const vars =
              (fresh?.variables as Record<string, unknown> | null) ?? {};
            const occMap = {
              ...((vars.__distOcc as Record<string, number> | undefined) ?? {}),
            };
            occMap[stepId] = occurrence + 1;
            await prisma.automationContext.update({
              where: { id: automationContextId },
              data: {
                variables: {
                  ...vars,
                  __distOcc: occMap,
                } as Prisma.InputJsonValue,
              },
            });
          } catch (e) {
            log.warn({ err: e }, "[leads] falha ao avançar occurrence do contexto");
          }
        }

        // Agente de IA conduz a conversa (proteção ligada): o fluxo para aqui. Não é
        // "sem atendente": nada de ramo "Não", nem passos seguintes (ex.: mover etapa).
        if (modeOutcome.reason === AI_ATTENDING_PROTECTED) {
          return { skipRemaining: true, ownershipProtected: true, note: AI_ATTENDING_PROTECTED_MESSAGE };
        }
        if (modeOutcome.success) {
          // ASSIGNED (ou corrida rara DONO_PRESERVADO) → saída SIM.
          return {};
        }
        // NO_ELIGIBLE_PARTICIPANT → saída NÃO. Sem fila de espera e sem
        // fallback para o smart.
        const elseStepId = readString(cfg, "elseStepId");
        const note = distributionSkipNote("leads", modeOutcome.reason);
        if (elseStepId) {
          return { skipRemaining: true, gotoStepId: elseStepId, note };
        }
        return { skipRemaining: true, note };
      }

      // Campo de departamento vazio no nó = herda o departamento da conversa
      // (marcado por transferências / `set_department`). Só cai em org-wide
      // quando a conversa também não tem departamento — antes, passo vazio
      // era sempre org-wide e vazava lead para fora do departamento.
      let scope = resolveStepDistributionScope(cfg);
      if (scope.origin === "org-wide" && conversationId) {
        const conv = await prisma.conversation.findUnique({
          where: { id: conversationId },
          select: { departmentId: true },
        });
        scope = resolveStepDistributionScope(cfg, conv?.departmentId ?? null);
      }

      const result = await executeDistribution({
        dealId: rt.dealId ?? null,
        contactId: rt.contactId ?? null,
        conversationId,
        triggerSource: "AUTOMATION",
        distributionType,
        departmentIds: scope.departmentIds,
        // Lead com departamento fica no pool dos membros dele. Sem
        // ninguém elegível, espera na fila — não vaza para outro
        // departamento. Vale para departamento novo também.
        allowOrgWideFallback: false,
        keepDealOwner,
        // Modo escolhido no passo: independente da aba Distribuição.
        explicitStepMode: blockMode === "smart",
        // "Tirar e redistribuir": tira do responsável atual, mas só se houver
        // alguém elegível no departamento do passo.
        reassign: readStepReassign(cfg),
        reassignOnlyIfEligible: true,
        ifAiAttending: readStepIfAiAttending(cfg),
        ownershipOrigin: stepOwnershipOrigin(rt),
      });

      if (result.reason === AI_ATTENDING_PROTECTED) {
        return { skipRemaining: true, ownershipProtected: true, note: AI_ATTENDING_PROTECTED_MESSAGE };
      }
      if (result.success) {
        // Saída SIM = fluxo linear (próximo passo).
        return {};
      }

      // Saída NÃO = sem agente elegível / módulo off. Roteia pro ramo "false".
      // A nota leva o motivo real para o log (ex.: modo desligado).
      const elseStepId = readString(cfg, "elseStepId");
      const skipNote = distributionSkipNote("smart", result.reason);
      if (elseStepId) {
        return { skipRemaining: true, gotoStepId: elseStepId, note: skipNote };
      }
      // Sem ramo "Não" conectado: encerra este ramo (lead já foi enfileirado
      // pelo motor quando o motivo foi NO_ELIGIBLE_RESPONSIBLE).
      return { skipRemaining: true, note: skipNote };
    }

    case "transfer_to_ai_agent": {
      // AUTORIZADO por desenho (proteção `ai.ownershipProtection`): é regra operacional
      // explícita do admin, só entre agentes de IA; a conversa continua sob IA. Fora de
      // `OWNERSHIP_HANDOFF_STEP_TYPES` e sem guarda de propósito (teste prova que passa).
      // Passo dedicado de handoff: transfere a conversa/contato/deal para
      // um agente de IA. Debaixo do capô é um assign_owner apontando pra
      // User.type=AI, mas a UI do passo mostra só agentes IA ativos e
      // explica a mecânica. Sem `replyNow`, o agente assume na próxima
      // mensagem inbound.
      //
      // `ownership`: "conversation_only" troca só o responsável da conversa
      // (contato e negócio ficam como estão); ausente = `target` como antes.
      // `replyNow` (padrão false): depois de atribuir, o agente responde já
      // as mensagens do cliente que ficaram sem resposta na conversa.
      // `resumeIfIdle` (padrão false): sem mensagem sem resposta, o agente
      // retoma a conversa pela agenda, com `resumeReason` como motivo.
      const agentUserId = readString(cfg, "agentUserId");
      if (!agentUserId) {
        throw new Error("transfer_to_ai_agent: agentUserId obrigatório");
      }
      // Validação defensiva: confirmar que o alvo é mesmo um agente IA
      // ativo. Se o agente foi desativado ou deletado, logamos e
      // seguimos sem atribuir (melhor que estourar o fluxo).
      const agentUser = await prisma.user.findUnique({
        where: { id: agentUserId },
        select: {
          id: true,
          type: true,
          name: true,
          aiAgentConfig: {
            select: {
              id: true,
              active: true,
              archetype: true,
              enabledTools: true,
              simpleConfig: true,
            },
          },
        },
      });
      if (!agentUser || agentUser.type !== "AI") {
        log.warn(
          `transfer_to_ai_agent: usuário ${agentUserId} não é um agente IA — ignorando passo`,
        );
        return {};
      }
      if (!agentUser.aiAgentConfig?.active) {
        log.warn(
          `transfer_to_ai_agent: agente IA ${agentUserId} está inativo — ignorando passo`,
        );
        return {};
      }

      const conversationOnly = readString(cfg, "ownership") === "conversation_only";
      const replyNow = readBoolean(cfg, "replyNow") === true;
      const resumeIfIdle = readBoolean(cfg, "resumeIfIdle") === true;
      const resumeConfig = resumeIfIdle
        ? await loadStepResumeConfig(agentUser.aiAgentConfig.simpleConfig)
        : null;
      const resumeOff = resumeIfIdle && !resumeConfig ? "Retomada não está ligada neste agente." : "";
      const done = (r: StepResult): StepResult =>
        resumeOff ? { ...r, note: [r.note, resumeOff].filter(Boolean).join(" ") } : r;
      // Conversa do passo: a do evento ou, sem ela, a aberta mais recente do
      // contato. Só é buscada quando uma das opções novas precisa dela.
      const stepConversationId =
        conversationOnly || replyNow || resumeConfig ? await resolveTransferConversationId(rt) : null;

      let resume: (StepResume & { lastInboundAt: Date | null; assignedToTeam: boolean }) | null = null;
      if (resumeConfig && stepConversationId) {
        const conv = await prisma.conversation.findUnique({
          where: { id: stepConversationId },
          select: { contactId: true, lastInboundAt: true, assignedTo: { select: { type: true } } },
        });
        const reasonRaw = readString(cfg, "resumeReason") ?? "";
        const reason = reasonRaw
          ? await interpolateMessageVariables(reasonRaw, rt, asRecord(cfg["__variables"]) ?? undefined)
          : "";
        resume = {
          config: resumeConfig,
          agentId: agentUser.aiAgentConfig.id,
          agentUserId,
          conversationId: stepConversationId,
          contactId: rt.contactId ?? conv?.contactId ?? null,
          dealId: rt.dealId ?? readString(cfg, "dealId") ?? null,
          reason: reason.trim().slice(0, 500),
          lastInboundAt: conv?.lastInboundAt ?? null,
          assignedToTeam: conv?.assignedTo?.type === "HUMAN",
        };
        // Pessoa da equipe responsável: não transfere e não envia.
        if (resume.assignedToTeam) return resumeTeamTask(resume, "conversa com a equipe");
      }

      if (conversationOnly) {
        if (!stepConversationId) {
          throw new Error("transfer_to_ai_agent: conversa ausente para trocar só a conversa");
        }
        await assignConversationOnly({ conversationId: stepConversationId, userId: agentUserId });
      } else {
        const target = readString(cfg, "target") ?? (rt.dealId ? "deal" : "contact");
        if (target === "deal") {
          const targetDealId = rt.dealId ?? readString(cfg, "dealId");
          if (!targetDealId) {
            throw new Error("transfer_to_ai_agent: dealId ausente");
          }
          await assignDealOwner(targetDealId, agentUserId);
        } else {
          const targetContactId = rt.contactId ?? readString(cfg, "contactId");
          if (!targetContactId) {
            throw new Error("transfer_to_ai_agent: contactId ausente");
          }
          await prisma.$transaction((tx) =>
            propagateOwnerToContactAndChat(tx, targetContactId, agentUserId),
          );
        }
      }

      if (!replyNow && !resume) {
        // O agente fala na próxima mensagem do cliente, com as boas-vindas da
        // própria configuração; a saudação proativa era do motor antigo.
        return done({});
      }

      // Responder agora. O turno entra pelo mesmo caminho do inbound e roda
      // depois da janela de espera do turno (`appendToOpenTurn`), quando o
      // fluxo que transferiu já seguiu (normalmente "Finalizar fluxo"). O
      // contexto do fluxo não bloqueia esse turno: o motor não consulta
      // contexto de automação para responder; quem pula conversa com fluxo
      // esperando é o 1º atendimento, e ele sai antes porque a conversa já
      // está com a IA. Por isso não encerramos o contexto aqui: o fluxo
      // continua dono do próprio fim.
      if (!stepConversationId) {
        log.warn("transfer_to_ai_agent: replyNow sem conversa — agente responde na próxima mensagem");
        return done({});
      }
      const assigned = await prisma.conversation.findUnique({
        where: { id: stepConversationId },
        select: { assignedToId: true },
      });
      if (assigned?.assignedToId !== agentUserId) {
        log.warn(
          `transfer_to_ai_agent: replyNow — conversa ${stepConversationId} não ficou com o agente ${agentUserId}; sem turno agora`,
        );
        if (resume) return resumeTeamTask(resume, "a conversa não ficou com o agente");
        return done({});
      }
      if (resume) {
        const stepId = readString(cfg, "__stepId") ?? rt.automationId;
        return resumeAfterTransfer({ ...resume, stepId });
      }
      const { enqueueTurnForUnansweredInbound } = await import("@/services/ai/turn-manager");
      const turnId = await enqueueTurnForUnansweredInbound(stepConversationId);
      return done({
        note: turnId
          ? "Agente vai responder agora a última mensagem do cliente."
          : "Nenhuma mensagem do cliente sem resposta: o agente fala na próxima.",
      });
    }
    case "add_tag": {
      const targetContactId = rt.contactId ?? readString(cfg, "contactId");
      if (!targetContactId) throw new Error("add_tag: contactId ausente");
      const tagId = readString(cfg, "tagId");
      const tagName = readString(cfg, "tagName");
      let resolvedTagId = tagId;
      if (!resolvedTagId && tagName) {
        const orgId = getOrgIdOrNull();
        if (!orgId) throw new Error("add_tag: organizationId ausente do contexto");
        const tag = await prisma.tag.upsert({
          where: { organizationId_name: { organizationId: orgId, name: tagName } },
          create: withOrgFromCtx({ name: tagName }),
          update: {},
        });
        resolvedTagId = tag.id;
      }
      if (!resolvedTagId) throw new Error("add_tag: tagId ou tagName obrigatório");
      const orgIdForTag = getOrgIdOrNull();
      const tagInOrg = await prisma.tag.findFirst({
        where: {
          id: resolvedTagId,
          ...(orgIdForTag ? { organizationId: orgIdForTag } : {}),
        },
        select: { id: true },
      });
      if (!tagInOrg) {
        log.warn(
          `add_tag: tag ${resolvedTagId} inexistente ou fora da org — pulando (não derruba o fluxo)`,
        );
        return {};
      }
      await prisma.tagOnContact.upsert({
        where: { contactId_tagId: { contactId: targetContactId, tagId: resolvedTagId } },
        create: { contactId: targetContactId, tagId: resolvedTagId },
        update: {},
      });

      // Fora do gatilho de etapa, um card. No stage_changed de duplicata
      // de propósito, o conjunto que ainda está na etapa.
      for (const targetDealId of await resolveAutomationDealIds(rt)) {
        try {
          await prisma.tagOnDeal.upsert({
            where: { dealId_tagId: { dealId: targetDealId, tagId: resolvedTagId } },
            create: { dealId: targetDealId, tagId: resolvedTagId },
            update: {},
          });
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === "P2003") {
            log.warn(
              `add_tag: FK tag/deal ausente (deal=${targetDealId} tag=${resolvedTagId}) — pulando`,
            );
          } else {
            throw err;
          }
        }
      }
      return {};
    }

    case "remove_tag": {
      const targetContactId = rt.contactId ?? readString(cfg, "contactId");
      if (!targetContactId) throw new Error("remove_tag: contactId ausente");
      const tagId = readString(cfg, "tagId");
      const tagName = readString(cfg, "tagName");
      let resolvedTagId = tagId;
      if (!resolvedTagId && tagName) {
        const orgId = getOrgIdOrNull();
        if (orgId) {
          const tag = await prisma.tag.findUnique({
            where: { organizationId_name: { organizationId: orgId, name: tagName } },
          });
          if (tag) resolvedTagId = tag.id;
        }
      }
      if (resolvedTagId) {
        await prisma.tagOnContact.deleteMany({
          where: { contactId: targetContactId, tagId: resolvedTagId },
        });
        for (const targetDealId of await resolveAutomationDealIds(rt)) {
          await prisma.tagOnDeal.deleteMany({
            where: { dealId: targetDealId, tagId: resolvedTagId },
          });
        }
      }
      return {};
    }

    case "update_field": {
      const entity = readString(cfg, "entity") ?? "contact";
      const field = readString(cfg, "field");
      if (!field) throw new Error("update_field: field obrigatório");
      let value = cfg["value"];
      // Valor com `{{…}}` (ex.: `{{now}}`, `{{lastResponse}}`,
      // `{{contact.name}}`) resolve no momento da execução — mesmo root
      // das mensagens + variáveis do fluxo.
      if (typeof value === "string" && value.includes("{{")) {
        const flowVars = asRecord(cfg["__variables"]) ?? undefined;
        value = await interpolateMessageVariables(value, rt, flowVars);
      }

      if (entity === "deal") {
        const dealIds = await resolveAutomationDealIds(rt);
        const cfgDealId = readString(cfg, "dealId");
        if (dealIds.length === 0 && cfgDealId) dealIds.push(cfgDealId);
        // Continuação depois do botão só recarrega negócio OPEN. O card em
        // Perdido/Ganho existe; sem este fallback o passo aborta com
        // "dealId ausente" e o campo não grava.
        if (dealIds.length === 0 && rt.contactId) {
          const closedId = await latestClosedDealId(rt.contactId);
          if (closedId) dealIds.push(closedId);
        }
        if (dealIds.length === 0) throw new Error("update_field: dealId ausente");
        for (const targetDealId of dealIds) {
        const data: Prisma.DealUncheckedUpdateInput = {};
        if (field === "title" && typeof value === "string") data.title = value;
        else if (field === "value" && (typeof value === "number" || typeof value === "string")) {
          data.value = typeof value === "number" ? value : new Prisma.Decimal(String(value));
        } else if (field === "status" && typeof value === "string" && isDealStatus(value)) data.status = value;
        else if (field === "stageId" && typeof value === "string") data.stageId = value;
        if (Object.keys(data).length > 0) {
          // Se o update for de etapa, captura a etapa anterior ANTES pra
          // disparar "mudança de fase" depois (mesmo caminho do move_stage).
          const isStageMove = field === "stageId" && typeof value === "string";
          let prevStageId: string | null = null;
          let moveContactId: string | null = null;
          let fromPipelineId: string | null = null;
          let statusBeforeUpdate: string | null = null;
          // `undefined` = não reabriu; senão o `closedAt` antes da reabertura.
          let reopenClosedAt: Date | null | undefined;
          if (isStageMove) {
            const cur = await prisma.deal.findUnique({
              where: { id: targetDealId },
              select: {
                stageId: true,
                contactId: true,
                status: true,
                closedAt: true,
                stage: { select: { pipelineId: true, isWon: true, isLost: true } },
              },
            });
            prevStageId = cur?.stageId ?? null;
            statusBeforeUpdate = cur?.status ?? null;
            moveContactId = cur?.contactId ?? null;
            fromPipelineId = cur?.stage?.pipelineId ?? null;
            // Etapa Ganho/Perdido sincroniza Deal.status — mesma regra do
            // `move_stage` acima e do move manual. Antes este caminho só
            // trocava `stageId` e o card ficava OPEN na coluna Perdido.
            if (cur && typeof value === "string" && prevStageId !== value) {
              const targetFlags = await prisma.stage.findUnique({
                where: { id: value },
                select: { isWon: true, isLost: true },
              });
              if (targetFlags) {
                const sync = buildStatusSyncPatch(cur.status, targetFlags);
                Object.assign(data, sync);
                if (sync.status === "OPEN") reopenClosedAt = cur.closedAt;
              }
            }
          }
          const updated = isStageMove
            ? await prisma.deal.update({
                where: { id: targetDealId },
                data,
                select: activeDealMovedSelect,
              })
            : await prisma.deal.update({ where: { id: targetDealId }, data });
          if (isStageMove) {
            noteDealStatusForOutcome(
              targetDealId,
              statusBeforeUpdate,
              updated.status,
              "automation_update_field",
            );
          }
          if (isStageMove && reopenClosedAt !== undefined) {
            repriceOnReopen([{ dealId: targetDealId, closedAt: reopenClosedAt }]);
          }
          if (isStageMove && prevStageId && prevStageId !== value) {
            void notifyDealStageChanged(targetDealId, prevStageId, value as string, {
              contactId: rt.contactId ?? moveContactId ?? undefined,
              depth: (rt.depth ?? 0) + 1,
            });
            // Qualquer etapa de destino (inclusive Ganho/Perdido): invalida o
            // board do funil e publica o card.
            await syncBoardsAfterDealChanges({
              changes: [{ dealId: targetDealId, fromStageId: prevStageId, fromPipelineId }],
              rows: new Map([[targetDealId, updated as unknown as ActiveDealMovedRow]]),
              extraPipelineIds: [fromPipelineId],
            });
          }
        } else {
          const customField = await prisma.customField.findFirst({
            where: { entity: "deal", OR: [{ name: field }, { id: field }] },
            select: { id: true, type: true },
          });
          if (!customField) {
            throw new Error(`update_field: campo de negócio não suportado: ${field}`);
          }
          const stored =
            value == null
              ? ""
              : customField.type === "DATE"
                ? normalizeDateFieldValue(String(value))
                : String(value);
          // O valor anterior só é lido quando precisa: vazio (não apaga o
          // guardado) ou há automação `custom_field_filled` ativa.
          const watchFilled = await hasActiveAutomations("custom_field_filled");
          const prev =
            stored.trim() === "" || watchFilled
              ? await prisma.dealCustomFieldValue.findUnique({
                  where: {
                    dealId_customFieldId: {
                      dealId: targetDealId,
                      customFieldId: customField.id,
                    },
                  },
                  select: { value: true },
                })
              : null;
          if (stored.trim() === "" && prev?.value?.trim()) continue;
          await prisma.dealCustomFieldValue.upsert({
            where: {
              dealId_customFieldId: {
                dealId: targetDealId,
                customFieldId: customField.id,
              },
            },
            update: { value: stored },
            create: withOrgFromCtx({
              dealId: targetDealId,
              customFieldId: customField.id,
              value: stored,
            }),
          });
          if (watchFilled) void notifyCustomFieldsFilled({
            entity: "deal",
            entityId: targetDealId,
            previous: [{ fieldId: customField.id, value: prev?.value ?? null }],
            next: [{ fieldId: customField.id, value: stored }],
            depth: (rt.depth ?? 0) + 1,
            sourceAutomationId: rt.automationId,
          });
        }
        }
      } else {
        const targetContactId = rt.contactId ?? readString(cfg, "contactId");
        if (!targetContactId) throw new Error("update_field: contactId ausente");
        const data: Prisma.ContactUncheckedUpdateInput = {};
        if (field === "name" && typeof value === "string") data.name = value;
        else if (field === "email" && (typeof value === "string" || value === null)) data.email = value as string | null;
        else if (field === "phone" && (typeof value === "string" || value === null)) data.phone = value as string | null;
        else if (field === "source" && (typeof value === "string" || value === null)) data.source = value as string | null;
        else if (field === "lifecycleStage" && typeof value === "string" && isLifecycleStage(value)) data.lifecycleStage = value;
        else if (field === "assignedToId" && (typeof value === "string" || value === null)) data.assignedToId = value as string | null;
        if (Object.keys(data).length > 0) {
          await prisma.contact.update({ where: { id: targetContactId }, data });
        } else {
          const customField = await prisma.customField.findFirst({
            where: { entity: "contact", OR: [{ name: field }, { id: field }] },
            select: { id: true, type: true },
          });
          if (!customField) {
            throw new Error(`update_field: campo de contato não suportado: ${field}`);
          }
          const stored =
            value == null
              ? ""
              : customField.type === "DATE"
                ? normalizeDateFieldValue(String(value))
                : String(value);
          // O valor anterior só é lido quando precisa: vazio (não apaga o
          // guardado) ou há automação `custom_field_filled` ativa.
          const watchFilled = await hasActiveAutomations("custom_field_filled");
          const prev =
            stored.trim() === "" || watchFilled
              ? await prisma.contactCustomFieldValue.findUnique({
                  where: {
                    contactId_customFieldId: {
                      contactId: targetContactId,
                      customFieldId: customField.id,
                    },
                  },
                  select: { value: true },
                })
              : null;
          if (stored.trim() === "" && prev?.value?.trim()) return {};
          await prisma.contactCustomFieldValue.upsert({
            where: {
              contactId_customFieldId: {
                contactId: targetContactId,
                customFieldId: customField.id,
              },
            },
            update: { value: stored },
            create: withOrgFromCtx({
              contactId: targetContactId,
              customFieldId: customField.id,
              value: stored,
            }),
          });
          if (watchFilled) void notifyCustomFieldsFilled({
            entity: "contact",
            entityId: targetContactId,
            previous: [{ fieldId: customField.id, value: prev?.value ?? null }],
            next: [{ fieldId: customField.id, value: stored }],
            depth: (rt.depth ?? 0) + 1,
            sourceAutomationId: rt.automationId,
          });
        }
      }
      return {};
    }

    case "create_activity": {
      const userId = readString(cfg, "userId") ??
        (await prisma.user.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true } }))?.id;
      if (!userId) throw new Error("create_activity: nenhum usuário disponível");
      const typeRaw = readString(cfg, "type") ?? "TASK";
      if (!isActivityType(typeRaw)) throw new Error("create_activity: tipo de atividade inválido");
      const title = readString(cfg, "title");
      if (!title) throw new Error("create_activity: title obrigatório");
      await prisma.activity.create({
        data: withOrgFromCtx({
          type: typeRaw,
          title,
          description: readString(cfg, "description") ?? null,
          userId,
          contactId: rt.contactId ?? null,
          dealId: rt.dealId ?? null,
          completed: readBoolean(cfg, "completed") ?? false,
        }),
      });
      return {};
    }

    case "send_whatsapp_message": {
      const cfgPhone = readString(cfg, "phone")?.trim() || "";
      const phoneRaw = cfgPhone || rt.contact?.phone || "";
      const digits = phoneRaw.replace(/\D/g, "");
      const to = digits.length >= 8 ? digits : undefined;
      const cfgRecipient = readString(cfg, "recipient")?.trim() || "";
      const recipient =
        cfgRecipient || rt.contact?.whatsappBsuid?.trim() || undefined;
      const contentRaw = readString(cfg, "content");
      const vars = (cfg as Record<string, unknown>)["__variables"] as Record<string, unknown> | undefined;
      const content = contentRaw
        ? await interpolateMessageVariables(contentRaw, rt, vars)
        : contentRaw;

      log.debug({ contactId: rt.contactId ?? null, textLength: content?.length ?? 0 }, "Enviando WhatsApp");

      if (!content) {
        throw new Error("send_whatsapp_message: content obrigatório (mensagem vazia)");
      }
      if (!to && !recipient) {
        throw new MetaSendFailureError(
          `send_whatsapp_message: sem destino — contato não tem telefone nem BSUID. phone="${phoneRaw}" contactPhone="${rt.contact?.phone ?? "(null)"}"`
        );
      }

      const resolvedChannelId = await resolveSessionOutboundChannelId(cfg, rt);
      let conversationId: string | undefined;
      if (rt.contactId) {
        const conv = await resolveStepSendConv(rt, resolvedChannelId);
        conversationId = conv?.id;
        if (!conv) log.warn(`Nenhuma conversa WhatsApp encontrada para o contato ${rt.contactId}`);
      }
      const metaClient = await resolveAutomationMetaClient({
        automationId: rt.automationId,
        conversationId,
        contactId: rt.contactId ?? null,
        dealId: rt.dealId ?? null,
        channelId: resolvedChannelId,
      });
      rt.activeChannelId = resolvedChannelId;
      if (!metaClient.configured) {
        throw await metaNotConfiguredError(metaClient, "send_whatsapp_message");
      }

      let externalId: string | null = null;
      let sentContent = content;
      let msgType = "text";
      let outFlowToken: string | null = null;
      // Id do modelo do fallback: sem ele a mensagem de template ficava sem
      // `template_config_id` e o agente não achava o texto do disparo.
      let outTemplateConfigId: string | null = null;

      let hardFailure: Error | null = null;
      try {
        const result = await metaClient.sendText(to, content, recipient);
        externalId = result.messages?.[0]?.id ?? null;
      } catch (sendErr) {
        if (isOutboundGuardBlockedError(sendErr)) throw sendErr;
        const errMsg = sendErr instanceof Error ? sendErr.message : String(sendErr);
        const isSessionError = /131047|re-engage|session|window/i.test(errMsg);
        const fallbackTemplate = readString(cfg, "fallbackTemplateName");

        if (isSessionError && fallbackTemplate) {
          log.info(`Sessão de 24h expirada — caindo para template "${fallbackTemplate}"`);
          const langCode = readString(cfg, "fallbackLanguageCode") ?? "pt_BR";
          try {
            let fbGid: string | null = null;
            try {
              const r = await prisma.whatsAppTemplateConfig.findFirst({
                where: { metaTemplateName: fallbackTemplate },
                select: { id: true, metaTemplateId: true },
              });
              fbGid = r?.metaTemplateId?.trim() || null;
              outTemplateConfigId = r?.id ?? null;
            } catch {
              /* ignore */
            }
            const fbEnrich = await enrichTemplateComponentsForFlowSend(metaClient, {
              templateName: fallbackTemplate,
              languageCode: langCode,
              components: undefined,
              templateGraphId: fbGid,
            });
            outFlowToken = fbEnrich.flowToken;
            const tplResult = await metaClient.sendTemplate(
              to,
              fallbackTemplate,
              langCode,
              fbEnrich.components,
              recipient,
            );
            externalId = tplResult?.messages?.[0]?.id ?? null;
            sentContent = `[Template fallback: ${fallbackTemplate}]`;
            msgType = "template";
          } catch (tplErr) {
            if (isOutboundGuardBlockedError(tplErr)) throw tplErr;
            hardFailure = tplErr instanceof Error ? tplErr : new Error(String(tplErr));
          }
        } else {
          hardFailure = sendErr instanceof Error ? sendErr : new Error(String(sendErr));
        }
      }

      if (hardFailure) {
        log.error(`Envio WhatsApp falhou (contato=${rt.contactId ?? "—"}): ${hardFailure.message}`);
        const classified = toMetaSendFailure(hardFailure);
        await persistFailedAutomationOutbound({
          conversationId,
          content,
          messageType: "text",
          senderName: rt.automationName ?? "Automação",
          triggeredByName: rt.triggeredByName,
          error: classified,
          channelId: resolvedChannelId,
        });
        throw classified;
      }

      if (conversationId) {
        const author = await resolveOutboundAuthor(
          conversationId,
          readString(cfg, "sendAs"),
          rt.automationName ?? "Automação",
        );

        const saved = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId,
            content: sentContent,
            direction: "out",
            messageType: msgType,
            senderName: author.senderName,
            authorType: author.authorType,
            // Assinando como o consultor, não marca `triggeredByName`: o inbox
            // usa esse campo pra desenhar o avatar de robô + selo "Manual",
            // o que denunciaria a automação na bolha do consultor.
            ...(rt.triggeredByName && !author.asHuman
              ? { triggeredByName: rt.triggeredByName }
              : {}),
            externalId,
            ...(typeof outFlowToken === "string" && outFlowToken.trim()
              ? { flowToken: outFlowToken.trim() }
              : {}),
            ...(msgType === "template" && outTemplateConfigId ? { templateConfigId: outTemplateConfigId } : {}),
            ...(resolvedChannelId ? { channelId: resolvedChannelId } : {}),
          }),
        });
        void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);

        await prisma.conversation.update({
          where: { id: conversationId },
          data: {
            updatedAt: new Date(),
            ...(author.asHuman
              ? {
                  lastMessageDirection: "out" as const,
                  hasAgentReply: true,
                  hasHumanReply: true,
                }
              : await botOutboundReplyMark()),
          },
        }).catch(() => {});
        await touchAutomationLastMessageAt(conversationId, saved.createdAt);

        // Resposta "como responsável" libera vaga na fila (sai de Entrada
        // no volume do consultor) — igual ao POST manual do inbox.
        // NÃO chama stopAutomationsAfterHumanReply: o fluxo deve continuar.
        if (author.asHuman) {
          void import("@/services/distribution/pending")
            .then((m) =>
              m.scheduleProcessPendingDistributionQueue({
                trigger: "capacity_released",
                delayMs: 400,
                userId: author.userId ?? null,
              }),
            )
            .catch(() => {});
        }

        publishNewMessage({
          organizationId: getOrgIdOrNull(),
          conversationId,
          contactId: rt.contactId,
          direction: "out",
          content: sentContent,
          timestamp: saved.createdAt,
        });

        if (resolveFailureGotoStepId(cfg)) {
          await awaitMetaDeliveryVerdict(saved.id, "send_whatsapp_message");
        }
      }

      // "Sem resposta": pausa só se o destino for distinto de "Enviado"
      // (mesmo destino = Finalizar em ambos → segue e encerra).
      if (shouldPauseAfterSendForTimeout(cfg, rt.nextStepType)) {
        const rawTimeout = readNumber(cfg, "timeoutMs");
        const timeoutMs =
          rawTimeout && rawTimeout > 0 ? rawTimeout : DEFAULT_WAIT_TIMEOUT_MS;
        return pauseAwaitingReply(cfg, rt, timeoutMs);
      }

      return {};
    }

    case "send_product": {
      const productId = readString(cfg, "productId")?.trim();
      if (!productId) throw new Error("send_product: productId obrigatório");

      // findFirst (não findUnique) para respeitar o escopo de org do
      // Prisma extension — evita vazar produto de outra organização.
      const product = await prisma.product.findFirst({
        where: { id: productId },
        select: { id: true, name: true, description: true, sku: true, price: true, unit: true },
      });
      if (!product) throw new Error(`send_product: produto ${productId} não encontrado`);

      // Preço/canal escolhidos na config (curso multi-preço). Sem isso, usa product.price.
      const basePrice = readNumber(cfg, "unitPrice") ?? Number(product.price ?? 0);
      const discountPct = Math.min(
        100,
        Math.max(0, readNumber(cfg, "discountPercent") ?? 0),
      );
      const priceNumber = basePrice * (1 - discountPct / 100);
      const priceLabel = `R$ ${priceNumber.toFixed(2).replace(".", ",")}`;
      const channel = readString(cfg, "channel")?.trim() || "";
      const produtoVars = {
        produto: {
          nome: product.name ?? "",
          preco: priceLabel,
          preco_numero: priceNumber,
          preco_base: basePrice,
          desconto: discountPct,
          canal: channel,
          sku: product.sku ?? "",
          descricao: product.description ?? "",
          unidade: product.unit ?? "",
        },
      };

      // Texto vazio → resumo padrão do produto. Texto preenchido → o operador
      // controla 100% do conteúdo, usando {{produto.*}} e variáveis de contexto.
      const contentRaw = readString(cfg, "content")?.trim();
      const content =
        contentRaw && contentRaw.length > 0
          ? contentRaw
          : [
              `*${product.name ?? "Produto"}*`,
              product.description ? product.description : null,
              channel ? `Canal: ${channel}` : null,
              `Valor: ${priceLabel}`,
            ]
              .filter(Boolean)
              .join("\n");

      const existingVars = asRecord((cfg as Record<string, unknown>)["__variables"]) ?? {};

      // Reaproveita TODO o fluxo de send_whatsapp_message (resolução de
      // conexão, envio Meta, fallback de template, persistência + SSE).
      return executeStep(
        "send_whatsapp_message",
        {
          ...cfg,
          content,
          __variables: { ...existingVars, ...produtoVars },
        },
        rt,
      );
    }

    case "send_whatsapp_template": {
      const cfgPhone = readString(cfg, "phone")?.trim() || "";
      const phoneRaw = cfgPhone || rt.contact?.phone || "";
      const digits = phoneRaw.replace(/\D/g, "");
      const to = digits.length >= 8 ? digits : undefined;
      const cfgRecipient = readString(cfg, "recipient")?.trim() || "";
      const recipient =
        cfgRecipient || rt.contact?.whatsappBsuid?.trim() || undefined;
      const templateName = readString(cfg, "templateName");
      const langCode = readString(cfg, "languageCode") ?? "pt_BR";
      log.debug(
        { contactId: rt.contactId ?? null, hasTemplateName: !!templateName, langCode, hasPhone: !!to, hasBsuid: !!recipient },
        "Enviando template",
      );
      if (!templateName) {
        throw new Error(
          `send_whatsapp_template: templateName obrigatório; hasPhone=${!!to} hasBsuid=${!!recipient}`,
        );
      }
      if (!to && !recipient) {
        throw new MetaSendFailureError(
          `send_whatsapp_template: sem destino — to=— bsuid=— templateName=${templateName}`,
        );
      }

      const tplChannelId = await resolveSessionOutboundChannelId(cfg, rt);
      let tplConversationId: string | undefined;
      if (rt.contactId) {
        const conv = await resolveStepSendConv(rt, tplChannelId);
        tplConversationId = conv?.id;
        if (tplConversationId) {
          bindRuntimeToSendConversation(rt, tplConversationId);
        }
      }
      const tplMetaClient = await resolveAutomationMetaClient({
        automationId: rt.automationId,
        conversationId: tplConversationId,
        contactId: rt.contactId ?? null,
        dealId: rt.dealId ?? null,
        channelId: tplChannelId,
      });
      rt.activeChannelId = tplChannelId;
      if (!tplMetaClient.configured) {
        throw await metaNotConfiguredError(tplMetaClient, "send_whatsapp_template");
      }

      const tplChannelRow = tplChannelId
        ? await prisma.channel.findUnique({
            where: { id: tplChannelId },
            select: { name: true, phoneNumber: true },
          })
        : null;
      const tplChannelLabel = formatOutboundChannelLabel(tplChannelRow);

      let enrichFlowToken: string | null = null;
      let tplExternalId: string | null = null;
      let tplSavedMessageId: string | null = null;
      let tplConfigId: string | null = null;
      let tplCategory: string | null = null;
      let tplBodyFromDb: string | null = null;
      let templateGraphId: string | null = null;

      const tplFlowVars = asRecord(cfg["__variables"]) ?? undefined;
      const rawComponents = await interpolateTemplateComponents(
        Array.isArray(cfg["components"]) ? (cfg["components"] as unknown[]) : undefined,
        rt,
        tplFlowVars,
      );

      try {
        const gidRow = await prisma.whatsAppTemplateConfig.findFirst({
          where: { metaTemplateName: templateName },
          select: { id: true, metaTemplateId: true, bodyPreview: true, category: true },
        });
        templateGraphId = gidRow?.metaTemplateId?.trim() || null;
        tplConfigId = gidRow?.id ?? null;
        tplCategory = gidRow?.category ?? null;
        tplBodyFromDb = gidRow?.bodyPreview?.trim() || null;
      } catch {
        /* ignore */
      }

      const cfgBody = readString(cfg, "bodyPreview")?.trim() || null;
      const rawBody = cfgBody || tplBodyFromDb;
      const renderedBody = rawBody
        ? renderTemplatePreview(
            rawBody,
            templateVariablesOfComponent(templateVariablesFromSendComponents(rawComponents), "body"),
          ) || rawBody
        : null;
      const resolvedBody =
        renderedBody && tplFlowVars
          ? interpolateVariables(renderedBody, tplFlowVars)
          : renderedBody;

      // Token que sobrou no corpo APROVADO do template não é variável da
      // Meta — ela manda o texto do jeito que está cadastrado e o aluno
      // recebe `{{dealCustomFields.x}}` cru. Nada que o CRM interpole aqui
      // muda isso; o template precisa ser recadastrado com `{{1}}`/`{{2}}`.
      const leftoverTplTokens = resolvedBody
        ? [...new Set(resolvedBody.match(/\{\{[^}]+\}\}/g) ?? [])]
        : [];
      if (leftoverTplTokens.length > 0) {
        log.warn(
          `send_whatsapp_template "${templateName}": o corpo aprovado na Meta contém ${leftoverTplTokens.join(", ")} como TEXTO FIXO (sem parâmetro correspondente). O contato vai receber o token literal — recadastre o template usando {{1}}, {{2}}… e preencha os valores no passo.`,
        );
      }
      let tplContent = buildOutboundTemplateMessageContent(
        templateName,
        "generic",
        tplCategory,
        resolvedBody,
        {
          bodyText: resolvedBody,
          buttons: buttonLabelsFromConfig(cfg.buttons),
        },
      );
      try {
        // Botão URL dinâmico: a Meta recusa sufixo vazio com 132000, que não
        // diz qual campo faltou. Falha aqui, nomeando o token do CRM.
        assertTemplateButtonParamsFilled(
          templateName,
          Array.isArray(cfg["components"]) ? (cfg["components"] as unknown[]) : undefined,
          rawComponents,
        );
        const flowToken = readString(cfg, "flowToken") ?? null;
        const fad = cfg["flowActionData"];
        const flowActionData =
          fad && typeof fad === "object" && !Array.isArray(fad)
            ? (fad as Record<string, unknown>)
            : null;
        const enrichTpl = await enrichTemplateComponentsForFlowSend(tplMetaClient, {
          templateName,
          languageCode: langCode,
          components: rawComponents,
          flowToken,
          flowActionData,
          templateGraphId,
        });
        enrichFlowToken =
          typeof enrichTpl.flowToken === "string" && enrichTpl.flowToken.trim()
            ? enrichTpl.flowToken.trim()
            : null;
        // `cfg.buttons` costuma vir vazio e o `bodyPreview` não traz cabeçalho
        // nem botões: a bolha do CRM mostrava menos do que o lead recebeu.
        // O texto gravado sai do template aprovado que o enriquecimento já
        // achou para ESTE canal. O `templateGraphId` salvo pode ser de outra
        // WABA (mesmo nome em dois números): o GET por ID falha e a definição
        // vem da listagem por nome.
        if (enrichTpl.definitionComponents?.length) {
          const full = templateChatContentFromGraph(
            { components: enrichTpl.definitionComponents },
            {
              templateName,
              category: tplCategory,
              variables: templateVariablesFromSendComponents(rawComponents),
            },
          );
          if (full) tplContent = tplFlowVars ? interpolateVariables(full, tplFlowVars) : full;
        }

        const headerMediaUrlRaw = readString(cfg, "headerMediaUrl")?.trim() || null;
        // Mesma origem da campanha: token `{{dealCustomFields.x}}` vira a URL
        // deste contato. URL fixa e upload interno seguem sem interpolar.
        let headerMediaUrlCfg = headerMediaUrlRaw;
        if (headerMediaUrlCfg?.includes("{{")) {
          const resolved = (
            await interpolateMessageVariables(headerMediaUrlCfg, rt, tplFlowVars)
          ).trim();
          if (!resolved || /\{\{/.test(resolved)) {
            throw new TemplateHeaderMediaError(
              `send_whatsapp_template: a URL da mídia do cabeçalho ficou vazia ao resolver ${headerMediaUrlRaw}. O campo do CRM precisa ter a URL HTTPS da mídia deste contato.`,
            );
          }
          headerMediaUrlCfg = resolved;
        }
        const headerMediaTypeCfg = readString(cfg, "headerMediaType")?.trim().toLowerCase();
        const finalTplComponents = await injectTemplateHeaderMediaComponent(tplMetaClient, {
          templateName,
          languageCode: langCode,
          templateGraphId,
          components: enrichTpl.components,
          headerMediaUrl: headerMediaUrlCfg,
          headerMediaType:
            headerMediaTypeCfg === "image" || headerMediaTypeCfg === "video" || headerMediaTypeCfg === "document"
              ? headerMediaTypeCfg
              : null,
        });

        const tplResult = await tplMetaClient.sendTemplate(
          to,
          templateName,
          langCode,
          finalTplComponents,
          recipient,
        );
        tplExternalId = tplResult?.messages?.[0]?.id ?? null;
      } catch (sendErr) {
        const classified = classifyMetaSendFailure(sendErr);
        if (!classified) throw sendErr;
        const code = metaGraphCodeOf(sendErr) ?? metaGraphCodeOf(classified);
        const outboundErr =
          code === 132001
            ? new MetaSendFailureError(
                `O template "${templateName}" não está aprovado na WABA do canal ${tplChannelLabel}. O envio não usa outro número.`,
                sendErr,
              )
            : classified;
        log.error(`Envio template falhou (contato=${rt.contactId ?? "—"}): ${outboundErr.message}`);
        await persistFailedAutomationOutbound({
          conversationId: tplConversationId,
          content: tplContent,
          messageType: "template",
          senderName: rt.automationName ?? "Automação",
          triggeredByName: rt.triggeredByName,
          error: outboundErr,
          channelId: tplChannelId,
        });
        throw outboundErr;
      }

      if (tplConversationId) {
        const saved = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId: tplConversationId,
            content: tplContent,
            direction: "out",
            messageType: "template",
            senderName: rt.automationName ?? "Automação", authorType: "bot", ...(rt.triggeredByName ? { triggeredByName: rt.triggeredByName } : {}),
            externalId: tplExternalId,
            ...(enrichFlowToken ? { flowToken: enrichFlowToken } : {}),
            ...(tplConfigId ? { templateConfigId: tplConfigId } : {}),
            ...(tplChannelId ? { channelId: tplChannelId } : {}),
          }),
        });
        void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);

        await prisma.conversation.update({
          where: { id: tplConversationId },
          data: {
            updatedAt: new Date(),
            ...(await botOutboundReplyMark()),
          },
        }).catch(() => {});
        await touchAutomationLastMessageAt(tplConversationId, saved.createdAt);

        publishNewMessage({
          organizationId: getOrgIdOrNull(),
          conversationId: tplConversationId,
          contactId: rt.contactId,
          direction: "out",
          content: tplContent,
          timestamp: saved.createdAt,
        });
        tplSavedMessageId = saved.id;
      }

      if (tplSavedMessageId && resolveFailureGotoStepId(cfg)) {
        await awaitMetaDeliveryVerdict(tplSavedMessageId, "send_whatsapp_template");
      }

      // Pausa quando:
      //  1) há botões com `gotoStepId` (clique volta pelo webhook), ou
      //  2) "Sem resposta" aponta pra destino ≠ "Enviado".
      // Sem nenhum dos dois, segue linear (comportamento antigo).
      const tplButtons = Array.isArray(cfg.buttons)
        ? (cfg.buttons as { gotoStepId?: string }[])
        : [];
      const tplHasRouting = tplButtons.some(
        (b) => typeof b?.gotoStepId === "string" && b.gotoStepId.trim() !== "",
      );
      const tplHasTimeout = shouldPauseAfterSendForTimeout(cfg, rt.nextStepType);
      const nextOwnsWait = nextStepOwnsReplyWait(rt.nextStepType);
      if ((tplHasRouting || tplHasTimeout) && !nextOwnsWait) {
        const rawTimeout = readNumber(cfg, "timeoutMs");
        const tplTimeoutMs =
          tplHasTimeout
            ? rawTimeout && rawTimeout > 0
              ? rawTimeout
              : DEFAULT_WAIT_TIMEOUT_MS
            : rawTimeout;
        return pauseAwaitingReply(cfg, rt, tplTimeoutMs);
      }

      // O próximo passo é a espera do botão/resposta. Fechar aqui fazia o
      // clique abrir ticket novo e cair no inicio-pipe em vez de seguir
      // o ramo desta automação.
      if (rt.event === "campaign_trigger" && tplConversationId && !nextOwnsWait) {
        await maybeResolveUnansweredOutboundTicket(tplConversationId).catch(
          () => {},
        );
      }

      return {};
    }

    case "send_whatsapp_media": {
      const phoneRaw = readString(cfg, "phone")?.trim() || rt.contact?.phone || "";
      const digits = phoneRaw.replace(/\D/g, "");
      const to = digits.length >= 8 ? digits : undefined;
      const recipient = readString(cfg, "recipient")?.trim() || rt.contact?.whatsappBsuid?.trim() || undefined;
      if (!to && !recipient) {
        throw new MetaSendFailureError("send_whatsapp_media: sem destino");
      }

      const mediaType = readString(cfg, "mediaType") ?? "image";
      const mediaUrl = readString(cfg, "mediaUrl");
      if (!mediaUrl) throw new Error("send_whatsapp_media: mediaUrl obrigatória");
      const caption = readString(cfg, "caption") ?? "";
      const filename = readString(cfg, "filename") ?? "";

      const mediaChannelId = await resolveSessionOutboundChannelId(cfg, rt);
      let mediaConversationId: string | undefined;
      if (rt.contactId) {
        const conv = await resolveStepSendConv(rt, mediaChannelId);
        mediaConversationId = conv?.id;
      }
      const mediaMetaClient = await resolveAutomationMetaClient({
        automationId: rt.automationId,
        conversationId: mediaConversationId,
        contactId: rt.contactId ?? null,
        dealId: rt.dealId ?? null,
        channelId: mediaChannelId,
      });
      rt.activeChannelId = mediaChannelId;
      if (!mediaMetaClient.configured) {
        throw await metaNotConfiguredError(mediaMetaClient, "send_whatsapp_media");
      }

      let sendResult: { messages: Array<{ id: string }> };
      let displayContent: string;

      try {
        // PR 1.3: `/api/storage/...` e `/uploads/...`. Worker sem o volume
        // da API busca no peer (CRON_SECRET) e faz upload Meta por media id.
        const { isOrgOwnedStorageUrl, readStoredMediaForSend } = await import(
          "@/lib/storage/read-for-send"
        );
        const isLocalFile = isOrgOwnedStorageUrl(mediaUrl);

        if (isLocalFile) {
          const stored = await readStoredMediaForSend(mediaUrl);
          if (!stored) {
            throw new MetaSendFailureError(
              `send_whatsapp_media: arquivo nao encontrado em storage (${mediaUrl})`,
            );
          }
          const buffer = stored.buffer;
          const mimeType = stored.mimeType;
          const resolvedFileName = stored.fileName;

          const fName = filename || resolvedFileName;
          let mType = mediaType as "image" | "audio" | "video" | "document";
          let uploadBuffer = buffer;
          let uploadMime = mimeType;
          let uploadName = fName;
          let sendAsVoice = false;

          if (mType === "audio") {
            const { prepareWhatsAppAudio, guessInputExt, metaCloudAudioUploadBlocked } =
              await import("@/lib/audio-convert");
            const prepared = await prepareWhatsAppAudio(
              buffer,
              guessInputExt(mimeType),
              fName,
            );
            if (!prepared.ok) {
              throw new MetaSendFailureError(
                `send_whatsapp_media: falha ao preparar áudio — ${prepared.reason}`,
              );
            }
            const blocked = metaCloudAudioUploadBlocked(prepared.payload);
            if (blocked) {
              throw new MetaSendFailureError(`send_whatsapp_media: ${blocked}`);
            }
            uploadBuffer = prepared.payload.buffer;
            uploadMime = prepared.payload.mime;
            uploadName = prepared.payload.fileName;
            sendAsVoice = prepared.payload.voice;
            if (prepared.payload.delivery === "document") mType = "document";
          }

          const metaMediaId = await mediaMetaClient.uploadMedia(uploadBuffer, uploadMime, uploadName);
          // filename só para document — image/video/audio a Meta rejeita (#100).
          const sendFileName = mType === "document" ? uploadName : undefined;
          sendResult = await mediaMetaClient.sendMediaById(
            to,
            metaMediaId,
            mType,
            caption || undefined,
            sendFileName,
            sendAsVoice,
            recipient,
          );
          displayContent = caption || fName || `[${mediaType}]`;
        } else {
          switch (mediaType) {
            case "video":
              sendResult = await mediaMetaClient.sendVideo(to, mediaUrl, caption || undefined, recipient);
              displayContent = caption || "[Vídeo]";
              break;
            case "audio":
              sendResult = await mediaMetaClient.sendAudio(to, mediaUrl, recipient);
              displayContent = "[Áudio]";
              break;
            case "document":
              sendResult = await mediaMetaClient.sendDocument(to, mediaUrl, filename || "documento", caption || undefined, recipient);
              displayContent = caption || filename || "[Documento]";
              break;
            default:
              sendResult = await mediaMetaClient.sendImage(to, mediaUrl, caption || undefined, recipient);
              displayContent = caption || "[Imagem]";
              break;
          }
        }
      } catch (sendErr) {
        const classified = classifyMetaSendFailure(sendErr);
        if (!classified) throw sendErr;
        log.error(`Envio mídia falhou (contato=${rt.contactId ?? "—"}): ${classified.message}`);
        await persistFailedAutomationOutbound({
          conversationId: mediaConversationId,
          content: caption || filename || `[${mediaType}]`,
          messageType: mediaType,
          senderName: rt.automationName ?? "Automação",
          triggeredByName: rt.triggeredByName,
          error: classified,
          mediaUrl,
          channelId: mediaChannelId,
        });
        throw classified;
      }

      const mediaExternalId = sendResult.messages?.[0]?.id ?? null;

      if (mediaConversationId) {
        const saved = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId: mediaConversationId,
            content: displayContent,
            direction: "out",
            messageType: mediaType,
            senderName: rt.automationName ?? "Automação", authorType: "bot", ...(rt.triggeredByName ? { triggeredByName: rt.triggeredByName } : {}),
            externalId: mediaExternalId,
            mediaUrl,
            ...(mediaChannelId ? { channelId: mediaChannelId } : {}),
          }),
        });
        void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
        await touchAutomationLastMessageAt(mediaConversationId, saved.createdAt);
        publishNewMessage({
          organizationId: getOrgIdOrNull(),
          conversationId: mediaConversationId,
          contactId: rt.contactId,
          direction: "out",
          content: displayContent,
        });

        if (resolveFailureGotoStepId(cfg)) {
          await awaitMetaDeliveryVerdict(saved.id, "send_whatsapp_media");
        }
      }

      return {};
    }

    case "send_whatsapp_interactive": {
      const phoneRaw = readString(cfg, "phone")?.trim() || rt.contact?.phone || "";
      const digits = phoneRaw.replace(/\D/g, "");
      const to = digits.length >= 8 ? digits : undefined;
      const recipient = readString(cfg, "recipient")?.trim() || rt.contact?.whatsappBsuid?.trim() || undefined;
      if (!to && !recipient) {
        throw new MetaSendFailureError("send_whatsapp_interactive: sem destino");
      }

      const interactiveVars = (cfg as Record<string, unknown>)["__variables"] as Record<string, unknown> | undefined;
      const bodyRaw = readString(cfg, "body");
      if (!bodyRaw) throw new Error("send_whatsapp_interactive: body obrigatório");
      const body = await interpolateMessageVariables(bodyRaw, rt, interactiveVars);

      const rawButtons = Array.isArray(cfg.buttons) ? cfg.buttons as { id?: string; title?: string; text?: string; gotoStepId?: string }[] : [];
      if (rawButtons.length === 0) throw new Error("send_whatsapp_interactive: pelo menos 1 botão obrigatório");
      const asList = rawButtons.length > 3;
      const buttons = rawButtons.slice(0, asList ? 10 : 3).map((b, i) => ({
        id: b.id || `btn_${i}`,
        title: (b.title || b.text || `Opção ${i + 1}`).slice(0, asList ? 24 : 20),
      }));

      const headerRaw = readString(cfg, "header");
      const footerRaw = readString(cfg, "footer");
      const header = headerRaw ? await interpolateMessageVariables(headerRaw, rt, interactiveVars) : headerRaw;
      const footer = footerRaw ? await interpolateMessageVariables(footerRaw, rt, interactiveVars) : footerRaw;

      const btnLabels = buttons.map((b) => b.title).join(", ");
      const displayContent = asList
        ? `${body}\n[Lista: ${btnLabels}]`
        : `${body}\n[Botões: ${btnLabels}]`;

      const interactiveChannelId = await resolveSessionOutboundChannelId(cfg, rt);
      let conversationId: string | undefined;
      if (rt.contactId) {
        const conv = await resolveStepSendConv(rt, interactiveChannelId);
        conversationId = conv?.id;
      }
      const interactiveMetaClient = await resolveAutomationMetaClient({
        automationId: rt.automationId,
        conversationId,
        contactId: rt.contactId ?? null,
        dealId: rt.dealId ?? null,
        channelId: interactiveChannelId,
      });
      rt.activeChannelId = interactiveChannelId;
      if (!interactiveMetaClient.configured) {
        throw await metaNotConfiguredError(interactiveMetaClient, "send_whatsapp_interactive");
      }

      let externalId: string | null = null;
      try {
        const sendResult = asList
          ? await interactiveMetaClient.sendInteractiveList(
              to,
              body,
              (
                (readString(cfg, "button")
                  ? await interpolateMessageVariables(readString(cfg, "button")!, rt, interactiveVars)
                  : "Ver opções")
              ).slice(0, 20),
              [
                {
                  title: readString(cfg, "sectionTitle")?.trim()
                    ? (await interpolateMessageVariables(readString(cfg, "sectionTitle")!, rt, interactiveVars)).trim() || null
                    : null,
                  rows: buttons.map((b) => ({ id: b.id, title: b.title })),
                },
              ],
              header,
              footer,
              recipient,
            )
          : await interactiveMetaClient.sendInteractiveButtons(to, body, buttons, header, footer, recipient);
        externalId = sendResult.messages?.[0]?.id ?? null;
      } catch (sendErr) {
        const classified = classifyMetaSendFailure(sendErr) ?? toMetaSendFailure(sendErr);
        log.error(`Envio WhatsApp interativo falhou (contato=${rt.contactId ?? "—"}): ${classified.message}`);
        await persistFailedAutomationOutbound({
          conversationId,
          content: displayContent,
          messageType: "interactive",
          senderName: rt.automationName ?? "Automação",
          triggeredByName: rt.triggeredByName,
          error: classified,
          channelId: interactiveChannelId,
        });
        throw classified;
      }

      if (conversationId) {
        const saved = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId,
            content: displayContent,
            direction: "out",
            messageType: "interactive",
            senderName: rt.automationName ?? "Automação", authorType: "bot", ...(rt.triggeredByName ? { triggeredByName: rt.triggeredByName } : {}),
            externalId,
            sendStatus: "sent",
            ...(interactiveChannelId ? { channelId: interactiveChannelId } : {}),
          }),
        });
        void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
        await touchAutomationLastMessageAt(conversationId, saved.createdAt);
        publishNewMessage({
          organizationId: getOrgIdOrNull(),
          conversationId,
          contactId: rt.contactId ?? undefined,
          direction: "out",
          content: displayContent,
        });

        if (resolveFailureGotoStepId(cfg)) {
          await awaitMetaDeliveryVerdict(saved.id, "send_whatsapp_interactive");
        }
      }

      const stepId = (cfg as Record<string, unknown>).__stepId as string | undefined;
      // Safety fallback: steps antigos criados antes do campo timeoutMs
      // existir no editor não pausam para sempre — se ninguém responder em
      // 24h o contexto é liberado pela varredura de timeout.
      const INTERACTIVE_DEFAULT_TIMEOUT_MS = 86_400_000;
      const rawTimeout = readNumber(cfg, "timeoutMs");
      const interactiveTimeoutMs = rawTimeout && rawTimeout > 0 ? rawTimeout : INTERACTIVE_DEFAULT_TIMEOUT_MS;
      // Aguardar resposta logo depois e nenhum botão com aresta própria:
      // segue para ele, que dona o timer e o "não responde".
      if (
        menuHandsWaitToNextStep({
          nextStepType: rt.nextStepType,
          options: rawButtons,
          elseGotoStepId: readString(cfg, "elseGotoStepId"),
        })
      ) {
        return {};
      }
      if (stepId && rt.contactId) {
        await persistPausedContext(rt, stepId, interactiveTimeoutMs);
      }

      return { skipRemaining: true };
    }

    case "send_whatsapp_list": {
      const phoneRaw = readString(cfg, "phone")?.trim() || rt.contact?.phone || "";
      const digits = phoneRaw.replace(/\D/g, "");
      const to = digits.length >= 8 ? digits : undefined;
      const recipient =
        readString(cfg, "recipient")?.trim() || rt.contact?.whatsappBsuid?.trim() || undefined;
      if (!to && !recipient) {
        throw new MetaSendFailureError("send_whatsapp_list: sem destino");
      }

      const listVars = (cfg as Record<string, unknown>)["__variables"] as
        | Record<string, unknown>
        | undefined;
      const bodyRaw = readString(cfg, "body");
      if (!bodyRaw) throw new Error("send_whatsapp_list: body obrigatório");
      const body = await interpolateMessageVariables(bodyRaw, rt, listVars);

      const buttonRaw = readString(cfg, "button") || "";
      const buttonInterpolated = await interpolateMessageVariables(buttonRaw, rt, listVars);
      const buttonLabel = (buttonInterpolated.trim() || "Ver opções").slice(0, 20);

      const sectionTitleRaw = readString(cfg, "sectionTitle");
      const sectionTitle = sectionTitleRaw?.trim()
        ? (await interpolateMessageVariables(sectionTitleRaw, rt, listVars)).trim() || null
        : null;

      const rawRows = Array.isArray(cfg.rows)
        ? (cfg.rows as {
            id?: string;
            title?: string;
            description?: string;
            gotoStepId?: string;
          }[])
        : [];
      const rows = await Promise.all(
        rawRows.slice(0, 10).map(async (r, i) => {
          const titleRaw = r.title || `Opção ${i + 1}`;
          const title = (await interpolateMessageVariables(titleRaw, rt, listVars)).slice(0, 24);
          const descRaw = r.description?.trim();
          const description = descRaw
            ? (await interpolateMessageVariables(descRaw, rt, listVars)).trim().slice(0, 72) || null
            : null;
          return {
            id: (r.id || `row_${i}`).slice(0, 200),
            title,
            description,
          };
        }),
      );
      if (rows.length === 0) {
        throw new Error("send_whatsapp_list: pelo menos 1 item obrigatório");
      }

      const headerRaw = readString(cfg, "header");
      const footerRaw = readString(cfg, "footer");
      const header = headerRaw
        ? await interpolateMessageVariables(headerRaw, rt, listVars)
        : headerRaw;
      const footer = footerRaw
        ? await interpolateMessageVariables(footerRaw, rt, listVars)
        : footerRaw;

      const rowLabels = rows.map((r) => r.title).join(", ");
      const displayContent = `${body}\n[Lista: ${rowLabels}]`;

      const listChannelId = await resolveSessionOutboundChannelId(cfg, rt);
      let conversationId: string | undefined;
      if (rt.contactId) {
        const conv = await resolveStepSendConv(rt, listChannelId);
        conversationId = conv?.id;
      }
      const listMetaClient = await resolveAutomationMetaClient({
        automationId: rt.automationId,
        conversationId,
        contactId: rt.contactId ?? null,
        dealId: rt.dealId ?? null,
        channelId: listChannelId,
      });
      rt.activeChannelId = listChannelId;
      if (!listMetaClient.configured) {
        throw await metaNotConfiguredError(listMetaClient, "send_whatsapp_list");
      }

      const sections = [
        {
          title: sectionTitle,
          rows,
        },
      ];

      let externalId: string | null = null;
      try {
        const sendResult = await listMetaClient.sendInteractiveList(
          to,
          body,
          buttonLabel,
          sections,
          header,
          footer,
          recipient,
        );
        externalId = sendResult.messages?.[0]?.id ?? null;
      } catch (sendErr) {
        const classified = classifyMetaSendFailure(sendErr) ?? toMetaSendFailure(sendErr);
        log.error(
          `Envio WhatsApp lista falhou (contato=${rt.contactId ?? "—"}): ${classified.message}`,
        );
        await persistFailedAutomationOutbound({
          conversationId,
          content: displayContent,
          messageType: "interactive",
          senderName: rt.automationName ?? "Automação",
          triggeredByName: rt.triggeredByName,
          error: classified,
          channelId: listChannelId,
        });
        throw classified;
      }

      if (conversationId) {
        const saved = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId,
            content: displayContent,
            direction: "out",
            messageType: "interactive",
            senderName: rt.automationName ?? "Automação",
            authorType: "bot",
            ...(rt.triggeredByName ? { triggeredByName: rt.triggeredByName } : {}),
            externalId,
            sendStatus: "sent",
            ...(listChannelId ? { channelId: listChannelId } : {}),
          }),
        });
        void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
        await touchAutomationLastMessageAt(conversationId, saved.createdAt);
        publishNewMessage({
          organizationId: getOrgIdOrNull(),
          conversationId,
          contactId: rt.contactId ?? undefined,
          direction: "out",
          content: displayContent,
        });

        if (resolveFailureGotoStepId(cfg)) {
          await awaitMetaDeliveryVerdict(saved.id, "send_whatsapp_list");
        }
      }

      const stepId = (cfg as Record<string, unknown>).__stepId as string | undefined;
      const LIST_DEFAULT_TIMEOUT_MS = 86_400_000;
      const rawTimeout = readNumber(cfg, "timeoutMs");
      const listTimeoutMs =
        rawTimeout && rawTimeout > 0 ? rawTimeout : LIST_DEFAULT_TIMEOUT_MS;
      // Mesma regra dos botões: sem opção com aresta própria, o Aguardar
      // resposta seguinte dona a espera.
      if (
        menuHandsWaitToNextStep({
          nextStepType: rt.nextStepType,
          options: rawRows,
          elseGotoStepId: readString(cfg, "elseGotoStepId"),
        })
      ) {
        return {};
      }
      if (stepId && rt.contactId) {
        await persistPausedContext(rt, stepId, listTimeoutMs);
      }

      return { skipRemaining: true };
    }

    case "send_whatsapp_flow": {
      const phoneRaw = readString(cfg, "phone")?.trim() || rt.contact?.phone || "";
      const digits = phoneRaw.replace(/\D/g, "");
      const to = digits.length >= 8 ? digits : undefined;
      const recipient =
        readString(cfg, "recipient")?.trim() || rt.contact?.whatsappBsuid?.trim() || undefined;
      if (!to && !recipient) {
        throw new MetaSendFailureError("send_whatsapp_flow: sem destino");
      }

      const templateName = readString(cfg, "templateName")?.trim() || "";
      const flowDefId = readString(cfg, "flowDefinitionId")?.trim() || "";
      if (!templateName && !flowDefId) {
        throw new Error("send_whatsapp_flow: formulário ou template com botão Flow obrigatório");
      }
      const flow = flowDefId && !templateName ? await getPublishedFlowForSend(flowDefId) : null;
      if (!templateName && !flow) {
        throw new MetaSendFailureError(
          "send_whatsapp_flow: formulário não encontrado ou ainda não publicado na Meta",
        );
      }

      const flowVars = (cfg as Record<string, unknown>)["__variables"] as
        | Record<string, unknown>
        | undefined;
      const flowChannelId = await resolveSessionOutboundChannelId(cfg, rt);
      let conversationId: string | undefined;
      if (rt.contactId) {
        const conv = await resolveStepSendConv(rt, flowChannelId);
        conversationId = conv?.id;
      }
      const flowMetaClient = await resolveAutomationMetaClient({
        automationId: rt.automationId,
        conversationId,
        contactId: rt.contactId ?? null,
        dealId: rt.dealId ?? null,
        channelId: flowChannelId,
      });
      rt.activeChannelId = flowChannelId;
      if (!flowMetaClient.configured) {
        throw await metaNotConfiguredError(flowMetaClient, "send_whatsapp_flow");
      }

      let flowToken: string = randomUUID();
      let externalId: string | null = null;
      let displayContent = "";
      let outboundType: "interactive" | "template" = "interactive";
      let awaitingMetaFlowId = flow?.metaFlowId ?? "";
      let awaitingFlowName = flow?.name ?? "";
      let flowTemplateConfigId: string | null = null;

      if (templateName) {
        const langCode = readString(cfg, "languageCode")?.trim() || "pt_BR";
        const tplRow = await prisma.whatsAppTemplateConfig.findFirst({
          where: { metaTemplateName: templateName },
          select: {
            id: true,
            metaTemplateId: true,
            bodyPreview: true,
            category: true,
            flowId: true,
            buttonTypes: true,
            label: true,
          },
        });
        flowTemplateConfigId = tplRow?.id ?? null;
        awaitingMetaFlowId = tplRow?.flowId?.trim() || "";
        awaitingFlowName = tplRow?.label?.trim() || templateName;
        displayContent = buildOutboundTemplateMessageContent(
          templateName,
          "generic",
          tplRow?.category ?? null,
          tplRow?.bodyPreview?.trim() || null,
          { bodyText: tplRow?.bodyPreview?.trim() || null, buttons: [] },
        );
        outboundType = "template";
        try {
          if (tplRow && !flowTemplateRowHasFlowButton(tplRow)) {
            throw new MetaSendFailureError(
              `send_whatsapp_flow: o template "${templateName}" não tem botão Flow.`,
            );
          }
          const enrichTpl = await enrichTemplateComponentsForFlowSend(flowMetaClient, {
            templateName,
            languageCode: langCode,
            components: [],
            flowToken,
            templateGraphId: tplRow?.metaTemplateId?.trim() || null,
          });
          const enrichedToken = enrichTpl.flowToken?.trim();
          if (!enrichedToken) {
            throw new MetaSendFailureError(
              `send_whatsapp_flow: o template "${templateName}" não tem botão Flow aprovado neste canal.`,
            );
          }
          flowToken = enrichedToken;
          const tplResult = await flowMetaClient.sendTemplate(
            to,
            templateName,
            langCode,
            enrichTpl.components,
            recipient,
          );
          externalId = tplResult?.messages?.[0]?.id ?? null;
        } catch (sendErr) {
          const classified = isMetaFlowEnrichError(sendErr)
            ? new MetaSendFailureError(
                `send_whatsapp_flow: o template "${templateName}" não tem botão Flow aprovado neste canal.`,
                sendErr,
              )
            : (classifyMetaSendFailure(sendErr) ?? toMetaSendFailure(sendErr));
          log.error(
            `Envio de template Flow falhou (contato=${rt.contactId ?? "—"}): ${classified.message}`,
          );
          await persistFailedAutomationOutbound({
            conversationId,
            content: displayContent || templateName,
            messageType: "template",
            senderName: rt.automationName ?? "Automação",
            triggeredByName: rt.triggeredByName,
            error: classified,
            channelId: flowChannelId,
          });
          throw classified;
        }
      } else if (flow) {
        const bodyRaw = readString(cfg, "body")?.trim() || "Preencha o formulário abaixo.";
        const body = await interpolateMessageVariables(bodyRaw, rt, flowVars);
        const ctaRaw = readString(cfg, "flowCta")?.trim() || "Abrir formulário";
        const flowCta = await interpolateMessageVariables(ctaRaw, rt, flowVars);
        const headerRaw = readString(cfg, "header");
        const footerRaw = readString(cfg, "footer");
        const header = headerRaw
          ? await interpolateMessageVariables(headerRaw, rt, flowVars)
          : headerRaw;
        const footer = footerRaw
          ? await interpolateMessageVariables(footerRaw, rt, flowVars)
          : footerRaw;
        displayContent = `${body}\n[Flow: ${flowCta}]`;
        try {
          if (conversationId) {
            const conv = await prisma.conversation.findUnique({
              where: { id: conversationId },
              select: { lastInboundAt: true },
            });
            if (!sessionFlowWindowOpen(conv?.lastInboundAt)) {
              throw new MetaSendFailureError(
                "Fora da janela de 24h. Use um template aprovado com botão Flow.",
              );
            }
          }
          const { result: sendResult, flowId: sentFlowId } = await sendFlowWithWabaFallback(
            {
              organizationId: (await resolveRuntimeOrgId(rt)) ?? "",
              metaFlowId: flow.metaFlowId,
              target: flowMetaClient,
              draft: flow.mode === "draft",
            },
            (flowId) =>
              flowMetaClient.sendInteractiveFlow(
                to,
                body,
                { flowId, flowCta, flowToken, flowAction: "navigate", mode: flow.mode },
                header,
                footer,
                recipient,
              ),
          );
          awaitingMetaFlowId = sentFlowId;
          externalId = sendResult.messages?.[0]?.id ?? null;
        } catch (sendErr) {
          const classified = classifyMetaSendFailure(sendErr) ?? toMetaSendFailure(sendErr);
          log.error(
            `Envio WhatsApp Flow falhou (contato=${rt.contactId ?? "—"}): ${classified.message}`,
          );
          await persistFailedAutomationOutbound({
            conversationId,
            content: displayContent,
            messageType: "interactive",
            senderName: rt.automationName ?? "Automação",
            triggeredByName: rt.triggeredByName,
            error: classified,
            channelId: flowChannelId,
          });
          throw classified;
        }
      }

      if (conversationId) {
        const saved = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId,
            content: displayContent,
            direction: "out",
            messageType: outboundType,
            senderName: rt.automationName ?? "Automação",
            authorType: "bot",
            ...(rt.triggeredByName ? { triggeredByName: rt.triggeredByName } : {}),
            externalId,
            sendStatus: "sent",
            flowToken,
            ...(outboundType === "template" && flowTemplateConfigId ? { templateConfigId: flowTemplateConfigId } : {}),
            ...(flowChannelId ? { channelId: flowChannelId } : {}),
          }),
        });
        void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
        await touchAutomationLastMessageAt(conversationId, saved.createdAt);
        publishNewMessage({
          organizationId: getOrgIdOrNull(),
          conversationId,
          contactId: rt.contactId ?? undefined,
          direction: "out",
          content: displayContent,
        });

        if (resolveFailureGotoStepId(cfg)) {
          await awaitMetaDeliveryVerdict(saved.id, "send_whatsapp_flow");
        }
      }

      const stepId = (cfg as Record<string, unknown>).__stepId as string | undefined;
      const FLOW_DEFAULT_TIMEOUT_MS = 86_400_000;
      const rawTimeout = readNumber(cfg, "timeoutMs");
      const flowTimeoutMs = rawTimeout && rawTimeout > 0 ? rawTimeout : FLOW_DEFAULT_TIMEOUT_MS;
      // O Formulário FLOW sempre espera no próprio passo, mesmo com Aguardar
      // resposta logo depois: Flow respondido (nfm_reply), Outra resposta
      // (texto) e Caso o contato não responda (`timeoutMs` deste node) são
      // decididos aqui (`decideFlowStepInbound` / `processTimeout`). A
      // resposta do formulário que cai num Aguardar resposta segue a saída
      // "resposta recebida" dele na mesma hora (cascata em
      // `processIncomingMessage`).
      if (stepId && rt.contactId) {
        const nextId = readStepRef(cfg, "nextStepId");
        // `flowWaitVars` guarda os tokens dos envios anteriores deste passo:
        // resposta a um formulário reenviado antes também conclui.
        await persistPausedContext(rt, stepId, flowTimeoutMs, (existing) =>
          flowWaitVars(existing, {
            stepId,
            buttonId: "flow",
            flowToken,
            ...(nextId ? { gotoStepId: nextId } : {}),
            ...(awaitingMetaFlowId ? { metaFlowId: awaitingMetaFlowId } : {}),
            ...(awaitingFlowName ? { flowName: awaitingFlowName } : {}),
            ...(conversationId ? { conversationId } : {}),
            ...(flowChannelId ? { channelId: flowChannelId } : {}),
          }),
        );
      }

      return { skipRemaining: true };
    }

    case "webhook": {
      const rawUrl = readString(cfg, "url");
      if (!rawUrl) throw new Error("webhook: url obrigatória");
      const method = (readString(cfg, "method") ?? "POST").toUpperCase();
      // Lista `[{key,value}]` (formato da tela) ou objeto (legado) — ver webhook-headers.ts.
      const headerEntries = webhookHeaderEntries(cfg["headers"]);

      // Root pra resolver os tokens {{...}} do body/headers/params custom.
      // Produtos do negócio (`{{dealProduct.*}}`) só são lidos quando algum
      // template do passo cita — lidos agora, não no disparo do fluxo.
      // O dono pode ter mudado depois do disparo (distribuição/atribuição
      // em passo anterior, ou pelo n8n/operador durante um atraso).
      await refreshAutomationOwnerSnapshot(rt);
      const root: Record<string, unknown> = {
        ...buildWebhookRoot(rt),
        ...(webhookUsesDealProducts(cfg) ? await loadDealProductsForWebhook(rt.dealId) : {}),
        ...(webhookUsesActivityCompany(cfg) ? await loadActivityCompanyForWebhook(rt.data) : {}),
      };
      if (webhookUsesOwnerNames(cfg)) Object.assign(root, await withOwnerNames(root));
      if (webhookUsesLastInboundMessage(cfg)) await withLastInboundMessage(root, rt.contactId);

      const h = new Headers({ "Content-Type": "application/json" });
      for (const [k, v] of headerEntries) {
        try {
          h.set(k, interpolateWebhookString(v, root));
        } catch {
          // nome/valor inválido para HTTP (ex.: acento no nome): ignora este header, não derruba o passo
        }
      }

      // Interpola URL (tokens em path/query já digitados pelo operador).
      let finalUrl = interpolateWebhookString(rawUrl, root);

      // queryParams: aceita array `[{key,value}]` (formato da UI) ou
      // Record<string,string> (compat). Interpolamos valores e anexamos
      // via URLSearchParams — preservando qualquer query já presente
      // na URL (não sobrescreve, só concatena).
      const rawParams = cfg["queryParams"];
      const paramPairs: Array<[string, string]> = [];
      if (Array.isArray(rawParams)) {
        for (const p of rawParams) {
          if (
            p !== null &&
            typeof p === "object" &&
            typeof (p as { key?: unknown }).key === "string" &&
            typeof (p as { value?: unknown }).value === "string"
          ) {
            const key = (p as { key: string }).key.trim();
            if (!key) continue;
            paramPairs.push([key, interpolateWebhookString((p as { value: string }).value, root)]);
          }
        }
      } else if (rawParams && typeof rawParams === "object") {
        for (const [k, v] of Object.entries(rawParams as Record<string, unknown>)) {
          if (typeof v === "string" && k.trim()) {
            paramPairs.push([k, interpolateWebhookString(v, root)]);
          }
        }
      }
      if (paramPairs.length > 0) {
        const sep = finalUrl.includes("?") ? "&" : "?";
        const qs = new URLSearchParams(paramPairs).toString();
        finalUrl = `${finalUrl}${sep}${qs}`;
      }

      // Body custom (com variáveis) tem prioridade. Sem ele, payload legado.
      const customBody = readString(cfg, "body");
      let bodyStr: string | undefined;
      if (method === "GET" || method === "HEAD") {
        bodyStr = undefined;
      } else if (customBody && customBody.trim()) {
        bodyStr = interpolateWebhookString(customBody, root);
      } else {
        bodyStr = JSON.stringify({
          event: rt.event,
          contactId: rt.contactId ?? null,
          dealId: rt.dealId ?? null,
          data: rt.data,
        });
      }

      // safeFetch valida a URL (anti-SSRF) antes da requisição e revalida
      // cada salto de redirect (máx. 3), em vez de seguir às cegas.
      const res = await safeFetch(
        finalUrl,
        { method, headers: h, body: bodyStr },
        { timeoutMs: 30_000, maxRedirects: 3 },
      );
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok) throw new Error(`webhook: HTTP ${res.status}`);
      return {};
    }

    case "consume_stock":
    case "decrement_stock": {
      // Baixa de estoque OPT-IN: o operador adiciona este passo a uma
      // automação (ex.: gatilho `deal_won` ou entrada em estágio) para
      // reduzir o estoque dos produtos vinculados ao negócio. Só age em
      // produtos com `trackStock=true`. BLOQUEIA (lança erro) se faltar
      // estoque em qualquer item — não aplica baixa parcial nem deixa
      // o estoque negativo.
      let targetDealId = rt.dealId ?? readString(cfg, "dealId");
      if (!targetDealId && rt.contactId) {
        const openDeal = await prisma.deal.findFirst({
          where: { contactId: rt.contactId, status: "OPEN" },
          orderBy: { updatedAt: "desc" },
          select: { id: true },
        });
        targetDealId = openDeal?.id;
      }
      if (!targetDealId) throw new Error("consume_stock: dealId ausente no contexto");

      const items = await prisma.dealProduct.findMany({
        where: { dealId: targetDealId },
        select: {
          quantity: true,
          product: { select: { id: true, name: true, trackStock: true, stock: true } },
        },
      });

      const tracked = items.filter((it) => it.product.trackStock);
      if (tracked.length === 0) return {};

      // Pré-checagem de bloqueio: se algum produto não tem saldo, aborta
      // tudo antes de qualquer escrita.
      for (const it of tracked) {
        const need = Number(it.quantity);
        const have = Number(it.product.stock);
        if (have < need) {
          throw new Error(
            `consume_stock: estoque insuficiente para "${it.product.name}" (disponível ${have}, necessário ${need})`,
          );
        }
      }

      await prisma.$transaction(
        tracked.map((it) =>
          prisma.product.update({
            where: { id: it.product.id },
            data: { stock: { decrement: Number(it.quantity) } },
          }),
        ),
      );
      return {};
    }

    case "delay": {
      const ms = readNumber(cfg, "ms") ?? readNumber(cfg, "milliseconds") ?? 0;
      const waitMs = Math.max(0, Math.floor(ms));
      // 11/ago/26 — Delay longo NÃO pode ser setTimeout: segura um slot de
      // concorrência do worker por dias (incidente dna_work: 5 jobs do
      // "Follow-up de envio de vaga" c/ delay=7d travaram TODAS as
      // automações) e a espera morre a cada restart/deploy. Acima do
      // threshold persistimos a espera (contexto RUNNING + timeoutAt) —
      // o sweeper `sweepExpiredTimeouts` retoma no `nextStepId`.
      if (shouldPersistDelay(waitMs)) {
        const until = new Date(Date.now() + waitMs);
        const paused = await pauseAwaitingReply(cfg, rt, waitMs);
        return {
          ...paused,
          note: `aguardando até ${until.toISOString().replace("T", " ").slice(0, 16)} UTC`,
        };
      }
      await new Promise((r) => setTimeout(r, waitMs));
      return {};
    }

    case "condition": {
      // Multi-branch (estilo Kommo): avalia cada branch em ordem. A
      // primeira branch cujas `rules` TODAS baterem (AND) dispara o
      // caminho `branch.nextStepId`. Se nenhuma bater, usa `elseStepId`.
      const stepVars = (cfg as Record<string, unknown>)["__variables"] as Record<string, unknown> | undefined;
      // Regra em `produto.<chave>` ou valor com `{{produto.*}}`: carrega o
      // último produto do negócio (uma consulta por passo, só quando usado).
      const conditionProduct = PRODUCT_CONDITION_RE.test(JSON.stringify(cfg ?? {}))
        ? conditionProductValues(
            rt.dealId ? await productVariablesForDeal(rt.dealId).catch(() => null) : null,
            asRecord(stepVars?.produto),
          )
        : null;
      const flowVars = conditionProduct
        ? { ...(stepVars ?? {}), produto: conditionProduct, product: conditionProduct }
        : stepVars;
      const evalRoot: Record<string, unknown> = {
        // 27/mai/26 — `tags` e `tagIds` expostos no evalRoot a partir
        // dos arrays carregados em `resolveRuntimeContext`. Os ops
        // `has_tag`/`not_has_tag` esperam encontrar arrays — se o
        // contato não tiver tags, fica `[]`, o que faz `has_tag`
        // retornar false (correto). Sobrescrevemos depois do spread
        // pra garantir que campos com mesmo nome do Prisma não vencem.
        contact: rt.contact
          ? { ...rt.contact, tags: rt.contactTagNames, tagIds: rt.contactTagIds }
          : { tags: rt.contactTagNames, tagIds: rt.contactTagIds },
        // `rt.deal` já carrega `stageName`, `pipelineId` e `pipelineName`
        // em runtime (ver `resolveRuntimeContext`). As versões "por ID"
        // ficam disponíveis pra retrocompatibilidade, e os novos campos
        // "por nome" são o caminho preferido nas novas conditions.
        deal: rt.deal
          ? { ...rt.deal, tags: rt.dealTagNames, tagIds: rt.dealTagIds }
          : { tags: rt.dealTagNames, tagIds: rt.dealTagIds },
        conversation: rt.conversation ?? null,
        data: rt.data,
        event: rt.event,
        variables: flowVars ?? {},
        // Campos personalizados (slug → valor). Paths na UI:
        // `contactCustomFields.<name>` / `dealCustomFields.<name>`.
        contactCustomFields: rt.contactCustomFields ?? {},
        dealCustomFields: rt.dealCustomFields ?? {},
        produto: conditionProduct ?? {},
      };

      const conditionCfg = normalizeConditionConfig(cfg);
      // Tags lidas na hora: o snapshot do gatilho fica velho quando a tag
      // entra depois (ex.: negócio criado e tag adicionada em seguida, com
      // um Atraso curto no meio — que é setTimeout e não recarrega nada).
      const usesTags = conditionCfg.branches.some((b) =>
        b.rules.some((r) => r.op === "has_tag" || r.op === "not_has_tag" || /\.tag(s|Ids)$/.test(r.field)),
      );
      if (usesTags) {
        const snap = await loadAutomationTagSnapshot(rt.contactId, rt.dealId);
        rt.contactTagIds = snap.contactTagIds;
        rt.contactTagNames = snap.contactTagNames;
        rt.dealTagIds = snap.dealTagIds;
        rt.dealTagNames = snap.dealTagNames;
      }
      // Webchat v2: regras `siteContext.<chave>` / `siteEvent.<nome>` leem
      // banco — avaliadas antes (com cache), o laço abaixo segue síncrono.
      const siteResults = new Map<unknown, boolean>();
      const siteRules = conditionCfg.branches.flatMap((b) => b.rules).filter(isSiteRule);
      if (siteRules.length > 0) {
        const siteReader = createSiteConditionReader({
          organizationId: rt.contact?.organizationId ?? null,
          contactId: rt.contactId ?? rt.contact?.id ?? null,
        });
        for (const rule of siteRules) {
          siteResults.set(rule, await evaluateSiteRule(rule, siteReader).catch(() => false));
        }
      }
      if (usesTags) {
        evalRoot.contact = { ...(asRecord(evalRoot.contact) ?? {}), tags: rt.contactTagNames, tagIds: rt.contactTagIds };
        evalRoot.deal = { ...(asRecord(evalRoot.deal) ?? {}), tags: rt.dealTagNames, tagIds: rt.dealTagIds };
      }
      for (const branch of conditionCfg.branches) {
        const allMatch = branch.rules.every((rule) => {
          const siteResult = siteResults.get(rule);
          if (siteResult !== undefined) return siteResult;
          let left = rule.field ? getByPath(evalRoot, rule.field) : undefined;
          // "Tags do negócio igual a X" = tem a tag X (campo é lista).
          const ruleOp = effectiveTagRuleOp(rule.field, rule.op);

          // 27/mai/26 v2 — Para `has_tag`/`not_has_tag`, considera a
          // UNIÃO de tags de contato + deal independente do field
          // escolhido na UI (`contact.tags`, `deal.tags`, ou as versões
          // `.tagIds`). O step `add_tag` atual só persiste em
          // `TagOnContact`, então um operador que configura
          // `deal.tags has_tag "CLT"` esperando match na tag
          // recém-adicionada via fluxo nunca veria a condição bater.
          // União resolve o cenário-padrão sem exigir UI nova de
          // entity (contact vs deal) no step `add_tag`.
          if (
            (ruleOp === "has_tag" || ruleOp === "not_has_tag") &&
            (rule.field === "contact.tags" ||
              rule.field === "deal.tags" ||
              rule.field === "contact.tagIds" ||
              rule.field === "deal.tagIds")
          ) {
            const useIds = rule.field === "contact.tagIds" || rule.field === "deal.tagIds";
            left = useIds
              ? [...rt.contactTagIds, ...rt.dealTagIds]
              : [...rt.contactTagNames, ...rt.dealTagNames];
          }

          const rightRaw = rule.value;
          // Right pode ser string com {{variavel}} — mesmo interpolador
          // das mensagens (caminhos com ponto: contact.name, etc.).
          const right =
            typeof rightRaw === "string"
              ? interpolateContextVariables(rightRaw, rt, flowVars)
              : rightRaw;

          // ── Regra de expediente (independente de field) ─────────
          // Ops `in_business_hours` / `not_in_business_hours` esperam
          // `value` = JSON string com `{ schedule, timezone }` (mesma
          // forma do step `business_hours`). Curto-circuito antes de
          // `evalCondition` porque a comparação não é escalar.
          if (rule.op === "in_business_hours" || rule.op === "not_in_business_hours") {
            const isOpen = evaluateBusinessHoursValue(right);
            return rule.op === "in_business_hours" ? isOpen : !isOpen;
          }

          // Canal com número escolhido: tipo + conexão da conversa.
          const channelNumber = evaluateChannelNumberRule(
            rule,
            evalCondition(left, "eq", right),
            rt.conversation?.channelId ??
              (typeof rt.data.channelId === "string" ? rt.data.channelId : null),
          );
          if (channelNumber !== null) return channelNumber;

          return evalCondition(left, ruleOp, right);
        });
        if (allMatch) {
          if (branch.nextStepId) {
            return { skipRemaining: true, gotoStepId: branch.nextStepId };
          }
          // Branch bateu sem destino: para. Cair no linear dispara o
          // passo vizinho (mesmo bug do fallback steps[i+1]).
          return { skipRemaining: true };
        }
      }

      // Nenhuma branch bateu.
      if (conditionCfg.elseStepId) {
        return { skipRemaining: true, gotoStepId: conditionCfg.elseStepId };
      }
      return { skipRemaining: true };
    }

    case "round_robin": {
      // Estilo Kommo: NÃO atribui agente — só escolhe qual caminho do
      // fluxo seguir, em rodízio circular entre execuções da mesma
      // automação+step. Cursor persistido em AutomationRoundRobinState
      // (chave [automationId, stepId]); ver @/lib/automation-round-robin.
      const rrCfg = normalizeRoundRobinConfig(cfg);
      const options = rrCfg.options;
      const n = options.length;
      if (n === 0) return { skipRemaining: true };

      const rrStepId = (cfg as Record<string, unknown>).__stepId as string | undefined;
      if (!rrStepId) throw new Error("round_robin: __stepId ausente no contexto de execução");

      const signature = roundRobinOptionsSignature(options);

      const chosenIndex = await prisma.$transaction(async (tx) => {
        const existing = await tx.automationRoundRobinState.findUnique({
          where: { automationId_stepId: { automationId: rt.automationId, stepId: rrStepId } },
        });

        if (!existing) {
          await tx.automationRoundRobinState.create({
            data: withOrgFromCtx({
              automationId: rt.automationId,
              stepId: rrStepId,
              lastIndex: -1,
              optionsSignature: signature,
            }),
          });
        } else if (existing.optionsSignature !== signature) {
          // Lista de opções mudou (opção adicionada/removida) — reseta
          // a fila pro início, conforme o texto de ajuda do card.
          await tx.automationRoundRobinState.update({
            where: { automationId_stepId: { automationId: rt.automationId, stepId: rrStepId } },
            data: { lastIndex: -1, optionsSignature: signature },
          });
        }

        // UPDATE atômico: calcula o próximo índice em uma única
        // instrução (o UPDATE toma lock de linha no Postgres —
        // execuções concorrentes da mesma automação+step serializam
        // aqui em vez de lerem o mesmo lastIndex "velho").
        const rows = await tx.$queryRaw<{ lastIndex: number }[]>`
          UPDATE automation_round_robin_states
          SET "lastIndex" = ("lastIndex" + 1) % ${n}, "updatedAt" = NOW()
          WHERE "automationId" = ${rt.automationId} AND "stepId" = ${rrStepId}
          RETURNING "lastIndex"
        `;
        return rows[0]?.lastIndex ?? 0;
      });

      // Escolhe options[chosenIndex]. Sem "else" obrigatória: se a
      // opção sorteada não tiver destino, avança o cursor de LEITURA
      // (sem persistir) e tenta a próxima em ordem circular, no
      // máximo 1 volta completa. O `lastIndex` persistido fica no
      // índice ESCOLHIDO nesta execução (chosenIndex) independente de
      // qual destino tenha efetivamente sido usado.
      for (let i = 0; i < n; i++) {
        const opt = options[(chosenIndex + i) % n];
        if (opt.nextStepId) {
          return { skipRemaining: true, gotoStepId: opt.nextStepId };
        }
      }

      // Nenhuma opção tem destino configurado — encerra o ramo sem erro.
      return { skipRemaining: true };
    }

    case "update_lead_score": {
      const targetContactId = rt.contactId ?? readString(cfg, "contactId");
      if (!targetContactId) throw new Error("update_lead_score: contactId ausente");
      await updateContactScore(targetContactId);
      return {};
    }

    case "question": {
      if (!rt.contactId) throw new Error("question: contactId ausente");
      const content = readString(cfg, "content") ?? readString(cfg, "message") ?? "";
      log.debug({ contactId: rt.contactId, textLength: content.length }, "Pergunta ao contato");
      if (content) {
        const phoneRaw = rt.contact?.phone ?? "";
        const digits = phoneRaw.replace(/\D/g, "");
        const to = digits.length >= 8 ? digits : undefined;
        const recipient = rt.contact?.whatsappBsuid?.trim() || undefined;
        if (!to && !recipient) {
          throw new MetaSendFailureError(
            `question: sem destino — contato não tem telefone nem BSUID`,
          );
        }
        const vars = (cfg as Record<string, unknown>)["__variables"] as Record<string, unknown> | undefined;
        const interpolated = await interpolateMessageVariables(content, rt, vars);

        const questionChannelId = await resolveSessionOutboundChannelId(cfg, rt);
        const conv = await resolveStepSendConv(rt, questionChannelId);
        const questionMetaClient = await resolveAutomationMetaClient({
          automationId: rt.automationId,
          conversationId: conv?.id,
          contactId: rt.contactId ?? null,
          dealId: rt.dealId ?? null,
          channelId: questionChannelId,
        });
        rt.activeChannelId = questionChannelId;
        if (!questionMetaClient.configured) {
          throw await metaNotConfiguredError(questionMetaClient, "question");
        }
        let externalId: string | null = null;
        try {
          const sendResult = await questionMetaClient.sendText(to, interpolated, recipient);
          externalId = sendResult.messages?.[0]?.id ?? null;
        } catch (sendErr) {
          // Catch restrito à chamada Meta — erros de DB/SSE não viram fallback.
          const classified = toMetaSendFailure(sendErr);
          log.error(`Envio question falhou (contato=${rt.contactId}): ${classified.message}`);
          await persistFailedAutomationOutbound({
            conversationId: conv?.id,
            content: interpolated,
            messageType: "text",
            senderName: rt.automationName ?? "Automação",
            triggeredByName: rt.triggeredByName,
            error: classified,
            channelId: questionChannelId,
          });
          throw classified;
        }
        if (conv) {
          const saved = await prisma.message.create({
            data: withOrgFromCtx({ conversationId: conv.id, content: interpolated, direction: "out", messageType: "text", senderName: rt.automationName ?? "Automação", authorType: "bot", ...(rt.triggeredByName ? { triggeredByName: rt.triggeredByName } : {}), externalId, ...(questionChannelId ? { channelId: questionChannelId } : {}) }),
          });
          void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
          await touchAutomationLastMessageAt(conv.id, saved.createdAt);
          publishNewMessage({ organizationId: getOrgIdOrNull(), conversationId: conv.id, contactId: rt.contactId, direction: "out", content: interpolated });

          if (resolveFailureGotoStepId(cfg)) {
            await awaitMetaDeliveryVerdict(saved.id, "question");
          }
        }
      }
      const questionStepId = (cfg as Record<string, unknown>).__stepId as string | undefined;
      const questionTimeoutMs = readNumber(cfg, "timeoutMs");
      if (questionStepId && rt.contactId) {
        await persistPausedContext(rt, questionStepId, questionTimeoutMs);
      }
      return { skipRemaining: true };
    }

    case "wait_for_reply": {
      if (!rt.contactId) throw new Error("wait_for_reply: contactId ausente");
      const wfrStepId = (cfg as Record<string, unknown>).__stepId as string | undefined;
      const wfrTimeoutMs = readNumber(cfg, "timeoutMs");
      if (wfrStepId) {
        await persistPausedContext(rt, wfrStepId, wfrTimeoutMs);
      }
      log.debug(`Aguardando resposta do contato ${rt.contactId}`);
      return { skipRemaining: true };
    }

    case "wait_for_document": {
      if (!rt.contactId) throw new Error("wait_for_document: contactId ausente");
      const wfdStepId = (cfg as Record<string, unknown>).__stepId as string | undefined;

      // Currículo mandado antes do passo (ex.: como resposta ao template):
      // segue Documento recebido com o link, sem pedir de novo.
      const documentGoto = readStepRef(cfg, "documentGotoStepId");
      if (documentGoto) {
        const ctxNow = await getActiveContext(rt.automationId, rt.contactId);
        const ctxVars = (ctxNow?.variables as Record<string, unknown> | null) ?? {};
        const received = await findReceivedDocument(
          rt.contactId,
          documentSearchSince({
            contextCreatedAt: ctxNow?.createdAt,
            usedAt: ctxVars[DOCUMENT_USED_AT_VAR],
            now: new Date(),
          }),
        );
        if (received?.mediaUrl) {
          const mediaUrl = toPublicMediaUrl(received.mediaUrl) ?? received.mediaUrl;
          const usedAt = received.createdAt.toISOString();
          if (ctxNow) {
            await prisma.automationContext.update({
              where: { id: ctxNow.id },
              data: {
                variables: { ...ctxVars, [DOCUMENT_USED_AT_VAR]: usedAt } as Prisma.InputJsonValue,
              },
            });
          }
          const varName = replyVariableName(cfg);
          return {
            skipRemaining: true,
            gotoStepId: documentGoto,
            setVariables: {
              [varName]: varName === "lastResponse" ? mediaUrl : received.content ?? "",
              lastResponse: mediaUrl,
              documentMessageType: received.messageType ?? "",
              documentMediaUrl: mediaUrl,
              documentReceived: "sim",
            },
            note: "documento já recebido",
          };
        }
      }

      if (wfdStepId) {
        const configured = readNumber(cfg, "timeoutMs");
        // Sem cronômetro o contexto ficava RUNNING até o TTL de segurança
        // (24h) e não seguia a saída "Tempo esgotado".
        const wfdTimeoutMs =
          configured && configured > 0 ? configured : 86_400_000;
        await persistPausedContext(rt, wfdStepId, wfdTimeoutMs);
      }
      log.debug(`Aguardando documento do contato ${rt.contactId}`);
      return { skipRemaining: true };
    }

    case "closing_protocol": {
      if (!rt.contactId) throw new Error("closing_protocol: contactId ausente");
      const {
        CLOSING_PHASE_VAR,
        closingProtocolWaitMs,
      } = await import("@/services/automation-closing-protocol");
      const cpStepId = (cfg as Record<string, unknown>).__stepId as string | undefined;
      if (cpStepId) {
        await persistPausedContext(rt, cpStepId, closingProtocolWaitMs(cfg), {
          [CLOSING_PHASE_VAR]: "waiting",
        });
      }
      return { skipRemaining: true };
    }

    case "set_variable": {
      const varName = readString(cfg, "name") ?? readString(cfg, "variableName");
      if (!varName) throw new Error("set_variable: name obrigatório");
      let varValue: unknown = cfg["value"] ?? "";
      if (typeof varValue === "string") {
        const vars = (cfg as Record<string, unknown>)["__variables"] as Record<string, unknown> | undefined;
        varValue = interpolateContextVariables(varValue, rt, vars);
      }
      if (rt.contactId) {
        const existingCtx = await getActiveContext(rt.automationId, rt.contactId);
        if (existingCtx) {
          const ctxVars = { ...(existingCtx.variables as Record<string, unknown>), [varName]: varValue };
          await advanceContext(existingCtx.id, existingCtx.currentStepId, ctxVars);
        }
      }
      return { setVariable: { name: varName, value: varValue } };
    }

    case "goto": {
      const targetStepId = readString(cfg, "targetStepId") ?? readString(cfg, "nextStepId");
      if (!targetStepId) throw new Error("goto: targetStepId obrigatório");
      return { skipRemaining: true, gotoStepId: targetStepId };
    }

    case "transfer_automation": {
      const targetId = readString(cfg, "targetAutomationId");
      if (!targetId) throw new Error("transfer_automation: automação destino não definida");

      if (rt.contactId) {
        const existingCtx = await getActiveContext(rt.automationId, rt.contactId);
        if (existingCtx) {
          await advanceContext(existingCtx.id, null, (existingCtx.variables as Record<string, unknown>) ?? {});
        }
      }

      log.info(`Transferindo automação ${rt.automationId} → ${targetId}`);

      const transferPayload: AutomationJobPayload = {
        automationId: targetId,
        context: {
          event: rt.event,
          contactId: rt.contactId ?? undefined,
          dealId: rt.dealId ?? undefined,
          data: rt.data,
          // Herda profundidade (+1) para o anti-loop de encadeamento.
          depth: (rt.depth ?? 0) + 1,
        },
      };

      // Em modo external vai para a fila `automation-jobs` (worker dedicado).
      // Em modo inline (dev), enqueueAutomationJob ainda executa direto —
      // sem setImmediate/runAutomationInline paralelo na API.
      const { enqueueAutomationJob } = await import("@/lib/queue");
      await enqueueAutomationJob(transferPayload);

      return { skipRemaining: true };
    }

    case "stop_automation": {
      if (rt.contactId) {
        const existingCtx = await getActiveContext(rt.automationId, rt.contactId);
        if (existingCtx) {
          await advanceContext(existingCtx.id, null, (existingCtx.variables as Record<string, unknown>) ?? {});
        }
      }
      log.debug(`Automação ${rt.automationId} interrompida`);
      return { skipRemaining: true };
    }

    case "finish": {
      if (rt.contactId) {
        const existingCtx = await getActiveContext(rt.automationId, rt.contactId);
        if (existingCtx) {
          await advanceContext(existingCtx.id, null, (existingCtx.variables as Record<string, unknown>) ?? {});
        }
      }
      return { skipRemaining: true };
    }

    case "create_deal": {
      if (!rt.contactId) throw new Error("create_deal: contactId ausente");
      const stageId = readString(cfg, "stageId");
      if (!stageId) throw new Error("create_deal: stageId obrigatório");
      // Título opcional: sem config → "Negócio {contato}"; senão "Negócio - #n".
      let rawTitle = readString(cfg, "title")?.trim() ?? "";
      if (!rawTitle && rt.contactId) {
        const contact = await prisma.contact.findFirst({
          where: { id: rt.contactId },
          select: { name: true },
        });
        rawTitle = defaultDealTitleForContact(contact?.name) ?? "";
      }
      const rawValue = readNumber(cfg, "value");
      const stage = await prisma.stage.findUnique({
        where: { id: stageId },
        select: { name: true, pipelineId: true, pipeline: { select: { name: true } } },
      });
      if (!stage) throw new Error("create_deal: stageId inválido");
      const deal = await createDeal({
        contactId: rt.contactId,
        stageId,
        title: rawTitle || undefined,
        status: "OPEN",
        ...(rawValue != null ? { value: rawValue } : {}),
      });
      rt.dealId = deal.id;
      rt.deal = {
        ...(deal as unknown as Deal & { contactId: string | null }),
        stageName: deal.stage?.name ?? stage.name,
        pipelineId: deal.stage?.pipeline?.id ?? stage.pipelineId,
        pipelineName: deal.stage?.pipeline?.name ?? stage.pipeline?.name ?? "",
      };
      return {};
    }

    case "create_conversation_note": {
      const raw = readString(cfg, "content");
      if (!raw?.trim()) throw new Error("create_conversation_note: content obrigatório");
      const vars = (cfg as Record<string, unknown>)["__variables"] as
        | Record<string, unknown>
        | undefined;
      const content = (await interpolateMessageVariables(raw, rt, vars)).trim();
      if (!content) throw new Error("create_conversation_note: content obrigatório");

      let conversationId =
        rt.conversation?.id ?? readString(rt.data, "conversationId") ?? null;
      if (!conversationId && rt.contactId) {
        const active = await prisma.conversation.findFirst({
          where: { contactId: rt.contactId, status: { not: "RESOLVED" } },
          orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
          select: { id: true },
        });
        conversationId = active?.id ?? null;
        if (!conversationId) {
          const any = await prisma.conversation.findFirst({
            where: { contactId: rt.contactId },
            orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
            select: { id: true },
          });
          conversationId = any?.id ?? null;
        }
      }
      if (!conversationId) {
        log.warn("create_conversation_note: sem conversa — pulando");
        return { note: "sem conversa" };
      }

      const orgId = getOrgIdOrNull();
      const userId =
        userIdForFk(getRequestContext()?.userId) ??
        (
          await prisma.user.findFirst({
            where: orgId ? { organizationId: orgId } : {},
            orderBy: { createdAt: "asc" },
            select: { id: true },
          })
        )?.id;
      if (!userId) throw new Error("create_conversation_note: nenhum usuário disponível");

      const result = await createInternalNoteOnConversation({
        conversationId,
        dealId: rt.dealId ?? null,
        content,
        actor: {
          id: userId,
          name: rt.automationName ?? "Automação",
          organizationId: orgId,
        },
      });
      if (!result.ok) {
        throw new Error(`create_conversation_note: ${result.message}`);
      }
      return {};
    }

    case "finish_conversation": {
      await finishConversationsForContact(rt);
      return {};
    }

    case "tabulate_conversation": {
      if (!rt.contactId) return {};
      const closeToo = cfg.closeConversation !== false;
      const orgId = getOrgIdOrNull();
      const { resolveTabulationForStep } = await import("@/services/tabulations");
      const chosen = orgId
        ? await resolveTabulationForStep({
            organizationId: orgId,
            tabulationId: readString(cfg, "tabulationId"),
          }).catch(() => null)
        : null;

      // Tabulação apagada/desativada/movida depois de o fluxo ser montado: o
      // passo não derruba a execução. Se o encerramento estava junto, ele
      // acontece de todo jeito — só sem motivo gravado.
      if (!chosen) {
        log.warn(
          `tabulate_conversation: tabulação inválida ou ausente (${readString(cfg, "tabulationId") ?? "vazio"}) — segue sem tabular`,
        );
        if (closeToo) await finishConversationsForContact(rt);
        return {};
      }

      if (closeToo) {
        await finishConversationsForContact(rt, chosen);
        return {};
      }

      const convs = await prisma.conversation.findMany({
        where: { contactId: rt.contactId, status: { not: "RESOLVED" } },
        select: { id: true, externalId: true, organizationId: true },
      });
      for (const c of convs) {
        await prisma.conversation.update({
          where: { id: c.id },
          data: { tabulationId: chosen.tabulationId },
        });
        logTabulated(c, rt.contactId, chosen, {
          step: "tabulate_conversation",
        });
        try {
          const rowOrg = c.organizationId ?? orgId;
          if (rowOrg) {
            publishConversationTimelineUpdated({
              organizationId: rowOrg,
              conversationId: c.id,
              type: "CONVERSATION_TABULATED",
            });
          }
        } catch {
          /* best-effort */
        }
      }
      return {};
    }

    case "ask_ai_agent": {
      // Passo do motor antigo: não existe mais. Falha explícita para o fluxo
      // não seguir com a variável vazia.
      throw new Error("ask_ai_agent: passo indisponível — o motor antigo de agentes foi removido");
    }
    case "business_hours": {
      const isOpen = evaluateBusinessHoursValue({
        schedule: Array.isArray(cfg.schedule) ? cfg.schedule : [],
        timezone: readString(cfg, "timezone") ?? "America/Sao_Paulo",
      });
      if (!isOpen) {
        const elseStepId = readString(cfg, "elseStepId");
        if (elseStepId) return { skipRemaining: true, gotoStepId: elseStepId };
        return { skipRemaining: true };
      }
      return {};
    }

    case "check_agent_status": {
      // Disponível = AgentStatus.ONLINE do responsável da conversa.
      // Sem responsável, AWAY, OFFLINE ou sem registro → ramo Offline.
      const userId = await resolveConversationAssigneeId(rt);
      let online = false;
      if (userId) {
        const st = await prisma.agentStatus.findUnique({
          where: { userId },
          select: { status: true },
        });
        online = st?.status === "ONLINE";
      }
      if (!online) {
        const elseStepId = readString(cfg, "elseStepId");
        if (elseStepId) return { skipRemaining: true, gotoStepId: elseStepId };
        return { skipRemaining: true };
      }
      return {};
    }

    case "inventory.adjust":
    case "inventory_adjust": {
      // Ajuste de alocação via ledger novo (InventoryPool). Reusa o service
      // `inventory.ts` (transacional/auditado). NÃO toca o estoque legado
      // (`consume_stock`). Operações: consume | restock | reserve | release.
      // Resolve o pool por `poolId` explícito ou por `productId` (pool global).
      // `consume`/`reserve` lançam InsufficientInventoryError sem saldo —
      // o erro propaga e marca o passo como falho (bloqueante).
      const operation = (readString(cfg, "operation") ?? "consume").toLowerCase();
      const qty = Math.max(
        1,
        Math.floor(readNumber(cfg, "qty") ?? readNumber(cfg, "quantity") ?? 1),
      );

      let poolId = readString(cfg, "poolId");
      if (!poolId) {
        const productId = readString(cfg, "productId");
        if (!productId) {
          throw new Error("inventory.adjust: informe poolId ou productId");
        }
        const globalPool = await prisma.inventoryPool.findFirst({
          where: { productId, orgUnitId: null },
          select: { id: true },
        });
        const anyPool =
          globalPool ??
          (await prisma.inventoryPool.findFirst({
            where: { productId },
            select: { id: true },
          }));
        if (!anyPool) {
          throw new Error("inventory.adjust: nenhum pool encontrado para o produto");
        }
        poolId = anyPool.id;
      }

      const dealId = rt.dealId ?? readString(cfg, "dealId") ?? null;
      const inv = await import("@/services/inventory");
      if (operation === "restock") {
        await inv.restock({ poolId, qty, dealId, note: "Automação: reposição" });
      } else if (operation === "release") {
        await inv.release({ poolId, qty, dealId });
      } else if (operation === "reserve") {
        await inv.reserve({ poolId, qty, dealId });
      } else {
        await inv.consume({
          poolId,
          qty,
          reason: "SALE",
          dealId,
          note: "Automação: consumo",
        });
      }
      return {};
    }

    case "allocation.adjust":
    case "allocation_adjust": {
      // Passo agnóstico do catálogo por capacidades (PRD). Roteia pelo service
      // `allocation.ts` (fachada de inventory.ts) para que o alerta de saldo
      // baixo dispare. Operações: adjust (delta assinado) | consume | restock |
      // reserve | release. Resolve o pool por poolId ou productId (pool global).
      const operation = (readString(cfg, "operation") ?? "adjust").toLowerCase();

      let poolId = readString(cfg, "poolId");
      if (!poolId) {
        const productId = readString(cfg, "productId");
        if (!productId) {
          throw new Error("allocation.adjust: informe poolId ou productId");
        }
        const globalPool = await prisma.inventoryPool.findFirst({
          where: { productId, orgUnitId: null },
          select: { id: true },
        });
        const anyPool =
          globalPool ??
          (await prisma.inventoryPool.findFirst({
            where: { productId },
            select: { id: true },
          }));
        if (!anyPool) {
          throw new Error("allocation.adjust: nenhum pool encontrado para o produto");
        }
        poolId = anyPool.id;
      }

      const dealId = rt.dealId ?? readString(cfg, "dealId") ?? null;
      const alloc = await import("@/services/allocation");

      if (operation === "adjust") {
        const delta = Math.floor(readNumber(cfg, "delta") ?? 0);
        if (delta === 0) throw new Error("allocation.adjust: delta não pode ser 0");
        await alloc.adjust({ poolId, delta, dealId, note: "Automação: ajuste" });
        return {};
      }

      const qty = Math.max(
        1,
        Math.floor(readNumber(cfg, "qty") ?? readNumber(cfg, "quantity") ?? 1),
      );
      if (operation === "restock") {
        await alloc.restock({ poolId, qty, dealId, note: "Automação: reposição" });
      } else if (operation === "release") {
        await alloc.release({ poolId, qty, dealId });
      } else if (operation === "reserve") {
        await alloc.reserve({ poolId, qty, dealId });
      } else {
        await alloc.consume({
          poolId,
          qty,
          reason: "SALE",
          dealId,
          note: "Automação: consumo",
        });
      }
      return {};
    }

    case "stakeholder.notify":
    case "stakeholder_notify": {
      // Passo agnóstico: avalia StakeholderRule do produto para um evento e
      // notifica os papéis casados (PRD: capability stakeholders).
      const productId = readString(cfg, "productId");
      if (!productId) throw new Error("stakeholder.notify: informe productId");
      const event = readString(cfg, "event") ?? "STAGE_ENTERED";
      const subjectName = readString(cfg, "subjectName") ?? "Atualização";
      const processLabel = readString(cfg, "processLabel") ?? "Processo";
      const dealId = rt.dealId ?? readString(cfg, "dealId") ?? null;
      const svc = await import("@/services/stakeholder-notify");
      await svc.evaluateStakeholderRules({
        productId,
        event,
        subjectName,
        processLabel,
        dealId,
      });
      return {};
    }

    default:
      throw new Error(`Tipo de passo desconhecido: ${stepType}`);
  }
}

const WA_SEND_STEP_TYPES = new Set([
  "send_whatsapp_message",
  "send_whatsapp_template",
  "send_whatsapp_media",
  "send_whatsapp_interactive",
  "send_whatsapp_list",
  "send_whatsapp_flow",
  "send_product",
  "question",
]);

/** Passos que pausam o fluxo — no retry, se já SUCCESS, não continua linear. */
const RETRY_PAUSE_STEP_TYPES = new Set([
  "question",
  "send_whatsapp_interactive",
  "send_whatsapp_list",
  "send_whatsapp_flow",
  "wait_for_reply",
  "wait_for_document",
]);

/**
 * Retry de `execute_distribution` no modo leads: a execução anterior já
 * gravou o outcome. ASSIGNED segue a saída Distribuído; sem consultor,
 * segue a saída Sem agente — nunca o nextStepId só porque o log foi SUCCESS.
 */
async function leadsRetryBranch(
  automationId: string,
  contactId: string | null | undefined,
  stepId: string,
  elseStepId: string,
): Promise<StepResult | null> {
  if (!contactId) return null;
  const ctx = await getActiveContext(automationId, contactId);
  if (!ctx) return null;
  const last = await prisma.distributionLeadsExecution.findFirst({
    where: { automationContextId: ctx.id, stepId },
    orderBy: { occurrence: "desc" },
    select: { result: true },
  });
  const reason =
    last?.result && typeof last.result === "object"
      ? (last.result as { reason?: string }).reason
      : undefined;
  if (!reason) return null;
  if (reason === "ASSIGNED" || reason === "DONO_PRESERVADO") return {};
  if (elseStepId) return { skipRemaining: true, gotoStepId: elseStepId };
  return { skipRemaining: true };
}

/** Só roteiam — reexecutar no retry (sem efeito colateral). */
const RETRY_REROUTE_STEP_TYPES = new Set([
  "condition",
  "goto",
  "round_robin",
  "business_hours",
  "check_agent_status",
  "set_variable",
]);

async function loadRetryCompletedStepIds(
  automationId: string,
  contactId: string | null | undefined,
): Promise<Set<string>> {
  if (!contactId) return new Set();
  const lastStarted = await prisma.automationLog.findFirst({
    where: { automationId, contactId, status: "STARTED" },
    orderBy: { executedAt: "desc" },
    select: { executedAt: true },
  });
  if (!lastStarted) return new Set();
  const done = await prisma.automationLog.findMany({
    where: {
      automationId,
      contactId,
      status: "SUCCESS",
      stepId: { not: null },
      executedAt: { gte: lastStarted.executedAt },
    },
    select: { stepId: true },
  });
  return new Set(done.map((d) => d.stepId).filter((id): id is string => Boolean(id)));
}

const DEFAULT_TYPING_DELAY_MS = 2000;

function readHumanizeSettings(triggerConfig: unknown): {
  markAsRead: boolean;
  simulateTyping: boolean;
  typingDelayMs: number;
} {
  const tc = asRecord(triggerConfig) ?? {};
  return {
    markAsRead: tc.markAsRead === true,
    simulateTyping: tc.simulateTyping === true,
    typingDelayMs:
      typeof tc.typingDelayMs === "number" && tc.typingDelayMs > 0
        ? tc.typingDelayMs
        : DEFAULT_TYPING_DELAY_MS,
  };
}

async function getLastInboundWamid(contactId: string): Promise<string | null> {
  const conv = await prisma.conversation.findFirst({
    where: { contactId, channel: "whatsapp" },
    select: { id: true },
  });
  if (!conv) return null;
  const msg = await prisma.message.findFirst({
    where: { conversationId: conv.id, direction: "in", externalId: { not: null } },
    orderBy: { createdAt: "desc" },
    select: { externalId: true },
  });
  return msg?.externalId ?? null;
}

async function humanizeBeforeStep(
  stepType: string,
  humanize: { markAsRead: boolean; simulateTyping: boolean; typingDelayMs: number },
  wamid: string | null,
  metaClient: MetaWhatsAppClient
): Promise<void> {
  if (!WA_SEND_STEP_TYPES.has(stepType) || !wamid || !metaClient.configured) return;
  if (humanize.simulateTyping) {
    try {
      await metaClient.sendTypingIndicator(wamid);
      await new Promise((r) => setTimeout(r, humanize.typingDelayMs));
    } catch (err) {
      log.debug("Indicador de digitação falhou:", err instanceof Error ? err.message : err);
    }
  }
}

/** Chave da org: fluxos que falam com o cliente começam mesmo com agente de IA atendendo? Padrão: não. */

/** Campanha e execução manual: o operador escolheu disparar; retomada já estava rodando. */
const AI_GATE_EXEMPT_EVENTS = new Set(["campaign_trigger", "manual", "continue"]);

/**
 * Quem pediu a troca de responsável feita por um passo. Execução manual é uma
 * pessoa que acionou o fluxo na tela (origem autorizada); o resto é automação
 * e fica sujeito à proteção do agente de IA que conduz a conversa.
 */
function stepOwnershipOrigin(rt: { event?: string | null }): "person" | "automation" {
  return rt.event === "manual" ? "person" : "automation";
}

async function startFlowsWhileAiAttends(): Promise<boolean> {
  try {
    const { getOrgSettingBool } = await import("@/lib/org-settings");
    return await getOrgSettingBool(START_FLOWS_WHILE_AI_ATTENDS_KEY, false);
  } catch {
    return false;
  }
}

/** Conversa aberta e atribuída a um agente de IA. */
async function conversationAttendedByAi(conversationId: string): Promise<boolean> {
  try {
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { status: true, assignedTo: { select: { type: true } } },
    });
    return !!conv && conv.status !== "RESOLVED" && conv.assignedTo?.type === "AI";
  } catch {
    return false;
  }
}

export async function runAutomationInline(payload: AutomationJobPayload): Promise<void> {
  const { automationId, context } = payload;
  const traceId = `at-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  log.debug(`▶ ${traceId} ${automationId} evento=${context.event} contato=${context.contactId ?? "—"}`);

  let automation;
  try {
    automation = await prisma.automation.findUnique({
      where: { id: automationId },
      include: { steps: { orderBy: { position: "asc" } } },
    });
  } catch (dbErr) {
    log.error(`[${traceId}] Erro ao carregar automação:`, dbErr);
    await logStep({
      automationId,
      contactId: context.contactId,
      dealId: context.dealId,
      status: "FAILED",
      message: `Erro ao carregar automação`,
      payload: inboundEventPayload(context.event, {}),
    });
    return;
  }

  if (!automation) {
    await logStep({
      automationId,
      contactId: context.contactId,
      dealId: context.dealId,
      status: "FAILED",
      message: `Automação não encontrada`,
      payload: inboundEventPayload(context.event, {}),
    });
    return;
  }

  if (!automation.active) {
    await logStep({
      automationId,
      contactId: context.contactId,
      dealId: context.dealId,
      status: "SKIPPED",
      message: `Automação inativa`,
      payload: inboundEventPayload(context.event, {}),
    });
    return;
  }

  const humanize = readHumanizeSettings(automation.triggerConfig);

  const contextData = typeof context.data === "object" && context.data !== null
    ? context.data as Record<string, unknown>
    : {};

  const wamid =
    (typeof contextData.waMessageId === "string" ? contextData.waMessageId : null) ||
    (context.contactId ? await getLastInboundWamid(context.contactId) : null);

  const runChannelId =
    typeof contextData.channelId === "string" && contextData.channelId.trim()
      ? contextData.channelId.trim()
      : null;
  let runConvIdForMeta: string | undefined =
    typeof contextData.conversationId === "string" && contextData.conversationId.trim()
      ? contextData.conversationId.trim()
      : undefined;
  if (!runConvIdForMeta && context.contactId) {
    const c = await prisma.conversation.findFirst({
      where: { contactId: context.contactId, channel: "whatsapp" },
      select: { id: true },
    });
    runConvIdForMeta = c?.id;
  }

  // Conversa com agente de IA: fluxo que fala com o cliente não começa
  // (duas vozes na mesma conversa; o clique nos botões do fluxo iria para
  // o agente de qualquer jeito). Os silenciosos (etapa, tag, campo, nota)
  // seguem. Campanha e execução manual não entram: o operador escolheu
  // disparar. A automação pode ligar isso no gatilho; a chave da org liga
  // para todas.
  if (
    runConvIdForMeta &&
    !AI_GATE_EXEMPT_EVENTS.has(context.event) &&
    automationTalksToClient(automation.steps) &&
    (await conversationAttendedByAi(runConvIdForMeta)) &&
    !automationOptedIntoAiAttendance(automation.triggerConfig) &&
    !(await startFlowsWhileAiAttends())
  ) {
    await logStep({
      automationId,
      contactId: context.contactId,
      dealId: context.dealId,
      status: "SKIPPED",
      message: `Conversa com agente de IA — fluxo que fala com o cliente não inicia (ligue "Iniciar com agente de IA" nesta automação, ou a chave ${START_FLOWS_WHILE_AI_ATTENDS_KEY})`,
      payload: inboundEventPayload(context.event, contextData),
    });
    return;
  }
  // Proteção da conversa conduzida por agente de IA (chave `ai.ownershipProtection`):
  // fluxo cujo propósito é entregar a conversa (distribuir, atribuir, devolver) não
  // inicia enquanto o agente a conduz, para não rodar os demais efeitos (etapa, tag,
  // aviso) de uma entrega que não vai acontecer. Passo com `ifAiAttending: "take"`,
  // campanha e execução manual não entram. Chave desligada = nenhuma consulta extra.
  // Mesma resolução de alvo dos passos: a conversa informada no evento, senão as conversas
  // abertas do contato/negócio que têm agente de IA (não a "primeira conversa de WhatsApp",
  // que pode estar encerrada e deixaria passar um fluxo que entrega a conversa).
  const explicitConvId =
    typeof contextData.conversationId === "string" && contextData.conversationId.trim()
      ? contextData.conversationId.trim()
      : null;
  if (
    (explicitConvId || context.contactId || context.dealId) &&
    !AI_GATE_EXEMPT_EVENTS.has(context.event) &&
    automationHandsOffConversation(automation.steps)
  ) {
    const startGuard = await guardAutomaticOwnershipChange({
      origin: "automation",
      conversationId: explicitConvId,
      contactId: context.contactId ?? null,
      dealId: context.dealId ?? null,
    });
    if (startGuard.blocked) {
      await logStep({
        automationId,
        contactId: context.contactId,
        dealId: context.dealId,
        status: "SKIPPED",
        message: `Fluxo não iniciado (${startGuard.code}) — ${startGuard.message}`,
        payload: {
          ...inboundEventPayload(context.event, contextData),
          code: startGuard.code,
          conversationId: startGuard.conversationId,
          reason: startGuard.reason,
        },
      });
      return;
    }
  }
  const runMetaClient = await resolveAutomationMetaClient({
    automationId,
    conversationId: runConvIdForMeta,
    contactId: context.contactId ?? null,
    dealId: context.dealId ?? null,
    channelId: runChannelId,
  });

  if (humanize.markAsRead && wamid && runMetaClient.configured) {
    try {
      await runMetaClient.markAsRead(wamid);
    } catch (err) {
      log.debug("Falha ao marcar mensagem como lida:", err instanceof Error ? err.message : err);
    }
  }

  const metaWebhookEventId =
    typeof contextData.metaWebhookEventId === "string"
      ? contextData.metaWebhookEventId
      : null;

  // Antes do STARTED desta tentativa: SUCCESS da tentativa anterior.
  const completedOnPriorAttempt =
    (payload.attemptsMade ?? 0) > 0
      ? await loadRetryCompletedStepIds(automationId, context.contactId)
      : new Set<string>();

  await logStep({
    automationId,
    contactId: context.contactId,
    dealId: context.dealId,
    status: "STARTED",
    message: triggerTypeLabel(context.event),
    payload: inboundEventPayload(context.event, contextData),
    metaWebhookEventId,
  });

  const rt = await resolveRuntimeContext(automationId, payload, automation.name);
  if (!rt) {
    await logStep({
      automationId,
      contactId: context.contactId,
      dealId: context.dealId,
      status: "FAILED",
      message: `Contato ou negócio não encontrado`,
      payload: inboundEventPayload(context.event, contextData),
    });
    return;
  }

  // Nova tentativa do job segue a versão em que a execução começou. Execução
  // nova fica na versão no ar, mesmo com outra ainda parada na antiga (o
  // disparo manual reaproveita o contexto dela).
  rt.automationVersion = null;
  if (rt.contactId && (await runsArePinned())) {
    const alive = (payload.attemptsMade ?? 0) > 0 ? await getActiveContext(automationId, rt.contactId) : null;
    if (alive) {
      const run = await automationForRun(automation, { currentStepId: alive.currentStepId, variables: alive.variables });
      automation = run.automation;
      rt.automationVersion = run.version;
    } else {
      rt.automationVersion = await versionForNewRun(automation);
    }
  }

  // A partir daqui qualquer escrita feita por executeStep/createDealEvent/
  // logEvent eh imputada a AUTOMATION (label = nome da automacao). Antes
  // ficava como SYSTEM ou herdava o ator do disparador (webhook/UI), o
  // que confundia o feed (mostrava o user humano que enviou a mensagem
  // como autor da troca de stage feita pelo bot).
  await runWithActor(
    {
      type: "AUTOMATION",
      label: automation.name,
      ref: automation.id,
    },
    async () => {

  let stepsFailed = 0;
  const stepById = new Map(automation.steps.map((s) => [s.id, s]));
  const NONE_ID = "__none__";
  const MAX_ITER = automation.steps.length * 2 + 10;

  let current: typeof automation.steps[0] | undefined = automation.steps[0];
  // "Tag adicionada" com vários caminhos: começa pelo passo ligado à tag
  // que foi adicionada. Caminho sem passo ligado → não executa nada.
  if (rt.event === "tag_added" && automation.triggerType === "tag_added") {
    const routes = readTagRoutes(automation.triggerConfig);
    if (routes.length > 0) {
      const route = matchTagRoute(routes, rt.data);
      current = route?.nextStepId ? stepById.get(route.nextStepId) : undefined;
    }
  }
  if (rt.contactId && rt.event === "stage_changed") {
    const stageId = readString(rt.data, "toStageId") ?? readString(rt.data, "stageId");
    if (stageId) {
      const cluster = await loadIntentionalStageClusterIds(rt.contactId, stageId);
      if (cluster.length > 0 && rt.dealId && cluster.includes(rt.dealId)) {
        rt.data.intentionalStageClusterStageId = stageId;
      }
    }
  }
  if (rt.contactId && current) {
    await ensureExecutionContext(automationId, rt.contactId, current.id, {
      conversationId: rt.conversation?.id ?? contextData.conversationId ?? null,
      ...(rt.automationVersion ? { [AUTOMATION_VERSION_VAR]: rt.automationVersion } : {}),
      ...(typeof rt.data.intentionalStageClusterStageId === "string"
        ? { intentionalStageClusterStageId: rt.data.intentionalStageClusterStageId }
        : {}),
    });
  }
  let iterations = 0;
  let flowVariables: Record<string, unknown> = {};
  // Quando o último step executado pausou o fluxo (skipRemaining), o
  // contexto recém-criado por pauseAwaitingReply precisa sobreviver ao
  // fim da execução — senão o clique/resposta do cliente cai no vazio.
  let pausedAtEnd = false;
  // Passo de entrega barrado pela proteção do agente de IA: fim desta execução.
  let stoppedByOwnershipProtection = false;

  while (current && iterations < MAX_ITER) {
    iterations++;
    const step = current;
    const stepLabel = STEP_TYPE_LABELS[step.type] ?? step.type;
    const stepConfig = step.config as Record<string, unknown>;
    const enrichedConfig = { ...stepConfig, __stepId: step.id, __variables: flowVariables };
    const { __rfPos: _, __stepId: _s, nextStepId: _n, __hasExplicitEdges: _e, ...cleanConfig } = stepConfig;

    let result: StepResult;
    try {
      if (completedOnPriorAttempt.has(step.id) && !RETRY_REROUTE_STEP_TYPES.has(step.type)) {
        if (RETRY_PAUSE_STEP_TYPES.has(step.type)) {
          log.info(`[${traceId}] Retry: "${step.type}" já SUCCESS e pausa — não reexecuta`);
          pausedAtEnd = true;
          break;
        }
        if (step.type === "delay") {
          const delayMs = Number(stepConfig.ms ?? stepConfig.milliseconds ?? 0);
          if (shouldPersistDelay(Math.max(0, Math.floor(Number.isFinite(delayMs) ? delayMs : 0)))) {
            log.info(`[${traceId}] Retry: delay persistido já SUCCESS — não reexecuta`);
            pausedAtEnd = true;
            break;
          }
        }
        log.info(`[${traceId}] Retry: pulando "${step.type}" ${step.id} (já SUCCESS)`);
        // execute_distribution é um IF. result={} segue o nextStepId
        // (saída Distribuído). Se a tentativa anterior não atribuiu,
        // o retry tem que continuar na saída Sem agente.
        if (step.type === "execute_distribution") {
          const elseId =
            typeof stepConfig.elseStepId === "string" ? stepConfig.elseStepId.trim() : "";
          const branched = await leadsRetryBranch(automationId, rt.contactId, step.id, elseId);
          result = branched ?? {};
        } else {
          result = {};
        }
      } else {
      await humanizeBeforeStep(step.type, humanize, wamid, runMetaClient);

      // A origem (automação + nº do card) viaja pelo ALS para que TODO
      // evento de timeline escrito dentro do passo — inclusive os
      // gravados por services indiretos, como o motor da Distribuição
      // Inteligente — registre qual card causou a ação.
      const nidPeek =
        typeof stepConfig.nextStepId === "string" ? stepConfig.nextStepId.trim() : "";
      rt.nextStepType =
        nidPeek && nidPeek !== NONE_ID ? stepById.get(nidPeek)?.type ?? null : null;
      result = await runStepWithProactiveGuard({
        event: context.event,
        step,
        rt,
        flowVariables,
        run: async () =>
          runWithAutomationOrigin(
            buildStepOrigin(rt, automation.name, step, automation.steps),
            () => executeStep(step.type, enrichedConfig, rt),
          ),
      });
      if (result.proactiveHeld) {
        await logStep({
          automationId,
          contactId: rt.contactId,
          dealId: rt.dealId,
          stepId: step.id,
          stepType: step.type,
          status: result.proactiveExpired ? "HELD_EXPIRED" : "HELD",
          message: `${stepLabel} — ${result.note ?? "retido pelo kill switch"}`,
          payload: cleanConfig,
        });
        pausedAtEnd = true;
        break;
      }
      if (result.ownershipProtected) {
        // O fluxo desta execução termina neste passo, com o motivo legível no log.
        // Sem `pausedAtEnd`: o contexto é encerrado como em qualquer fim de fluxo.
        await logStep({
          automationId,
          contactId: rt.contactId,
          dealId: rt.dealId,
          stepId: step.id,
          stepType: step.type,
          status: "SKIPPED",
          message: `${stepLabel} — ${result.note ?? AI_ATTENDING_PROTECTED_MESSAGE}`,
          payload: cleanConfig,
        });
        stoppedByOwnershipProtection = true;
        break;
      }
      if (result.setVariable) {
        flowVariables = { ...flowVariables, [result.setVariable.name]: result.setVariable.value };
        rt.data = { ...rt.data, ...flowVariables };
      }
      if (result.setVariables) {
        flowVariables = { ...flowVariables, ...result.setVariables };
        rt.data = { ...rt.data, ...flowVariables };
      }
      // 27/mai/26 — Refresh das tags no `rt` após add_tag/remove_tag pra
      // que conditions subsequentes (no MESMO fluxo, sem wait_for_reply
      // no meio) enxerguem o estado atualizado. Antes o snapshot vinha
      // de `resolveRuntimeContext` e ficava stale, fazendo `has_tag`
      // sempre retornar false.
      if (step.type === "assign_owner" || step.type === "execute_distribution") {
        await refreshAutomationOwnerSnapshot(rt);
      }
      if (step.type === "add_tag" || step.type === "remove_tag") {
        const snap = await loadAutomationTagSnapshot(rt.contactId, rt.dealId);
        rt.contactTagIds = snap.contactTagIds;
        rt.contactTagNames = snap.contactTagNames;
        rt.dealTagIds = snap.dealTagIds;
        rt.dealTagNames = snap.dealTagNames;
      }
      // 03/jun/26 — Mesmo motivo das tags: se um `update_field` mudou
      // um custom field (de contato ou negócio), um webhook subsequente
      // que use `{{contactCustomFields.<x>}}` precisa enxergar o valor
      // atualizado. Recarregamos só os custom fields (tags não mudam
      // aqui) pra evitar query desnecessária.
      // Delay inline (≤30s) e webhook também: o n8n grava o deal na
      // resposta ou durante a espera, e a condição/mensagem seguinte
      // precisa ler o valor novo. Delay persistido só agenda e sai
      // (`skipRemaining`) — o reload acontece no `continueFromStep`
      // quando a espera acaba.
      if (
        step.type === "update_field" ||
        step.type === "webhook" ||
        (step.type === "delay" && !result.skipRemaining)
      ) {
        const snap = await loadAutomationCustomFieldsSnapshot(
          rt.contactId,
          rt.dealId,
        );
        rt.contactCustomFields = snap.contactCustomFields;
        rt.dealCustomFields = snap.dealCustomFields;
      }
      await logStep({
        automationId,
        contactId: rt.contactId,
        dealId: rt.dealId,
        stepId: step.id,
        stepType: step.type,
        status: "SUCCESS",
        message: `${stepLabel} — ${result.note ?? "OK"}`,
        payload: cleanConfig,
      });
      await logAutomationRoute({
        automationId,
        contactId: rt.contactId,
        dealId: rt.dealId,
        stepId: step.id,
        stepType: step.type,
        route: routeKeyAfterStep(step.type, result),
      });
      if (result.skipRemaining && !result.gotoStepId) {
        pausedAtEnd = true;
        break;
      }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`[${traceId}] Falha no step "${step.type}":`, msg);

      if (isOutboundGuardBlockedError(err)) {
        // Trava de última milha: retenção, não falha de envio. Sem ramo de
        // falha e sem contar erro. Teto por conversa: o passo fica retido e
        // sai de novo quando a janela esvazia; demais motivos encerram o fluxo.
        const retry = await holdStepForGuardCap(rt, step, err, flowVariables);
        if (retry) pausedAtEnd = true;
        await logStep({
          automationId,
          contactId: rt.contactId,
          dealId: rt.dealId,
          stepId: step.id,
          stepType: step.type,
          status: "SKIPPED",
          message: `${stepLabel} — ${msg}${retry ? ` — ${retry}` : ""}`,
          payload: cleanConfig,
        });
        break;
      }

      const sendFail =
        META_SEND_FAILURE_STEP_TYPES.has(step.type) ? classifyMetaSendFailure(err) : null;
      const failureGoto = sendFail ? resolveFailureGotoStepId(stepConfig) : null;
      if (sendFail && failureGoto && stepById.has(failureGoto)) {
        await logStep({
          automationId,
          contactId: rt.contactId,
          dealId: rt.dealId,
          stepId: step.id,
          stepType: step.type,
          status: "FAILED_HANDLED",
          message: `${stepLabel} — falha de envio (fallback): ${msg}`,
          payload: cleanConfig,
        });
        current = stepById.get(failureGoto);
        continue;
      }

      stepsFailed++;
      await logStep({
        automationId,
        contactId: rt.contactId,
        dealId: rt.dealId,
        stepId: step.id,
        stepType: step.type,
        status: "FAILED",
        message: `${stepLabel} — ${msg}`,
        payload: cleanConfig,
      });
      break;
    }

    if (result.gotoStepId && stepById.has(result.gotoStepId)) {
      current = stepById.get(result.gotoStepId);
      continue;
    }
    if (result.gotoStepId) {
      log.warn(`[${traceId}] Step "${step.type}" tem gotoStepId=${result.gotoStepId} inválido — fim de fluxo`);
      break;
    }

    const nid = typeof stepConfig.nextStepId === "string" ? stepConfig.nextStepId : null;
    if (nid === NONE_ID) break;
    if (nid && stepById.has(nid)) {
      current = stepById.get(nid);
    } else if (nid) {
      // nextStepId aponta pra step inexistente (foi apagado): para o fluxo
      // ao invés de cair na ordem da array (que poderia disparar passos
      // de outros ramos por engano).
      log.warn(`[${traceId}] Step "${step.type}" tem nextStepId=${nid} inválido — fim de fluxo`);
      break;
    } else {
      // Sem nextStepId definido: fallback linear é seguro só na primeira
      // execução (passos antigos pré-migration). Para evitar surpresas em
      // ramos paralelos, só cai pro próximo da array se o passo está em
      // posição linear (ainda não foi alvo de connect explícito).
      const hasExplicitEdges = stepConfig.__hasExplicitEdges === true;
      if (hasExplicitEdges) {
        log.debug(`[${traceId}] Step "${step.type}" sem nextStepId e __hasExplicitEdges — fim de ramo`);
        break;
      }
      const idx = automation.steps.indexOf(step);
      current = idx >= 0 ? automation.steps[idx + 1] : undefined;
    }
  }

  if (rt.contactId && !pausedAtEnd) {
    try {
      await closeStrandedContext(automationId, rt.contactId);
    } catch (err) {
      log.warn(
        `[${traceId}] closeStrandedContext falhou:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  const status = stepsFailed > 0 ? "COMPLETED_WITH_ERRORS" : "COMPLETED";
  await logStep({
    automationId,
    contactId: rt.contactId,
    dealId: rt.dealId,
    status,
    message: stoppedByOwnershipProtection
      ? `Interrompida: conversa em atendimento por agente de IA (${automation.steps.length} passos)`
      : stepsFailed > 0
        ? `Finalizada com erros (${automation.steps.length} passos)`
        : `Finalizada com sucesso (${automation.steps.length} passos)`,
    payload: inboundEventPayload(context.event, contextData),
    metaWebhookEventId,
  });

  if (rt.dealId) {
    createDealEvent(
      rt.dealId,
      null,
      "AUTOMATION_EXECUTED",
      {
        automationId,
        automationName: automation.name,
        event: context.event,
        stepsTotal: automation.steps.length,
        stepsFailed,
        status,
      },
      {
        type: "AUTOMATION",
        label: automation.name ? `Automação: ${automation.name}` : "Automação",
        ref: automationId,
      },
    ).catch(() => {});
  } else if (rt.contactId) {
    // Sem deal: ainda registramos no feed (/logs) pra dar visibilidade da
    // execução — importante para automações manuais disparadas pela conversa.
    logEvent({
      type: "AUTOMATION_EXECUTED",
      entityType: "CONTACT",
      entityId: rt.contactId,
      entityLabel: automation.name,
      contactId: rt.contactId,
      conversationId: rt.conversation?.id ?? null,
      meta: {
        automationId,
        automationName: automation.name,
        event: context.event,
        stepsTotal: automation.steps.length,
        stepsFailed,
        status,
      },
    }).catch(() => {});
  }

  // Disparo manual: NÃO postamos mais um card de status ("executada...") no
  // chat. As próprias mensagens enviadas pelos steps já são tagueadas com
  // `triggeredByName` (via withOrgFromCtx acima), então o inbox as exibe com
  // o selo "Manual" + avatar do agente que acionou (colab) — reproduzindo a
  // mensagem enviada, sem log redundante. Runs sem envio ao cliente ficam
  // visíveis apenas no activity log (AUTOMATION_EXECUTED).
    },
  );
}

const STEP_TYPE_LABELS: Record<string, string> = {
  send_email: "Enviar e-mail",
  move_stage: "Mover estágio",
  mark_deal_won: "Ganho",
  mark_deal_lost: "Perda",
  assign_owner: "Atribuir responsável",
  add_tag: "Adicionar tag",
  remove_tag: "Remover tag",
  update_field: "Atualizar campo",
  create_activity: "Criar atividade",
  send_whatsapp_message: "Mensagem WhatsApp",
  send_whatsapp_template: "Template WhatsApp",
  send_whatsapp_media: "Mídia WhatsApp",
  send_whatsapp_interactive: "Botões WhatsApp",
  send_whatsapp_list: "Lista WhatsApp",
  send_whatsapp_flow: "Formulário FLOW",
  send_product: "Enviar produto",
  webhook: "Webhook",
  delay: "Atraso",
  condition: "Condição",
  update_lead_score: "Lead score",
  question: "Pergunta ao lead",
  wait_for_reply: "Aguardar resposta",
  wait_for_document: "Aguardar documento",
  closing_protocol: "Encerramento (aguardar + agente)",
  set_variable: "Definir variável",
  goto: "Ir para",
  finish: "Finalizar fluxo",
  create_deal: "Criar negócio",
  finish_conversation: "Encerrar conversa",
  tabulate_conversation: "Tabular conversa",
  business_hours: "Horário comercial",
  check_agent_status: "Status do agente",
  execute_distribution: "Executar distribuição",
};

export type ContinueFromStepResult = {
  /** Ids dos passos executados com sucesso (ou retidos). */
  executed: string[];
  /** Algum passo fora de SILENT_STEP_TYPES terminou com SUCCESS ou HELD. */
  talked: boolean;
  /** Algum passo de atribuição/departamento/distribuição foi executado. */
  routed: boolean;
};

export async function continueFromStep(
  automationId: string,
  contactId: string,
  fromStepId: string,
  variables: Record<string, unknown>
): Promise<ContinueFromStepResult | void> {
  const live = await prisma.automation.findUnique({
    where: { id: automationId },
    include: { steps: { orderBy: { position: "asc" } } },
  });
  if (!live || !live.active) return;
  // Termina na versão em que a execução começou (chave da org).
  const { automation, version: automationVersion } = await automationForRun(live, {
    currentStepId: fromStepId,
    variables,
  });

  const humanize = readHumanizeSettings(automation.triggerConfig);

  const fromIndex = automation.steps.findIndex((s) => s.id === fromStepId);
  if (fromIndex < 0) return;

  const contact = await prisma.contact.findUnique({ where: { id: contactId } });
  if (!contact) return;

  const dealInclude = {
    stage: { select: { name: true, pipelineId: true, pipeline: { select: { name: true } } } },
  } as const;
  let dealRaw = await prisma.deal.findFirst({
    where: { contactId, status: "OPEN" },
    orderBy: { updatedAt: "desc" },
    include: dealInclude,
  });
  if (!dealRaw) {
    // Retomada depois de botão/espera. O gatilho "Perdido" dispara com o
    // card fechado; sem este fallback a condição vê os campos vazios, o
    // mover ignora e a distribuição não recebe o dealId.
    const pinnedId =
      typeof variables.dealId === "string" ? variables.dealId.trim() : "";
    if (pinnedId) {
      dealRaw = await prisma.deal.findFirst({
        where: { id: pinnedId, contactId },
        include: dealInclude,
      });
    }
  }
  if (!dealRaw) {
    dealRaw = await prisma.deal.findFirst({
      where: { contactId },
      orderBy: { updatedAt: "desc" },
      include: dealInclude,
    });
  }
  const loadedDeal = dealRaw;
  const deal: DealWithNames | null = loadedDeal
    ? (() => {
        const { stage, ...dealOnly } = loadedDeal;
        return {
          ...(dealOnly as Deal & { contactId: string | null }),
          stageName: stage?.name ?? "",
          pipelineId: stage?.pipelineId ?? "",
          pipelineName: stage?.pipeline?.name ?? "",
        };
      })()
    : null;

  const conversation = await loadConversationSnapshot(contactId, variables);

  // 27/mai/26 — Carrega tags do contato e do deal pra que as conditions
  // com `has_tag`/`not_has_tag` enxerguem o estado atual. Antes,
  // `continueFromStep` montava o `rt` sem esses arrays e a condition
  // sempre caía no else (operador relatou: "selecionei CLT, condição
  // veio depois e foi ignorada").
  const tagSnapshot = await loadAutomationTagSnapshot(contactId, deal?.id);
  const customFieldsSnapshot = await loadAutomationCustomFieldsSnapshot(
    contactId,
    deal?.id,
  );

  const rt: RuntimeContext = {
    automationId,
    automationName: automation.name,
    automationVersion,
    contactId,
    dealId: deal?.id,
    event: "continue",
    data: variables,
    contact,
    deal,
    conversation,
    contactTagIds: tagSnapshot.contactTagIds,
    contactTagNames: tagSnapshot.contactTagNames,
    dealTagIds: tagSnapshot.dealTagIds,
    dealTagNames: tagSnapshot.dealTagNames,
    contactCustomFields: customFieldsSnapshot.contactCustomFields,
    dealCustomFields: customFieldsSnapshot.dealCustomFields,
    // Continuação após wait/question: mantém profundidade base (0). O
    // encadeamento relevante ocorre no fluxo principal (executeStep).
    depth: 0,
    // Canal do ticket/inbound que retomou o fluxo — não o último outbound
    // (podia ser outra conexão). Ver `loadLastAutomationChannelId`.
    activeChannelId: await loadLastAutomationChannelId(contactId, {
      conversationId:
        conversation?.id ??
        (typeof variables.conversationId === "string"
          ? variables.conversationId
          : null),
      channelId:
        (typeof variables.channelId === "string" ? variables.channelId : null) ??
        conversation?.channelId ??
        null,
    }),
  };

  const contChannelId =
    (typeof variables.channelId === "string" && variables.channelId.trim()
      ? variables.channelId.trim()
      : null) ?? conversation?.channelId ?? null;
  let contConvIdForMeta: string | undefined = conversation?.id;
  if (!contConvIdForMeta) {
    const c = await prisma.conversation.findFirst({
      where: { contactId, channel: "whatsapp" },
      select: { id: true },
    });
    contConvIdForMeta = c?.id;
  }
  const contMetaClient = await resolveAutomationMetaClient({
    automationId,
    conversationId: contConvIdForMeta,
    contactId,
    dealId: deal?.id ?? null,
    channelId: contChannelId,
  });

  const wamidForRead = await getLastInboundWamid(contactId);
  if (humanize.markAsRead && wamidForRead && contMetaClient.configured) {
    try {
      await contMetaClient.markAsRead(wamidForRead);
    } catch (err) {
      log.debug("Falha ao marcar mensagem como lida (continuação):", err instanceof Error ? err.message : err);
    }
  }

  await logStep({
    automationId,
    contactId,
    dealId: deal?.id,
    status: "STARTED",
    message: "Continuando fluxo",
    payload: inboundEventPayload("continue", {
      ...(contChannelId ? { channelId: contChannelId } : {}),
    }),
  });

  // Continuacao tambem roda como AUTOMATION (mesmo motivo do runAutomationInline).
  const contExecuted: string[] = [];
  let contTalked = false;
  let contRouted = false;
  await runWithActor(
    { type: "AUTOMATION", label: automation.name, ref: automation.id },
    async () => {

  const stepById = new Map(automation.steps.map((s) => [s.id, s]));
  const NONE_ID = "__none__";
  const MAX_ITER = automation.steps.length * 2 + 10;

  let current: typeof automation.steps[0] | undefined = automation.steps[fromIndex];
  let iterations = 0;
  let flowVariables: Record<string, unknown> = { ...variables };

  while (current && iterations < MAX_ITER) {
    iterations++;
    const step = current;
    const stepLabel = STEP_TYPE_LABELS[step.type] ?? step.type;
    const stepConfig = {
      ...(step.config as Record<string, unknown>),
      __stepId: step.id,
      __variables: flowVariables,
    };

    const wamid = await getLastInboundWamid(contactId);
    await humanizeBeforeStep(step.type, humanize, wamid, contMetaClient);

    let result: StepResult;
    try {
      const nidPeek =
        typeof (step.config as Record<string, unknown>).nextStepId === "string"
          ? String((step.config as Record<string, unknown>).nextStepId).trim()
          : "";
      rt.nextStepType =
        nidPeek && nidPeek !== NONE_ID ? stepById.get(nidPeek)?.type ?? null : null;
      result = await runStepWithProactiveGuard({
        event: automation.triggerType,
        step,
        rt,
        flowVariables,
        run: async () =>
          runWithAutomationOrigin(
            buildStepOrigin(rt, automation.name, step, automation.steps),
            () => executeStep(step.type, stepConfig, rt),
          ),
      });
      if (result.proactiveHeld) {
        await logStep({
          automationId,
          contactId,
          dealId: rt.dealId,
          stepId: step.id,
          stepType: step.type,
          status: result.proactiveExpired ? "HELD_EXPIRED" : "HELD",
          message: `${stepLabel} — ${result.note ?? "retido pelo kill switch"}`,
        });
        contExecuted.push(step.id);
        if (!SILENT_STEP_TYPES.has(step.type)) contTalked = true;
        break;
      }
      if (result.ownershipProtected) {
        await logStep({
          automationId,
          contactId,
          dealId: rt.dealId,
          stepId: step.id,
          stepType: step.type,
          status: "SKIPPED",
          message: `${stepLabel} — ${result.note ?? AI_ATTENDING_PROTECTED_MESSAGE}`,
        });
        break;
      }
      contExecuted.push(step.id);
      if (!SILENT_STEP_TYPES.has(step.type)) contTalked = true;
      if (ROUTING_STEP_TYPES.has(step.type)) contRouted = true;
      if (result.setVariable) {
        flowVariables = { ...flowVariables, [result.setVariable.name]: result.setVariable.value };
        rt.data = { ...rt.data, ...flowVariables };
      }
      if (result.setVariables) {
        flowVariables = { ...flowVariables, ...result.setVariables };
        rt.data = { ...rt.data, ...flowVariables };
      }
      if (step.type === "assign_owner" || step.type === "execute_distribution") {
        await refreshAutomationOwnerSnapshot(rt);
      }
      if (step.type === "add_tag" || step.type === "remove_tag") {
        const snap = await loadAutomationTagSnapshot(rt.contactId, rt.dealId);
        rt.contactTagIds = snap.contactTagIds;
        rt.contactTagNames = snap.contactTagNames;
        rt.dealTagIds = snap.dealTagIds;
        rt.dealTagNames = snap.dealTagNames;
      }
      if (
        step.type === "update_field" ||
        step.type === "webhook" ||
        (step.type === "delay" && !result.skipRemaining)
      ) {
        const snap = await loadAutomationCustomFieldsSnapshot(
          rt.contactId,
          rt.dealId,
        );
        rt.contactCustomFields = snap.contactCustomFields;
        rt.dealCustomFields = snap.dealCustomFields;
      }
      await logStep({
        automationId,
        contactId,
        dealId: deal?.id,
        stepId: step.id,
        stepType: step.type,
        status: "SUCCESS",
        message: `${stepLabel} — ${result.note ?? "OK"}`,
      });
      await logAutomationRoute({
        automationId,
        contactId,
        dealId: deal?.id,
        stepId: step.id,
        stepType: step.type,
        route: routeKeyAfterStep(step.type, result),
      });
      if (result.skipRemaining && !result.gotoStepId) {
        break;
      }
    } catch (err) {
      // Passo que pode falar e caiu no catch: pode ter enviado antes de
      // falhar, então conta como "falou" (legado: a mensagem não é devolvida).
      if (!SILENT_STEP_TYPES.has(step.type)) contTalked = true;
      const msg = err instanceof Error ? err.message : String(err);
      if (isOutboundGuardBlockedError(err)) {
        // Teto por conversa: retém o passo para nova tentativa (ver acima).
        const retry = await holdStepForGuardCap(rt, step, err, flowVariables);
        await logStep({
          automationId,
          contactId,
          dealId: deal?.id,
          stepId: step.id,
          stepType: step.type,
          status: "SKIPPED",
          message: `${stepLabel} — ${msg}${retry ? ` — ${retry}` : ""}`,
        });
        break;
      }
      const baseCfgForFail = step.config as Record<string, unknown>;
      const sendFail =
        META_SEND_FAILURE_STEP_TYPES.has(step.type) ? classifyMetaSendFailure(err) : null;
      const failureGoto = sendFail ? resolveFailureGotoStepId(baseCfgForFail) : null;
      if (sendFail && failureGoto && stepById.has(failureGoto)) {
        await logStep({
          automationId,
          contactId,
          dealId: deal?.id,
          stepId: step.id,
          stepType: step.type,
          status: "FAILED_HANDLED",
          message: `${stepLabel} — falha de envio (fallback): ${msg}`,
        });
        current = stepById.get(failureGoto);
        continue;
      }
      await logStep({
        automationId,
        contactId,
        dealId: deal?.id,
        stepId: step.id,
        stepType: step.type,
        status: "FAILED",
        message: `${stepLabel} — ${msg}`,
      });
      break;
    }

    if (result.gotoStepId && stepById.has(result.gotoStepId)) {
      current = stepById.get(result.gotoStepId);
      continue;
    }
    if (result.gotoStepId) {
      log.warn(`continueFromStep: step "${step.type}" tem gotoStepId=${result.gotoStepId} inválido — fim`);
      break;
    }

    const baseCfg = step.config as Record<string, unknown>;
    const nid = typeof baseCfg.nextStepId === "string" ? baseCfg.nextStepId : null;
    if (nid === NONE_ID) break;
    if (nid && stepById.has(nid)) {
      current = stepById.get(nid);
    } else if (nid) {
      log.warn(`continueFromStep: step "${step.type}" tem nextStepId=${nid} inválido — fim`);
      break;
    } else {
      // Sem nextStepId: continueFromStep está no meio de um ramo
      // (chegou aqui via wait_for_reply/question/buttons). Cair pra
      // automation.steps[idx+1] aqui pode disparar o passo do RAMO
      // VIZINHO por engano — então só seguimos se o step estiver
      // explicitamente sem __hasExplicitEdges (legado pré-migration).
      const hasExplicitEdges = baseCfg.__hasExplicitEdges === true;
      if (hasExplicitEdges) break;
      const idx = automation.steps.indexOf(step);
      current = idx >= 0 ? automation.steps[idx + 1] : undefined;
    }
  }

  // 12/ago/26 — closeStrandedContext roda INCONDICIONALMENTE ao fim da
  // continuação. O guard `contPausedAtEnd` deixava vazar o contexto quando
  // o fluxo terminava num step que retorna skipRemaining SEM persistir
  // espera (condition sem branch casada e sem else, round_robin sem
  // destino, business_hours fechado sem else): RUNNING eterno sem timer,
  // segurando a trava de reentrada do contato. Esperas legítimas não são
  // afetadas — toda pausa real persiste currentStepId pausante
  // (question/wait_for_reply/interactive/list/template/send c/ "Sem
  // resposta") ou timeoutAt (delay persistido) ANTES de retornar
  // skipRemaining, e closeStrandedContext recusa o fechamento nesses
  // casos (PAUSING_STEP_TYPES + isDelayWait).
  try {
    await closeStrandedContext(automationId, contactId);
  } catch (err) {
    log.warn(
      `continueFromStep closeStrandedContext falhou:`,
      err instanceof Error ? err.message : err,
    );
  }

  await logStep({
    automationId,
    contactId,
    dealId: deal?.id,
    status: "COMPLETED",
    message: "Finalizada com sucesso",
    payload: inboundEventPayload("continue", {
      ...(contChannelId ? { channelId: contChannelId } : {}),
    }),
  });

  if (deal?.id) {
    createDealEvent(
      deal.id,
      null,
      "AUTOMATION_EXECUTED",
      {
        automationId,
        automationName: automation.name,
        event: "continue",
        stepsTotal: automation.steps.length,
        status: "COMPLETED",
      },
      {
        type: "AUTOMATION",
        label: automation.name ? `Automação: ${automation.name}` : "Automação",
        ref: automationId,
      },
    ).catch(() => {});
  }
    },
  );
  return { executed: contExecuted, talked: contTalked, routed: contRouted };
}
