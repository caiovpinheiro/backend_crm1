/**
 * Kill switch de envio proativo (E0.1).
 *
 * Controle operacional por organização (`OrganizationSetting`
 * `proactive.sendsStopped`). Acionado ("true"), nenhum envio proativo sai:
 * agenda, inatividade, automação fora de "mensagem recebida", e-mail de
 * automação, aviso a terceiro, envio a grupo, campanha, mensagem agendada,
 * oferta após chamada perdida, fluxo/modelo emitido pelo agente e envio por
 * API externa (token Bearer).
 *
 * Regras (plano E0, seção 2.1):
 * - Leitura direto no banco, sem cache, a cada decisão. Valor em cache nunca
 *   libera envio depois de acionado.
 * - Falha fechada: erro de leitura, organização ausente ou valor
 *   desconhecido contam como acionado — só para o proativo.
 * - Não existe variável de ambiente nem chave que desligue esta guarda. O
 *   único jeito de voltar a enviar é retirar o acionamento (rota
 *   administrativa, com trilha em `audit_logs`).
 * - Resposta reativa (texto do agente, anexo em resposta, automação por
 *   mensagem recebida, resposta a chamada) e envio humano não abrem escopo e
 *   não são tocados.
 *
 * Dois pontos de leitura:
 * 1. Na origem (`checkProactiveSend`): a origem retém a pendência (reagenda,
 *    deixa PENDING, pausa o fluxo) antes de gastar LLM ou gravar bolha.
 * 2. No último passo antes do provedor (`assertProactiveScopeAllowed`): a
 *    origem abre um escopo (`withProactiveSendScope`) e cada ponto de
 *    estrangulamento (Graph `/messages`, enfileiramento e consumo das filas
 *    Meta/Baileys, transporte de e-mail, webchat, Messenger/Instagram) relê
 *    a chave. Cobre o acionamento entre a admissão e o despacho, a
 *    retentativa e o que já estava na fila (o enfileiramento carimba a
 *    origem no payload e o consumidor relê).
 */
import { AsyncLocalStorage } from "node:async_hooks";

import {
  CONTACT_OPTED_OUT_MESSAGE,
  CONTACT_OPTOUT_ORIGINS,
  isContactOptOutEnforceDisabledByEnv,
  loadContactOptOutConfig,
  readContactOptOut,
} from "@/lib/contact-optout";
import { getLogger } from "@/lib/logger";
import { readHoldMaxDelayMs } from "@/lib/proactive-release";
import { prismaBase } from "@/lib/prisma-base";
import { getActorContext, getOrgIdOrNull } from "@/lib/request-context";

const log = getLogger("proactive-send-guard");

/** Chave do controle operacional. "true" = envios proativos parados. */
export const PROACTIVE_SENDS_STOPPED_KEY = "proactive.sendsStopped";

/** Código devolvido a quem chama (API, log, linha retida). */
export const PROACTIVE_SENDS_STOPPED_CODE = "PROACTIVE_SENDS_STOPPED";

/** Origens proativas cobertas (matriz da seção 12 do plano). */
export type ProactiveOrigin =
  | "agent_flow" // A2
  | "agent_template" // A3
  | "agenda" // A5 (no despacho) e A7
  | "inactivity" // A6
  | "automation" // B1 fora de mensagem recebida, execução manual, retomada por tempo
  | "automation_email" // B2
  | "stakeholder_notify" // B3
  | "group_send" // G1a
  | "campaign" // C1
  | "scheduled_message" // D1
  | "csat" // pesquisa de satisfação no encerramento (desligada por padrão)
  | "missed_call_offer" // D2
  | "api_external" // F3
  | "email_rule_forward" // regra de caixa de e-mail que encaminha a terceiro (fora das 21)
  | "legacy_queue_job"; // job de fila sem carimbo (anterior ao deploy): origem desconhecida

export type ProactiveHoldReason = "stopped" | "read_failed" | "no_org";

/**
 * Validade máxima de um item retido (E0.1, ajuste do dono). Passado o prazo,
 * o item é descartado e registrado, nunca enviado atrasado. Configurável por
 * organização em `proactive.holdMaxHours`, dentro de [1 h, 72 h]; ausente ou
 * inválido = 24 h. Não desliga a guarda: só encurta ou alonga a espera.
 */
