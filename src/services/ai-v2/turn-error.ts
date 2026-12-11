/**
 * Código de erro do turno (coluna `error` de `ai_simple_turn_logs`).
 * Nunca texto de cliente nem mensagem de exceção: só um código curto e
 * fechado (ex.: llm_timeout, tool_error:knowledge_search, limit_tokens).
 * Nenhum domínio de cliente.
 */

import { noteV2Fact, peekV2Fact } from "./trace";

/** Fato do turno com o primeiro erro registrado. */
export const TURN_ERROR_FACT = "turnError";

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const CODE_RE = /^(llm_timeout|llm_error|kb_error|rewrite_timeout|rewrite_error|send_failed|handoff_failed|limit_tokens|limit_turns|limit_tools|media_failed|turn_resumed|engine_[a-z_]{1,40}|tool_error:[a-z][a-z0-9_]{0,39})$/;

/** Códigos de limite: o motor parou de propósito, não houve defeito. */
export function isLimitTurnError(code: string | null | undefined): boolean {
  return !!code && code.startsWith("limit_");
}

/** Códigos de "turno ignorado" (agente inativo, fora da lista de teste…). */
export function isSkipTurnError(code: string | null | undefined): boolean {
  return !!code && code.startsWith("engine_") && code !== "engine_no_response";
}

export function isTurnErrorCode(value: unknown): value is string {
  return typeof value === "string" && CODE_RE.test(value);
}

/** Falha da chamada ao modelo: prazo estourado ou outro erro. Lê só o formato do erro, não o grava. */
export function classifyLlmError(err: unknown): "llm_timeout" | "llm_error" {
  const e = err as { name?: unknown; code?: unknown; message?: unknown } | null | undefined;
  const name = typeof e?.name === "string" ? e.name : "";
  const code = typeof e?.code === "string" ? e.code : "";
  const message = typeof e?.message === "string" ? e.message : typeof err === "string" ? err : "";
  if (/abort|timeout/i.test(name) || /^(ETIMEDOUT|ESOCKETTIMEDOUT|ECONNABORTED|UND_ERR_(HEADERS|BODY|CONNECT)_TIMEOUT)$/i.test(code)) return "llm_timeout";
  if (/timed? ?out|timeout|tempo esgotado|aborted/i.test(message)) return "llm_timeout";
  return "llm_error";
}

/** Falha de ferramenta: base de conhecimento vira kb_error; as demais, tool_error:<nome>. */
export function toolErrorCode(toolName: string): string {
  if (toolName === "knowledge_search") return "kb_error";
  return TOOL_NAME_RE.test(toolName) ? `tool_error:${toolName}` : "tool_error:unknown";
}

/** Fato do turno com a primeira falha que encerrou o turno (resposta não saiu). */
export const TURN_ERROR_TERMINAL_FACT = "turnErrorTerminal";
/** Fato do turno com a primeira falha recuperada (o turno seguiu normal). */
export const TURN_DEGRADED_FACT = "turnDegraded";

/**
 * Anota o erro do turno; o primeiro vale (a causa, não a consequência).
 * `terminal`: falha que encerrou o turno (chamada principal ao modelo, envio);
 * vale sobre as demais, mesmo que tenham vindo antes.
 */
export function noteTurnError(code: string, opts?: { terminal?: boolean }): void {
  if (!isTurnErrorCode(code)) return;
  noteV2Fact(opts?.terminal ? TURN_ERROR_TERMINAL_FACT : TURN_ERROR_FACT, code, { keepFirst: true });
}

/**
 * Falha recuperada (pré-busca, revisão, reescrita): o turno respondeu.
 * Fica no rastro, não na coluna `error`.
 */
export function noteTurnDegraded(code: string): void {
  if (!isTurnErrorCode(code)) return;
  noteV2Fact(TURN_DEGRADED_FACT, code, { keepFirst: true });
}

/** Fato do turno com a lista de passos auxiliares que falharam e foram contornados. */
export const AUX_DEGRADED_FACT = "auxDegraded";

