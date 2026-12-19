import type { Prisma } from "@prisma/client";

import { probeInboundMedia } from "@/lib/ai-agents/media-placeholder";
import { toPublicMediaUrl } from "@/lib/public-media-url";
import { messageHasMedia } from "@/lib/ai-agents/tabulation-classify-policy";
import { getLogger } from "@/lib/logger";
import { gateReleasedItem } from "@/lib/proactive-release";
import { prisma } from "@/lib/prisma";
import { logAutomationRoute, logWaitEnded, type WaitEndedClosedBy } from "@/lib/automation-route-log";
import type { PendingEndReason } from "@/lib/pending-action";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
// prismaBase + withSystemContext usados apenas em sweepExpiredTimeouts
// (cross-tenant). Os outros helpers deste arquivo sao chamados de
// API routes / webhooks que ja tem contexto montado.
import { prismaBase } from "@/lib/prisma-base";
import { publishAutomationState } from "@/lib/realtime-events";
import { getOrgIdOrNull } from "@/lib/request-context";
import { withSystemContext } from "@/lib/webhook-context";
import { oldRunsWhere, pinnedCurrentSteps, withPinnedSteps } from "@/services/automation-pinned-run";
import { WHATSAPP_SESSION_WINDOW_MS } from "@/services/whatsapp-session-expiry";
import {
  checkProactiveSend,
  noteProactiveHoldExpired,
  proactiveHoldExpired,
  readProactiveHoldLimitMs,
  withProactiveSendScope,
} from "@/lib/proactive-send-guard";

const log = getLogger("automation-context");

/** Campanha/fluxo pausado no contato: o inbound é resposta do bot, não chamado novo. */
export async function contactHasPausedAutomation(contactId: string): Promise<boolean> {
  const row = await prisma.automationContext.findFirst({
    where: { contactId, status: "PAUSED" },
    select: { id: true },
  });
  return row != null;
}

/** Conversa em que a automação da campanha ficou esperando o botão. */
export async function pausedAutomationConversationId(
  contactId: string,
): Promise<string | null> {
  const row = await prisma.automationContext.findFirst({
    where: { contactId, status: "PAUSED" },
    orderBy: { updatedAt: "desc" },
    select: { variables: true },
  });
  const vars =
    row?.variables && typeof row.variables === "object"
      ? (row.variables as Record<string, unknown>)
      : null;
  const id = typeof vars?.conversationId === "string" ? vars.conversationId.trim() : "";
  return id || null;
}

/**
 * Notifica o inbox (SSE `automation_state`) que o conjunto de automações
 * ativas de um contato mudou — o frontend invalida o cache do chip
 * "robô em execução". Best-effort: nunca derruba o fluxo da automação.
 */
function notifyAutomationState(row: {
  organizationId?: string | null;
  contactId?: string | null;
  automationId?: string | null;
  status?: string | null;
  createdAt?: Date | string | null;
}) {
  if (!row?.contactId || !row.organizationId) return;
  try {
    const status = row.status ?? null;
    const createdAt =
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : typeof row.createdAt === "string"
          ? row.createdAt
          : null;
    publishAutomationState({
      organizationId: row.organizationId,
      contactId: row.contactId,
      automationId: row.automationId ?? null,
      status,
      active: status === "RUNNING" || status === "PAUSED",
      createdAt,
    });
  } catch {
    /* best-effort */
  }
}