export const PROACTIVE_HOLD_MAX_HOURS_KEY = "proactive.holdMaxHours";
export const PROACTIVE_HOLD_DEFAULT_MS = 24 * 3_600_000;
export const PROACTIVE_HOLD_MIN_MS = 1 * 3_600_000;
export const PROACTIVE_HOLD_CEILING_MS = 72 * 3_600_000;
/** Sem organização resolvível o item não gira para sempre: 1 h e descarta. */
export const PROACTIVE_NO_ORG_MAX_HOLD_MS = 1 * 3_600_000;

export type ProactiveSendDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason: ProactiveHoldReason;
      /** Quando a chave foi acionada (`updatedAt` da linha); null se desconhecido. */
      stoppedAt: Date | null;
      /** Validade máxima de um item retido nesta organização. */
      maxHoldMs: number;
    };

/** Envio proativo retido pelo kill switch. Nunca é falha de envio: é retenção. */
export class ProactiveSendHeldError extends Error {
  readonly code = PROACTIVE_SENDS_STOPPED_CODE;
  constructor(
    readonly origin: ProactiveOrigin,
    readonly reason: ProactiveHoldReason,
  ) {
    super(
      reason === "stopped"
        ? "Envios proativos parados pela organização (kill switch)."
        : "Estado do kill switch de envio proativo ilegível: envio retido.",
    );
    this.name = "ProactiveSendHeldError";
  }
}

export function isProactiveSendHeldError(err: unknown): err is ProactiveSendHeldError {
  return (
    err instanceof ProactiveSendHeldError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { code?: unknown }).code === PROACTIVE_SENDS_STOPPED_CODE)
  );
}

/**
 * "true" → acionado; ausente, "false" → liberado; qualquer outro valor →
 * acionado (falha fechada: um valor que ninguém escreveu não libera envio).
 */
export function parseProactiveSendsStopped(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const v = String(value).trim().toLowerCase();
  if (v === "false") return false;
  return true;
}

/** Horas inteiras em [1, 72]; qualquer outra coisa = 24 h. */
export function parseProactiveHoldMaxMs(value: string | null | undefined): number {
  if (value === null || value === undefined) return PROACTIVE_HOLD_DEFAULT_MS;
  const v = String(value).trim();
  if (!/^\d{1,3}$/.test(v)) return PROACTIVE_HOLD_DEFAULT_MS;
  const ms = Number(v) * 3_600_000;
  if (ms < PROACTIVE_HOLD_MIN_MS || ms > PROACTIVE_HOLD_CEILING_MS) return PROACTIVE_HOLD_DEFAULT_MS;
  return ms;
}

/**
 * Leitura direta no banco. `prismaBase` com `organizationId` explícito: o
 * escopo do `prisma` faria AND com a org do contexto, e um contexto
 * divergente devolveria "sem linha" = liberado (falha aberta). Leitura de
 * uma chave, só da org pedida.
 */
async function readStopped(organizationId: string): Promise<{ stopped: boolean; stoppedAt: Date | null }> {
  const row = await prismaBase.organizationSetting.findFirst({
    where: { organizationId, key: PROACTIVE_SENDS_STOPPED_KEY },
    select: { value: true, updatedAt: true },
  });
  const stopped = parseProactiveSendsStopped(row?.value ?? null);
  const at = (row as { updatedAt?: unknown } | null)?.updatedAt;
  return { stopped, stoppedAt: stopped && at instanceof Date ? at : null };
}

/** Validade máxima de retenção da org. Erro de leitura = padrão (24 h). */
export async function readProactiveHoldMaxMs(organizationId: string | null | undefined): Promise<number> {
  const orgId = organizationId?.trim();
  if (!orgId) return PROACTIVE_NO_ORG_MAX_HOLD_MS;
  try {
    const row = await prismaBase.organizationSetting.findFirst({
      where: { organizationId: orgId, key: PROACTIVE_HOLD_MAX_HOURS_KEY },
      select: { value: true },
    });
    return parseProactiveHoldMaxMs(row?.value ?? null);
  } catch {
    return PROACTIVE_HOLD_DEFAULT_MS;
  }
}