/**
 * Passo auxiliar que falhou ou estourou o prazo e foi contornado (o turno
 * respondeu). Fica no snapshot do turno (`contextSnapshot.facts.auxDegraded`):
 * só o nome do passo, o código e o prazo; nunca texto do cliente nem mensagem
 * de exceção. Não vai para a coluna `error`.
 */
export function noteAuxDegraded(step: string, code: string, extra?: { timeoutMs?: number }): void {
  if (!isTurnErrorCode(code) || !TOOL_NAME_RE.test(step)) return;
  noteTurnDegraded(code);
  const prev = peekV2Fact(AUX_DEGRADED_FACT);
  const list = Array.isArray(prev) ? prev : [];
  if (list.length >= 10) return;
  noteV2Fact(AUX_DEGRADED_FACT, [...list, { step, code, ...(extra?.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}) }]);
}

/**
 * Passo auxiliar que falhou e foi contornado: classifica a exceção (só o
 * formato, nunca o texto) em llm_timeout/llm_error e anota o passo.
 */
export function noteAuxFailure(step: string, err: unknown, extra?: { timeoutMs?: number }): void {
  noteAuxDegraded(step, classifyLlmError(err), extra);
}

export function peekTurnError(): string | undefined {
  const v = peekV2Fact(TURN_ERROR_TERMINAL_FACT) ?? peekV2Fact(TURN_ERROR_FACT);
  return isTurnErrorCode(v) ? v : undefined;
}

/** Motivo técnico do envio barrado (canal fora do ar…). Barreiras de propósito (repetição, pessoa assumiu) não contam. */
const SEND_FAILURE_REASONS = new Set(["channel_not_connected", "phone_allowlist_error", "provider_failed", "no_target"]);
export function isSendFailureReason(reason: string | undefined): boolean {
  return !!reason && SEND_FAILURE_REASONS.has(reason);
}

/** Causa de transferência que já é erro/limite: vira código quando ninguém anotou um mais específico. */
const HANDOFF_CAUSE_CODES: Record<string, string> = {
  error: "llm_error",
  cost_cap: "limit_tokens",
  limit: "limit_turns",
  media_failed: "media_failed",
  message_model_failed: "tool_error:send_message_model",
};

/** Mensagens fixas do motor para turno encerrado sem resposta → código. */
function engineCode(raw: string): string {
  switch (raw) {
    case "No v2 agent assigned": return "engine_no_v2_agent";
    case "Agent config not found or invalid": return "engine_config_invalid";
    case "Agent inactive": return "engine_agent_inactive";
    case "Conversation without contact": return "engine_no_contact";
    case "AI attendance disabled": return "engine_ai_disabled";
    case "Phone number not in allowed test list": return "engine_phone_not_allowed";
    case "Conversation not found": return "engine_conversation_not_found";
    default:
      return raw.startsWith("Turno retomado por outro processo") ? "turn_resumed" : "engine_no_response";
  }
}

/**
 * Valor da coluna `error`. Texto livre do motor é traduzido para código;
 * sem erro explícito vale o anotado no turno, depois a causa da transferência.
 * Nunca devolve texto que não esteja na lista fechada.
 */
export function resolveTurnErrorCode(args: {
  error?: string;
  facts?: Record<string, unknown>;
}): string | null {
  if (args.error) return isTurnErrorCode(args.error) ? args.error : engineCode(args.error);
  const terminal = args.facts?.[TURN_ERROR_TERMINAL_FACT];
  if (isTurnErrorCode(terminal)) return terminal;
  const noted = args.facts?.[TURN_ERROR_FACT];
  if (isTurnErrorCode(noted)) return noted;
  const cause = args.facts?.handoffCause;
  if (typeof cause === "string" && Object.prototype.hasOwnProperty.call(HANDOFF_CAUSE_CODES, cause)) return HANDOFF_CAUSE_CODES[cause];
  return null;
}
