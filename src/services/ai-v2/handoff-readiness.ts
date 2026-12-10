/**
 * Transferência sem destino: confere, no momento da transferência, se o
 * destino tem quem atenda e, se não tiver, aplica o plano configurado.
 *
 * Padrão = sem configuração = nada muda (`readNoDestinationPolicy` devolve
 * null e o motor nem consulta o banco). A conferência falha "aberta": erro
 * ao consultar nunca impede a transferência (vale o comportamento de sempre).
 *
 * Planos (`handoff.noDestination.mode`):
 *  - keep_ai: a IA segue com a conversa e avisa, em texto neutro e sem
 *    promessa, que entendeu o pedido. Só vale para a transferência decidida
 *    pelo modelo, e o aviso sai uma vez por conversa; na vez seguinte (ou se o
 *    aviso não sair) transfere do jeito de sempre (sem laço). A conversa
 *    continua com a IA, fora da fila: nada é registrado para a equipe.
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
  "Entendi o seu pedido. Se quiser, pode me contar mais detalhes por aqui.";

/** Mesmo teto do aviso de cobertura. */
export const NO_DESTINATION_NOTICE_MAX_CHARS = 300;

/** Vezes seguidas em que a IA pode manter a conversa em vez de transferir. */
const MAX_KEEPS = 1;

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
  /** false (padrão): fila cheia não conta como "sem quem atenda" (a fila do departamento esvazia quando abre vaga). */
  treatFullQueueAsUnavailable: boolean;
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
  config: Pick<V2AgentConfig, "handoff">,
): NoDestinationPolicy | null {
  const raw = config.handoff?.noDestination;
  if (!raw) return null;
  const mode = raw.mode;
  if (mode !== "keep_ai" && mode !== "fallback_department" && mode !== "queue_with_notice") return null;
  const fallbackDestination = isValidFallbackDestination(raw.fallbackDestination) ? raw.fallbackDestination : undefined;
  // Sem alternativa válida o plano não tem como agir: fica como estava.
  if (mode === "fallback_department" && !fallbackDestination) return null;
  return {
    mode,
    ...(fallbackDestination ? { fallbackDestination } : {}),
    notice: noDestinationNotice(raw.notice),
    requireOnline: raw.requireOnline !== false,
    treatFullQueueAsUnavailable: raw.treatFullQueueAsUnavailable === true,
    maxKeeps: MAX_KEEPS,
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
  /**
   * Pessoas do departamento com a elegibilidade da Distribuição. `route` diz como a
   * transferência de fato roteia (id explícito, modo de distribuição do destino).
   */
  departmentMembers(departmentId: string, route?: DepartmentRoute): Promise<MemberView[]>;
  /**
   * Modo por leads: quem entra no sorteio do recorte (papéis e lista) do departamento,
   * com peso e ativo. É o mesmo recorte que o repasse usa.
   */
  scopeMembers?(departmentId: string, scope: { roleIds: string[]; userIds: string[] }): Promise<string[]>;
  userUsable(userId: string): Promise<boolean>;
  userEligible(userId: string): Promise<{ eligible: boolean; reasons: readonly string[] }>;
  /** Regra existe? (o roteamento real não olha isActive) null = não existe. Devolve os usuários membros. */
  ruleMembers(ruleId: string): Promise<string[] | null>;
  agentAvailable(userId: string): Promise<boolean>;
}

/** Como a transferência para um departamento é roteada de verdade. */
export interface DepartmentRoute {
  /** O destino traz o id do departamento (a distribuição ignora o opt-out `distributionEnabled`). */
  explicit: boolean;
  departmentDistribution?: string;
}

/** Recorte do modo por leads deste agente (handoff.leads ligado). */
export interface RoutingScopeInput {
  roleIds: string[];
  userIds: string[];
}

/** Modo por leads ligado na config do agente: o recorte, ou undefined. */
export function readRoutingScopeInput(config: Pick<V2AgentConfig, "handoff">): RoutingScopeInput | undefined {
  const raw = config.handoff?.leads;
  if (!raw?.enabled) return undefined;
  const ids = (list: string[] | undefined) => (list ?? []).map((id) => id.trim()).filter(Boolean);
  return { roleIds: ids(raw.roleIds), userIds: ids(raw.userIds) };
}

const HOURS_REASONS = new Set(["OUTSIDE_WORKING_HOURS", "PRE_LUNCH", "PRE_END"]);
const PRESENCE_REASONS = new Set(["OFFLINE", "ON_PAUSE", "INACTIVE"]);

const FULL_QUEUE_REASON = "QUEUE_LIMIT_REACHED";

/**
 * Fila cheia sozinha não tira a pessoa do jogo (padrão): ela segue responsável e a
 * fila esvazia quando abre vaga. Fila cheia junto com offline/fora do expediente continua bloqueando.
 */
export function applyFullQueuePolicy(view: MemberView, treatFullQueueAsUnavailable: boolean): MemberView {
  if (treatFullQueueAsUnavailable || view.eligible) return view;
  if (view.blockedReasons.length > 0 && view.blockedReasons.every((r) => r === FULL_QUEUE_REASON)) {
    return { ...view, eligible: true, blockedReasons: [] };
  }
  return view;
}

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
  ctx: { conversationId: string; requireOnline: boolean; treatFullQueueAsUnavailable?: boolean; departmentDistribution?: string; scope?: RoutingScopeInput },
  deps: ReadinessDeps,
): Promise<ReadinessResult> {
  try {
    const treatFull = ctx.treatFullQueueAsUnavailable === true;
    if (destination.type === "department") {
      const id = destination.id?.trim() || (await deps.conversationDepartmentId(ctx.conversationId)) || null;
      // Sem departamento nenhum: é a distribuição da organização inteira, como sempre.
      if (!id) return { ready: true, reason: "ready" };
      if (destination.id && !(await deps.departmentExists(id))) return { ready: false, reason: "destination_missing" };
      // Modo por leads: o repasse sorteia pelo peso dentro do recorte (papéis e lista),
      // sem olhar presença. Confere o mesmo recorte. Sem id no destino o repasse não
      // distribui: não há o que julgar.
      if (ctx.scope && destination.id && deps.scopeMembers) {
        const inScope = await deps.scopeMembers(id, ctx.scope);
        if (inScope.length === 0) return { ready: false, reason: "no_members" };
        if (!ctx.requireOnline) return { ready: true, reason: "ready" };
        const views: MemberView[] = [];
        for (const userId of inScope) {
          const res = await deps.userEligible(userId);
          const view = applyFullQueuePolicy({ userId, eligible: res.eligible, blockedReasons: res.reasons }, treatFull);
          if (view.eligible) return { ready: true, reason: "ready" };
          views.push(view);
        }
        const scopeReason = blockedReason(views);
        return { ready: scopeReason === "ready", reason: scopeReason };
      }
      const members = await deps.departmentMembers(id, { explicit: Boolean(destination.id?.trim()), departmentDistribution: ctx.departmentDistribution });
      if (members.length === 0) return { ready: false, reason: "no_members" };
      if (!ctx.requireOnline) return { ready: true, reason: "ready" };
      const reason = blockedReason(members.map((m) => applyFullQueuePolicy(m, treatFull)));
      return { ready: reason === "ready", reason };
    }
    if (destination.type === "user") {
      if (!destination.id || !(await deps.userUsable(destination.id))) return { ready: false, reason: "destination_missing" };
      if (!ctx.requireOnline) return { ready: true, reason: "ready" };
      const res = await deps.userEligible(destination.id);
      const view = applyFullQueuePolicy({ userId: destination.id, eligible: res.eligible, blockedReasons: res.reasons }, treatFull);
      if (view.eligible) return { ready: true, reason: "ready" };
      return { ready: false, reason: blockedReason([view]) };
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
  /** O aviso (da fila ou de "a IA segue") já saiu nesta conversa. */
  noticeAlreadySent: boolean;
  /** Só quando o plano é fallback_department: o alternativo tem quem atenda? */
  fallbackReadiness?: ReadinessResult;
}

export function decideNoDestination(input: DecideInput): NoDestinationDecision {
  const { policy, readiness } = input;
  if (!policy || readiness.ready) return { kind: "proceed" };
  if (policy.mode === "keep_ai") {
    if (!input.allowKeepAi || input.noticeAlreadySent || input.keptCount >= policy.maxKeeps) return { kind: "proceed" };
    return { kind: "keep_ai", notice: policy.notice };
  }
  if (policy.mode === "fallback_department") {
    if (policy.fallbackDestination && input.fallbackReadiness?.ready) {
      return { kind: "redirect", destination: policy.fallbackDestination };
    }
    return { kind: "proceed" };
  }
  // queue_with_notice: o aviso sai uma vez por conversa (quem envia marca `noDestinationNoticeSent`).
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
  config: Pick<V2AgentConfig, "handoff">;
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
 * tocar no banco. Atualiza o contador de manutenções (quem chama grava e marca
 * `noDestinationNoticeSent` só quando o aviso de fato saiu).
 */
export async function applyNoDestinationPolicy(input: ApplyInput, deps: ReadinessDeps): Promise<ApplyOutcome> {
  const policy = readNoDestinationPolicy(input.config);
  if (!policy) return { decision: { kind: "proceed" } };
  const ctx = {
    conversationId: input.conversationId,
    requireOnline: policy.requireOnline,
    treatFullQueueAsUnavailable: policy.treatFullQueueAsUnavailable,
    departmentDistribution: input.config.handoff?.departmentDistribution,
    scope: readRoutingScopeInput(input.config),
  };
  const readiness = await checkDestinationReadiness(input.planned, ctx, deps);
  let fallbackReadiness: ReadinessResult | undefined;
  if (!readiness.ready && policy.mode === "fallback_department" && policy.fallbackDestination) {
    fallbackReadiness = await checkDestinationReadiness(policy.fallbackDestination, ctx, deps);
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
  const [{ prisma }, { getDistributionResponsibles }, { isAssigneeCurrentlyEligible }, { isRuleMemberAvailable }, { isDistributionEnabled }] = await Promise.all([
    import("@/lib/prisma"),
    import("@/services/distribution/responsibles"),
    import("@/services/distribution/assignee-eligibility"),
    import("./handoff"),
    import("@/services/distribution/enabled"),
  ]);
  const p = prisma as any;
  return {
    departmentExists: async (id) => Boolean(await p.department.findFirst({ where: { id, organizationId }, select: { id: true } })),
    conversationDepartmentId: async (conversationId) => {
      const row = await p.conversation.findUnique({ where: { id: conversationId }, select: { departmentId: true } });
      return row?.departmentId ?? null;
    },
    departmentMembers: async (departmentId, route) => {
      const dept = await p.department.findFirst({ where: { id: departmentId, organizationId }, select: { distributionEnabled: true, distributionMode: true } });
      const views = await getDistributionResponsibles({ departmentIds: [departmentId] });
      const inDept = views.filter((v) => v.departments.some((d) => d.id === departmentId));
      const explicit = route?.explicit === true;
      const viaDepartment = route?.departmentDistribution === "department";
      // Segue o roteamento real. Com id explícito a Distribuição escolhe entre os membros pela
      // elegibilidade e ignora o opt-out `distributionEnabled` (só o modo leads do departamento
      // a faz se abster). Sem id (departamento da conversa) o opt-out vale. Só marcar o
      // departamento, modo leads, fila manual ou Distribuição da org desligada (fora do passo
      // "department"): ninguém é escolhido pela elegibilidade, então não dá para julgar = pronto.
      const cannotJudge =
        !dept ||
        route?.departmentDistribution === "tag_only" ||
        (explicit ? dept.distributionMode === "leads" && !viaDepartment : dept.distributionEnabled !== true || dept.distributionMode !== "smart") ||
        (!viaDepartment && !(await isDistributionEnabled()));
      // Pessoa sem cadastro na Distribuição: o padrão dela (fila 0) a marcaria como cheia/offline à toa.
      const registered = cannotJudge || inDept.length === 0
        ? new Set<string>()
        : new Set<string>((await p.distributionResponsible.findMany({ where: { userId: { in: inDept.map((v) => v.userId) } }, select: { userId: true } })).map((r: { userId: string }) => r.userId));
      return inDept.map((v) =>
        cannotJudge || !registered.has(v.userId)
          ? { userId: v.userId, eligible: true, blockedReasons: [] }
          : { userId: v.userId, eligible: v.eligible, blockedReasons: v.blockedReasons });
    },
    scopeMembers: async (departmentId, scope) => {
      const { eligibleUserIdsForScope } = await import("./leads-handoff");
      const ids = await eligibleUserIdsForScope({ departmentId, roleIds: scope.roleIds, userIds: scope.userIds });
      if (ids.length === 0) return [];
      const weighted = await p.distributionLeadsParticipant.findMany({
        where: { organizationId, userId: { in: ids }, status: "ACTIVE", weight: { gt: 0 } },
        select: { userId: true },
      });
      const humans = await p.user.findMany({
        where: { organizationId, id: { in: weighted.map((w: { userId: string }) => w.userId) }, type: "HUMAN", isErased: false },
        select: { id: true },
      });
      return humans.map((u: { id: string }) => u.id);
    },
    userUsable: async (id) => Boolean(await p.user.findFirst({ where: { id, organizationId, isErased: false }, select: { id: true } })),
    userEligible: async (id) => {
      const r = await isAssigneeCurrentlyEligible(id);
      // Fora do módulo de Distribuição ou erro na consulta: não dá para julgar, vale como pronto.
      if (r.reason === "NOT_IN_DISTRIBUTION" || r.reason === "ELIGIBILITY_CHECK_FAILED") return { eligible: true, reasons: [] };
      let reasons = r.blockedReasons ?? (r.reason ? [r.reason] : []);
      if (!r.eligible && (reasons.includes("QUEUE_LIMIT_REACHED") || reasons.includes("OFFLINE") || reasons.includes("PRE_LUNCH") || reasons.includes("PRE_END"))) {
        // Sem cadastro na Distribuição os padrões (fila 0, sem presença = OFFLINE) marcariam a pessoa à toa.
        // Fila não vale; presença só bloqueia com registro explícito (como isAgentAvailable). Expediente continua valendo.
        const registered = await p.distributionResponsible.findFirst({ where: { userId: id }, select: { userId: true } });
        if (!registered) {
          // PRE_LUNCH/PRE_END vêm de preLunchStopMinutes, padrão do cadastro da Distribuição: só existem lá.
          reasons = reasons.filter((x) => x !== "QUEUE_LIMIT_REACHED" && x !== "PRE_LUNCH" && x !== "PRE_END");
          if (reasons.includes("OFFLINE")) {
            const presence = await p.agentStatus.findFirst({ where: { userId: id }, select: { status: true } });
            if (!presence) reasons = reasons.filter((x) => x !== "OFFLINE");
          }
          return { eligible: reasons.length === 0, reasons };
        }
      }
      return { eligible: r.eligible, reasons };
    },
    ruleMembers: async (ruleId) => {
      const rule = await p.distributionRule.findFirst({
        where: { id: ruleId, organizationId },
        select: { members: { select: { userId: true } } },
      });
      return rule ? rule.members.map((m: { userId: string }) => m.userId) : null;
    },
    agentAvailable: (userId) => isRuleMemberAvailable(userId),
  };
}