/**
 * Teto efetivo de um item retido: o menor entre a validade em horas e o teto
 * de atraso opcional `proactive.hold.maxDelayMinutes`. Sem o teto opcional,
 * é exatamente `readProactiveHoldMaxMs`.
 */
export async function readProactiveHoldLimitMs(organizationId: string | null | undefined): Promise<number> {
  const hours = await readProactiveHoldMaxMs(organizationId);
  const cap = await readHoldMaxDelayMs(organizationId);
  return cap === null ? hours : Math.min(hours, cap);
}

export type ContactOptOutDecision =
  | { allowed: true }
  | { allowed: false; reason: "contact_opted_out"; optedOutAt: Date | null; source: string | null }
  | { allowed: false; reason: "read_failed" };

/**
 * Pedido do contato para não receber proativas (registro em
 * `contact_proactive_optouts`). Passa direto, sem ler nada, se a origem está
 * fora da matriz, se não há contato ou organização, ou se `enforce` está
 * desligado. Erro de leitura = `read_failed` (quem chama RETÉM o envio).
 * Nunca lança.
 */
export async function checkContactProactiveOptOut(args: {
  organizationId: string | null | undefined;
  contactId: string | null | undefined;
  origin: ProactiveOrigin;
}): Promise<ContactOptOutDecision> {
  const orgId = args.organizationId?.trim();
  const contactId = args.contactId?.trim();
  if (!orgId || !contactId || !CONTACT_OPTOUT_ORIGINS.has(args.origin)) return { allowed: true };
  if (isContactOptOutEnforceDisabledByEnv()) return { allowed: true };
  try {
    const state = await readContactOptOut(orgId, contactId);
    if (!state.optedOut) return { allowed: true };
    // Só com registro ativo lê a configuração (rara): `enforce: false` solta.
    if (!(await loadContactOptOutConfig(orgId)).enforce) return { allowed: true };
    countMetric("proactive.contact_optout_block", args.origin);
    return { allowed: false, reason: "contact_opted_out", optedOutAt: state.optedOutAt, source: state.source };
  } catch (err) {
    log.warn(
      { org: orgId, origin: args.origin, err: err instanceof Error ? err.message : err },
      "[proactive-guard] leitura do opt-out do contato falhou: envio retido",
    );
    countMetric("proactive.contact_optout_held", args.origin);
    return { allowed: false, reason: "read_failed" };
  }
}

/** Mensagem curta, só códigos, do bloqueio por opt-out do contato. */
export function contactOptOutBlockMessage(d: Extract<ContactOptOutDecision, { reason: "contact_opted_out" }>, origin: ProactiveOrigin): string {
  const since = d.optedOutAt ? ` desde ${d.optedOutAt.toISOString().slice(0, 10)}` : "";
  return `${CONTACT_OPTED_OUT_MESSAGE} Origem do envio: ${origin}; origem do pedido: ${d.source ?? "?"}${since}.`;
}

/** Decide um envio proativo da `organizationId`. Nunca lança. */
export async function checkProactiveSend(args: {
  organizationId: string | null | undefined;
  origin: ProactiveOrigin;
}): Promise<ProactiveSendDecision> {
  const orgId = args.organizationId?.trim();
  if (!orgId) {
    noteHeld(args.origin, "no_org", null);
    return { allowed: false, reason: "no_org", stoppedAt: null, maxHoldMs: PROACTIVE_NO_ORG_MAX_HOLD_MS };
  }
  let state: { stopped: boolean; stoppedAt: Date | null };
  try {
    state = await readStopped(orgId);
  } catch (err) {
    log.warn(
      { org: orgId, origin: args.origin, err: err instanceof Error ? err.message : err },
      "[proactive-guard] leitura do kill switch falhou: envio proativo retido",
    );
    noteHeld(args.origin, "read_failed", orgId);
    return { allowed: false, reason: "read_failed", stoppedAt: null, maxHoldMs: PROACTIVE_HOLD_DEFAULT_MS };
  }
  if (state.stopped) {
    noteHeld(args.origin, "stopped", orgId);
    return { allowed: false, reason: "stopped", stoppedAt: state.stoppedAt, maxHoldMs: await readProactiveHoldLimitMs(orgId) };
  }
  return { allowed: true };
}

