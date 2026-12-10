/**
 * Transferência sem destino: confere, no momento da transferência, se o
 * destino tem quem atenda e, se não tiver, aplica o plano configurado.
 *
 * Padrão = sem configuração = nada muda (`readNoDestinationPolicy` devolve
 * null e o motor nem consulta o banco). A conferência falha "aberta": erro
 * ao consultar nunca impede a transferência (vale o comportamento de sempre).
 *
 * Planos (`handoff.noDestination.mode`):
 *  - keep_ai: a IA segue com a conversa e avisa, em texto neutro, que o
 *    pedido ficou registrado. Limitado por `limits.maxAiTransfers` seguidas;
 *    depois disso transfere do jeito de sempre (sem laço).
 *  - fallback_department: troca o destino por outro configurado (uma troca
 *    só, nunca encadeia; nunca para agente de IA). Se o outro também não
 *    tem quem atenda, segue o destino original.
 *  - queue_with_notice: transfere do jeito de sempre (fila) e manda, uma vez,
 *    o aviso neutro no lugar da mensagem padrão.
 *
 * O motivo vai como código (sem texto de cliente) para o registro do turno.
 * Nenhum domínio de cliente.
 */

import { notifyTextProblems } from "@/services/coverage/config";
import type { V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";

export const NO_DESTINATION_MODES = ["off", "keep_ai", "fallback_department", "queue_with_notice"] as const;
export type NoDestinationMode = (typeof NO_DESTINATION_MODES)[number];

/** Aviso neutro padrão: sem prazo, sem promessa de resultado. */
export const DEFAULT_NO_DESTINATION_NOTICE =
  "Registrei o seu pedido e a equipe vai ver. Se quiser, pode me contar mais detalhes por aqui.";

/** Mesmo teto do aviso de cobertura. */
export const NO_DESTINATION_NOTICE_MAX_CHARS = 300;

/** Padrão do teto quando a config não traz `limits.maxAiTransfers`. */
const DEFAULT_MAX_KEEPS = 3;

export type ReadinessReason =
  | "ready"
  | "destination_missing"
  | "no_members"
  | "no_one_online"
  | "outside_hours"
  | "no_eligible"
  | "check_failed";

export interface ReadinessResult {
  ready: boolean;
  reason: ReadinessReason;
}

export interface NoDestinationPolicy {
  mode: Exclude<NoDestinationMode, "off">;
  fallbackDestination?: V2Destination;
  notice: string;
  /** true (padrão): exige alguém online e no expediente; false: só existir e ter membros. */
  requireOnline: boolean;
  maxKeeps: number;
}

/** Texto do aviso: o configurado, se passa na validação; senão o padrão. */
export function noDestinationNotice(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return DEFAULT_NO_DESTINATION_NOTICE;
  return notifyTextProblems(text).length === 0 ? text : DEFAULT_NO_DESTINATION_NOTICE;
}

/** Destino aceito como alternativa: nunca agente de IA nem automação (sem laço). */
export function isValidFallbackDestination(d: V2Destination | undefined | null): d is V2Destination {
  if (!d || typeof d !== "object") return false;
  if (d.type === "department") return true;
  if (d.type === "user" || d.type === "distribution_rule") return typeof d.id === "string" && d.id.trim().length > 0;
  return false;
}

/** Política da config. Ausente, "off" ou inválida = null = comportamento de sempre. */
export function readNoDestinationPolicy(
  config: Pick<V2AgentConfig, "handoff"> & { limits?: Partial<V2AgentConfig["limits"]> },
): NoDestinationPolicy | null {
  const raw = config.handoff?.noDestination;
  if (!raw) return null;
  const mode = raw.mode;
  if (mode !== "keep_ai" && mode !== "fallback_department" && mode !== "queue_with_notice") return null;
  const fallbackDestination = isValidFallbackDestination(raw.fallbackDestination) ? raw.fallbackDestination : undefined;
  // Sem alternativa válida o plano não tem como agir: fica como estava.
  if (mode === "fallback_department" && !fallbackDestination) return null;
  const cap = config.limits?.maxAiTransfers;
  return {
    mode,
    ...(fallbackDestination ? { fallbackDestination } : {}),
    notice: noDestinationNotice(raw.notice),
    requireOnline: raw.requireOnline !== false,
    maxKeeps: typeof cap === "number" && Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : DEFAULT_MAX_KEEPS,
  };
}

// ---------------------------------------------------------------------------
// Conferência do destino
// ---------------------------------------------------------------------------

export interface MemberView {
  userId: string;
  eligible: boolean;
  blockedReasons: readonly string[];
}

/** Consultas ao banco, injetáveis para teste. */
export interface ReadinessDeps {
  departmentExists(departmentId: string): Promise<boolean>;
  conversationDepartmentId(conversationId: string): Promise<string | null>;
  /** Pessoas do departamento com a elegibilidade da Distribuição. */
  departmentMembers(departmentId: string): Promise<MemberView[]>;
  userUsable(userId: string): Promise<boolean>;
  userEligible(userId: string): Promise<{ eligible: boolean; reasons: readonly string[] }>;
  /** Regra existe, está ativa? null = não existe. Devolve os usuários membros. */
  ruleMembers(ruleId: string): Promise<string[] | null>;
  agentAvailable(userId: string): Promise<boolean>;
}

const HOURS_REASONS = new Set(["OUTSIDE_WORKING_HOURS", "PRE_LUNCH", "PRE_END"]);
const PRESENCE_REASONS = new Set(["OFFLINE", "ON_PAUSE", "INACTIVE"]);

/** Por que ninguém do grupo está elegível (códigos da Distribuição → motivo do registro). */
export function blockedReason(members: readonly MemberView[]): ReadinessReason {
  if (members.length === 0) return "no_members";
  if (members.some((m) => m.eligible)) return "ready";
  const all = members.flatMap((m) => m.blockedReasons);
  if (all.length > 0 && all.every((r) => HOURS_REASONS.has(r))) return "outside_hours";
  if (all.length > 0 && all.every((r) => HOURS_REASONS.has(r) || PRESENCE_REASONS.has(r))) {
    // Mistura de fora do expediente e offline: a causa mais comum é presença.
    return all.some((r) => PRESENCE_REASONS.has(r)) ? "no_one_online" : "outside_hours";
  }
  return "no_eligible";
}

/**
 * O destino tem quem atenda agora? Só pessoas contam: destino agente de IA ou
 * automação é sempre "pronto" (esse caminho não muda). Erro = "check_failed",
 * tratado como pronto por quem chama.
 */
export async function checkDestinationReadiness(
  destination: V2Destination,
  ctx: { conversationId: string; requireOnline: boolean },
  deps: ReadinessDeps,
): Promise<ReadinessResult> {
  try {
    if (destination.type === "department") {
      const id = destination.id?.trim() || (await deps.conversationDepartmentId(ctx.conversationId)) || null;
      // Sem departamento nenhum: é a distribuição da organização inteira, como sempre.
      if (!id) return { ready: true, reason: "ready" };
      if (destination.id && !(await deps.departmentExists(id))) return { ready: false, reason: "destination_missing" };
      const members = await deps.departmentMembers(id);
      if (members.length === 0) return { ready: false, reason: "no_members" };
      if (!ctx.requireOnline) return { ready: true, reason: "ready" };
      const reason = blockedReason(members);
      return { ready: reason === "ready", reason };
    }
    if (destination.type === "user") {
      if (!destination.id || !(await deps.userUsable(destination.id))) return { ready: false, reason: "destination_missing" };
      if (!ctx.requireOnline) return { ready: true, reason: "ready" };
      const res = await deps.userEligible(destination.id);
      if (res.eligible) return { ready: true, reason: "ready" };
      const reason = blockedReason([{ userId: destination.id, eligible: false, blockedReasons: res.reasons }]);
      return { ready: false, reason };
    }
    if (destination.type === "distribution_rule") {
      if (!destination.id) return { ready: false, reason: "destination_missing" };
      const members = await deps.ruleMembers(destination.id);
      if (members === null) return { ready: false, reason: "destination_missing" };
      if (members.length === 0) return { ready: false, reason: "no_members" };
      if (!ctx.requireOnline) return { ready: true, reason: "ready" };
      for (const userId of members) {
        if (await deps.agentAvailable(userId)) return { ready: true, reason: "ready" };
      }
      return { ready: false, reason: "no_one_online" };
    }
    return { ready: true, reason: "ready" };
  } catch {
    return { ready: true, reason: "check_failed" };
  }
}

// ---------------------------------------------------------------------------
// Decisão (pura)
// ---------------------------------------------------------------------------

export type NoDestinationDecision =
  | { kind: "proceed" }
  | { kind: "keep_ai"; notice: string }
  | { kind: "redirect"; destination: V2Destination }
  | { kind: "queue_notice"; notice: string };

export interface DecideInput {
  policy: NoDestinationPolicy | null;
  readiness: ReadinessResult;
  /** Só o caminho do modelo sabe manter a IA na conversa. */
  allowKeepAi: boolean;
  /** Vezes seguidas em que a IA já manteve a conversa sem transferir. */
  keptCount: number;
  /** O aviso da fila já saiu nesta conversa. */
  noticeAlreadySent: boolean;
  /** Só quando o plano é fallback_department: o alternativo tem quem atenda? */
  fallbackReadiness?: ReadinessResult;
}

export function decideNoDestination(input: DecideInput): NoDestinationDecision {
  const { policy, readiness } = input;
  if (!policy || readiness.ready) return { kind: "proceed" };
  if (policy.mode === "keep_ai") {
    if (!input.allowKeepAi || input.keptCount >= policy.maxKeeps) return { kind: "proceed" };
    return { kind: "keep_ai", notice: policy.notice };
  }
  if (policy.mode === "fallback_department") {
    if (policy.fallbackDestination && input.fallbackReadiness?.ready) {
      return { kind: "redirect", destination: policy.fallbackDestination };
    }
    return { kind: "proceed" };
  }
  // queue_with_notice: o aviso sai uma vez por conversa.
  if (input.noticeAlreadySent) return { kind: "proceed" };
  return { kind: "queue_notice", notice: policy.notice };
}

/** Registro estruturado do turno (códigos, nunca texto de cliente). */
export interface HandoffReadinessFact {
  policy: NoDestinationPolicy["mode"];
  reason: ReadinessReason;
  outcome: NoDestinationDecision["kind"];
  destinationType: V2Destination["type"];
  fallbackReason?: ReadinessReason;
}

export function buildReadinessFact(
  policy: NoDestinationPolicy,
  destination: V2Destination,
  readiness: ReadinessResult,
  decision: NoDestinationDecision,
  fallbackReadiness?: ReadinessResult,
): HandoffReadinessFact {
  return {
    policy: policy.mode,
    reason: readiness.reason,
    outcome: decision.kind,
    destinationType: destination.type,
    ...(fallbackReadiness ? { fallbackReason: fallbackReadiness.reason } : {}),
  };
}

// ---------------------------------------------------------------------------
// Orquestração usada pelo motor
// ---------------------------------------------------------------------------

export interface ApplyInput {
  config: Pick<V2AgentConfig, "handoff"> & { limits?: Partial<V2AgentConfig["limits"]> };
  planned: V2Destination;
  conversationId: string;
  allowKeepAi: boolean;
  counters: { noDestinationKept?: number; noDestinationNoticeSent?: boolean };
}

export interface ApplyOutcome {
  decision: NoDestinationDecision;
  fact?: HandoffReadinessFact;
}

/**
 * Confere o destino planejado e decide. Sem política: devolve `proceed` sem
 * tocar no banco. Atualiza os contadores da conversa (quem chama grava).
 */
export async function applyNoDestinationPolicy(input: ApplyInput, deps: ReadinessDeps): Promise<ApplyOutcome> {
  const policy = readNoDestinationPolicy(input.config);
  if (!policy) return { decision: { kind: "proceed" } };
  const readiness = await checkDestinationReadiness(input.planned, { conversationId: input.conversationId, requireOnline: policy.requireOnline }, deps);
  let fallbackReadiness: ReadinessResult | undefined;
  if (!readiness.ready && policy.mode === "fallback_department" && policy.fallbackDestination) {
    fallbackReadiness = await checkDestinationReadiness(policy.fallbackDestination, { conversationId: input.conversationId, requireOnline: policy.requireOnline }, deps);
  }
  const decision = decideNoDestination({
    policy,
    readiness,
    allowKeepAi: input.allowKeepAi,
    keptCount: input.counters.noDestinationKept ?? 0,
    noticeAlreadySent: input.counters.noDestinationNoticeSent === true,
    fallbackReadiness,
  });
  if (decision.kind === "keep_ai") input.counters.noDestinationKept = (input.counters.noDestinationKept ?? 0) + 1;
  else input.counters.noDestinationKept = 0;
  if (decision.kind === "queue_notice") input.counters.noDestinationNoticeSent = true;
  return { decision, fact: buildReadinessFact(policy, input.planned, readiness, decision, fallbackReadiness) };
}

/**
 * Ponto de entrada do motor. Sem política: devolve `proceed` sem consultar o
 * banco nem carregar nada. Com política: confere e decide.
 */
export async function gateHandoffDestination(input: ApplyInput, organizationId: string): Promise<ApplyOutcome> {
  if (!readNoDestinationPolicy(input.config)) return { decision: { kind: "proceed" } };
  return applyNoDestinationPolicy(input, await defaultReadinessDeps(organizationId));
}

/** Consultas reais (Prisma e Distribuição). Importadas sob demanda: sem política não carrega nada. */
export async function defaultReadinessDeps(organizationId: string): Promise<ReadinessDeps> {
  const [{ prisma }, { getDistributionResponsibles }, { isAssigneeCurrentlyEligible }, { isRuleMemberAvailable }] = await Promise.all([
    import("@/lib/prisma"),
    import("@/services/distribution/responsibles"),
    import("@/services/distribution/assignee-eligibility"),
    import("./handoff"),
  ]);
  const p = prisma as any;
  return {
    departmentExists: async (id) => Boolean(await p.department.findFirst({ where: { id, organizationId }, select: { id: true } })),
    conversationDepartmentId: async (conversationId) => {
      const row = await p.conversation.findUnique({ where: { id: conversationId }, select: { departmentId: true } });
      return row?.departmentId ?? null;
    },
    departmentMembers: async (departmentId) => {
      const views = await getDistributionResponsibles({ departmentIds: [departmentId] });
      return views
        .filter((v) => v.departments.some((d) => d.id === departmentId))
        .map((v) => ({ userId: v.userId, eligible: v.eligible, blockedReasons: v.blockedReasons }));
    },
    userUsable: async (id) => Boolean(await p.user.findFirst({ where: { id, organizationId, isErased: false }, select: { id: true } })),
    userEligible: async (id) => {
      const r = await isAssigneeCurrentlyEligible(id);
      // Fora do módulo de Distribuição ou erro na consulta: não dá para julgar, vale como pronto.
      if (r.reason === "NOT_IN_DISTRIBUTION" || r.reason === "ELIGIBILITY_CHECK_FAILED") return { eligible: true, reasons: [] };
      return { eligible: r.eligible, reasons: r.blockedReasons ?? (r.reason ? [r.reason] : []) };
    },
    ruleMembers: async (ruleId) => {
      const rule = await p.distributionRule.findFirst({
        where: { id: ruleId, organizationId, isActive: true },
        select: { members: { select: { userId: true } } },
      });
      return rule ? rule.members.map((m: { userId: string }) => m.userId) : null;
    },
    agentAvailable: (userId) => isRuleMemberAvailable(userId),
  };
}