function readNumber(cfg: unknown, key: string): number | undefined {
  if (!cfg || typeof cfg !== "object") return undefined;
  const v = (cfg as Record<string, unknown>)[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Tipos de step que PAUSAM o fluxo aguardando próxima mensagem do contato.
 * Ao TRANSICIONAR pra um deles via processIncomingMessage, precisamos:
 *  1. Setar `currentStepId = step.id`
 *  2. Setar `timeoutAt` se o step tem `timeoutMs` configurado (cronômetro)
 *  3. NÃO chamar continueFromStep (esses steps pausam o fluxo)
 */
export const PAUSING_STEP_TYPES = new Set([
  "question",
  "send_whatsapp_interactive",
  "send_whatsapp_list",
  "send_whatsapp_flow",
  "send_whatsapp_template",
  "send_whatsapp_message",
  "wait_for_reply",
  "wait_for_document",
  "closing_protocol",
]);

/**
 * Texto puro só pausa com `timeoutAt` (aresta "Sem resposta").
 * RUNNING nesse passo sem timer = execução ainda no ar: o
 * `ensureExecutionContext` aponta para o 1º passo e o inbound que
 * disparou `conversation_created` não é resposta. Consumir aqui
 * reenviava o menu (inicio-pipe duplicado, Cruzeiro EaD 22/set/26).
 */
export function isInFlightPlainSend(args: {
  stepType?: string | null;
  timeoutAt?: Date | null;
}): boolean {
  return args.stepType === "send_whatsapp_message" && args.timeoutAt == null;
}

/** RUNNING sem timer mais velho que isso é vazamento (sweeper fecha). */
const STALE_NO_TIMER_MS = 2 * 60 * 1000;

/**
 * Execução ainda no ar: `ensureExecutionContext` aponta para o 1º passo
 * (ex.: condição) e o ponteiro só anda quando o fluxo pausa. Um 2º inbound
 * nesses segundos ("Boa tarde" + "Tudo bem?") não é resposta; cancelar
 * aqui encerrava o contexto e o clique no menu enviado logo depois caía
 * no vazio (Cruzeiro, deal 118143, 27/nov/26).
 */
export function isInFlightRunStart(args: {
  stepType?: string | null;
  timeoutAt?: Date | null;
  updatedAt: Date;
  now?: number;
}): boolean {
  if (args.timeoutAt != null) return false;
  if (args.stepType && PAUSING_STEP_TYPES.has(args.stepType)) return false;
  return (args.now ?? Date.now()) - args.updatedAt.getTime() < STALE_NO_TIMER_MS;
}

/** Marcador de "fim de ramo" gravado pelo canvas em saídas não conectadas. */
const NONE_STEP_ID = "__none__";

/**
 * `true` quando o step veio do editor de canvas com as saídas desenhadas à
 * mão. Nesses steps NUNCA caímos no fallback linear (`steps[index + 1]`):
 * `automation.steps` está ordenado por `position`, que é ordem de CRIAÇÃO
 * no canvas e não do fluxo — em automações ramificadas o "próximo da array"
 * pertence a outro ramo.
 *
 * Mesma guarda que `automation-executor.ts` já aplica nos dois loops de
 * execução. Aqui ela cobre os pontos de RETOMADA (resposta do cliente e
 * timeout), que era por onde o bug escapava.
 */
export function hasExplicitEdges(config: unknown): boolean {
  return (
    config !== null &&
    typeof config === "object" &&
    (config as Record<string, unknown>).__hasExplicitEdges === true
  );
}

/**
 * Próximo step por POSIÇÃO na array. Só é permitido em automações legadas
 * (pré-canvas, sem `__hasExplicitEdges`); nas demais devolve `null` para o
 * chamador tratar como fim de ramo.
 */
export function linearFallbackStepId(
  steps: { id: string; config: unknown }[],
  currentStepId: string,
): string | null {
  const idx = steps.findIndex((s) => s.id === currentStepId);
  if (idx < 0) return null;
  if (hasExplicitEdges(steps[idx].config)) return null;
  return steps[idx + 1]?.id ?? null;
}

/**
 * Variável da resposta recebida. O canvas grava `saveToVariable: ""`
 * quando o campo fica em branco; isso não pode descartar o texto
 * (CEP `{{lastResponse}}` gravava string vazia e o passo seguia OK).
 */
export function replyVariableName(config: Record<string, unknown>): string {
  const raw = config.saveToVariable;
  const name = typeof raw === "string" ? raw.trim() : "";
  return name || "lastResponse";
}

/** Lê uma referência de step do config, tratando `""`/`__none__` como ausente. */
export function readStepRef(config: unknown, key: string): string | null {
  if (config === null || typeof config !== "object") return null;
  const v = (config as Record<string, unknown>)[key];
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed || trimmed === NONE_STEP_ID) return null;
  return trimmed;
}

/**
 * Teto para o step `delay` rodar inline (setTimeout) no worker. Acima
 * disso a espera é persistida (contexto RUNNING + `timeoutAt`) e retomada
 * pelo `sweepExpiredTimeouts` — delays longos não seguram slot de
 * concorrência nem morrem com restart/deploy (incidente 11/ago/26:
 * delay de 7d do "Follow-up de envio de vaga" congelou os 5 slots do
 * worker-automations e parou TODAS as automações).
 */
export const DELAY_INLINE_MAX_MS = Math.max(
  0,
  Number(process.env.AUTOMATION_DELAY_INLINE_MAX_MS ?? 30_000),
);

export function shouldPersistDelay(waitMs: number, inlineMax = DELAY_INLINE_MAX_MS): boolean {
  return waitMs > inlineMax;
}

const PAUSED_CONTEXT_TTL_DEFAULT_MS = 24 * 60 * 60 * 1000;

/**
 * TTL de segurança para step pausante SEM `timeoutMs` do autor do fluxo.
 *
 * Sem `timeoutAt` o contexto fica RUNNING para sempre — `sweepExpiredTimeouts`
 * só varre `timeoutAt IS NOT NULL`. Isso trava o re-disparo da automação para
 * o contato E o 1º atendimento da IA, que sai em
 * `first_attendance_skip_automation_waiting` enquanto houver contexto ativo
 * (caso Juliana, 24/ago/26: template "BV - CALOUROS" com botões e sem
 * timeout configurado).
 *
 * `AUTOMATION_PAUSED_CONTEXT_TTL_MS=0` desliga.
 */
export const PAUSED_CONTEXT_TTL_MS = (() => {
  // Var vazia no painel (`AUTOMATION_PAUSED_CONTEXT_TTL_MS=`) tem que cair no
  // default — `Number("")` é 0, que desligaria o TTL sem ninguém pedir.
  const raw = process.env.AUTOMATION_PAUSED_CONTEXT_TTL_MS?.trim();
  if (!raw) return PAUSED_CONTEXT_TTL_DEFAULT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return PAUSED_CONTEXT_TTL_DEFAULT_MS;
  return parsed;
})();

/**
 * Marca, nas variáveis do contexto, que o `timeoutAt` do step atual veio do
 * TTL e não do canvas. `processTimeout` usa isso para só ENCERRAR o contexto,
 * sem seguir `timeoutGotoStepId`/fallback linear — o autor nunca configurou
 * um timeout ali, então disparar um ramo seria inventar comportamento.
 */
const PAUSED_TTL_VAR = "__pausedTtlStepId";

/**
 * Passo retido pelo kill switch de envio proativo (E0.1): o contexto fica
 * parado NESTE passo com timer curto; no vencimento o `processTimeout`
 * executa o mesmo passo de novo (que relê a chave). Mensagem do cliente
 * nesse meio não é resposta a um envio que não saiu.
 */
export const PROACTIVE_HOLD_VAR = "__proactiveHoldStepId";

/** Quando a retenção do passo começou (ISO). Fica até o passo sair ou vencer. */
export const PROACTIVE_HOLD_SINCE_VAR = "__proactiveHoldSince";

/**
 * Horário (ms) reservado para o passo retido sair no ritmo de soltura da org
 * (`proactive.release.ratePerMinute`). Ao chegar nele, sai sem reservar de novo.
 */
export const PROACTIVE_RELEASE_SLOT_VAR = "__proactiveReleaseSlot";

/**
 * Passo retido pelo teto por conversa da trava de envio (rajada de mensagens
 * automáticas em 1 min): o contexto fica parado NESTE passo até a janela
 * esvaziar e o `processTimeout` executa o mesmo passo de novo, de onde parou.
 * Mensagem do cliente nesse meio zera o teto e antecipa a nova tentativa.
 */
export const GUARD_CAP_HOLD_VAR = "__guardCapHoldStepId";

/** Quantas vezes o passo já foi retido pelo teto (limita as novas tentativas). */
export const GUARD_CAP_TRIES_VAR = "__guardCapHoldTries";

/** Teto de novas tentativas do mesmo passo retido; depois o fluxo encerra como antes. */
export const GUARD_CAP_MAX_TRIES = 5;

export function guardCapHeldStepId(
  variables: Record<string, unknown> | null | undefined,
  currentStepId: string | null | undefined,
): string | null {
  const held = variables?.[GUARD_CAP_HOLD_VAR];
  return typeof held === "string" && held && held === currentStepId ? held : null;
}

export function parseHoldSince(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function proactiveHeldStepId(
  variables: Record<string, unknown> | null | undefined,
  currentStepId: string | null | undefined,
): string | null {
  const held = variables?.[PROACTIVE_HOLD_VAR];
  return typeof held === "string" && held && held === currentStepId ? held : null;
}

function usesPausedTtl(explicitTimeoutMs: number | undefined): boolean {
  if (explicitTimeoutMs && explicitTimeoutMs > 0) return false;
  return PAUSED_CONTEXT_TTL_MS > 0;
}

/** `timeoutAt` de um step pausante: o do autor; senão o TTL de segurança. */
export function pausedStepTimeoutMs(
  explicitTimeoutMs: number | undefined,
): number | undefined {
  if (explicitTimeoutMs && explicitTimeoutMs > 0) return explicitTimeoutMs;
  return PAUSED_CONTEXT_TTL_MS > 0 ? PAUSED_CONTEXT_TTL_MS : undefined;
}

/** Grava/limpa o marcador de TTL sintético nas variáveis do contexto. */
export function markPausedTtl(
  variables: Record<string, unknown>,
  stepId: string,
  explicitTimeoutMs: number | undefined,
): Record<string, unknown> {
  const next = { ...variables };
  if (usesPausedTtl(explicitTimeoutMs)) next[PAUSED_TTL_VAR] = stepId;
  else delete next[PAUSED_TTL_VAR];
  return next;
}

/** Hora (ISO) em que o passo pausante foi armado. Base da regra "armada antes do encerramento". */
export const ARMED_AT_VAR = "__armedAt";
/** Menu mantido para clique depois do encerramento da conversa vinculada (política `end`). */
export const LINK_CLOSED_AT_VAR = "__linkClosedAt";
/** Contexto continuado pela IA ao encerrar a conversa: pertence à conversa que encerra, não é tocado. */
export const CLOSE_HANDOFF_CONVERSATION_VAR = "__closeHandoffConversationId";
/**
 * A continuação do encerramento já armou a espera protegida pela marca acima.
 * Vida da marca: vale para UMA espera (a armada pela continuação). Morre na
 * primeira resposta consumida (processIncomingMessage) ou no rearme seguinte
 * sem encerramento (`markArmedAt` vê esta marca e apaga as duas).
 */
export const CLOSE_HANDOFF_ARMED_VAR = "__closeHandoffArmed";

/**
 * Conversa em que o fluxo falou por último, quando não é `conversationId`: a
 * automação responde pelo número da última mensagem do cliente, que pode ser
 * outro ticket. É com ela que a espera termina na política `end`.
 */
export const WAIT_CONVERSATION_VAR = "__waitConversationId";

/** Conversa a que a espera pertence na política `end`. */
export function waitConversationId(vars: Record<string, unknown> | null | undefined): string {
  for (const v of [vars?.[WAIT_CONVERSATION_VAR], vars?.conversationId]) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** A espera foi armada pela continuação do encerramento da conversa vinculada? */
function isCloseHandoffWait(vars: Record<string, unknown>, linkedConvId: string): boolean {
  return (
    linkedConvId !== "" &&
    vars[CLOSE_HANDOFF_CONVERSATION_VAR] === linkedConvId &&
    vars[CLOSE_HANDOFF_ARMED_VAR] === true
  );
}

/** Grava `__armedAt` (agora) nas variáveis de um contexto que acaba de pausar. */
export function markArmedAt(
  variables: Record<string, unknown>,
  now: Date = new Date(),
): Record<string, unknown> {
  // Armar de novo é uma espera nova: a marca de menu mantido (#422) pertence à
  // espera antiga e não vale para esta. A marca do encerramento pela IA
  // (`__closeHandoffConversationId`) fica: a continuação arma a espera ANTES do
  // hook do encerramento, que precisa vê-la para não encerrar essa espera.
  const next: Record<string, unknown> = { ...variables, [ARMED_AT_VAR]: now.toISOString() };
  delete next[LINK_CLOSED_AT_VAR];
  if (typeof next[CLOSE_HANDOFF_CONVERSATION_VAR] === "string") {
    if (next[CLOSE_HANDOFF_ARMED_VAR] === true) {
      // Segundo arme depois do encerramento: a marca já cumpriu o papel.
      delete next[CLOSE_HANDOFF_CONVERSATION_VAR];
      delete next[CLOSE_HANDOFF_ARMED_VAR];
    } else {
      // Primeiro arme depois da marca: é a espera da continuação.
      next[CLOSE_HANDOFF_ARMED_VAR] = true;
    }
  }
  return next;
}

/** Hora do arme: `__armedAt`; contexto antigo sem a marca usa `updatedAt`. */
export function contextArmedAt(
  variables: Record<string, unknown> | null | undefined,
  updatedAt: Date,
): Date {
  const raw = variables?.[ARMED_AT_VAR];
  if (typeof raw === "string") {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return updatedAt;
}

/** `true` se o `timeoutAt` que acabou de expirar foi armado pelo TTL. */
function timeoutCameFromTtl(
  variables: Record<string, unknown>,
  currentStepId: string,
): boolean {
  return variables[PAUSED_TTL_VAR] === currentStepId;
}

export type InteractiveOption = {
  text?: string;
  title?: string;
  id?: string;
  gotoStepId?: string;
  kind?: string;
  flowDefinitionId?: string;
  flowCta?: string;
};

/**
 * Clique de botão ou lista. O passo costuma ir com `saveToVariable: ""`,
 * e o texto caía na chave vazia — `{{lastResponse}}` no atualizar campo
 * gravava branco. O texto livre desse passo não muda.
 */
export function rememberClickedOption(
  variables: Record<string, unknown>,
  messageContent: string,
  option?: InteractiveOption,
): Record<string, unknown> {
  const clicked =
    messageContent.trim() || (option?.title || option?.text || "").trim();
  if (!clicked) return variables;
  const next: Record<string, unknown> = { ...variables, lastResponse: clicked };
  const blankKey = "";
  if (next[blankKey] === messageContent || next[blankKey] === clicked) {
    delete next[blankKey];
  }
  return next;
}

export const AWAITING_FLOW_VAR = "__awaitingFlow";

export type AwaitingFlowState = {
  stepId: string;
  buttonId: string;
  flowToken: string;
  gotoStepId?: string;
  /** Id do Flow na Meta (sessão ou botão do template). */
  metaFlowId?: string;
  /** Nome do formulário ou do template enviado. */
  flowName?: string;
  conversationId?: string;
  channelId?: string;
  /**
   * Tokens de envios anteriores DESTE passo (reenvio por Outra resposta).
   * A resposta a qualquer um deles conclui o passo.
   */
  priorFlowTokens?: string[];
};

/** Tokens enviados por passo de Formulário FLOW: `{ [stepId]: token[] }`. */
export const FLOW_TOKENS_SENT_VAR = "__flowTokensSent";
const MAX_FLOW_TOKENS_PER_STEP = 10;

/**
 * Variáveis da espera de um Formulário FLOW. Guarda o histórico de tokens do
 * passo: "Outra resposta" ligada de volta ao Flow reenvia o formulário com
 * token novo, e o candidato costuma preencher um anterior (DNAWORK #80491 —
 * texto e PDF antes do formulário; respondeu o 2º envio, o passo esperava o
 * 3º e ficou parado até o timeout mandar para a perda).
 */
export function flowWaitVars(
  existing: Record<string, unknown>,
  state: Omit<AwaitingFlowState, "priorFlowTokens">,
): Record<string, unknown> {
  const rawMap = existing[FLOW_TOKENS_SENT_VAR];
  const map: Record<string, string[]> =
    rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)
      ? { ...(rawMap as Record<string, string[]>) }
      : {};
  const prior = (Array.isArray(map[state.stepId]) ? map[state.stepId] : [])
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0 && t !== state.flowToken)
    .slice(-(MAX_FLOW_TOKENS_PER_STEP - 1));
  map[state.stepId] = [...prior, state.flowToken];
  return {
    [AWAITING_FLOW_VAR]: { ...state, ...(prior.length ? { priorFlowTokens: prior } : {}) },
    [FLOW_TOKENS_SENT_VAR]: map,
  };
}

/** Token do nfm_reply é o do envio atual ou de um envio anterior do passo. */
function flowTokenMatchesAwaiting(awaiting: AwaitingFlowState, token: string): boolean {
  return token === awaiting.flowToken || (awaiting.priorFlowTokens ?? []).includes(token);
}

function optStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function readAwaitingFlow(variables: Record<string, unknown>): AwaitingFlowState | null {
  const raw = variables[AWAITING_FLOW_VAR];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const stepId = optStr(o.stepId);
  const buttonId = optStr(o.buttonId);
  const flowToken = optStr(o.flowToken);
  if (!stepId || !buttonId || !flowToken) return null;
  const gotoStepId = optStr(o.gotoStepId);
  const metaFlowId = optStr(o.metaFlowId);
  const flowName = optStr(o.flowName);
  const conversationId = optStr(o.conversationId);
  const channelId = optStr(o.channelId);
  const priorFlowTokens = Array.isArray(o.priorFlowTokens)
    ? o.priorFlowTokens.map(optStr).filter(Boolean)
    : [];
  return {
    stepId,
    buttonId,
    flowToken,
    ...(gotoStepId ? { gotoStepId } : {}),
    ...(metaFlowId ? { metaFlowId } : {}),
    ...(flowName ? { flowName } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(channelId ? { channelId } : {}),
    ...(priorFlowTokens.length ? { priorFlowTokens } : {}),
  };
}

export function interactiveButtonId(b: InteractiveOption, idx: number): string {
  return (b.id || "").trim() || `btn_${idx}`;
}

export type InteractiveMenuDecision =
  | { action: "complete_flow"; buttonId: string }
  | { action: "goto_button"; button: InteractiveOption }
  | { action: "stay"; reason?: "flow_token" | "non_text" }
  | { action: "no_match" };

export type InteractiveOnNonText = "stay" | "else";

const DOCUMENT_MEDIA_KINDS = new Set(["image", "video", "document", "sticker"]);
const AUDIO_FILE_RE = /\.(?:mp3|ogg|opus|m4a|wav|aac|amr|oga|weba)(?:$|[?#\s])/i;

/** Áudio ou recado de voz. O aguardar documento não segue com isso. */
export function inboundIsAudio(input: {
  messageContent: string;
  messageType?: string | null;
  mediaUrl?: string | null;
}): boolean {
  const type = (input.messageType ?? "").trim().toLowerCase();
  if (
    type === "audio" ||
    type === "ptt" ||
    type === "voice" ||
    type === "voice_note" ||
    type.startsWith("audio/")
  ) {
    return true;
  }
  if (
    type === "image" ||
    type === "photo" ||
    type.startsWith("image/") ||
    type === "video" ||
    type.startsWith("video/") ||
    type === "sticker"
  ) {
    return false;
  }
  const probe = probeInboundMedia({
    content: input.messageContent,
    messageType: type || null,
  });
  if (probe.kind === "audio") return true;
  if (probe.kind === "image" || probe.kind === "video" || probe.kind === "sticker") return false;
  return AUDIO_FILE_RE.test(`${input.messageContent ?? ""}\n${input.mediaUrl ?? ""}`);
}

/**
 * O aguardar documento continua esperando com áudio e com o aviso
 * `unsupported` sem arquivo (álbum de fotos: a Meta manda o aviso e as
 * fotos em seguida). Com o aviso, o texto "Tipo de mensagem não suportado"
 * ia para o campo no lugar do arquivo.
 */
export function waitForDocumentStays(input: {
  messageContent: string;
  messageType?: string | null;
  mediaUrl?: string | null;
}): boolean {
  if (inboundIsAudio(input)) return true;
  const type = (input.messageType ?? "").trim().toLowerCase();
  return type === "unsupported" && !(input.mediaUrl ?? "").trim();
}

/**
 * Arquivo do contato na saída "Documento recebido": foto, PDF, Word,
 * vídeo, figurinha ou outra mídia. Áudio não conta. Texto, clique de
 * botão, localização e contato compartilhado também não.
 */
export function inboundIsDocument(input: {
  messageContent: string;
  messageType?: string | null;
  mediaUrl?: string | null;
}): boolean {
  if (inboundIsAudio(input)) return false;
  const type = (input.messageType ?? "").trim().toLowerCase();
  if (type === "text" || type === "interactive" || type === "button") return false;
  if (type === "unsupported") return true;
  if (
    (input.mediaUrl ?? "").trim() &&
    type !== "location" &&
    type !== "contact" &&
    type !== "contacts"
  ) {
    return true;
  }
  const probe = probeInboundMedia({
    content: input.messageContent,
    messageType: type || null,
  });
  return Boolean(probe.kind && DOCUMENT_MEDIA_KINDS.has(probe.kind));
}

/** Imagem, áudio, documento, sticker, álbum Meta `unsupported` — não é clique do menu. */
export function isNonTextMenuInbound(input: {
  messageContent: string;
  messageType?: string | null;
  interactiveId?: string | null;
}): boolean {
  if ((input.interactiveId ?? "").trim()) return false;
  const type = (input.messageType ?? "").trim().toLowerCase();
  if (type === "unsupported") return true;
  return messageHasMedia({
    direction: "in",
    content: input.messageContent,
    messageType: input.messageType,
  });
}

/**
 * Botões WhatsApp com a aresta "Outra resposta" desenhada: qualquer inbound
 * que não seja um dos botões (texto, imagem, PDF, áudio, sticker) segue
 * essa saída. Sem a aresta, mídia continua no passo (`stay`).
 */
export function interactiveMenuOnNonText(input: {
  stepType: string;
  elseGotoStepId: string | null;
  configured?: string | null;
}): InteractiveOnNonText {
  if (input.stepType === "send_whatsapp_interactive" && input.elseGotoStepId) {
    return "else";
  }
  return String(input.configured ?? "stay").trim().toLowerCase() === "else" ? "else" : "stay";
}

/**
 * Decide o que fazer com um inbound enquanto o passo espera botões/lista.
 * nfm_reply não pode cair em "Outra resposta" se já houver um Flow aberto.
 * Mídia/unsupported ficam no passo (`stay`) só quando `onNonText` não é `else`.
 */
export function decideInteractiveMenuInbound(input: {
  buttons: InteractiveOption[];
  messageContent: string;
  interactiveId?: string | null;
  flowReply?: boolean;
  flowToken?: string | null;
  awaitingFlow?: AwaitingFlowState | null;
  messageType?: string | null;
  onNonText?: InteractiveOnNonText;
}): InteractiveMenuDecision {
  const awaiting = input.awaitingFlow;
  const inboundToken = (input.flowToken ?? "").trim();
  if (awaiting && input.flowReply) {
    if (!inboundToken || flowTokenMatchesAwaiting(awaiting, inboundToken)) {
      return { action: "complete_flow", buttonId: awaiting.buttonId };
    }
    return { action: "stay", reason: "flow_token" };
  }

  const matched = matchInteractiveOption(
    input.buttons,
    input.messageContent,
    input.interactiveId,
  );
  if (matched) {
    return { action: "goto_button", button: matched };
  }

  const onNonText = input.onNonText === "else" ? "else" : "stay";
  if (
    onNonText === "stay" &&
    isNonTextMenuInbound({
      messageContent: input.messageContent,
      messageType: input.messageType,
      interactiveId: input.interactiveId,
    })
  ) {
    return { action: "stay", reason: "non_text" };
  }

  return { action: "no_match" };
}

export type FlowStepInboundDecision = "complete" | "else" | "stay";

const GENERIC_FLOW_LABELS = new Set(["flow", "sent", "nfm_reply", "flow_reply"]);

/**
 * A Meta às vezes manda o id ou o nome do Flow e às vezes só "flow".
 * `true`/`false` é evidência. `undefined` é omissão — não decide sozinho.
 */
export function flowMetaMatchesAwaiting(
  awaiting: AwaitingFlowState | null,
  inboundMetaFlowId?: string | null,
  inboundFlowName?: string | null,
): boolean | undefined {
  if (!awaiting) return undefined;
  const id = (inboundMetaFlowId ?? "").trim();
  const name = (inboundFlowName ?? "").trim();
  if (id && awaiting.metaFlowId) return id === awaiting.metaFlowId;
  if (!name || GENERIC_FLOW_LABELS.has(name.toLowerCase())) return undefined;
  if (awaiting.metaFlowId && name === awaiting.metaFlowId) return true;
  if (awaiting.flowName && name.toLowerCase() === awaiting.flowName.toLowerCase()) return true;
  if (awaiting.metaFlowId || awaiting.flowName) return false;
  return undefined;
}

/**
 * Node `send_whatsapp_flow`.
 * Conclusão só com o token deste envio, ou sem token quando a correlação
 * é única (mesmo Flow, ou a única espera desta conversa). Outro Flow fica
 * no passo. Mensagem comum segue "Outra resposta" só se a aresta existe;
 * sem aresta, permanece — e `processIncomingMessage` não consome a mensagem
 * (gatilhos e IA seguem; a espera continua armada).
 */
export function decideFlowStepInbound(input: {
  flowReply?: boolean;
  flowToken?: string | null;
  awaitingFlow?: AwaitingFlowState | null;
  elseConfigured?: boolean;
  inboundMetaFlowId?: string | null;
  inboundFlowName?: string | null;
  inboundConversationId?: string | null;
  inboundChannelId?: string | null;
  /** Não há outra espera de Flow na mesma conversa. */
  soleAwaitingOnConversation?: boolean;
}): FlowStepInboundDecision {
  const awaiting = input.awaitingFlow ?? null;
  const inboundConv = (input.inboundConversationId ?? "").trim();
  const inboundChannel = (input.inboundChannelId ?? "").trim();
  if (
    awaiting?.conversationId &&
    inboundConv &&
    awaiting.conversationId !== inboundConv
  ) {
    return "stay";
  }
  if (awaiting?.channelId && inboundChannel && awaiting.channelId !== inboundChannel) {
    return "stay";
  }

  if (input.flowReply) {
    const inboundToken = (input.flowToken ?? "").trim();
    if (!awaiting) return "stay";
    if (inboundToken) {
      return flowTokenMatchesAwaiting(awaiting, inboundToken) ? "complete" : "stay";
    }
    const meta = flowMetaMatchesAwaiting(
      awaiting,
      input.inboundMetaFlowId,
      input.inboundFlowName,
    );
    if (meta === true) return "complete";
    if (meta === false) return "stay";
    if (input.soleAwaitingOnConversation) return "complete";
    return "stay";
  }

  if (input.elseConfigured) return "else";
  return "stay";
}

/** Template aprovado só entra neste node se o cadastro local tem botão Flow. */
export function flowTemplateRowHasFlowButton(
  row: { flowId?: string | null; buttonTypes?: readonly string[] | null } | null | undefined,
): boolean {
  if (!row) return false;
  return Boolean(row.flowId?.trim() || row.buttonTypes?.includes("FLOW"));
}

/** Flow de sessão só pode sair dentro da janela de 24h do último inbound. */
export function sessionFlowWindowOpen(
  lastInboundAt: Date | null | undefined,
  now = Date.now(),
): boolean {
  const inboundAt = lastInboundAt?.getTime() ?? 0;
  return inboundAt > 0 && now - inboundAt < WHATSAPP_SESSION_WINDOW_MS;
}

/** Passos que já são a espera de resposta — o envio anterior não pausa. */
const REPLY_WAIT_STEP_TYPES = new Set(["wait_for_reply", "wait_for_document", "closing_protocol"]);

/**
 * Envio seguido de Aguardar resposta, Aguardar documento ou protocolo de
 * encerramento: a espera e o "não responde" são desse passo. Vale para
 * mensagem, template e (via `menuHandsWaitToNextStep`) Botões e Lista sem
 * aresta. O Formulário FLOW NÃO usa: ele tem quatro saídas próprias (Flow
 * respondido, Outra resposta, Caso o contato não responda e erro no envio) e
 * sempre espera no próprio passo (DNAWORK "Perdido", 06/nov/26: texto no lugar
 * do formulário seguia o caminho de quem preencheu).
 */
export function nextStepOwnsReplyWait(nextStepType: string | null | undefined): boolean {
  return REPLY_WAIT_STEP_TYPES.has(nextStepType ?? "");
}

/**
 * Botões e Lista só entregam a espera ao passo seguinte quando não têm o
 * que rotear: nenhuma opção com aresta própria e sem Outra resposta. Com
 * aresta, o clique precisa voltar para este passo.
 */
export function menuHandsWaitToNextStep(input: {
  nextStepType: string | null | undefined;
  options: readonly unknown[];
  elseGotoStepId?: string | null;
}): boolean {
  if (!nextStepOwnsReplyWait(input.nextStepType)) return false;
  if (readStepRef(input, "elseGotoStepId")) return false;
  return !input.options.some((o) => readStepRef(o, "gotoStepId"));
}

/** Clique de botão/lista ou nfm_reply deve retomar menu pausado mesmo com humano atendendo. */
export function shouldResumePausedMenuDespiteHumanAttendance(opts?: {
  interactiveId?: string | null;
  flowReply?: boolean;
}): boolean {
  return Boolean(opts?.flowReply || (opts?.interactiveId ?? "").trim());
}

/**
 * Quando cancelar contextos pausados porque há humano no ticket.
 * Dono herdado no card (reativação de perdidos) NÃO cancela — o robô
 * ainda espera a resposta do cliente. `hasHumanReply` sticky do ciclo
 * anterior também não cancela. Só cancela se o consultor falou DEPOIS
 * da pausa (`humanReplyDuringPauseCancels`), salvo clique/flow.
 */
export function shouldCancelPausedAutomationForHumanAttendance(input: {
  humanAttending: boolean;
  hasHumanReply: boolean;
  interactiveId?: string | null;
  flowReply?: boolean;
}): boolean {
  if (!input.humanAttending) return false;
  if (shouldResumePausedMenuDespiteHumanAttendance(input)) return false;
  return input.hasHumanReply;
}

/**
 * `hasHumanReply` é sticky no ticket. Na reativação de perdidos o
 * consultor falou no ciclo anterior; isso não pode cancelar o
 * `wait_for_reply` quando o cliente responde ao template. Só cancela
 * se o humano falou DEPOIS que o fluxo pausou.
 */
export function humanReplyDuringPauseCancels(input: {
  humanAttending: boolean;
  hasHumanReply: boolean;
  interactiveId?: string | null;
  flowReply?: boolean;
  lastHumanReplyAt?: Date | null;
  pausedAt?: Date | null;
}): boolean {
  if (!shouldCancelPausedAutomationForHumanAttendance(input)) return false;
  const pausedAt = input.pausedAt;
  if (!pausedAt) return true;
  const spokeAt = input.lastHumanReplyAt;
  if (!spokeAt) return false;
  return spokeAt.getTime() > pausedAt.getTime();
}

/**
 * Encerrar o contexto porque o consultor falou durante a espera?
 * Automação com "continuar mesmo se o consultor responder" nunca encerra
 * por isso: segue do passo onde parou.
 */
export function humanReplyEndsContext(
  keepRunningOnAgentReply: boolean,
  input: Parameters<typeof humanReplyDuringPauseCancels>[0],
): boolean {
  if (keepRunningOnAgentReply) return false;
  return humanReplyDuringPauseCancels(input);
}

/**
 * Ticket já RESOLVED quando a espera começou (template de reativação
 * gravado no ticket encerrado). O timeout do canvas ainda deve seguir
 * — marcar perdido / mover etapa. Abortar só se o encerramento
 * aconteceu durante a espera.
 */
export function conversationResolvedBeforePause(
  status: string | null | undefined,
  closedAt: Date | null | undefined,
  pausedAt: Date,
): boolean {
  if (status !== "RESOLVED") return false;
  if (!closedAt) return true;
  return closedAt.getTime() <= pausedAt.getTime();
}

/**
 * `wait_for_reply` captura QUALQUER texto livre. Com a conversa atribuída à
 * IA, um contexto parado nesse passo engolia a pergunta do cliente antes de
 * o agente rodar: o inbound virava "resposta do robô", o fluxo seguia para o
 * próximo passo e `replied: true` silenciava a IA no webhook.
 *
 * Clique de botão/lista e `nfm_reply` continuam retomando o fluxo — ali o
 * cliente respondeu ao robô de propósito.
 */
export function waitForReplyHijacksAiTurn(input: {
  stepType: string;
  assigneeType?: string | null;
  interactiveId?: string | null;
  flowReply?: boolean;
}): boolean {
  if (input.stepType !== "wait_for_reply") return false;
  if (input.assigneeType !== "AI") return false;
  return !shouldResumePausedMenuDespiteHumanAttendance(input);
}

/**
 * Configuração da org que devolve o comportamento anterior: com a IA
 * atendendo, clique de botão/lista ainda retoma o fluxo parado.
 */
export const RESUME_FLOW_WHILE_AI_ATTENDS_KEY = "automations.resumeWhileAiAttends";

/**
 * Conversa atribuída a um agente de IA: a resposta é do agente. Um fluxo
 * parado esperando o cliente (texto, menu, lista, template, protocolo de
 * encerramento) não consome a mensagem — sai de cena e ela segue para o
 * agente. Antes só o texto livre num `wait_for_reply` seguia; o clique nos
 * botões que o próprio agente mandou retomava o fluxo, que terminava sem
 * responder, e o `replied: true` calava a IA: o cliente ficava sem resposta
 * e, como foi o último a falar, a inatividade também não encerrava.
 *
 * Fica com o fluxo só a resposta de formulário (WhatsApp Flow): é dado que o
 * fluxo pediu.
 */
export function aiOwnsInboundOverFlow(input: {
  stepType: string;
  assigneeType?: string | null;
  interactiveId?: string | null;
  flowReply?: boolean;
  /** `RESUME_FLOW_WHILE_AI_ATTENDS_KEY` ligada na org. */
  resumeFlowWhileAiAttends?: boolean;
}): boolean {
  if (input.assigneeType !== "AI") return false;
  if (!PAUSING_STEP_TYPES.has(input.stepType)) return false;
  if (input.flowReply) return false;
  if (input.resumeFlowWhileAiAttends) return waitForReplyHijacksAiTurn(input);
  return true;
}

/**
 * Casa resposta de botão/lista com a opção do config.
 * O executor envia `b.id || btn_${i}` / `r.id || row_${i}` (0-based) — quando
 * o JSON salvo não tem `id`, o `list_reply.id`/`button_reply.id` ainda casa
 * pelo fallback de índice.
 */
export function matchInteractiveOption(
  options: InteractiveOption[],
  messageContent: string,
  interactiveId?: string | null,
): InteractiveOption | undefined {
  const normalized = messageContent.trim().toLowerCase();
  const firstLine = normalized.split(/\r?\n/, 1)[0]?.trim() ?? normalized;
  const idNorm = (interactiveId ?? "").trim().toLowerCase();
  return options.find((b, idx) => {
    const label = (b.title || b.text || "").trim().toLowerCase();
    const btnId = (b.id || "").trim().toLowerCase();
    // Ids efetivos iguais aos gerados em automation-executor.ts
    const effectiveRowId = (btnId || `row_${idx}`).toLowerCase();
    const effectiveBtnId = (btnId || `btn_${idx}`).toLowerCase();
    return (
      (label && (label === normalized || label === firstLine)) ||
      (btnId && btnId === normalized) ||
      (idNorm && btnId && btnId === idNorm) ||
      (idNorm && (idNorm === effectiveRowId || idNorm === effectiveBtnId)) ||
      (!btnId &&
        idNorm &&
        (idNorm === `row_${idx}` || idNorm === `btn_${idx}`))
    );
  });
}

const GENERIC_BTN_ID = /^(btn|row)_\d+$/i;

function optionLabel(b: InteractiveOption): string {
  return (b.title || b.text || "").trim().toLowerCase();
}

/** Meta corta título de botão interativo em 20 chars — compara nessa janela. */
function titlesEquivalent(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.slice(0, 20) === b.slice(0, 20);
}

export function buttonsFromStepConfig(config: unknown): InteractiveOption[] {
  if (!config || typeof config !== "object") return [];
  const cfg = config as Record<string, unknown>;
  const fromButtons = Array.isArray(cfg.buttons) ? (cfg.buttons as InteractiveOption[]) : [];
  const fromRows = Array.isArray(cfg.rows) ? (cfg.rows as InteractiveOption[]) : [];
  return fromButtons.length > 0 ? fromButtons : fromRows;
}

/**
 * WhatsApp não desativa botões de mensagens anteriores. O aluno clica
 * "Receber dados de acesso" do welcome enquanto o robô espera o menu do
 * curso — o passo atual não casa e o else pede "clique numa opção".
 *
 * Procura o botão no resto da automação: id explícito (não btn_N genérico)
 * ou título único. Título repetido sem id distintivo não adivinha.
 */
export function matchStaleInteractiveOption(
  steps: { id: string; config: unknown }[],
  currentStepId: string,
  messageContent: string,
  interactiveId?: string | null,
): InteractiveOption | undefined {
  const catalog: InteractiveOption[] = [];
  for (const step of steps) {
    if (step.id === currentStepId) continue;
    catalog.push(...buttonsFromStepConfig(step.config));
  }
  if (catalog.length === 0) return undefined;

  const idNorm = (interactiveId ?? "").trim().toLowerCase();
  if (idNorm && !GENERIC_BTN_ID.test(idNorm)) {
    const byId = catalog.filter((b) => (b.id || "").trim().toLowerCase() === idNorm);
    if (byId.length === 1) return byId[0];
  }

  const needle = messageContent.trim().toLowerCase().split(/\r?\n/, 1)[0] ?? "";
  if (!needle) return undefined;
  const byTitle = catalog.filter((b) => titlesEquivalent(optionLabel(b), needle));
  if (byTitle.length === 1) return byTitle[0];
  if (byTitle.length > 1 && idNorm) {
    const byTitleAndId = byTitle.filter((b) => (b.id || "").trim().toLowerCase() === idNorm);
    if (byTitleAndId.length === 1) return byTitleAndId[0];
  }
  return undefined;
}

export async function getActiveContext(automationId: string, contactId: string) {
  return prisma.automationContext.findFirst({
    where: {
      automationId,
      contactId,
      status: "RUNNING",
    },
    orderBy: { updatedAt: "desc" },
  });
}

/**
 * Outra automação encerrou o ticket: solta esperas (menu/timeout) das
 * demais para não mandar "falta de interação" em conversa já RESOLVED
 * nem travar o re-disparo no próximo inbound.
 *
 * `skipEndPolicy`: pula só o contexto que `endConversationWaitsOnClose` manteve
 * para o clique (marca `__linkClosedAt`; tabela do #422). Esperas de texto já
 * saem COMPLETED pelo hook; as demais (vinculadas a outra conversa, sem
 * conversationId, retidas pelo kill switch, armadas depois do encerramento)
 * continuam soltas como hoje. Sem a marca, nada muda (`consume`/`release`).
 */
export async function releaseOtherAutomationContexts(args: {
  contactId: string;
  exceptAutomationId?: string | null;
  conversationId?: string | null;
  skipEndPolicy?: boolean;
}): Promise<number> {
  const rows = await prisma.automationContext.findMany({
    where: {
      contactId: args.contactId,
      status: "RUNNING",
      ...(args.exceptAutomationId
        ? { automationId: { not: args.exceptAutomationId } }
        : {}),
    },
    select: { id: true, variables: true },
  });
  const wantConv = args.conversationId?.trim() || "";
  let n = 0;
  for (const row of rows) {
    const vars = (row.variables as Record<string, unknown>) ?? {};
    if (wantConv) {
      const cid = typeof vars.conversationId === "string" ? vars.conversationId.trim() : "";
      if (cid && cid !== wantConv) continue;
    }
    if (args.skipEndPolicy && typeof vars[LINK_CLOSED_AT_VAR] === "string") continue;
    await advanceContext(row.id, null, vars);
    n += 1;
  }
  return n;
}

type StepRow = { id: string; type: string; config: unknown };

async function loadSteps(stepIds: string[]): Promise<Map<string, StepRow>> {
  const ids = [...new Set(stepIds)];
  if (ids.length === 0) return new Map();
  const steps = await prisma.automationStep.findMany({
    where: { id: { in: ids } },
    select: { id: true, type: true, config: true },
  });
  return new Map(steps.map((st) => [st.id, st as StepRow]));
}

function stepConfig(step: StepRow): Record<string, unknown> {
  return step.config && typeof step.config === "object" ? (step.config as Record<string, unknown>) : {};
}

/**
 * Passo que, com a conversa vinculada encerrada, ainda espera o CLIQUE do
 * contato: menu, lista, formulário e modelo com botão roteado. Texto não
 * consome mais; o clique segue o fluxo.
 */
export function stepKeepsForClick(step: { type: string; config: unknown }): boolean {
  if (
    step.type === "send_whatsapp_interactive" ||
    step.type === "send_whatsapp_list" ||
    step.type === "send_whatsapp_flow"
  ) {
    return true;
  }
  if (step.type === "send_whatsapp_template") {
    const buttons = stepConfig(step as StepRow).buttons;
    return (
      Array.isArray(buttons) &&
      buttons.some(
        (b) =>
          b &&
          typeof b === "object" &&
          typeof (b as { gotoStepId?: unknown }).gotoStepId === "string" &&
          Boolean((b as { gotoStepId: string }).gotoStepId.trim()),
      )
    );
  }
  return false;
}

/**
 * A IA encerra a conversa e continua a automação (`continueV2AutomationOnClose`):
 * a espera que a continuação armar pertence a essa conversa, mas é a
 * continuação do encerramento, não uma espera velha. Marca o contexto para o
 * hook de `end` não tocá-lo.
 */
export async function markCloseHandoff(contextId: string, conversationId: string): Promise<void> {
  const row = await prisma.automationContext.findUnique({
    where: { id: contextId },
    select: { variables: true },
  });
  const vars = (row?.variables as Record<string, unknown> | null) ?? {};
  await prisma.automationContext.update({
    where: { id: contextId },
    data: {
      variables: {
        ...vars,
        [CLOSE_HANDOFF_CONVERSATION_VAR]: conversationId,
        [CLOSE_HANDOFF_ARMED_VAR]: false,
      } as Prisma.InputJsonValue,
    },
  });
}

export type EndWaitsResult = { ended: number; kept: number };

/**
 * Encerrou a conversa `conversationId` (pessoa, IA, automação ou regra): as
 * esperas do mesmo contato e da mesma organização vinculadas a ela terminam
 * com o motivo `conversation_closed` em `automation_logs` (`WAIT_ENDED`).
 *
 * Só age em contexto cuja política efetiva do passo é `end`
 * (`automations.staleConversationPolicy`; o passo vence a organização).
 * Com `consume`/`release` não faz nada. Condições (todas):
 *  1. a espera é da conversa encerrada (`waitConversationId`);
 *  2. o passo atual pausa (`PAUSING_STEP_TYPES`) e não é `closing_protocol`;
 *  3. armada antes do encerramento (`__armedAt <= closedAt`; sem a marca, `updatedAt`);
 *  4. não é a automação que está encerrando, nem a continuação da IA ao encerrar.
 * Texto: o contexto termina. Menu/lista/formulário/modelo com botão: fica para
 * o clique, com `__linkClosedAt`. Falha nunca derruba o encerramento.
 */
export async function endConversationWaitsOnClose(args: {
  organizationId: string;
  conversationId: string;
  contactId: string;
  closedAt: Date;
  closedBy: WaitEndedClosedBy;
  closingAutomationId?: string | null;
}): Promise<EndWaitsResult> {
  const result: EndWaitsResult = { ended: 0, kept: 0 };
  const conversationId = args.conversationId?.trim();
  if (!conversationId || !args.contactId || !args.organizationId) return result;
  try {
    const run = () => endWaitsInContext({ ...args, conversationId }, result);
    if (getOrgIdOrNull() === args.organizationId) await run();
    else await withSystemContext(args.organizationId, run);
  } catch (err) {
    log.warn(
      `encerramento de esperas da conversa ${conversationId} falhou: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return result;
}

async function endWaitsInContext(
  args: {
    organizationId: string;
    conversationId: string;
    contactId: string;
    closedAt: Date;
    closedBy: WaitEndedClosedBy;
    closingAutomationId?: string | null;
  },
  result: EndWaitsResult,
): Promise<void> {
  const rows = await prisma.automationContext.findMany({
    where: {
      organizationId: args.organizationId,
      contactId: args.contactId,
      status: "RUNNING",
      currentStepId: { not: null },
      OR: [
        { variables: { path: ["conversationId"], equals: args.conversationId } },
        { variables: { path: [WAIT_CONVERSATION_VAR], equals: args.conversationId } },
      ],
    },
    select: {
      id: true,
      organizationId: true,
      automationId: true,
      contactId: true,
      currentStepId: true,
      variables: true,
      timeoutAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  if (rows.length === 0) return;
  const steps = await loadSteps(rows.flatMap((r) => (r.currentStepId ? [r.currentStepId] : [])));
  const pinnedSteps = await pinnedCurrentSteps(rows);

  for (const row of rows) {
    const vars = (row.variables as Record<string, unknown> | null) ?? {};
    if (waitConversationId(vars) !== args.conversationId) continue;
    if (row.organizationId && row.organizationId !== args.organizationId) continue;
    if (row.contactId !== args.contactId) continue;
    if (args.closingAutomationId && row.automationId === args.closingAutomationId) continue;
    if (vars[CLOSE_HANDOFF_CONVERSATION_VAR] === args.conversationId) continue;
    const step = pinnedSteps.get(row.id) ?? (row.currentStepId ? steps.get(row.currentStepId) : undefined);
    if (!step || !PAUSING_STEP_TYPES.has(step.type) || step.type === "closing_protocol") continue;
    // Passo retido (kill switch ou trava de envio): o envio ainda não saiu, não é espera.
    if (proactiveHeldStepId(vars, row.currentStepId) || guardCapHeldStepId(vars, row.currentStepId)) continue;
    const config = stepConfig(step);
    if ((await resolveStaleConversationPolicy(config, step.type)) !== "end") continue;
    if (contextArmedAt(vars, row.updatedAt).getTime() > args.closedAt.getTime()) continue;

    const keepsForClick = stepKeepsForClick(step);
    // Texto puro só espera com prazo; sem prazo é a execução ainda no ar.
    if (step.type === "send_whatsapp_message" && row.timeoutAt == null) continue;

    if (keepsForClick) {
      if (typeof vars[LINK_CLOSED_AT_VAR] === "string") continue;
      const claimed = await prisma.automationContext.updateMany({
        where: { id: row.id, status: "RUNNING", currentStepId: row.currentStepId },
        data: {
          variables: {
            ...vars,
            [LINK_CLOSED_AT_VAR]: args.closedAt.toISOString(),
          } as Prisma.InputJsonValue,
        },
      });
      if (claimed.count === 1) result.kept += 1;
      continue;
    }

    // Só uma réplica grava: a baixa é condicional ao passo ainda armado.
    const claimed = await prisma.automationContext.updateMany({
      where: { id: row.id, status: "RUNNING", currentStepId: row.currentStepId },
      data: { status: "COMPLETED", currentStepId: null, timeoutAt: null },
    });
    if (claimed.count !== 1) continue;
    result.ended += 1;
    notifyAutomationState({ ...row, status: "COMPLETED" });
    await logWaitEnded({
      organizationId: args.organizationId,
      automationId: row.automationId,
      contactId: row.contactId,
      stepId: step.id,
      stepType: step.type,
      reason: "conversation_closed",
      conversationId: args.conversationId,
      closedBy: args.closedBy,
      closingAutomationId: args.closingAutomationId ?? null,
    });
  }
}

/**
 * Fecha contexto RUNNING órfão ao fim da execução do motor.
 * Não toca contextos parados em passo pausante (espera legítima de resposta).
 */
export async function closeStrandedContext(automationId: string, contactId: string) {
  const ctx = await getActiveContext(automationId, contactId);
  if (!ctx) return null;

  // Timer ainda no futuro é espera de verdade. Fechar aqui (passo não
  // achado no escopo, ou ponteiro ainda no passo anterior) apagava o
  // "sem resposta" e o negócio ficava em Robo com o robô desligado.
  if (ctx.timeoutAt && ctx.timeoutAt.getTime() > Date.now()) {
    return null;
  }

  if (ctx.currentStepId) {
    const step =
      (await pinnedCurrentSteps([ctx])).get(ctx.id) ??
      (await prisma.automationStep.findUnique({
        where: { id: ctx.currentStepId },
        select: { type: true },
      }));
    // `delay` persistido também é espera legítima (cronômetro via
    // `timeoutAt`) — fechar aqui mataria a retomada pelo sweeper.
    const isDelayWait = step?.type === "delay" && ctx.timeoutAt !== null;
    // send_whatsapp_message (texto puro) só "pausa" via humanize — sempre
    // com timeoutAt armado. RUNNING nesse step SEM timer = ponteiro stale
    // de uma continuação que já passou do step (o motor não avança
    // currentStepId a cada step executado em memória). Sem este recorte o
    // contexto vazava RUNNING pra sempre e a trava de reentrada impedia a
    // automação de re-disparar pro contato (bug "Aguardando Resposta
    // parou de funcionar", ago/2026 — 869 contextos vazados).
    const isStalePlainSend = isInFlightPlainSend({
      stepType: step?.type,
      timeoutAt: ctx.timeoutAt,
    });
    if (
      step &&
      (PAUSING_STEP_TYPES.has(step.type) || isDelayWait) &&
      !isStalePlainSend
    ) {
      return null;
    }
  }

  const row = await prisma.automationContext.update({
    where: { id: ctx.id },
    data: { status: "COMPLETED", currentStepId: null, timeoutAt: null },
  });
  notifyAutomationState(row);
  return row;
}

/**
 * Garante contexto RUNNING no início da execução — o relógio de 15s da
 * fila Automação parte de `createdAt`. Não recria se já houver um vivo
 * desta automação (retry / mesma corrida).
 */
export async function ensureExecutionContext(
  automationId: string,
  contactId: string,
  firstStepId: string,
  initialVariables?: Record<string, unknown>,
) {
  const existing = await getActiveContext(automationId, contactId);
  if (existing) return existing;
  return createContext(
    automationId,
    contactId,
    firstStepId,
    undefined,
    initialVariables,
  );
}

export async function createContext(
  automationId: string,
  contactId: string,
  firstStepId: string,
  timeoutMs?: number,
  initialVariables?: Record<string, unknown>,
) {
  const row = await prisma.automationContext.create({
    data: withOrgFromCtx({
      automationId,
      contactId,
      currentStepId: firstStepId,
      variables: (initialVariables ?? {}) as Prisma.InputJsonValue,
      status: "RUNNING" as const,
      timeoutAt: timeoutMs && timeoutMs > 0 ? new Date(Date.now() + timeoutMs) : null,
    }),
  });
  notifyAutomationState(row);
  return row;
}

/**
 * Uma resolução da espera do Flow (resposta, outra mensagem ou timeout).
 * O segundo evento encontra `timeoutAt` nulo e não avança de novo.
 */
export async function claimFlowWait(contextId: string, stepId: string): Promise<boolean> {
  const result = await prisma.automationContext.updateMany({
    where: {
      id: contextId,
      status: "RUNNING",
      currentStepId: stepId,
      timeoutAt: { not: null },
    },
    data: { timeoutAt: null },
  });
  return result.count === 1;
}

export async function advanceContext(
  contextId: string,
  nextStepId: string | null,
  variables: Record<string, unknown>,
  timeoutMs?: number,
) {
  const vars = variables as Prisma.InputJsonValue;

  if (!nextStepId) {
    const done = await prisma.automationContext.update({
      where: { id: contextId },
      data: { status: "COMPLETED", variables: vars, currentStepId: null, timeoutAt: null },
    });
    notifyAutomationState(done);
    return done;
  }

  const advanced = await prisma.automationContext.update({
    where: { id: contextId },
    data: {
      currentStepId: nextStepId,
      variables: vars,
      timeoutAt: timeoutMs && timeoutMs > 0 ? new Date(Date.now() + timeoutMs) : null,
    },
  });
  notifyAutomationState(advanced);
  return advanced;
}

export async function pauseContext(contextId: string) {
  const row = await prisma.automationContext.update({
    where: { id: contextId },
    data: { status: "PAUSED" },
  });
  notifyAutomationState(row);
  return row;
}

/**
 * Interrompe manualmente um fluxo (robô) — acionado pelo operador via
 * inbox/deal ("Interromper robô"). Só age em contextos vivos
 * (RUNNING/PAUSED); marca como COMPLETED, limpa step/cronômetro e
 * publica `automation_state` pra sumir da lista de robôs ativos.
 * Retorna null se o contexto não existir ou já não estiver vivo.
 */
export async function cancelContext(contextId: string) {
  const ctx = await prisma.automationContext.findUnique({
    where: { id: contextId },
    select: { id: true, status: true },
  });
  if (!ctx || (ctx.status !== "RUNNING" && ctx.status !== "PAUSED")) {
    return null;
  }
  const row = await prisma.automationContext.update({
    where: { id: contextId },
    data: { status: "COMPLETED", currentStepId: null, timeoutAt: null },
  });
  notifyAutomationState(row);
  return row;
}

const END_OLD_RUNS_BATCH = 200;

/**
 * Encerra quem ainda está numa versão anterior à que está no ar (botão
 * "encerrar quem está na versão antiga"). Mesmo efeito de `cancelContext` em
 * cada execução. Quem terminar ou avançar no meio do caminho não é tocado.
 */
export async function endOldAutomationRuns(automationId: string): Promise<number> {
  const where = await oldRunsWhere(automationId);
  if (!where) return 0;
  let ended = 0;
  for (;;) {
    const rows = await prisma.automationContext.findMany({
      where,
      select: { id: true, organizationId: true, contactId: true, automationId: true, createdAt: true },
      take: END_OLD_RUNS_BATCH,
    });
    if (rows.length === 0) return ended;
    const { count } = await prisma.automationContext.updateMany({
      where: { AND: [where, { id: { in: rows.map((r) => r.id) } }] },
      data: { status: "COMPLETED", currentStepId: null, timeoutAt: null },
    });
    // Aviso em tempo real só para o primeiro lote: milhares de eventos de uma
    // vez pesam no canal, e a tela relê a lista ao abrir a conversa.
    if (ended === 0) for (const row of rows) notifyAutomationState({ ...row, status: "COMPLETED" });
    ended += count;
  }
}

/**
 * Probe barato: existe contexto RUNNING/PAUSED deste contato?
 * Sem include de steps — só `id`. Usado no outbound humano pra não pagar
 * `getContactActiveContexts` (findMany + steps) quando não há robô ativo.
 */
export async function hasActiveContextsForContact(
  contactId: string,
): Promise<boolean> {
  const row = await prisma.automationContext.findFirst({
    where: { contactId, status: { in: ["RUNNING", "PAUSED"] } },
    select: { id: true },
  });
  return row != null;
}

/**
 * Mensagem do consultor (texto, anexo, template, produto): encerra os
 * contextos vivos do contato — "o humano assumiu". Automação com
 * `keepRunningOnAgentReply` fica de fora e segue do passo onde parou.
 * Só dispara o caminho completo se o probe barato achar contexto vivo.
 */
export async function cancelActiveContextsForContactIfAny(
  contactId: string,
): Promise<number> {
  if (!(await hasActiveContextsForContact(contactId))) return 0;
  return cancelActiveContextsForContact(contactId, { keepAgentReplyProof: true });
}

/**
 * Cancela contextos RUNNING/PAUSED do contato (humano assumiu).
 * `keepArmedTimers`: não derruba espera com `timeoutAt` no futuro.
 * O inbound que não casou botão cancelava o menu recém-armado e o
 * timeout de "sem resposta" nunca movia o negócio.
 */
export async function cancelActiveContextsForContact(
  contactId: string,
  opts?: {
    keepArmedTimers?: boolean;
    /** Não encerra automações com `keepRunningOnAgentReply` (envio do consultor). */
    keepAgentReplyProof?: boolean;
  },
): Promise<number> {
  const active = await getContactActiveContexts(contactId);
  const now = Date.now();
  let n = 0;
  for (const ctx of active) {
    if (opts?.keepAgentReplyProof && ctx.automation?.keepRunningOnAgentReply) {
      log.info(
        `mensagem do consultor não encerra — auto=${ctx.automation.name} ctx=${ctx.id} (continuar mesmo se o consultor responder)`,
      );
      continue;
    }
    if (
      opts?.keepArmedTimers &&
      ctx.timeoutAt &&
      ctx.timeoutAt.getTime() > now
    ) {
      continue;
    }
    const row = await cancelContext(ctx.id);
    if (row) n += 1;
  }
  if (n > 0) {
    log.info(
      `cancelActiveContextsForContact contact=${contactId} cancelled=${n}`,
    );
  }
  return n;
}

export async function timeoutContext(contextId: string) {
  const row = await prisma.automationContext.update({
    where: { id: contextId },
    data: { status: "TIMED_OUT", timeoutAt: null },
  });
  notifyAutomationState(row);
  return row;
}

export async function getContactActiveContexts(contactId: string) {
  const contexts = await prisma.automationContext.findMany({
    where: { contactId, status: { in: ["RUNNING", "PAUSED"] } },
    include: {
      automation: {
        select: {
          id: true,
          name: true,
          keepRunningOnAgentReply: true,
          steps: { orderBy: { position: "asc" } },
        },
      },
    },
    orderBy: { updatedAt: "desc" },
  });
  return withPinnedSteps(contexts);
}

/**
 * Histórico de execuções ENCERRADAS (COMPLETED/TIMED_OUT) do contato —
 * alimenta a seção "Histórico" do card de automações no inbox/deal.
 * Ordena da mais recente pra mais antiga.
 */
export async function getContactAutomationHistory(contactId: string, limit = 20) {
  return prisma.automationContext.findMany({
    where: { contactId, status: { in: ["COMPLETED", "TIMED_OUT"] } },
    include: { automation: { select: { id: true, name: true } } },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
}

/** Desfecho da mensagem do cliente numa espera (telemetria e testes). */
export type InboundOutcome =
  | "replied" // consumiu e falou (ou delegou)
  | "kept_silent" // consumiu, não falou, política "keep" (legado)
  | "released_silent" // consumiu ou ficou no passo, não falou, política "release"
  | "released_stale" // espera de conversa encerrada depois de armada: contexto encerrado, mensagem devolvida
  | "stayed"
  | "handoff"
  | "not_waiting";

export type SalesbotProcessResult = {
  /** O robô consumiu a mensagem (o fluxo avançou ou foi encerrado por ela). */
  handled: boolean;
  /**
   * O robô de fato RESPONDEU o aluno. Quando ele apenas encerrou o contexto
   * (handoff: texto livre sem match, ponteiro morto, step que não esperava
   * resposta), ninguém falou com o aluno — e a IA precisa assumir. O gate em
   * `src/lib/meta-webhook/handler.ts` usa este campo, não `handled`.
   */
  replied: boolean;
  /** O fluxo usou a mensagem (avançou ou gravou variável). */
  consumed?: boolean;
  /** Desfecho, para telemetria e testes. */
  outcome?: InboundOutcome;
  /**
   * O fluxo rodou passo de atribuição/departamento/distribuição antes de
   * ficar em silêncio: o webhook não entrega a conversa ao 1º atendimento IA.
   */
  routed?: boolean;
  /**
   * `replied: true` (a IA fica quieta), mas o fluxo não falou nada com o
   * cliente nesta mensagem (espera mantida, menu solto em silêncio, espera já
   * resolvida). Só observabilidade: o webhook grava `automation_consumed_silent`
   * em vez de `automation_replied`.
   */
  keptSilent?: boolean;
  automationId?: string;
  contextId?: string;
};

/**
 * Política para a mensagem consumida sem que o fluxo fale:
 * "release" devolve a mensagem (gatilhos, IA e distribuição) e "keep" mantém
 * o legado (o webhook considera a mensagem respondida).
 */
export type SilentReplyPolicy = "release" | "keep";
/**
 * Espera de conversa encerrada depois de armada: "consume" mantém o legado,
 * "release" devolve (#375, só encerramento por pessoa) e "end" encerra a espera
 * de texto junto com a conversa, para qualquer autor do encerramento (#422).
 * `consume` num passo declara a espera como "do contato".
 */
export type StaleConversationPolicy = "release" | "consume" | "end";

export const SILENT_REPLY_POLICY_KEY = "automations.silentReplyPolicy";
export const STALE_CONVERSATION_POLICY_KEY = "automations.staleConversationPolicy";
/** Padrão do código. DECISÃO DO DONO (D1/D2): legado até a decisão. */
export const DEFAULT_SILENT_REPLY_POLICY: SilentReplyPolicy = "keep";
export const DEFAULT_STALE_CONVERSATION_POLICY: StaleConversationPolicy = "consume";
const STALE_POLICIES = ["release", "consume", "end"] as const;

function readPolicy<T extends string>(raw: unknown, allowed: readonly T[]): T | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

async function readOrgPolicy<T extends string>(
  key: string,
  allowed: readonly T[],
  fallback: T,
): Promise<T> {
  try {
    const { getOrgSettingOrDefault } = await import("@/lib/org-settings");
    return readPolicy(await getOrgSettingOrDefault(key, fallback), allowed) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Precedência: config do passo, padrão do tipo (o protocolo de encerramento
 * decide o silêncio por conta própria, então fica em "keep"), settings da
 * org e padrão do código.
 */
export async function resolveSilentReplyPolicy(
  stepType: string,
  config: Record<string, unknown> | null | undefined,
): Promise<SilentReplyPolicy> {
  const fromStep = readPolicy(config?.silentReplyPolicy, ["release", "keep"] as const);
  if (fromStep) return fromStep;
  if (stepType === "closing_protocol") return "keep";
  return readOrgPolicy(
    SILENT_REPLY_POLICY_KEY,
    ["release", "keep"] as const,
    DEFAULT_SILENT_REPLY_POLICY,
  );
}

export async function resolveStaleConversationPolicy(
  config: Record<string, unknown> | null | undefined,
  stepType?: string,
): Promise<StaleConversationPolicy> {
  const fromStep = readPolicy(config?.staleConversationPolicy, STALE_POLICIES);
  if (fromStep) return fromStep;
  // O protocolo de encerramento conversa com a conversa que encerra: a
  // resposta depois do encerramento é dele.
  if (stepType === "closing_protocol") return "consume";
  return readOrgPolicy(
    STALE_CONVERSATION_POLICY_KEY,
    STALE_POLICIES,
    DEFAULT_STALE_CONVERSATION_POLICY,
  );
}

/**
 * Espera armada e, depois disso, a conversa vinculada foi encerrada: a
 * mensagem é de outra conversa e a espera ficou velha. Encerrada ANTES de
 * armar é uso legítimo (gatilho "conversa tabulada").
 */
export function linkedConversationClosedAfterArmed(
  closedAt: Date | null | undefined,
  armedAt: Date,
): boolean {
  return Boolean(closedAt) && (closedAt as Date).getTime() > armedAt.getTime();
}

/**
 * Espera velha de verdade: a conversa vinculada foi encerrada depois de
 * armar, por uma pessoa (não por fluxo, IA ou mudança de negócio) e o robô
 * não enviou nada depois do encerramento. Na dúvida (sem evento de
 * encerramento), não é velha.
 */
async function linkedConversationIsStale(
  linkedConvId: string,
  armedAt: Date,
  policy: StaleConversationPolicy = "release",
): Promise<boolean> {
  const linked = await prisma.conversation.findFirst({
    where: { id: linkedConvId },
    select: { closedAt: true },
  });
  const closedAt = linked?.closedAt;
  if (!closedAt || !linkedConversationClosedAfterArmed(closedAt, armedAt)) return false;
  // `end`: vale para qualquer autor do encerramento e mesmo se o robô falou
  // depois; o que importa é a espera ter sido armada antes de encerrar.
  if (policy === "end") return true;
  const closeEvent = await prisma.activityEvent.findFirst({
    where: { conversationId: linkedConvId, type: "CONVERSATION_CLOSED" },
    orderBy: { occurredAt: "desc" },
    select: { actorType: true },
  });
  if (closeEvent?.actorType !== "HUMAN") return false;
  const botSentAfterClose = await prisma.message.findFirst({
    where: {
      conversationId: linkedConvId,
      direction: "out",
      authorType: "bot",
      createdAt: { gt: closedAt },
    },
    select: { id: true },
  });
  return !botSentAfterClose;
}

/**
 * A espera PAUSADA do contato ficou velha e a política manda devolver a
 * mensagem? Usado pelo webhook ANTES de reabrir a conversa vinculada:
 * reabrir zera `closedAt` e a espera nunca pareceria velha. Mesmos critérios
 * de `processIncomingMessage` (clique/formulário seguem consumindo; política
 * "consume" mantém o legado). Só leitura; falha = não é velha.
 */
export async function pausedAutomationWaitIsStaleRelease(
  contactId: string,
  opts?: { interactiveId?: string | null; flowReply?: boolean },
): Promise<boolean> {
  try {
    if (shouldResumePausedMenuDespiteHumanAttendance(opts)) return false;
    const found = await prisma.automationContext.findFirst({
      where: { contactId, status: "PAUSED" },
      orderBy: { updatedAt: "desc" },
      include: { automation: { select: { steps: true } } },
    });
    if (!found?.currentStepId) return false;
    const [ctx] = await withPinnedSteps([found]);
    const vars =
      ctx.variables && typeof ctx.variables === "object"
        ? (ctx.variables as Record<string, unknown>)
        : {};
    if (!waitConversationId(vars)) return false;
    const step = ctx.automation.steps.find((s) => s.id === ctx.currentStepId);
    if (!step || !PAUSING_STEP_TYPES.has(step.type)) return false;
    const config = (step.config as Record<string, unknown> | null) ?? {};
    const policy = await resolveStaleConversationPolicy(config, step.type);
    if (policy !== "release" && policy !== "end") return false;
    const linkedConvId =
      policy === "end"
        ? waitConversationId(vars)
        : typeof vars.conversationId === "string"
          ? vars.conversationId.trim()
          : "";
    if (!linkedConvId) return false;
    // Espera armada pela continuação do encerramento pela IA: não é velha.
    if (policy === "end" && isCloseHandoffWait(vars, linkedConvId)) return false;
    return await linkedConversationIsStale(
      linkedConvId,
      policy === "end" ? contextArmedAt(vars, ctx.updatedAt) : ctx.updatedAt,
      policy,
    );
  } catch (err) {
    log.warn(
      `detecção de espera velha falhou: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

async function recordInboundOutcome(args: {
  organizationId?: string | null;
  automationId: string;
  contactId: string;
  stepId: string;
  stepType: string;
  outcome: InboundOutcome;
}): Promise<void> {
  try {
    const { logInboundOutcome } = await import("@/lib/automation-route-log");
    await logInboundOutcome(args);
  } catch (err) {
    log.warn(
      `telemetria de desfecho ${args.outcome} falhou: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Janela da rajada: arquivo e legenda chegam como mensagens separadas no mesmo instante. */
const INBOUND_FILE_BURST_MS = 60_000;

type InboundFileRow = {
  mediaUrl: string | null;
  messageType: string | null;
  createdAt: Date;
};

/**
 * Arquivo do aguardar documento entre as últimas mensagens recebidas (mais
 * nova primeiro). PDF e "Segue o meu currículo" chegam juntos e a última
 * podia ser o texto: sem arquivo, o nome do PDF ia para o campo. Vale o
 * arquivo mais novo da mesma rajada; sem ele, a última mensagem.
 */
export function pickInboundFile(rows: readonly InboundFileRow[]): {
  mediaUrl: string | null;
  messageType: string | null;
} {
  const newest = rows[0];
  if (!newest) return { mediaUrl: null, messageType: null };
  const withFile = rows.find(
    (r) =>
      (r.mediaUrl ?? "").trim() &&
      newest.createdAt.getTime() - r.createdAt.getTime() <= INBOUND_FILE_BURST_MS,
  );
  const row = withFile ?? newest;
  return { mediaUrl: row.mediaUrl ?? null, messageType: row.messageType ?? null };
}

/** Momento do último arquivo usado por um aguardar documento deste atendimento. */
export const DOCUMENT_USED_AT_VAR = "__documentUsedAt";

/** Sem atendimento pausado, só vale o arquivo que acabou de chegar. */
const RECEIVED_DOCUMENT_FRESH_MS = 2 * 60_000;

/**
 * Desde quando o aguardar documento aceita arquivo já recebido: o início do
 * atendimento (contexto), ou o último arquivo já usado, o que for mais novo.
 */
export function documentSearchSince(input: {
  contextCreatedAt: Date | null | undefined;
  usedAt: unknown;
  now: Date;
}): Date {
  const start = input.contextCreatedAt ?? new Date(input.now.getTime() - RECEIVED_DOCUMENT_FRESH_MS);
  const used = typeof input.usedAt === "string" ? new Date(input.usedAt) : null;
  if (used && !Number.isNaN(used.getTime()) && used.getTime() > start.getTime()) return used;
  return start;
}

export type ReceivedDocumentRow = {
  mediaUrl: string | null;
  messageType: string | null;
  content: string | null;
  createdAt: Date;
};

/**
 * Arquivo que o contato já mandou (mais novo primeiro) e que o aguardar
 * documento pode usar na entrada. O candidato manda o currículo como
 * resposta ao template; o fluxo passa pelas condições e só depois chega ao
 * passo, que antes pedia o currículo de novo.
 */
export function pickReceivedDocument(
  rows: readonly ReceivedDocumentRow[],
  since: Date,
): ReceivedDocumentRow | null {
  for (const row of rows) {
    if (row.createdAt.getTime() <= since.getTime()) continue;
    if (!(row.mediaUrl ?? "").trim()) continue;
    const media = {
      messageContent: row.content ?? "",
      messageType: row.messageType,
      mediaUrl: row.mediaUrl,
    };
    if (waitForDocumentStays(media) || !inboundIsDocument(media)) continue;
    return row;
  }
  return null;
}

/** Arquivo recebido do contato desde `since`, ainda não usado. */
export async function findReceivedDocument(
  contactId: string,
  since: Date,
): Promise<ReceivedDocumentRow | null> {
  try {
    const rows = await prisma.message.findMany({
      where: {
        direction: "in",
        createdAt: { gt: since },
        mediaUrl: { not: null },
        conversation: { contactId },
      },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { mediaUrl: true, messageType: true, content: true, createdAt: true },
    });
    return pickReceivedDocument(rows, since);
  } catch {
    return null;
  }
}

async function latestInboundFile(conversationId: string | null | undefined): Promise<{
  mediaUrl: string | null;
  messageType: string | null;
}> {
  const id = conversationId?.trim();
  if (!id) return { mediaUrl: null, messageType: null };
  try {
    const rows = await prisma.message.findMany({
      where: { conversationId: id, direction: "in" },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { mediaUrl: true, messageType: true, createdAt: true },
    });
    return pickInboundFile(rows);
  } catch {
    return { mediaUrl: null, messageType: null };
  }
}

export async function processIncomingMessage(
  contactId: string,
  messageContent: string,
  opts?: {
    interactiveId?: string | null;
    channelId?: string | null;
    conversationId?: string | null;
    flowReply?: boolean;
    flowToken?: string | null;
    flowPayload?: Record<string, unknown> | null;
    flowMetaName?: string | null;
    flowMetaId?: string | null;
    messageType?: string | null;
  },
): Promise<SalesbotProcessResult> {
  // Guard: consultor falou DEPOIS da pausa — não deixar o robô
  // falar em cima. `hasHumanReply` sticky (ciclo anterior do perdido)
  // não cancela. Clique/flow retoma o menu mesmo com humano.
  let assigneeType: string | null = null;
  let humanAttending = false;
  let hasHumanReplyFlag = false;
  let lastHumanReplyAt: Date | null | undefined;
  try {
    const { getHumanAttendanceForContact } = await import(
      "@/services/attendance-guards"
    );
    const snap = await getHumanAttendanceForContact(contactId);
    assigneeType = snap?.assigneeType ?? null;
    humanAttending = Boolean(snap?.humanAttending);
    hasHumanReplyFlag = Boolean(snap?.hasHumanReply);
    if (hasHumanReplyFlag) {
      const lastHuman = await prisma.message.findFirst({
        where: {
          direction: "out",
          authorType: "human",
          conversation: { contactId },
        },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      lastHumanReplyAt = lastHuman?.createdAt ?? null;
    }
    if (
      snap?.humanAttending &&
      shouldResumePausedMenuDespiteHumanAttendance(opts)
    ) {
      log.info(
        `processIncomingMessage — humano atendendo mas inbound é clique/flow contact=${contactId} interactiveId=${opts?.interactiveId ?? "-"} flowReply=${Boolean(opts?.flowReply)} — retoma menu pausado`,
      );
    }
    if (snap?.assignedToId) {
      log.debug(
        `processIncomingMessage — assignee IA/não-humano contact=${contactId} assignee=${snap.assignedToId} type=${snap.assigneeType ?? "-"} — mantém contextos pausados`,
      );
    }
  } catch (err) {
    log.warn(
      `processIncomingMessage human-guard failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const activeContexts = await getContactActiveContexts(contactId);
  // Lida uma vez e só quando a IA atende com fluxo parado.
  let resumeFlowSetting: Promise<boolean> | null = null;
  const resumeFlowWhileAiAttends = () =>
    (resumeFlowSetting ??= import("@/lib/org-settings")
      .then(({ getOrgSettingBool }) =>
        getOrgSettingBool(RESUME_FLOW_WHILE_AI_ATTENDS_KEY, false),
      )
      .catch(() => false));

  log.debug(
    `processIncomingMessage contactId=${contactId} contexts=${activeContexts.length} msgLen=${messageContent.length}`,
  );

  let sawInFlightPlainSend = false;
  // nfm_reply que não é o Flow desta espera: tenta outro contexto de Flow
  // antes de tratar como mensagem comum.
  let deferredUnmatchedFlowReply = false;
  // Formulário FLOW esperando, sem "Outra resposta", recebeu mensagem comum:
  // a espera continua e a mensagem não é da automação.
  let flowWaitIgnoredPlainInbound = false;
  // Espera velha devolvida (conversa vinculada encerrada depois de armada) e
  // mensagem devolvida num passo que fica armado (política "release").
  let staleReleased: { automationId: string; contextId: string } | null = null;
  let stayReleased: { automationId: string; contextId: string } | null = null;
  for (const ctx of activeContexts) {
    if (!ctx.currentStepId) {
      // Ponteiro morto: cliente falou e o robô não estava esperando nada.
      // Encerra para a conversa sair de Automação (handoff → Entrada).
      log.info(
        `processIncomingMessage handoff — ctx ${ctx.id} (auto=${ctx.automation.name}) sem currentStepId`,
      );
      await cancelContext(ctx.id);
      continue;
    }

    if (
      humanReplyEndsContext(ctx.automation.keepRunningOnAgentReply, {
        humanAttending,
        hasHumanReply: hasHumanReplyFlag,
        interactiveId: opts?.interactiveId,
        flowReply: opts?.flowReply,
        lastHumanReplyAt,
        pausedAt: ctx.updatedAt,
      })
    ) {
      log.info(
        `processIncomingMessage skip — consultor falou durante a espera contact=${contactId} ctx=${ctx.id} auto=${ctx.automation.name}`,
      );
      await cancelContext(ctx.id);
      continue;
    }

    const currentStep = ctx.automation.steps.find((s) => s.id === ctx.currentStepId);
    if (deferredUnmatchedFlowReply && currentStep?.type !== "send_whatsapp_flow") {
      continue;
    }
    if (!currentStep) {
      log.warn(
        `ctx ${ctx.id} (auto=${ctx.automation.name}) currentStepId=${ctx.currentStepId} não existe na automação — marcando como COMPLETED`,
      );
      // Step apagado da automação: limpa o contexto orfão pra não bloquear
      // futuras execuções (estado morto vivo era uma reclamação recorrente).
      await advanceContext(ctx.id, null, (ctx.variables as Record<string, unknown>) ?? {});
      continue;
    }
    if (guardCapHeldStepId(ctx.variables as Record<string, unknown> | null, ctx.currentStepId)) {
      // Passo retido pelo teto da trava de envio: o envio não saiu, então isto
      // não é resposta a ele. A mensagem do cliente zera o teto, então a nova
      // tentativa é antecipada para a próxima passada do sweeper.
      sawInFlightPlainSend = true;
      await prisma.automationContext
        .updateMany({
          where: { id: ctx.id, status: "RUNNING", currentStepId: ctx.currentStepId },
          data: { timeoutAt: new Date() },
        })
        .catch(() => undefined);
      log.info(`processIncomingMessage skip — passo retido pela trava de envio, nova tentativa antecipada ctx=${ctx.id} auto=${ctx.automation.name}`);
      continue;
    }
    if (proactiveHeldStepId(ctx.variables as Record<string, unknown> | null, ctx.currentStepId)) {
      // Passo retido pelo kill switch (E0.1): o envio não saiu, então isto
      // não é resposta a ele. O contexto continua retido no passo.
      sawInFlightPlainSend = true;
      log.info(`processIncomingMessage skip — passo retido pelo kill switch ctx=${ctx.id} auto=${ctx.automation.name}`);
      continue;
    }
    if (
      isInFlightPlainSend({
        stepType: currentStep.type,
        timeoutAt: ctx.timeoutAt,
      })
    ) {
      // Mesmo inbound que disparou a automação: não é resposta do texto.
      // Cancelar aqui matava o inicio-pipe no ar; continuar reenviava o menu.
      sawInFlightPlainSend = true;
      log.info(
        `processIncomingMessage skip — send_whatsapp_message in-flight (sem timeoutAt) ctx=${ctx.id} auto=${ctx.automation.name}`,
      );
      continue;
    }
    if (
      isInFlightRunStart({
        stepType: currentStep.type,
        timeoutAt: ctx.timeoutAt,
        updatedAt: ctx.updatedAt,
      })
    ) {
      sawInFlightPlainSend = true;
      log.info(
        `processIncomingMessage skip — execução no ar (${currentStep.type}, sem timeoutAt) ctx=${ctx.id} auto=${ctx.automation.name}`,
      );
      continue;
    }
    if (!PAUSING_STEP_TYPES.has(currentStep.type)) {
      // Delay / step vazado RUNNING: o robô não estava à espera desta
      // mensagem. Encerrar evita a conversa ficar presa em Automação
      // depois do inbound (e o timeout do delay disparar por cima do
      // consultor). wait_for_reply / menu / template seguem abaixo.
      log.info(
        `processIncomingMessage handoff — ctx ${ctx.id} (auto=${ctx.automation.name}) currentStep=${currentStep.type} não espera resposta`,
      );
      await cancelContext(ctx.id);
      continue;
    }
    if (
      aiOwnsInboundOverFlow({
        stepType: currentStep.type,
        assigneeType,
        interactiveId: opts?.interactiveId,
        flowReply: opts?.flowReply,
        resumeFlowWhileAiAttends:
          assigneeType === "AI" ? await resumeFlowWhileAiAttends() : false,
      })
    ) {
      // A conversa é da IA: consumir aqui roubava o turno do agente
      // (ver `aiOwnsInboundOverFlow`).
      log.info(
        `processIncomingMessage handoff — ctx ${ctx.id} (auto=${ctx.automation.name}) ${currentStep.type} com IA atendendo (${opts?.interactiveId ? "clique" : "texto"}); mensagem segue para o agente`,
      );
      await cancelContext(ctx.id);
      continue;
    }

    const config = currentStep.config as Record<string, unknown>;
    const outcomeBase = {
      organizationId: ctx.organizationId,
      automationId: ctx.automationId,
      contactId,
      stepId: currentStep.id,
      stepType: currentStep.type,
    };
    // Consumiu a mensagem e o fluxo não falou: "release" devolve a mensagem
    // (gatilhos, IA, distribuição); "keep" é o legado.
    let ranRouting = false;
    const silentExit = async (): Promise<SalesbotProcessResult> => {
      if ((await resolveSilentReplyPolicy(currentStep.type, config)) === "release") {
        await recordInboundOutcome({ ...outcomeBase, outcome: "released_silent" });
        return {
          handled: false,
          replied: false,
          consumed: true,
          outcome: "released_silent",
          ...(ranRouting ? { routed: true } : {}),
          automationId: ctx.automationId,
          contextId: ctx.id,
        };
      }
      await recordInboundOutcome({ ...outcomeBase, outcome: "kept_silent" });
      return {
        handled: true,
        replied: true,
        consumed: true,
        outcome: "kept_silent",
        keptSilent: true,
        automationId: ctx.automationId,
        contextId: ctx.id,
      };
    };
    const repliedExit = (): SalesbotProcessResult => ({
      handled: true,
      replied: true,
      consumed: true,
      outcome: "replied",
      automationId: ctx.automationId,
      contextId: ctx.id,
    });
    // Fica no passo (contexto e timeoutAt intactos); o laço segue como no #368.
    const releaseStay = async () => {
      await recordInboundOutcome({ ...outcomeBase, outcome: "released_silent" });
      stayReleased = { automationId: ctx.automationId, contextId: ctx.id };
    };

    // Espera de conversa encerrada depois de armada: a mensagem é de outra
    // conversa. Clique e resposta de formulário seguem consumindo.
    const ctxVars = (ctx.variables as Record<string, unknown> | null) ?? {};
    const linkedConvId =
      typeof ctxVars.conversationId === "string" ? ctxVars.conversationId.trim() : "";
    const waitConvId = waitConversationId(ctxVars);
    const inboundConvForStale = opts?.conversationId?.trim() ?? "";
    if (
      waitConvId &&
      inboundConvForStale &&
      (linkedConvId !== inboundConvForStale || waitConvId !== inboundConvForStale) &&
      !shouldResumePausedMenuDespiteHumanAttendance(opts)
    ) {
      const stalePolicy = await resolveStaleConversationPolicy(config, currentStep.type);
      if (stalePolicy === "end") {
        // Guarda da entrada (#422), para qualquer autor do encerramento.
        // Espera armada pela continuação do encerramento pela IA (#427): o
        // cliente volta no ticket novo e a resposta segue o fluxo.
        if (
          waitConvId !== inboundConvForStale &&
          !isCloseHandoffWait(ctxVars, waitConvId) &&
          (await linkedConversationIsStale(
            waitConvId,
            contextArmedAt(ctxVars, ctx.updatedAt),
            "end",
          ))
        ) {
          if (stepKeepsForClick(currentStep)) {
            // Menu: devolve o texto e mantém o passo para o clique.
            log.info(
              `processIncomingMessage releaseStay — menu de conversa encerrada ctx=${ctx.id} auto=${ctx.automation.name}`,
            );
            await releaseStay();
            continue;
          }
          log.info(
            `processIncomingMessage released_stale (end) — conversa vinculada encerrada depois de armar ctx=${ctx.id} auto=${ctx.automation.name}`,
          );
          await cancelContext(ctx.id);
          await recordInboundOutcome({ ...outcomeBase, outcome: "released_stale" });
          await logWaitEnded({
            organizationId: ctx.organizationId,
            automationId: ctx.automationId,
            contactId,
            stepId: currentStep.id,
            stepType: currentStep.type,
            reason: "stale_on_inbound",
            conversationId: waitConvId,
          });
          staleReleased = { automationId: ctx.automationId, contextId: ctx.id };
          continue;
        }
      } else if (
        stalePolicy === "release" &&
        linkedConvId &&
        linkedConvId !== inboundConvForStale &&
        (await linkedConversationIsStale(linkedConvId, ctx.updatedAt))
      ) {
        log.info(
          `processIncomingMessage released_stale — conversa vinculada encerrada depois de armar ctx=${ctx.id} auto=${ctx.automation.name}`,
        );
        await cancelContext(ctx.id);
        await recordInboundOutcome({ ...outcomeBase, outcome: "released_stale" });
        staleReleased = { automationId: ctx.automationId, contextId: ctx.id };
        continue;
      }
    }

    let nextStepId: string | null = null;
    // Saída tomada (chave do handle no canvas) — alimenta o % por saída.
    let routeKey: string | null = null;
    let variables = { ...(ctx.variables as Record<string, unknown>) };
    const inboundChannelId = opts?.channelId?.trim();
    const inboundConversationId = opts?.conversationId?.trim();
    if (inboundChannelId) variables.channelId = inboundChannelId;
    if (inboundConversationId) variables.conversationId = inboundConversationId;
    // A entrada consome a espera: marcas do encerramento (#422) não seguem adiante.
    delete variables[LINK_CLOSED_AT_VAR];
    if (inboundConversationId) delete variables[WAIT_CONVERSATION_VAR];
    delete variables[CLOSE_HANDOFF_CONVERSATION_VAR];
    delete variables[CLOSE_HANDOFF_ARMED_VAR];

    if (currentStep.type === "closing_protocol") {
      const {
        CLOSING_PHASE_VAR,
        classifyClosingExit,
        emitAttendanceClosing,
      } = await import("@/services/automation-closing-protocol");
      const phase = String(variables[CLOSING_PHASE_VAR] ?? "waiting");
      const convId =
        inboundConversationId ||
        (typeof variables.conversationId === "string"
          ? variables.conversationId
          : null);
      if (phase !== "closing") {
        const { isIdleClosingText } = await import(
          "@/lib/ai-agents/tabulation-classify-policy"
        );
        if (isIdleClosingText(messageContent)) {
          await emitAttendanceClosing({
            contactId,
            conversationId: convId,
          });
          const exit = await classifyClosingExit({
            lastInbound: messageContent,
            contactId,
            conversationId: convId,
          });
          nextStepId = readStepRef(
            config,
            exit === "encerrar" ? "encerrarStepId" : "devolverStepId",
          );
          log.info(
            `closing_protocol T1 idle → ${exit} — auto=${ctx.automation.name} step=${nextStepId ?? "(fim)"}`,
          );
        } else {
          nextStepId = readStepRef(config, "receivedGotoStepId");
          log.info(
            `closing_protocol T1 demanda → received — auto=${ctx.automation.name} step=${nextStepId ?? "(fim)"}`,
          );
        }
      } else {
        const exit = await classifyClosingExit({
          lastInbound: messageContent,
          contactId,
          conversationId: convId,
        });
        nextStepId = readStepRef(
          config,
          exit === "encerrar" ? "encerrarStepId" : "devolverStepId",
        );
        log.info(
          `closing_protocol T2 → ${exit} — auto=${ctx.automation.name} step=${nextStepId ?? "(fim)"}`,
        );
      }
    } else if (currentStep.type === "wait_for_reply") {
      const varName = replyVariableName(config);
      variables = { ...variables, [varName]: messageContent };
      const receivedGoto = readStepRef(config, "receivedGotoStepId");
      routeKey = "received";
      if (receivedGoto) {
        nextStepId = receivedGoto;
        log.info(
          `wait_for_reply resolvido — auto=${ctx.automation.name} contato=${contactId} → step=${nextStepId} (via receivedGotoStepId)`,
        );
      } else {
        nextStepId = linearFallbackStepId(ctx.automation.steps, ctx.currentStepId);
        if (nextStepId) {
          log.info(
            `wait_for_reply sem receivedGotoStepId — auto=${ctx.automation.name} → fallback linear step=${nextStepId}`,
          );
        } else {
          log.warn(
            `wait_for_reply sem receivedGotoStepId — auto=${ctx.automation.name} step=${currentStep.id} → fim de ramo (conecte a saída "resposta recebida" no canvas)`,
          );
        }
      }
    } else if (currentStep.type === "wait_for_document") {
      const file = await latestInboundFile(inboundConversationId);
      const messageType = (opts?.messageType ?? file.messageType ?? "").trim();
      const inboundMedia = {
        messageContent,
        messageType,
        mediaUrl: file.mediaUrl,
      };
      if (waitForDocumentStays(inboundMedia)) {
        log.info(
          `wait_for_document ignorou áudio/aviso sem arquivo — auto=${ctx.automation.name} contato=${contactId} type=${messageType || "-"} — permanece no passo`,
        );
        if ((await resolveSilentReplyPolicy(currentStep.type, config)) === "release") {
          await releaseStay();
          continue;
        }
        return {
          handled: true,
          replied: true,
          keptSilent: true,
          automationId: ctx.automationId,
          contextId: ctx.id,
        };
      }
      const isDocument = inboundIsDocument(inboundMedia);
      const storedMedia = isDocument ? (file.mediaUrl ?? "").trim() : "";
      // Foto e PDF gravam a URL do arquivo. Com token, o n8n baixa no webhook
      // sem sessão do CRM.
      const mediaUrl = storedMedia ? (toPublicMediaUrl(storedMedia) ?? storedMedia) : "";
      const varName = replyVariableName(config);
      // {{lastResponse}} é só o link. O nome configurado continua com a
      // legenda ou o nome do arquivo.
      const replyValue = isDocument ? mediaUrl || messageContent : messageContent;
      variables = {
        ...variables,
        [varName]: varName === "lastResponse" ? replyValue : messageContent,
        lastResponse: replyValue,
        documentMessageType: messageType,
        documentMediaUrl: mediaUrl,
        documentReceived: isDocument ? "sim" : "nao",
        ...(isDocument ? { [DOCUMENT_USED_AT_VAR]: new Date().toISOString() } : {}),
      };
      const gotoKey = isDocument ? "documentGotoStepId" : "textGotoStepId";
      nextStepId = readStepRef(config, gotoKey);
      log.info(
        `wait_for_document ${isDocument ? "documento recebido" : "mensagem de texto"} — auto=${ctx.automation.name} contato=${contactId} type=${messageType || "-"} → step=${nextStepId ?? "(fim)"}`,
      );
    } else if (currentStep.type === "send_whatsapp_flow") {
      const varName = String(config.saveToVariable ?? "lastResponse");
      const awaiting = readAwaitingFlow(variables);
      const inboundConv = (opts?.conversationId ?? "").trim();
      const otherFlowWait = activeContexts.some((other) => {
        if (other.id === ctx.id) return false;
        const otherStep = other.automation.steps.find((s) => s.id === other.currentStepId);
        if (otherStep?.type !== "send_whatsapp_flow") return false;
        const ov =
          other.variables && typeof other.variables === "object"
            ? (other.variables as Record<string, unknown>)
            : {};
        const oc = readAwaitingFlow(ov)?.conversationId?.trim() ?? "";
        if (inboundConv && oc && oc !== inboundConv) return false;
        return true;
      });
      const payloadFlowId =
        opts?.flowPayload && typeof opts.flowPayload.flow_id === "string"
          ? opts.flowPayload.flow_id
          : null;
      const flowDecision = decideFlowStepInbound({
        flowReply: Boolean(opts?.flowReply),
        flowToken: opts?.flowToken,
        awaitingFlow: awaiting,
        elseConfigured: Boolean(readStepRef(config, "elseGotoStepId")),
        inboundMetaFlowId: (opts?.flowMetaId ?? payloadFlowId ?? "").trim() || null,
        inboundFlowName: opts?.flowMetaName,
        inboundConversationId: opts?.conversationId,
        inboundChannelId: opts?.channelId,
        soleAwaitingOnConversation: !otherFlowWait,
      });
      if (flowDecision === "stay") {
        log.info(
          `send_whatsapp_flow permanece no passo — auto=${ctx.automation.name} step=${currentStep.id} flowReply=${Boolean(opts?.flowReply)}`,
        );
        if (opts?.flowReply) {
          deferredUnmatchedFlowReply = true;
          continue;
        }
        // Mensagem comum sem "Outra resposta": o passo não a consome. A
        // espera fica armada (contexto e `timeoutAt` intactos) e o inbound
        // segue para os outros contextos do contato, para o gatilho
        // "mensagem recebida" e para a IA. Antes devolvia `handled: true`
        // sem responder nada, e o webhook calava os dois (Cruzeiro
        // Comercial, dez/26: #14 rodou em 1 de 103 mensagens na espera).
        flowWaitIgnoredPlainInbound = true;
        continue;
      }
      const claimed = await claimFlowWait(ctx.id, currentStep.id);
      if (!claimed) {
        log.info(
          `send_whatsapp_flow já resolvido (webhook duplicado ou timeout) — auto=${ctx.automation.name} ctx=${ctx.id}`,
        );
        return { handled: true, replied: true, keptSilent: true, automationId: ctx.automationId, contextId: ctx.id };
      }
      delete variables[AWAITING_FLOW_VAR];
      if (flowDecision === "else") {
        variables = { ...variables, [varName]: messageContent, lastResponse: messageContent };
        routeKey = "else";
        nextStepId = readStepRef(config, "elseGotoStepId");
        log.info(
          `send_whatsapp_flow outra resposta — auto=${ctx.automation.name} → step=${nextStepId ?? "(fim)"}`,
        );
      } else {
        if (opts?.flowPayload && Object.keys(opts.flowPayload).length > 0) {
          variables = {
            ...variables,
            [varName]: opts.flowPayload,
            flowResponse: opts.flowPayload,
          };
          if (varName !== "lastResponse") variables.lastResponse = messageContent;
        } else {
          variables = { ...variables, [varName]: messageContent, lastResponse: messageContent };
        }
        const storedGoto = (awaiting?.gotoStepId ?? "").trim();
        routeKey = "next";
        nextStepId =
          storedGoto ||
          readStepRef(config, "nextStepId") ||
          linearFallbackStepId(ctx.automation.steps, ctx.currentStepId);
        log.info(
          `Formulário WhatsApp concluído — auto=${ctx.automation.name} → step=${nextStepId ?? "(fim)"}`,
        );
      }
    } else {
      const varName = String(config.saveToVariable ?? "lastResponse");
      variables = { ...variables, [varName]: messageContent };

      const buttonsFromButtons = Array.isArray(config.buttons)
        ? (config.buttons as InteractiveOption[])
        : [];
      const buttonsFromRows = Array.isArray(config.rows)
        ? (config.rows as InteractiveOption[])
        : [];
      // Lista WhatsApp usa `rows`; botões/question usam `buttons`.
      const buttons =
        buttonsFromButtons.length > 0 ? buttonsFromButtons : buttonsFromRows;

      if (buttons.length > 0) {
        const elseGoto = readStepRef(config, "elseGotoStepId");
        const defaultOut = readStepRef(config, "nextStepId");
        const awaitingFlow = readAwaitingFlow(variables);
        const decision = decideInteractiveMenuInbound({
          buttons,
          messageContent,
          interactiveId: opts?.interactiveId,
          flowReply: Boolean(opts?.flowReply),
          flowToken: opts?.flowToken,
          awaitingFlow,
          messageType: opts?.messageType,
          onNonText: interactiveMenuOnNonText({
            stepType: currentStep.type,
            elseGotoStepId: elseGoto,
            configured: typeof config.onNonText === "string" ? config.onNonText : null,
          }),
        });

        // Índice no MESMO array que o canvas usa para `btn_<i>`: lista lê
        // `rows`, o resto lê `buttons`. Fora dele → -1 (não grava saída).
        const keyArray =
          currentStep.type === "send_whatsapp_list" ? buttonsFromRows : buttonsFromButtons;
        const buttonKeyIndex = (btn: InteractiveOption) => keyArray.indexOf(btn);

        const gotoFromButton = (matchedBtn: InteractiveOption, label: string) => {
          const btnIdx = buttonKeyIndex(matchedBtn);
          routeKey = btnIdx >= 0 ? `btn_${btnIdx}` : null;
          const btnGoto = readStepRef(matchedBtn, "gotoStepId");
          nextStepId = btnGoto ?? defaultOut ?? elseGoto;
          if (nextStepId) {
            const via = btnGoto
              ? "aresta do botão"
              : defaultOut
                ? "saída padrão do passo"
                : "saída 'nenhuma opção'";
            log.info(
              `botão "${label}" matched — auto=${ctx.automation.name} → step=${nextStepId} (via ${via})`,
            );
          } else {
            log.warn(
              `botão "${label}" matched mas sem nenhum destino — auto=${ctx.automation.name} step=${currentStep.id} → encerrando ramo (conecte esse botão no canvas)`,
            );
          }
        };

        if (decision.action === "complete_flow") {
          const awaiting = readAwaitingFlow(variables);
          delete variables[AWAITING_FLOW_VAR];
          if (opts?.flowPayload && Object.keys(opts.flowPayload).length > 0) {
            const varName = String(config.saveToVariable ?? "lastResponse");
            variables = { ...variables, [varName]: opts.flowPayload };
          }
          const doneBtn =
            buttons.find((b, i) => interactiveButtonId(b, i) === decision.buttonId) ??
            buttons.find((b) => (b.id || "").trim() === decision.buttonId);
          const storedGoto = (awaiting?.gotoStepId ?? "").trim();
          if (storedGoto) {
            nextStepId = storedGoto;
            const doneIdx = doneBtn ? buttonKeyIndex(doneBtn) : -1;
            routeKey = doneIdx >= 0 ? `btn_${doneIdx}` : "next";
            log.info(
              `Flow concluído — auto=${ctx.automation.name} → step=${nextStepId} (goto gravado no envio)`,
            );
          } else if (doneBtn) {
            gotoFromButton(doneBtn, doneBtn.title || doneBtn.text || decision.buttonId);
          } else {
            nextStepId = defaultOut ?? elseGoto;
            routeKey = defaultOut ? "next" : elseGoto ? "else" : null;
            log.info(
              `Flow concluído sem botão ${decision.buttonId} — auto=${ctx.automation.name} → step=${nextStepId ?? "(fim)"}`,
            );
          }
        } else if (decision.action === "goto_button") {
          delete variables[AWAITING_FLOW_VAR];
          const matchedBtn = decision.button;
          variables = rememberClickedOption(variables, messageContent, matchedBtn);
          gotoFromButton(matchedBtn, matchedBtn.title || matchedBtn.text || matchedBtn.id || "");
        } else if (decision.action === "stay") {
          const stayForMedia = decision.reason === "non_text";
          log.info(
            stayForMedia
              ? `menu interativo stay (mídia/unsupported) — auto=${ctx.automation.name} step=${currentStep.id}`
              : `nfm_reply ignorado (token não casa com Flow em aberto) — auto=${ctx.automation.name} step=${currentStep.id}`,
          );
          if (
            stayForMedia &&
            (await resolveSilentReplyPolicy(currentStep.type, config)) === "release"
          ) {
            await releaseStay();
            continue;
          }
          return {
            handled: true,
            replied: stayForMedia,
            keptSilent: stayForMedia || undefined,
            automationId: ctx.automationId,
            contextId: ctx.id,
          };
        } else {
          const staleBtn = matchStaleInteractiveOption(
            ctx.automation.steps,
            currentStep.id,
            messageContent,
            opts?.interactiveId,
          );
          const staleGoto = staleBtn ? readStepRef(staleBtn, "gotoStepId") : null;
          if (staleGoto) {
            nextStepId = staleGoto;
            variables = rememberClickedOption(variables, messageContent, staleBtn ?? undefined);
            const btnLabel = staleBtn?.title || staleBtn?.text || staleBtn?.id;
            log.info(
              `botão stale "${btnLabel}" matched — auto=${ctx.automation.name} step=${currentStep.id} → step=${nextStepId} (clique em menu anterior)`,
            );
          } else if (elseGoto) {
            const { isIdleClosingText } = await import(
              "@/lib/ai-agents/tabulation-classify-policy"
            );
            const { isClosingProtocolEnabled } = await import(
              "@/services/automation-closing-protocol"
            );
            if (
              isIdleClosingText(messageContent) &&
              (await isClosingProtocolEnabled())
            ) {
              log.info(
                `inbound ocioso sem match de botão (msgLen=${messageContent.length}) — auto=${ctx.automation.name} solta o menu sem elseGoto`,
              );
              await cancelContext(ctx.id);
              return {
                handled: true,
                replied: true,
                keptSilent: true,
                automationId: ctx.automationId,
                contextId: ctx.id,
              };
            }
            nextStepId = elseGoto;
            routeKey = "else";
            log.info(
              `nenhum botão matched (msgLen=${messageContent.length}) — auto=${ctx.automation.name} → fallback elseGotoStepId step=${nextStepId}`,
            );
          } else if (hasExplicitEdges(config)) {
            // Menu/template com botões: cliente digitou texto livre em vez
            // de clicar. Antes o fluxo ficava parado no mesmo passo e a
            // conversa permanecia em Automação (ex.: "Bom dia, tudo bem?").
            // Handoff: encerra o robô para o ticket cair em Entrada.
            log.info(
              `processIncomingMessage handoff — texto livre sem match de botão (msgLen=${messageContent.length}) auto=${ctx.automation.name} step=${currentStep.id}`,
            );
            await cancelContext(ctx.id);
            // Handoff: o robô saiu de cena SEM responder o aluno — a IA/o
            // consultor é quem precisa falar agora (`replied: false`).
            return {
              handled: true,
              replied: false,
              automationId: ctx.automationId,
              contextId: ctx.id,
            };
          } else {
            nextStepId = linearFallbackStepId(ctx.automation.steps, ctx.currentStepId);
            log.info(
              `nenhum botão matched (msgLen=${messageContent.length}) + sem elseGotoStepId — auto=${ctx.automation.name} → fallback linear step=${nextStepId ?? "(fim)"}`,
            );
          }
        }
      } else {
        // `question` de resposta aberta: a saída é única, então a aresta
        // desenhada (`nextStepId`) manda. Array só em fluxos legados.
        const openNext = readStepRef(config, "nextStepId");
        routeKey = "next";
        nextStepId =
          openNext ?? linearFallbackStepId(ctx.automation.steps, ctx.currentStepId);
        log.info(
          `question sem botões — auto=${ctx.automation.name} → step=${nextStepId ?? "(fim)"}${openNext ? " (via nextStepId)" : ""}`,
        );
      }
    }

    if (routeKey) {
      await logAutomationRoute({
        organizationId: ctx.organizationId,
        automationId: ctx.automationId,
        contactId,
        stepId: currentStep.id,
        stepType: currentStep.type,
        route: routeKey,
      });
    }

    if (nextStepId) {
      // Resolve em cascata qualquer `wait_for_reply` encadeado: a mesma
      // mensagem que acabou de chegar CONTA como "resposta recebida" para
      // TODO wait_for_reply subsequente, até achar um step não-pausante,
      // um step pausante que EXIGE nova interação (question/interactive),
      // um `finish` ou um ramo órfão. Isso é o comportamento esperado
      // pelo usuário: "independente de quantas pausas existirem, a
      // resposta do cliente deve fazer o fluxo seguir".
      let currentTargetId: string = nextStepId;
      let cascade = 0;
      let continuedSilent = false;
      const CASCADE_LIMIT = 20;

      while (cascade++ < CASCADE_LIMIT) {
        const targetStep = ctx.automation.steps.find((s) => s.id === currentTargetId);
        if (!targetStep) {
          log.warn(
            `nextStepId=${currentTargetId} não existe na automação ${ctx.automation.name} — fechando contexto`,
          );
          await advanceContext(ctx.id, null, variables);
          return silentExit();
        }
        if (targetStep.type === "finish") {
          await advanceContext(ctx.id, null, variables);
          log.info(`fluxo finalizado — auto=${ctx.automation.name} contato=${contactId}`);
          return silentExit();
        }

        if (targetStep.type === "wait_for_reply") {
          const receivedGoto = readStepRef(targetStep.config, "receivedGotoStepId");
          if (!receivedGoto) {
            const fallback = linearFallbackStepId(ctx.automation.steps, targetStep.id);
            if (!fallback) {
              log.warn(
                `wait_for_reply (cascata) sem receivedGotoStepId — auto=${ctx.automation.name} step=${targetStep.id} → fim de ramo (conecte a saída "resposta recebida" no canvas)`,
              );
              await advanceContext(ctx.id, null, variables);
              return silentExit();
            }
            currentTargetId = fallback;
            log.info(
              `wait_for_reply (cascata) sem receivedGotoStepId — auto=${ctx.automation.name} → fallback linear step=${currentTargetId}`,
            );
            continue;
          }
          log.info(
            `wait_for_reply resolvido em cascata — auto=${ctx.automation.name} contato=${contactId} step=${targetStep.id} → step=${receivedGoto}`,
          );
          await logAutomationRoute({
            organizationId: ctx.organizationId,
            automationId: ctx.automationId,
            contactId,
            stepId: targetStep.id,
            stepType: targetStep.type,
            route: "received",
          });
          currentTargetId = receivedGoto;
          continue;
        }

        // Aqui paramos a cascata: targetStep é ou não-pausante (action)
        // ou pausante que precisa ENVIAR algo antes de esperar
        // (question, send_whatsapp_interactive). Propaga timeoutMs se
        // aplicável.
        const targetIsPausing = PAUSING_STEP_TYPES.has(targetStep.type);
        const targetExplicitTimeoutMs = targetIsPausing
          ? readNumber(targetStep.config, "timeoutMs")
          : undefined;
        const targetTimeoutMs = targetIsPausing
          ? pausedStepTimeoutMs(targetExplicitTimeoutMs)
          : undefined;
        const targetVariables = targetIsPausing
          ? markArmedAt(markPausedTtl(variables, currentTargetId, targetExplicitTimeoutMs))
          : variables;

        await advanceContext(ctx.id, currentTargetId, targetVariables, targetTimeoutMs);

        try {
          const { continueFromStep } = await import("@/services/automation-executor");
          const continued = await continueFromStep(
            ctx.automationId,
            contactId,
            currentTargetId,
            variables,
          );
          // `undefined` (continuação sem retorno) mantém o legado.
          if (continued && continued.talked === false) continuedSilent = true;
          if (continued && continued.routed) ranRouting = true;
          if (PAUSING_STEP_TYPES.has(targetStep.type)) {
            log.info(
              `próximo step (${targetStep.type}) executado e pausou o fluxo — auto=${ctx.automation.name} timeoutMs=${targetTimeoutMs ?? "—"}`,
            );
          }
        } catch (err) {
          log.error(
            `continueFromStep error — auto=${ctx.automation.name} step=${currentTargetId}:`,
            err,
          );
        }
        break;
      }

      if (cascade >= CASCADE_LIMIT) {
        log.warn(
          `cascata de wait_for_reply excedeu ${CASCADE_LIMIT} saltos — auto=${ctx.automation.name} → fechando contexto (possível loop de configuração)`,
        );
        await advanceContext(ctx.id, null, variables);
        return silentExit();
      }
      if (continuedSilent) return silentExit();
    } else {
      // nextStepId nulo: encerra o contexto (não cai em fallback de array
      // pra evitar disparar passos de outros ramos por engano).
      await advanceContext(ctx.id, null, variables);
      log.info(`fluxo finalizado (sem próximo) — auto=${ctx.automation.name} contato=${contactId}`);
      return silentExit();
    }

    return repliedExit();
  }

  if (deferredUnmatchedFlowReply) {
    return { handled: true, replied: true, keptSilent: true };
  }

  log.debug(`nenhum contexto interativo encontrado pra contato=${contactId}`);
  if (stayReleased) {
    const r = stayReleased as { automationId: string; contextId: string };
    return {
      handled: false,
      replied: false,
      consumed: false,
      outcome: "released_silent",
      automationId: r.automationId,
      contextId: r.contextId,
    };
  }
  if (sawInFlightPlainSend || flowWaitIgnoredPlainInbound) {
    // Sem o leftover abaixo: a espera do formulário tem de continuar
    // armada mesmo com o timer já vencido e ainda não varrido.
    return { handled: false, replied: false };
  }
  // Qualquer RUNNING/PAUSED que o loop não consumiu (já cancelados no
  // corpo, ou recém-criados em corrida): garante saída de Automação.
  const leftover = await cancelActiveContextsForContact(contactId, {
    keepArmedTimers: true,
  });
  if (leftover > 0) {
    log.info(
      `processIncomingMessage handoff leftover — contact=${contactId} cancelled=${leftover}`,
    );
  }
  // Também chega aqui quando os contextos foram encerrados no loop acima
  // (ponteiro morto / step que não esperava resposta): ninguém respondeu.
  if (staleReleased) {
    const r = staleReleased as { automationId: string; contextId: string };
    return {
      handled: false,
      replied: false,
      consumed: false,
      outcome: "released_stale",
      automationId: r.automationId,
      contextId: r.contextId,
    };
  }
  return { handled: false, replied: false };
}

/** Tentativas da retomada quando o timeout vence e a continuação quebra. */
const TIMEOUT_RESUME_RETRY_VAR = "__timeoutResumeRetries";
const TIMEOUT_RESUME_RETRY_DELAY_MS = 60_000;
const TIMEOUT_RESUME_RETRY_MAX = 5;

function timeoutResumeAttempt(variables: Record<string, unknown>, stepId: string): number {
  const raw = variables[TIMEOUT_RESUME_RETRY_VAR];
  if (!raw || typeof raw !== "object") return 0;
  const rec = raw as { stepId?: unknown; n?: unknown };
  if (rec.stepId !== stepId) return 0;
  const n = typeof rec.n === "number" ? rec.n : 0;
  return n > 0 ? n : 0;
}

async function recordTimeoutResumeFailure(args: {
  automationId: string;
  contactId: string | null;
  stepId: string;
  stepType: string;
  attempt: number;
  error: unknown;
  gaveUp: boolean;
}): Promise<void> {
  const detail = args.error instanceof Error ? args.error.message : String(args.error);
  const message = args.gaveUp
    ? `Retomada da espera falhou (${args.attempt}/${TIMEOUT_RESUME_RETRY_MAX}) — ${detail}. Fluxo encerrado.`
    : `Retomada da espera falhou (${args.attempt}/${TIMEOUT_RESUME_RETRY_MAX}) — ${detail}. Nova tentativa em 1 min.`;
  try {
    await prisma.automationLog.create({
      data: withOrgFromCtx({
        automationId: args.automationId,
        contactId: args.contactId,
        stepId: args.stepId,
        stepType: args.stepType,
        status: "FAILED",
        message,
      }),
    });
  } catch (err) {
    log.error(
      `falha ao gravar log da retomada — auto=${args.automationId} step=${args.stepId}:`,
      err,
    );
  }
}

async function dispatchToNextStep(
  ctx: { id: string; automationId: string; contactId: string | null; automation: { name?: string; steps: { id: string; type: string; config: unknown }[] } },
  nextStepId: string | null,
  variables: Record<string, unknown>,
  reason: string,
  pausedStep?: { id: string; type: string },
): Promise<void> {
  if (!nextStepId) {
    await advanceContext(ctx.id, null, variables);
    log.info(`fluxo finalizado (sem próximo, ${reason}) — auto=${ctx.automation.name ?? ctx.automationId}`);
    return;
  }

  const targetStep = ctx.automation.steps.find((s) => s.id === nextStepId);
  if (!targetStep) {
    log.warn(
      `nextStepId=${nextStepId} não existe (${reason}) — auto=${ctx.automation.name ?? ctx.automationId} → fechando contexto`,
    );
    await advanceContext(ctx.id, null, variables);
    return;
  }
  if (targetStep.type === "finish") {
    await advanceContext(ctx.id, null, variables);
    log.info(`fluxo finalizado (${reason}) — auto=${ctx.automation.name ?? ctx.automationId}`);
    return;
  }

  const targetIsPausing = PAUSING_STEP_TYPES.has(targetStep.type);
  const targetExplicitTimeoutMs = targetIsPausing
    ? readNumber(targetStep.config, "timeoutMs")
    : undefined;
  const targetTimeoutMs = targetIsPausing
    ? pausedStepTimeoutMs(targetExplicitTimeoutMs)
    : undefined;
  const targetVariables = targetIsPausing
    ? markArmedAt(markPausedTtl(variables, nextStepId, targetExplicitTimeoutMs))
    : variables;

  await advanceContext(ctx.id, nextStepId, targetVariables, targetTimeoutMs);

  if (ctx.contactId) {
    try {
      const { continueFromStep } = await import("@/services/automation-executor");
      await continueFromStep(ctx.automationId, ctx.contactId, nextStepId, variables);
      if (PAUSING_STEP_TYPES.has(targetStep.type)) {
        log.info(
          `próximo step pausa (${targetStep.type}, ${reason}) e foi executado — auto=${ctx.automation.name ?? ctx.automationId} timeoutMs=${targetTimeoutMs ?? "—"}`,
        );
      }
    } catch (err) {
      log.error(
        `continueFromStep error (${reason}) — auto=${ctx.automation.name ?? ctx.automationId} step=${nextStepId}:`,
        err,
      );
      // A continuação quebrou antes de re-pausar (DNA Work, Talita #66719:
      // a hora da lista venceu, o remove_tag não rodou e o catch encerrava
      // o fluxo sem log). Rearma a espera para o próximo ciclo. Sem isso o
      // contexto fica RUNNING no passo despachado, sem timer, e a trava de
      // reentrada prende o contato.
      const attempt = pausedStep ? timeoutResumeAttempt(variables, pausedStep.id) + 1 : 1;
      const gaveUp = !pausedStep || attempt > TIMEOUT_RESUME_RETRY_MAX;
      if (pausedStep) {
        await recordTimeoutResumeFailure({
          automationId: ctx.automationId,
          contactId: ctx.contactId,
          stepId: pausedStep.id,
          stepType: pausedStep.type,
          attempt: Math.min(attempt, TIMEOUT_RESUME_RETRY_MAX),
          error: err,
          gaveUp,
        });
      }
      if (!gaveUp && pausedStep) {
        await advanceContext(
          ctx.id,
          pausedStep.id,
          {
            ...variables,
            [TIMEOUT_RESUME_RETRY_VAR]: { stepId: pausedStep.id, n: attempt },
          },
          TIMEOUT_RESUME_RETRY_DELAY_MS,
        );
        log.warn(
          `retomada falhou, espera rearmada (${attempt}/${TIMEOUT_RESUME_RETRY_MAX}) — auto=${ctx.automation.name ?? ctx.automationId} step=${pausedStep.id}`,
        );
        return;
      }
      await advanceContext(ctx.id, null, variables).catch(() => {});
    }
  } else if (PAUSING_STEP_TYPES.has(targetStep.type)) {
    log.info(
      `próximo step pausa (${targetStep.type}, ${reason}) sem contactId — auto=${ctx.automation.name ?? ctx.automationId} timeoutMs=${targetTimeoutMs ?? "—"}`,
    );
  }
}

/**
 * `lastInboundAt` sozinho não prova que o aluno falou depois da pausa:
 * o horário da mensagem que abriu o menu fica alguns segundos à frente
 * do `updatedAt` do contexto, e o timeout era cancelado sem mandar o
 * negócio para perdido.
 */
async function hasInboundMessageAfter(
  conversationId: string | string[],
  pausedAt: Date,
): Promise<boolean> {
  const ids = (Array.isArray(conversationId) ? conversationId : [conversationId]).filter(
    (id) => id.trim().length > 0,
  );
  if (ids.length === 0) return false;
  const row = await prisma.message.findFirst({
    where: {
      conversationId: ids.length === 1 ? ids[0] : { in: ids },
      direction: "in",
      createdAt: { gt: pausedAt },
    },
    select: { id: true },
  });
  return row != null;
}

/**
 * Timeout de menu/espera depois que o aluno já falou ou já tem consultor
 * não pode seguir a aresta de inatividade até `finish_conversation` —
 * isso tira o ticket da fila no meio do atendimento.
 */
async function abortTimeoutIfAttendanceStarted(
  contactId: string | null,
  pausedAt: Date,
  nextStep: { type: string; config: unknown } | undefined,
  conversationId?: string | null,
): Promise<"stale_inbound" | "already_assigned" | "already_resolved" | null> {
  if (!contactId) return null;
  const convId = conversationId?.trim() || "";
  if (convId) {
    const target = await prisma.conversation.findFirst({
      where: { id: convId },
      select: {
        status: true,
        lastInboundAt: true,
        assignedToId: true,
        assignedTo: { select: { type: true } },
        closedAt: true,
      },
    });
    if (!target) {
      // Conversa sumiu do escopo: seguir a aresta. Tratar como encerrada
      // fechava o contexto e o negócio não saía de Robo.
      log.warn(
        `abortTimeout: conversa ${convId} não encontrada — segue a aresta de timeout contact=${contactId}`,
      );
      return null;
    }
    if (
      target.status === "RESOLVED" &&
      !conversationResolvedBeforePause(target.status, target.closedAt, pausedAt)
    ) {
      return "already_resolved";
    }
    if (
      target.lastInboundAt &&
      target.lastInboundAt > pausedAt &&
      (await hasInboundMessageAfter(convId, pausedAt))
    ) {
      return "stale_inbound";
    }
    const cfg = nextStep?.config && typeof nextStep.config === "object"
      ? (nextStep.config as Record<string, unknown>)
      : {};
    const targetCloses =
      nextStep?.type === "finish_conversation" ||
      (nextStep?.type === "tabulate_conversation" && cfg.closeConversation !== false);
    if (
      targetCloses &&
      target.assignedToId &&
      target.assignedTo?.type === "HUMAN"
    ) {
      return "already_assigned";
    }
    return null;
  }

  const convs = await prisma.conversation.findMany({
    where: { contactId, status: { not: "RESOLVED" } },
    select: {
      id: true,
      lastInboundAt: true,
      assignedToId: true,
      assignedTo: { select: { type: true } },
    },
  });
  if (convs.length === 0) return null;
  const staleIds = convs
    .filter((c) => c.lastInboundAt && c.lastInboundAt > pausedAt)
    .map((c) => c.id);
  if (
    staleIds.length > 0 &&
    (await hasInboundMessageAfter(staleIds, pausedAt))
  ) {
    return "stale_inbound";
  }
  const cfg = nextStep?.config && typeof nextStep.config === "object"
    ? (nextStep.config as Record<string, unknown>)
    : {};
  const targetCloses =
    nextStep?.type === "finish_conversation" ||
    (nextStep?.type === "tabulate_conversation" && cfg.closeConversation !== false);
  if (
    targetCloses &&
    convs.some((c) => c.assignedToId && c.assignedTo?.type === "HUMAN")
  ) {
    return "already_assigned";
  }
  return null;
}

/**
 * Prazo de reserva (lease) de um timeout em processamento. Enquanto durar,
 * outra passada do sweeper (ou outra réplica) não pega o mesmo contexto.
 * Não é `null` de propósito: `sweepStaleRunningContexts` fecharia o contexto
 * e a falha na retomada perderia o rearme.
 */
export const TIMEOUT_CLAIM_LEASE_MS = 10 * 60_000;

/**
 * Reserva atômica de um timeout vencido. Só uma chamada vence: as demais
 * veem `timeoutAt` já empurrado e retornam sem efeito. Todo caminho que
 * segue (advanceContext / dispatchToNextStep / rearme) regrava `timeoutAt`.
 */
async function claimExpiredTimeout(contextId: string, stepId: string): Promise<boolean> {
  const now = new Date();
  const result = await prisma.automationContext.updateMany({
    where: {
      id: contextId,
      status: "RUNNING",
      currentStepId: stepId,
      timeoutAt: { lte: now },
    },
    data: { timeoutAt: new Date(now.getTime() + TIMEOUT_CLAIM_LEASE_MS) },
  });
  return result.count === 1;
}

/** Descarte por teto de atraso fora do executor: deixa linha auditável no log da automação. */
async function recordHoldExpired(
  ctx: { automationId: string; contactId: string | null; organizationId: string },
  step: { id: string; type: string },
  since: Date | null,
): Promise<void> {
  try {
    await prisma.automationLog.create({
      data: withOrgFromCtx({
        automationId: ctx.automationId,
        contactId: ctx.contactId,
        stepId: step.id,
        stepType: step.type,
        status: "HELD_EXPIRED",
        message: "não enviado: retido pelo kill switch além do teto de atraso (expired_on_hold); fluxo encerrado",
        payload: { reason: "expired_on_hold", heldSince: since?.toISOString() ?? null } as Prisma.InputJsonValue,
      }),
    });
  } catch (err) {
    log.error({ err, automationId: ctx.automationId }, "falha ao gravar o descarte por teto de atraso (expired_on_hold)");
  }
}

export async function processTimeout(contextId: string) {
  const found = await prisma.automationContext.findUnique({
    where: { id: contextId },
    include: {
      automation: { select: { id: true, name: true, steps: { orderBy: { position: "asc" } } } },
    },
  });
  const ctx = found && (await withPinnedSteps([found]))[0];
  if (!ctx || ctx.status !== "RUNNING" || !ctx.currentStepId) {
    log.debug(`processTimeout — ctx ${contextId} inativo/sem step, ignorando`);
    return;
  }
  // Não vencido (ex.: passo recém-enviado por outra passada): nada a fazer.
  if (!ctx.timeoutAt || ctx.timeoutAt.getTime() > Date.now()) {
    log.debug(`processTimeout — ctx ${contextId} ainda não venceu, ignorando`);
    return;
  }
  if (!(await claimExpiredTimeout(ctx.id, ctx.currentStepId))) {
    log.debug(`processTimeout — ctx ${contextId} já reservado por outra passada, ignorando`);
    return;
  }

  const step = ctx.automation.steps.find((s) => s.id === ctx.currentStepId);

  // Menu mantido para clique depois do encerramento da conversa vinculada
  // (`end`, #422): o prazo vence sem seguir o ramo "sem resposta" e sem enviar.
  const waitVars = (ctx.variables as Record<string, unknown> | null) ?? {};
  if (
    step &&
    typeof waitVars[LINK_CLOSED_AT_VAR] === "string" &&
    (await resolveStaleConversationPolicy(stepConfig(step), step.type)) === "end"
  ) {
    log.info(
      `menu de conversa encerrada venceu — encerrando sem seguir "sem resposta" auto=${ctx.automation.name} step=${step.id}`,
    );
    await advanceContext(ctx.id, null, waitVars);
    await logWaitEnded({
      organizationId: ctx.organizationId,
      automationId: ctx.automationId,
      contactId: ctx.contactId,
      stepId: step.id,
      stepType: step.type,
      reason: "conversation_closed_timeout",
      conversationId: waitConversationId(waitVars),
    });
    return;
  }

  // Passo retido pelo teto por conversa da trava de envio: a janela já
  // esvaziou (ou o cliente escreveu), então executa o mesmo passo de novo.
  const capHeldStepId = guardCapHeldStepId(
    ctx.variables as Record<string, unknown> | null,
    ctx.currentStepId,
  );
  if (capHeldStepId && step) {
    const resumeVars = { ...((ctx.variables as Record<string, unknown>) ?? {}) };
    delete resumeVars[GUARD_CAP_HOLD_VAR];
    delete resumeVars[PAUSED_TTL_VAR];
    log.info(`passo retido pela trava de envio — nova tentativa auto=${ctx.automation.name} step=${step.id} (${step.type})`);
    await dispatchToNextStep(
      { id: ctx.id, automationId: ctx.automationId, contactId: ctx.contactId, automation: ctx.automation },
      capHeldStepId,
      resumeVars,
      "retomada após trava de envio",
    );
    return;
  }

  // Passo retido pelo kill switch de envio proativo (E0.1): executa o mesmo
  // passo de novo. Ele relê a chave; se ainda acionada, volta a reter.
  const heldStepId = proactiveHeldStepId(
    ctx.variables as Record<string, unknown> | null,
    ctx.currentStepId,
  );
  if (heldStepId && step) {
    const resumeVars = { ...((ctx.variables as Record<string, unknown>) ?? {}) };
    delete resumeVars[PROACTIVE_HOLD_VAR];
    delete resumeVars[PAUSED_TTL_VAR];
    const slotRaw = Number(resumeVars[PROACTIVE_RELEASE_SLOT_VAR]);
    const reservedSlot = Number.isFinite(slotRaw) && slotRaw > 0 ? slotRaw : null;
    delete resumeVars[PROACTIVE_RELEASE_SLOT_VAR];
    // Validade (E0.1): retido além do prazo encerra o fluxo com registro e
    // não é executado — nem logo depois da retirada da chave.
    const since = parseHoldSince(resumeVars[PROACTIVE_HOLD_SINCE_VAR]);
    const decision = await checkProactiveSend({ organizationId: ctx.organizationId, origin: "automation" });
    const expired = decision.allowed
      ? since !== null && Date.now() - since.getTime() > (await readProactiveHoldLimitMs(ctx.organizationId))
      : proactiveHoldExpired(decision, since);
    if (expired) {
      noteProactiveHoldExpired("automation", decision.allowed ? "stopped" : decision.reason, ctx.organizationId);
      delete resumeVars[PROACTIVE_HOLD_SINCE_VAR];
      log.warn(`passo retido venceu (kill switch) — fluxo encerrado sem envio auto=${ctx.automation.name} step=${step.id}`);
      await advanceContext(ctx.id, null, resumeVars);
      await recordHoldExpired(ctx, step, since);
      return;
    }
    // Soltura em ritmo (opcional por org): retido e liberado sai no horário
    // reservado, não todos de uma vez. Sem ritmo configurado, segue direto.
    if (decision.allowed) {
      const gate = await gateReleasedItem({
        organizationId: ctx.organizationId,
        now: Date.now(),
        reservedSlot,
        resolveDeadline: async () =>
          since === null ? null : since.getTime() + (await readProactiveHoldLimitMs(ctx.organizationId)),
      });
      if (!gate.go && gate.expired) {
        // O próximo horário livre passa do prazo: encerra já, sem reservar horário.
        noteProactiveHoldExpired("automation", "stopped", ctx.organizationId);
        delete resumeVars[PROACTIVE_HOLD_SINCE_VAR];
        log.warn(`passo retido sem horário de soltura dentro do prazo — fluxo encerrado sem envio auto=${ctx.automation.name} step=${step.id}`);
        await advanceContext(ctx.id, null, resumeVars);
        await recordHoldExpired(ctx, step, since);
        return;
      }
      if (!gate.go) {
        const deferredVars: Record<string, unknown> = {
          ...((ctx.variables as Record<string, unknown>) ?? {}),
          ...(gate.slot !== null ? { [PROACTIVE_RELEASE_SLOT_VAR]: gate.slot } : {}),
        };
        await prisma.automationContext.updateMany({
          where: { id: ctx.id, status: "RUNNING", currentStepId: ctx.currentStepId },
          data: { timeoutAt: new Date(gate.at), variables: deferredVars as Prisma.InputJsonValue },
        });
        log.info(
          `passo retido liberado em ritmo controlado — adiado auto=${ctx.automation.name} step=${step.id} at=${new Date(gate.at).toISOString()} ratePerMinute=${gate.ratePerMinute}`,
        );
        return;
      }
    }
    log.info(`passo retido pelo kill switch — nova tentativa auto=${ctx.automation.name} step=${step.id} (${step.type})`);
    await dispatchToNextStep(
      { id: ctx.id, automationId: ctx.automationId, contactId: ctx.contactId, automation: ctx.automation },
      heldStepId,
      resumeVars,
      "retomada após retenção do kill switch",
    );
    return;
  }

  // TTL de segurança: o autor NÃO configurou timeout neste passo, então não
  // seguimos aresta nenhuma — só encerramos o contexto para destravar o
  // contato (re-disparo da automação e 1º atendimento da IA).
  if (timeoutCameFromTtl(
    (ctx.variables as Record<string, unknown>) ?? {},
    ctx.currentStepId,
  )) {
    if (step?.type === "send_whatsapp_flow") {
      const claimed = await claimFlowWait(ctx.id, step.id);
      if (!claimed) {
        log.info(
          `send_whatsapp_flow TTL ignorado (espera já resolvida) — ctx=${ctx.id}`,
        );
        return;
      }
    }
    log.info(
      `TTL de contexto pausado expirou — auto=${ctx.automation.name} step=${ctx.currentStepId} (${step?.type ?? "?"}) → encerrando contexto`,
    );
    await advanceContext(
      ctx.id,
      null,
      (ctx.variables as Record<string, unknown>) ?? {},
    );
    return;
  }

  // `delay` persistido: o "timeout" É a conclusão da espera — segue a
  // aresta `nextStepId` (fallback linear só pra legado pré-canvas).
  if (step && step.type === "delay") {
    const delayConfig = step.config as Record<string, unknown>;
    const delayVars = (ctx.variables as Record<string, unknown>) ?? {};
    const delayNext =
      readStepRef(delayConfig, "nextStepId") ??
      linearFallbackStepId(ctx.automation.steps, ctx.currentStepId);
    if (!delayNext) {
      log.warn(
        `delay expirou SEM nextStepId — auto=${ctx.automation.name} step=${step.id} → encerrando fluxo (conecte a saída no canvas)`,
      );
    }
    await dispatchToNextStep(
      {
        id: ctx.id,
        automationId: ctx.automationId,
        contactId: ctx.contactId,
        automation: ctx.automation,
      },
      delayNext,
      delayVars,
      "delay concluído",
      { id: step.id, type: step.type },
    );
    return;
  }

  if (!step || !PAUSING_STEP_TYPES.has(step.type)) {
    log.debug(
      `processTimeout — ctx ${contextId} step=${step?.type ?? "?"} não é interativo, ignorando`,
    );
    return;
  }

  const config = step.config as Record<string, unknown>;
  const variables = (ctx.variables as Record<string, unknown>) ?? {};
  const ctxForDispatch = {
    id: ctx.id,
    automationId: ctx.automationId,
    contactId: ctx.contactId,
    automation: ctx.automation,
  };

  if (step.type === "closing_protocol") {
    const {
      CLOSING_PHASE_VAR,
      closingProtocolClosingWaitMs,
      emitAttendanceClosing,
    } = await import("@/services/automation-closing-protocol");
    const phase = String(variables[CLOSING_PHASE_VAR] ?? "waiting");
    const convId =
      typeof variables.conversationId === "string"
        ? variables.conversationId
        : null;
    const closingAbort = await abortTimeoutIfAttendanceStarted(
      ctx.contactId,
      ctx.updatedAt,
      null,
      convId,
    );
    if (closingAbort === "already_resolved") {
      log.info(
        `closing_protocol timeout abortado (already_resolved) — auto=${ctx.automation.name} contato=${ctx.contactId}`,
      );
      await advanceContext(ctx.id, null, variables);
      return;
    }
    if (phase !== "closing") {
      if (ctx.contactId) {
        await emitAttendanceClosing({
          contactId: ctx.contactId,
          conversationId: convId,
        });
      }
      await advanceContext(
        ctx.id,
        ctx.currentStepId,
        { ...variables, [CLOSING_PHASE_VAR]: "closing" },
        closingProtocolClosingWaitMs(config),
      );
      log.info(
        `closing_protocol T1 timeout → fase encerramento — auto=${ctx.automation.name}`,
      );
      return;
    }
    const encerrar = readStepRef(config, "encerrarStepId");
    log.info(
      `closing_protocol T2 timeout → encerrar — auto=${ctx.automation.name} step=${encerrar ?? "(fim)"}`,
    );
    await dispatchToNextStep(
      ctxForDispatch,
      encerrar,
      variables,
      "closing_protocol encerrar (sem resposta)",
      { id: step.id, type: step.type },
    );
    return;
  }

  if (step.type === "wait_for_reply") {
    const timeoutGoto = readStepRef(config, "timeoutGotoStepId");
    if (!timeoutGoto) {
      log.warn(
        `wait_for_reply timeout sem timeoutGotoStepId — auto=${ctx.automation.name} step=${step.id} → fechando contexto`,
      );
      await advanceContext(ctx.id, null, variables);
      return;
    }
    const waitAbort = await abortTimeoutIfAttendanceStarted(
      ctx.contactId,
      ctx.updatedAt,
      ctx.automation.steps.find((s) => s.id === timeoutGoto),
      typeof variables.conversationId === "string" ? variables.conversationId : null,
    );
    if (waitAbort) {
      log.warn(
        `wait_for_reply timeout abortado (${waitAbort}) — auto=${ctx.automation.name} contato=${ctx.contactId} — não segue finish`,
      );
      await advanceContext(ctx.id, null, variables);
      return;
    }
    log.info(
      `wait_for_reply timeout — auto=${ctx.automation.name} contato=${ctx.contactId} → step=${timeoutGoto}`,
    );
    await logAutomationRoute({
      organizationId: ctx.organizationId,
      automationId: ctx.automationId,
      contactId: ctx.contactId,
      stepId: step.id,
      stepType: step.type,
      route: "timeout",
    });
    await dispatchToNextStep(
      ctxForDispatch,
      timeoutGoto,
      variables,
      "wait_for_reply timeout",
      { id: step.id, type: step.type },
    );
    return;
  }

  if (step.type === "wait_for_document") {
    const timeoutGoto = readStepRef(config, "timeoutGotoStepId");
    if (!timeoutGoto) {
      log.warn(
        `wait_for_document timeout sem timeoutGotoStepId — auto=${ctx.automation.name} step=${step.id} → fechando contexto`,
      );
      await advanceContext(ctx.id, null, variables);
      return;
    }
    const waitAbort = await abortTimeoutIfAttendanceStarted(
      ctx.contactId,
      ctx.updatedAt,
      ctx.automation.steps.find((s) => s.id === timeoutGoto),
      typeof variables.conversationId === "string" ? variables.conversationId : null,
    );
    if (waitAbort) {
      log.warn(
        `wait_for_document timeout abortado (${waitAbort}) — auto=${ctx.automation.name} contato=${ctx.contactId} — não segue finish`,
      );
      await advanceContext(ctx.id, null, variables);
      return;
    }
    log.info(
      `wait_for_document timeout — auto=${ctx.automation.name} contato=${ctx.contactId} → step=${timeoutGoto}`,
    );
    await dispatchToNextStep(
      ctxForDispatch,
      timeoutGoto,
      variables,
      "wait_for_document timeout",
      { id: step.id, type: step.type },
    );
    return;
  }

  if (step.type === "send_whatsapp_flow") {
    const claimed = await claimFlowWait(ctx.id, step.id);
    if (!claimed) {
      log.info(
        `send_whatsapp_flow timeout ignorado (resposta já resolveu a espera) — ctx=${ctx.id}`,
      );
      return;
    }
    const flowVars = { ...variables };
    delete flowVars[AWAITING_FLOW_VAR];
    // A saída "Caso o contato não responda" foi tomada, qualquer que seja o
    // destino. Gravado aqui porque `dispatchToNextStep` fecha sem log quando
    // o destino é Finalizar ou não há destino.
    await logAutomationRoute({
      organizationId: ctx.organizationId,
      automationId: ctx.automationId,
      contactId: ctx.contactId,
      stepId: step.id,
      stepType: step.type,
      route: "timeout",
    });
    const timeoutGoto = readStepRef(config, "timeoutGotoStepId");
    const flowAction = String(config.timeoutAction ?? "continue");
    if (timeoutGoto && flowAction !== "stop") {
      log.info(
        `send_whatsapp_flow timeout — auto=${ctx.automation.name} → step=${timeoutGoto}`,
      );
      await dispatchToNextStep(
        ctxForDispatch,
        timeoutGoto,
        flowVars,
        "send_whatsapp_flow timeout",
        { id: step.id, type: step.type },
      );
      return;
    }
    if (flowAction === "continue") {
      const linear = linearFallbackStepId(ctx.automation.steps, ctx.currentStepId);
      log.info(
        `send_whatsapp_flow timeout sem aresta — auto=${ctx.automation.name} → step=${linear ?? "(fim)"}`,
      );
      await dispatchToNextStep(
        ctxForDispatch,
        linear,
        flowVars,
        "send_whatsapp_flow timeout (sem aresta)",
        { id: step.id, type: step.type },
      );
      return;
    }
    log.info(`send_whatsapp_flow timeout (action=stop) — auto=${ctx.automation.name}`);
    await advanceContext(ctx.id, null, flowVars);
    return;
  }

  const action = String(config.timeoutAction ?? "continue");

  if (action === "stop") {
    log.info(`question/interactive timeout (action=stop) — auto=${ctx.automation.name}`);
    await advanceContext(ctx.id, null, variables);
    return;
  }

  let nextStepId: string | null = null;

  // 03/ago/26 — Se o operador desenhou a aresta de timeout no canvas
  // (`timeoutGotoStepId` preenchido), respeitamos SEMPRE — independente
  // de `timeoutAction`. O editor grava a aresta mas nem sempre grava
  // `timeoutAction: "goto"` (default fica "continue" em
  // `automation-workflow.ts::defaultConfigForType`). Cair no fallback
  // linear (stepIndex+1) num canvas multi-ramo pula pra step do RAMO
  // VIZINHO por engano (bug INICIO-PIPE: timeout do interactive[2]
  // caía em step[3] "Acesso à Plataforma" sem o cliente ter clicado,
  // e o próximo timeout caía em step[6] "Já já um consultor...",
  // movendo o lead pra "Em Atendimento" sozinho). `wait_for_reply`
  // já respeita `timeoutGotoStepId` sempre — aqui deixamos consistente.
  const explicitTimeoutGoto = readStepRef(config, "timeoutGotoStepId");

  if (explicitTimeoutGoto) {
    nextStepId = explicitTimeoutGoto;
  } else {
    // Sem aresta de timeout desenhada: fallback linear, permitido apenas
    // em automações legadas (`linearFallbackStepId` devolve null quando o
    // step veio do canvas com arestas explícitas).
    nextStepId = linearFallbackStepId(ctx.automation.steps, ctx.currentStepId);
    log.warn(
      nextStepId
        ? `question/interactive timeout SEM timeoutGotoStepId — auto=${ctx.automation.name} step=${step.id} → fallback linear step=${nextStepId} (conecte a aresta de timeout no canvas p/ evitar surpresa em ramos paralelos)`
        : `question/interactive timeout SEM timeoutGotoStepId — auto=${ctx.automation.name} step=${step.id} → encerrando fluxo (conecte a aresta de timeout no canvas)`,
    );
  }

  let abort = await abortTimeoutIfAttendanceStarted(
    ctx.contactId,
    ctx.updatedAt,
    nextStepId
      ? ctx.automation.steps.find((s) => s.id === nextStepId)
      : undefined,
    typeof variables.conversationId === "string" ? variables.conversationId : null,
  );
  // Mídia/unsupported no menu fica no passo (`stay`) — não é resposta.
  // `lastInboundAt` mesmo assim avança e o abort `stale_inbound` fechava
  // o contexto sem seguir a aresta de timeout (DNAWORK: currículo em PDF
  // no lugar do clique, lembrete "Ainda está por aí?" nunca saía).
  if (abort === "stale_inbound" && menuStepStaysOnNonText(step)) {
    const convId =
      typeof variables.conversationId === "string"
        ? variables.conversationId.trim()
        : "";
    if (
      convId &&
      (await inboundSincePauseIsOnlyIgnoredMenuMedia(convId, ctx.updatedAt))
    ) {
      log.info(
        `question/interactive timeout: inbound desde a pausa é só mídia ignorada pelo menu — segue aresta — auto=${ctx.automation.name} contato=${ctx.contactId}`,
      );
      abort = null;
    }
  }
  if (abort) {
    log.warn(
      `question/interactive timeout abortado (${abort}) — auto=${ctx.automation.name} contato=${ctx.contactId} — não segue finish`,
    );
    await advanceContext(ctx.id, null, variables);
    return;
  }

  log.info(
    `question/interactive timeout — auto=${ctx.automation.name} action=${action} → step=${nextStepId ?? "(fim)"}`,
  );
  await logAutomationRoute({
    organizationId: ctx.organizationId,
    automationId: ctx.automationId,
    contactId: ctx.contactId,
    stepId: step.id,
    stepType: step.type,
    route: "timeout",
  });
  await dispatchToNextStep(
    ctxForDispatch,
    nextStepId,
    variables,
    `${step.type} timeout`,
    { id: step.id, type: step.type },
  );
}

const MENU_STAY_ON_MEDIA_TYPES = new Set([
  "question",
  "send_whatsapp_interactive",
  "send_whatsapp_list",
  "send_whatsapp_template",
]);

/** Menu com botões/lista e `onNonText` stay: arquivo não escolhe opção. */
function menuStepStaysOnNonText(step: { type: string; config: unknown }): boolean {
  if (!MENU_STAY_ON_MEDIA_TYPES.has(step.type)) return false;
  const config =
    step.config && typeof step.config === "object"
      ? (step.config as Record<string, unknown>)
      : {};
  if (String(config.onNonText ?? "stay").trim().toLowerCase() === "else") return false;
  const buttons = Array.isArray(config.buttons) ? config.buttons : [];
  const rows = Array.isArray(config.rows) ? config.rows : [];
  return buttons.length > 0 || rows.length > 0;
}

async function inboundSincePauseIsOnlyIgnoredMenuMedia(
  conversationId: string,
  pausedAt: Date,
): Promise<boolean> {
  const rows = await prisma.message.findMany({
    where: {
      conversationId,
      direction: "in",
      createdAt: { gt: pausedAt },
    },
    select: { content: true, messageType: true },
    orderBy: { createdAt: "asc" },
    take: 30,
  });
  if (rows.length === 0) return false;
  return rows.every((m) =>
    isNonTextMenuInbound({
      messageContent: m.content ?? "",
      messageType: m.messageType,
    }),
  );
}

function applyVariableTransform(raw: unknown, transform?: string): string {
  const value = raw == null ? "" : String(raw);
  if (!transform) return value;
  const t = transform.trim().toLowerCase();
  if (t === "first" || t === "first_name" || t === "primeiro_nome") {
    return value.trim().split(/\s+/)[0] ?? "";
  }
  return value;
}

export function interpolateVariables(template: string, variables: Record<string, unknown>): string {
  return template.replace(
    /\{\{\s*([a-zA-Z0-9_]+)(?:\s*\|\s*([a-zA-Z0-9_]+))?\s*\}\}/g,
    (_, key: string, transform?: string) => {
      const val = variables[key];
      if (val == null) {
        return transform ? `{{${key}|${transform}}}` : `{{${key}}}`;
      }
      return applyVariableTransform(val, transform);
    },
  );
}

/**
 * Contextos RUNNING sem `timeoutAt` são vazamento: o motor só persiste
 * espera com timer (TTL de 24h ou timeout do canvas). Sem isso a trava
 * de reentrada prende a automação no contato ("Aguardando Resposta"
 * parada em Enviando mensagem).
 */
export async function sweepStaleRunningContexts(): Promise<number> {
  const cutoff = new Date(Date.now() - STALE_NO_TIMER_MS);
  const leaked = await prismaBase.automationContext.findMany({
    where: {
      status: "RUNNING",
      timeoutAt: null,
      updatedAt: { lte: cutoff },
    },
    select: { id: true, organizationId: true },
    take: 100,
  });
  let closed = 0;
  for (const ctx of leaked) {
    try {
      await withSystemContext(ctx.organizationId, async () => {
        const row = await prisma.automationContext.update({
          where: { id: ctx.id },
          data: { status: "COMPLETED", currentStepId: null, timeoutAt: null },
        });
        notifyAutomationState(row);
      });
      closed++;
    } catch (err) {
      log.error(
        { contextId: ctx.id, err },
        "[automation-context] sweepStaleRunningContexts error",
      );
    }
  }
  return closed;
}

export async function sweepExpiredTimeouts(): Promise<number> {
  // Worker cross-tenant: lista contextos expirados de TODAS as orgs
  // usando prismaBase (sem scope). Cada processamento entra em seu
  // proprio withSystemContext.
  const expired = await prismaBase.automationContext.findMany({
    where: {
      status: "RUNNING",
      timeoutAt: { not: null, lte: new Date() },
    },
    select: { id: true, organizationId: true },
    take: 100,
  });
  let processed = 0;
  for (const ctx of expired) {
    try {
      // Retomada por tempo (fim de espera, "sem resposta", passo retido) é
      // envio proativo: não responde a uma mensagem do cliente agora (E0.1).
      await withSystemContext(ctx.organizationId, () =>
        withProactiveSendScope("automation", () => processTimeout(ctx.id), ctx.organizationId),
      );
      processed++;
    } catch (err) {
      log.error({ contextId: ctx.id, err }, "[automation-context] sweepExpiredTimeouts error");
    }
  }
  const stale = await sweepStaleRunningContexts();
  return processed + stale;
}

let _sweepInterval: ReturnType<typeof setInterval> | null = null;
let _sweepRunning = false;

export function startTimeoutSweeper(intervalMs = 30_000) {
  if (_sweepInterval) return;
  _sweepInterval = setInterval(() => {
    // Passada anterior ainda rodando (backlog, Meta lenta): pula o tick.
    if (_sweepRunning) {
      log.debug("[automation-context] sweeper: passada anterior em andamento, tick pulado");
      return;
    }
    _sweepRunning = true;
    sweepExpiredTimeouts()
      .catch((err) => log.error({ err }, "[automation-context] sweeper error"))
      .finally(() => {
        _sweepRunning = false;
      });
  }, intervalMs);
  if (typeof _sweepInterval === "object" && "unref" in _sweepInterval) {
    (_sweepInterval as NodeJS.Timeout).unref();
  }
  log.info({ intervalMs }, "[automation-context] timeout sweeper started");
}

export function stopTimeoutSweeper() {
  if (_sweepInterval) {
    clearInterval(_sweepInterval);
    _sweepInterval = null;
  }
  _sweepRunning = false;
}