/**
 * O item retido venceu? Conta a retenção a partir do mais tardio entre o
 * momento do item (vencimento, enfileiramento ou 1ª retenção) e o
 * acionamento da chave. Sem organização ou com leitura falha, conta só do
 * item. Liberado nunca vence.
 */
export function proactiveHoldExpired(
  decision: ProactiveSendDecision,
  itemSince: Date | number | null | undefined,
  now: number = Date.now(),
): boolean {
  if (decision.allowed) return false;
  const item = itemSince == null ? now : itemSince instanceof Date ? itemSince.getTime() : itemSince;
  const stopped = decision.reason === "stopped" && decision.stoppedAt ? decision.stoppedAt.getTime() : 0;
  const heldSince = Math.max(item, stopped);
  return now - heldSince > decision.maxHoldMs;
}

/** Item retido descartado por validade: log + métrica de alerta. */
export function noteProactiveHoldExpired(origin: ProactiveOrigin, reason: ProactiveHoldReason, orgId: string | null): void {
  log.warn({ org: orgId, origin, reason }, "[proactive-guard] item retido venceu: descartado, não enviado");
  countMetric(`proactive.expired.${origin}`, reason);
}

/** Igual a `checkProactiveSend`, mas lança `ProactiveSendHeldError`. */
export async function assertProactiveSendAllowed(args: {
  organizationId: string | null | undefined;
  origin: ProactiveOrigin;
}): Promise<void> {
  const d = await checkProactiveSend(args);
  if (!d.allowed) throw new ProactiveSendHeldError(args.origin, d.reason);
}

function noteHeld(origin: ProactiveOrigin, reason: ProactiveHoldReason, orgId: string | null): void {
  log.info({ org: orgId, origin, reason }, "[proactive-guard] envio proativo retido");
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope: `proactive.held.${origin}`, kind: reason }))
    .catch(() => undefined);
}

// ───────────────────────── escopo da origem ─────────────────────────

export type ProactiveSendScope = {
  origin: ProactiveOrigin;
  /** Org canônica (consumidor de fila sem contexto de requisição). */
  organizationId?: string;
  /** Contato destinatário. Com ele, a última milha consulta o opt-out do contato. */
  contactId?: string;
};

const globalForScope = globalThis as unknown as {
  __proactiveSendScope?: AsyncLocalStorage<ProactiveSendScope>;
};
// Cacheado em globalThis pelo mesmo motivo do request-context (HMR).
const scopeStorage: AsyncLocalStorage<ProactiveSendScope> =
  globalForScope.__proactiveSendScope ?? new AsyncLocalStorage<ProactiveSendScope>();
globalForScope.__proactiveSendScope = scopeStorage;

/** Roda `fn` como envio proativo da `origin`. Escopo interno vence o externo. */
export function withProactiveSendScope<T>(
  origin: ProactiveOrigin,
  fn: () => T | Promise<T>,
  organizationId?: string | null,
  contactId?: string | null,
): Promise<T> {
  const scope: ProactiveSendScope = organizationId ? { origin, organizationId } : { origin };
  if (contactId) scope.contactId = contactId;
  return scopeStorage.run(scope, async () => fn());
}

/** Abre o escopo no resto da continuação atual (porta de entrada Bearer). */
export function enterProactiveSendScope(origin: ProactiveOrigin, organizationId?: string | null): void {
  if (scopeStorage.getStore()) return;
  scopeStorage.enterWith(organizationId ? { origin, organizationId } : { origin });
}

/**
 * Org dona da conversa (registro persistido, `organizationId NOT NULL`), para
 * origem que não tem contexto de requisição. Erro ou conversa ausente = null.
 */
export async function resolveConversationOrganizationId(conversationId: string | null | undefined): Promise<string | null> {
  if (!conversationId) return null;
  try {
    const conv = await prismaBase.conversation.findUnique({
      where: { id: conversationId },
      select: { organizationId: true },
    });
    return conv?.organizationId ?? null;
  } catch {
    return null;
  }
}

/**
 * Roda `fn` FORA de qualquer escopo proativo. Para trabalho interno (aviso
 * aos administradores) que nasce dentro de um envio proativo retido mas não é
 * envio proativo: sem isto o próprio aviso seria retido pelo kill switch.
 */
export function runOutsideProactiveSendScope<T>(fn: () => T): T {
  return scopeStorage.exit(fn);
}

export function currentProactiveSendScope(): ProactiveSendScope | undefined {
  return scopeStorage.getStore();
}

/** Ponto de estrangulamento atingido; só para log. */
export type ProactiveChokePoint = "meta" | "baileys" | "meta_queue" | "email" | "webchat" | "messenger";

/**
 * Último passo antes do provedor. Sem escopo (reativo, humano): passa sem
 * ler nada. Com escopo: relê a chave da org do contexto e lança se retido.
 */
export async function assertProactiveScopeAllowed(point: ProactiveChokePoint): Promise<void> {
  const scope = scopeStorage.getStore();
  if (!scope) {
    // Sem leitura de banco: só conta, por tipo de ator, o envio que chegou
    // ao provedor sem escopo. Ator AUTOMATION/SYSTEM aqui é o sinal de uma
    // origem proativa que esqueceu o escopo (bypass dinâmico).
    let actor = "none";
    try {
      actor = getActorContext()?.type ?? "none";
    } catch {
      /* métrica nunca derruba um envio */
    }
    countMetric("proactive.unscoped_send", `${point}:${actor}`);
    return;
  }
  // Org do escopo (consumidor de fila) vence a do contexto; sem nenhuma, retém.
  const organizationId = scope.organizationId ?? getOrgIdOrNull();
  const d = await checkProactiveSend({ organizationId, origin: scope.origin });
  if (!d.allowed) {
    log.info({ origin: scope.origin, point, reason: d.reason }, "[proactive-guard] bloqueado no ponto de estrangulamento");
    throw new ProactiveSendHeldError(scope.origin, d.reason);
  }
  // Opt-out do contato (só com contactId no escopo e origem da matriz).
  if (scope.contactId) {
    const c = await checkContactProactiveOptOut({ organizationId, contactId: scope.contactId, origin: scope.origin });
    if (!c.allowed) {
      if (c.reason === "read_failed") throw new ProactiveSendHeldError(scope.origin, "read_failed");
      const { OutboundGuardBlockedError } = await import("@/lib/outbound-guard");
      throw new OutboundGuardBlockedError("contact_opted_out", scope.origin, contactOptOutBlockMessage(c, scope.origin));
    }
  }
  // Envio proativo que passou: base da métrica de efetividade (deve ser
  // zero depois do acionamento, por origem). Origem da matriz do opt-out que
  // abriu escopo sem contato escapa da consulta por contato: também é contada.
  const counts: Array<[string, string]> = [["proactive.provider_call", `${point}:${scope.origin}`]];
  if (!scope.contactId && CONTACT_OPTOUT_ORIGINS.has(scope.origin)) counts.push(["proactive.scope_without_contact", scope.origin]);
  void import("@/lib/metrics")
    .then(({ metrics }) => counts.forEach(([s, k]) => metrics.errors.inc({ scope: s, kind: k })))
    .catch(() => undefined);
}

function countMetric(scope: string, kind: string): void {
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope, kind }))
    .catch(() => undefined);
}

/** Versão do enfileiramento com kill switch, carimbada em todo job novo. */
export const PROACTIVE_GUARD_VERSION = 1;

/** Marca de payload de fila: o consumidor relê a chave antes do provedor. */
export type ProactivePayloadMark = { origin: ProactiveOrigin; organizationId: string | null; contactId?: string | null };

/** Carimbo do escopo atual para o payload da fila (ausente = não proativo). */
export function proactivePayloadMark(organizationId?: string | null): ProactivePayloadMark | undefined {
  const scope = scopeStorage.getStore();
  if (!scope) return undefined;
  const mark: ProactivePayloadMark = {
    origin: scope.origin,
    organizationId: organizationId ?? scope.organizationId ?? getOrgIdOrNull(),
  };
  if (scope.contactId) mark.contactId = scope.contactId;
  return mark;
}
