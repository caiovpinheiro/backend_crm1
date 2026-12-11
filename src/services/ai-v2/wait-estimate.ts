/**
 * Previsão de espera na transferência (opcional, desligada por padrão).
 *
 * Ausente ou `mode: "off"` = `readWaitEstimatePolicy` devolve null e o motor
 * nem consulta o banco: tudo igual a antes. Ligada, calcula a espera pelo que
 * acontece agora (conversas à frente, atendentes disponíveis, ritmo recente) e
 * o motor troca o aviso de transferência por uma mensagem com a previsão e dois
 * botões ("aguardar" / "chamar depois"). A transferência acontece na hora.
 *
 * O cálculo é puro (`computeEstimate`); as consultas são injetáveis. Falha ao
 * consultar = sem previsão (transferência normal). Só números e códigos: nada
 * de nome, telefone ou texto de cliente na mensagem, na nota ou nos registros.
 * Nenhum domínio de cliente.
 */

import type { V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";
import { isWithinV2BusinessHours, teamReturnPhrase } from "./rules";

export const WAIT_ESTIMATE_MODES = ["off", "above_threshold", "always"] as const;
export type WaitEstimateMode = (typeof WAIT_ESTIMATE_MODES)[number];
export const WAIT_LATER_ACTIONS = ["keep_queue", "close", "callback_task"] as const;
export type WaitLaterAction = (typeof WAIT_LATER_ACTIONS)[number];
export type WaitState = "busy" | "unknown" | "closed";

export const WAIT_VARIABLES = ["minutos", "faixa", "posicao_fila", "horario_retorno"] as const;

export const DEFAULT_WAIT_BUSY_MESSAGE =
  "Nosso volume de atendimento está alto. A previsão é que você seja atendido em {faixa}. Você quer aguardar ou prefere nos chamar depois?";
export const DEFAULT_WAIT_UNKNOWN_MESSAGE =
  "Nosso volume de atendimento está alto e não conseguimos estimar o tempo de espera agora. Você quer aguardar ou prefere nos chamar depois?";
export const DEFAULT_WAIT_LABEL = "Quero aguardar";
export const DEFAULT_LATER_LABEL = "Chamar depois";
export const WAIT_CONFIRM_MESSAGE = "Combinado, você segue na fila e será atendido assim que possível.";
export const LATER_KEEP_MESSAGE = "Tudo bem. Seu lugar na fila foi mantido; quando preferir, é só nos chamar por aqui.";
export const LATER_CLOSE_MESSAGE = "Tudo bem. Quando preferir, é só nos chamar novamente.";
export const LATER_TASK_MESSAGE = "Tudo bem. Registramos o seu pedido e nossa equipe retorna assim que possível.";

export const WAIT_LABEL_MAX = 20;
export const WAIT_MESSAGE_MAX_CHARS = 600;
/** Teto da contagem de conversas à frente. */
export const WAIT_QUEUE_CAP = 500;
export const WAIT_CACHE_TTL_SEC = 45;
/** Tempo máximo para consultar; passou disso, transfere sem previsão. */
export const WAIT_QUERY_TIMEOUT_MS = 800;

/** A oferta só vale por este tempo: depois, "2" ou "Chamar depois" voltam a ser texto comum. */
export const WAIT_OFFER_TTL_MS = 12 * 60 * 60 * 1000;

export function waitOfferFresh(offer: { at: string }, now: Date = new Date()): boolean {
  const t = Date.parse(offer.at);
  return Number.isFinite(t) && now.getTime() - t < WAIT_OFFER_TTL_MS;
}

export interface WaitEstimatePolicy {
  mode: Exclude<WaitEstimateMode, "off">;
  thresholdMinutes: number;
  windowMinutes: number;
  minSamples: number;
  minutesPerService: number;
  concurrentPerAgent: number;
  minMinutes: number;
  maxMinutes: number;
  busyMessage: string;
  unknownMessage: string;
  /** Vazio = o aviso de horário de sempre. */
  closedMessage: string;
  labels: [string, string];
  laterAction: WaitLaterAction;
  laterTabulationId?: string;
}

function int(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : NaN;
  if (Number.isNaN(n) || n < min || n > max) return def;
  return n;
}

function text(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Modelo sem {faixa}/{minutos} não leva a previsão: vale o padrão. */
function usableBusy(t: string): boolean {
  return t.length > 0 && t.length <= WAIT_MESSAGE_MAX_CHARS && /\{(?:faixa|minutos)\}/.test(t);
}

function usableText(t: string): boolean {
  return t.length > 0 && t.length <= WAIT_MESSAGE_MAX_CHARS;
}

/** Política da config. Ausente, "off" ou inválida = null = comportamento de sempre. */
export function readWaitEstimatePolicy(config: Pick<V2AgentConfig, "handoff">): WaitEstimatePolicy | null {
  const raw = config.handoff?.waitEstimate;
  if (!raw) return null;
  if (raw.mode !== "above_threshold" && raw.mode !== "always") return null;
  let minMinutes = int(raw.minMinutes, 2, 1, 1440);
  let maxMinutes = int(raw.maxMinutes, 120, 1, 1440);
  if (minMinutes >= maxMinutes) {
    minMinutes = 2;
    maxMinutes = 120;
  }
  let threshold = int(raw.thresholdMinutes, 10, 1, 1440);
  if (threshold < minMinutes || threshold > maxMinutes) threshold = Math.min(Math.max(10, minMinutes), maxMinutes);
  let waitLabel = text(raw.waitLabel).slice(0, WAIT_LABEL_MAX) || DEFAULT_WAIT_LABEL;
  let laterLabel = text(raw.laterLabel).slice(0, WAIT_LABEL_MAX) || DEFAULT_LATER_LABEL;
  if (waitLabel.toLowerCase() === laterLabel.toLowerCase()) {
    waitLabel = DEFAULT_WAIT_LABEL;
    laterLabel = DEFAULT_LATER_LABEL;
  }
  const busy = text(raw.busyMessage);
  const unknown = text(raw.unknownMessage);
  const closed = text(raw.closedMessage);
  const laterAction: WaitLaterAction = raw.laterAction === "close" || raw.laterAction === "callback_task" ? raw.laterAction : "keep_queue";
  const tabulation = text(raw.laterTabulationId);
  return {
    mode: raw.mode,
    thresholdMinutes: threshold,
    windowMinutes: int(raw.windowMinutes, 60, 15, 240),
    minSamples: int(raw.minSamples, 5, 3, 50),
    minutesPerService: int(raw.minutesPerService, 10, 1, 240),
    concurrentPerAgent: int(raw.concurrentPerAgent, 1, 1, 50),
    minMinutes,
    maxMinutes,
    busyMessage: usableBusy(busy) ? busy : DEFAULT_WAIT_BUSY_MESSAGE,
    unknownMessage: usableText(unknown) ? unknown : DEFAULT_WAIT_UNKNOWN_MESSAGE,
    closedMessage: usableText(closed) ? closed : "",
    labels: [waitLabel, laterLabel],
    // Encerrar sem tabulação válida vira "manter na fila": nunca encerra às cegas.
    laterAction: laterAction === "close" && !tabulation ? "keep_queue" : laterAction,
    ...(tabulation ? { laterTabulationId: tabulation } : {}),
  };
}

// ---------------------------------------------------------------------------
// Cálculo (puro)
// ---------------------------------------------------------------------------

/** O que foi medido no banco (ou vindo do cache). */
export interface WaitFacts {
  /** Conversas à frente (com teto). */
  ahead: number;
  /** Atendentes disponíveis. */
  agents: number;
  /** Respostas humanas na janela (V). */
  samples: number;
  /** Mediana do atraso até a primeira resposta na janela (min), se houver amostra. */
  medianDelayMin: number | null;
  /** Mediana dos últimos 7 dias (min), usada na pouca amostra. */
  median7dMin: number | null;
}

export interface EstimateResult {
  state: WaitState;
  method?: "A" | "B";
  /** Posição na fila (F+1). */
  position: number;
  ahead: number;
  agents: number;
  concurrent: number;
  samples: number;
  windowMinutes: number;
  /** Previsão antes do piso/teto. */
  raw?: number;
  /** Depois do piso/teto, em minutos. */
  minutes?: number;
  /** Passou do teto: "mais de N min". */
  overMax?: boolean;
  /** Frase pronta: "cerca de 10 min", "entre 20 e 30 min", "mais de 120 min". */
  range?: string;
  origin?: "cache" | "db";
}

/** "cerca de N min" (de 5 em 5) até 10; "entre X e X+10" até 60; "entre X e X+30" acima; "mais de N min" no teto. */
export function rangeLabel(minutes: number, maxMinutes: number, overMax = false): string {
  if (overMax) return `mais de ${maxMinutes} min`;
  const m = Math.max(1, minutes);
  if (m <= 10) return `cerca de ${Math.max(5, Math.ceil(m / 5) * 5)} min`;
  if (m < 60) {
    const lower = Math.floor(m / 10) * 10;
    return `entre ${lower} e ${lower + 10} min`;
  }
  const lower = Math.floor(m / 30) * 30;
  const upper = Math.min(lower + 30, maxMinutes);
  // Sem faixa acima do teto: no limite exato vira "cerca de".
  return upper > lower ? `entre ${lower} e ${upper} min` : `cerca de ${maxMinutes} min`;
}

export function computeEstimate(
  facts: WaitFacts,
  policy: Pick<WaitEstimatePolicy, "windowMinutes" | "minSamples" | "minutesPerService" | "concurrentPerAgent" | "minMinutes" | "maxMinutes">,
  withinHours: boolean,
): EstimateResult {
  const position = Math.min(facts.ahead, WAIT_QUEUE_CAP) + 1;
  const base: EstimateResult = {
    state: "unknown",
    position,
    ahead: facts.ahead,
    agents: facts.agents,
    concurrent: policy.concurrentPerAgent,
    samples: facts.samples,
    windowMinutes: policy.windowMinutes,
  };
  if (!withinHours) return { ...base, state: "closed" };
  if (facts.agents <= 0) return base;
  let raw: number;
  let method: "A" | "B";
  if (facts.samples >= policy.minSamples) {
    // Ritmo medido: respostas por minuto na janela.
    method = "A";
    raw = position / (facts.samples / policy.windowMinutes);
  } else {
    // Pouca amostra: rodadas de atendimento × tempo típico (mediana de 7 dias, se houver, senão o fixo).
    method = "B";
    const perService = facts.median7dMin && facts.median7dMin > 0 ? facts.median7dMin : policy.minutesPerService;
    raw = Math.ceil(position / (facts.agents * policy.concurrentPerAgent)) * perService;
  }
  if (!Number.isFinite(raw) || raw < 0) return base;
  const overMax = raw > policy.maxMinutes;
  const minutes = Math.round(Math.min(Math.max(raw, policy.minMinutes), policy.maxMinutes));
  return {
    ...base,
    state: "busy",
    method,
    raw: Math.round(raw * 10) / 10,
    minutes,
    overMax,
    range: rangeLabel(minutes, policy.maxMinutes, overMax),
  };
}

// ---------------------------------------------------------------------------
// Decisão e mensagem
// ---------------------------------------------------------------------------

export type WaitOfferDecision =
  | { kind: "none"; reason: "already_offered" | "below_threshold" | "closed_default" | "unknown_threshold" }
  | { kind: "offer"; state: "busy" | "unknown"; buttons: true }
  | { kind: "closed_message" };

/**
 * Ofereço a escolha? Um aviso por conversa (`alreadyOffered`).
 *  - above_threshold: só com minutos e acima do limite (sem estimativa não incomoda).
 *  - always: com minutos ou sem (unknown); fora do horário só o modelo "fora do horário", se houver.
 */
export function decideWaitOffer(
  policy: WaitEstimatePolicy,
  result: EstimateResult,
  alreadyOffered: boolean,
): WaitOfferDecision {
  if (alreadyOffered) return { kind: "none", reason: "already_offered" };
  if (result.state === "closed") {
    return policy.mode === "always" && policy.closedMessage ? { kind: "closed_message" } : { kind: "none", reason: "closed_default" };
  }
  if (result.state === "unknown") {
    return policy.mode === "always" ? { kind: "offer", state: "unknown", buttons: true } : { kind: "none", reason: "unknown_threshold" };
  }
  if (policy.mode === "above_threshold" && (result.minutes ?? 0) <= policy.thresholdMinutes) {
    return { kind: "none", reason: "below_threshold" };
  }
  return { kind: "offer", state: "busy", buttons: true };
}

/** Troca {minutos}, {faixa}, {posicao_fila}, {horario_retorno}; variável sem valor some sem deixar buraco. */
export function renderWaitTemplate(template: string, values: Partial<Record<(typeof WAIT_VARIABLES)[number], string>>): string {
  const out = template.replace(/\{(minutos|faixa|posicao_fila|horario_retorno)\}/g, (_m, key: (typeof WAIT_VARIABLES)[number]) => values[key] ?? "");
  return out.replace(/[ \t]+([.,;:!?])/g, "$1").replace(/[ \t]{2,}/g, " ").trim();
}

export interface WaitMessage {
  text: string;
  /** Botões (nulo no modelo de fora do horário). */
  labels: [string, string] | null;
}

export function buildWaitMessage(
  policy: WaitEstimatePolicy,
  decision: Exclude<WaitOfferDecision, { kind: "none" }>,
  result: EstimateResult,
  config: Pick<V2AgentConfig, "businessHours">,
  now = new Date(),
): WaitMessage {
  const values: Partial<Record<(typeof WAIT_VARIABLES)[number], string>> = {
    posicao_fila: String(result.position),
    horario_retorno: teamReturnPhrase(config, now).when,
  };
  if (result.state === "busy") {
    values.minutos = String(result.minutes ?? "");
    values.faixa = result.range ?? "";
  }
  if (decision.kind === "closed_message") return { text: renderWaitTemplate(policy.closedMessage, values), labels: null };
  const template = decision.state === "busy" ? policy.busyMessage : policy.unknownMessage;
  return { text: renderWaitTemplate(template, values), labels: policy.labels };
}

/** Nota privada para o atendente: só números e a escolha. */
export function waitOfferNote(result: EstimateResult, choice?: "wait" | "later", lateAction?: WaitLaterAction): string {
  const parts: string[] = [];
  if (result.state === "busy") {
    parts.push(`Previsão informada: ${result.range} (${result.ahead} à frente, ${result.agents} disponíveis, ${result.samples} atendimentos na janela de ${result.windowMinutes} min).`);
  } else if (result.state === "unknown") {
    parts.push(`Previsão não estimada: ${result.ahead} à frente e nenhum atendente disponível. O cliente foi avisado sem minutos.`);
  } else {
    parts.push("Aviso de espera enviado fora do horário de atendimento.");
  }
  if (choice === "wait") parts.push("Escolha: aguardar.");
  if (choice === "later") {
    const what = lateAction === "close" ? "atendimento encerrado" : lateAction === "callback_task" ? "tarefa de retorno criada" : "segue na fila";
    parts.push(`Escolha: chamar depois (${what}).`);
  }
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------------

export interface WaitEstimateDeps {
  now(): Date;
  /** Lê os números do destino (já com cache na versão padrão). Lança em erro. */
  loadFacts(destination: V2Destination, policy: WaitEstimatePolicy, ctx: { conversationId?: string }): Promise<{ facts: WaitFacts; origin: "cache" | "db" } | null>;
}

export interface EstimateInput {
  config: V2AgentConfig;
  destination: V2Destination;
  conversationId?: string;
}

/** Previsão para o destino. null = sem previsão (destino sem cálculo ou erro: falha aberta). */
export async function estimateWait(input: EstimateInput, policy: WaitEstimatePolicy, deps: WaitEstimateDeps): Promise<EstimateResult | null> {
  const t = input.destination.type;
  if (t !== "department" && t !== "user" && t !== "distribution_rule") return null;
  try {
    const now = deps.now();
    const loaded = await deps.loadFacts(input.destination, policy, { conversationId: input.conversationId });
    if (!loaded) return null;
    const result = computeEstimate(loaded.facts, policy, isWithinV2BusinessHours(input.config, now));
    return { ...result, origin: loaded.origin };
  } catch {
    return null;
  }
}

/** Mediana (min) de uma lista de milissegundos. */
export function medianMinutes(ms: number[]): number | null {
  if (ms.length === 0) return null;
  const sorted = [...ms].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round((value / 60_000) * 10) / 10;
}

const FULL_QUEUE_REASON = "QUEUE_LIMIT_REACHED";

/** Disponível = elegível ou barrado só por fila cheia (a fila anda quando abre vaga). */
export function countAvailable(views: ReadonlyArray<{ eligible: boolean; blockedReasons: readonly string[] }>): number {
  return views.filter((v) => v.eligible || (v.blockedReasons.length > 0 && v.blockedReasons.every((r) => r === FULL_QUEUE_REASON))).length;
}

export function waitCacheKey(organizationId: string, destination: V2Destination, windowMinutes: number, departmentId?: string | null): string {
  const id = destination.type === "department" ? (destination.id?.trim() || departmentId || "conversation") : (destination.id ?? "none");
  return `ai-v2:wait-estimate:${organizationId}:${destination.type}:${id}:${windowMinutes}`;
}

/** Cache de 45 s por org+destino (a chave leva a org: dois destinos de orgs diferentes nunca se misturam). */
export async function cachedFacts(
  key: string,
  loader: () => Promise<WaitFacts>,
  wrap?: <T>(key: string, ttlSec: number, loader: () => Promise<T>) => Promise<T>,
): Promise<{ facts: WaitFacts; origin: "cache" | "db" }> {
  let loaded = false;
  const doWrap = wrap ?? (await import("@/lib/cache")).cache.wrap;
  const facts = await doWrap(key, WAIT_CACHE_TTL_SEC, async () => {
    loaded = true;
    return loader();
  });
  return { facts, origin: loaded ? "db" : "cache" };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("wait_estimate_timeout")), ms);
    p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

/** Consultas reais (Prisma e Distribuição). Importadas sob demanda: desligado não carrega nada. */
export async function defaultWaitEstimateDeps(organizationId: string, config: V2AgentConfig): Promise<WaitEstimateDeps> {
  const [{ prisma }, { defaultReadinessDeps, readRoutingScopeInput }] = await Promise.all([
    import("@/lib/prisma"),
    import("./handoff-readiness"),
  ]);
  const p = prisma as any;
  const readiness = await defaultReadinessDeps(organizationId);

  /** Conversas esperando atendimento humano, pelo filtro de cada tipo de destino. */
  async function countAhead(where: Record<string, unknown>, extraIds: string[] = []): Promise<number> {
    const rows: Array<{ id: string }> = await p.conversation.findMany({
      where: { organizationId, status: "OPEN", hasHumanReply: false, lastMessageDirection: "in", ...where },
      select: { id: true },
      take: WAIT_QUEUE_CAP,
    });
    const ids = new Set(rows.map((r) => r.id));
    for (const id of extraIds) ids.add(id);
    return Math.min(ids.size, WAIT_QUEUE_CAP);
  }

  async function pendingInDepartment(departmentId: string): Promise<string[]> {
    // Primeiro as conversas abertas do departamento, depois as pendências delas:
    // a pendência não tem relação com a conversa, e cortar a org inteira antes subconta.
    const inDept: Array<{ id: string }> = await p.conversation.findMany({
      where: { organizationId, departmentId, status: "OPEN" },
      select: { id: true },
      take: WAIT_QUEUE_CAP,
    });
    if (inDept.length === 0) return [];
    const pending: Array<{ conversationId: string | null }> = await p.distributionPending.findMany({
      where: { organizationId, status: "PENDING", conversationId: { in: inDept.map((c) => c.id) } },
      select: { conversationId: true },
      take: WAIT_QUEUE_CAP,
    });
    return pending.map((r) => r.conversationId).filter((x): x is string => !!x);
  }

  /** Respostas humanas depois de cada distribuição bem-sucedida no destino. Devolve os atrasos em ms. */
  async function replyDelays(logWhere: Record<string, unknown>, sinceMs: number, now: Date): Promise<number[]> {
    const since = new Date(now.getTime() - sinceMs);
    const logs: Array<{ conversationId: string | null; createdAt: Date }> = await p.distributionLog.findMany({
      where: { organizationId, success: true, conversationId: { not: null }, createdAt: { gte: since }, ...logWhere },
      select: { conversationId: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    if (logs.length === 0) return [];
    const convIds = [...new Set(logs.map((l) => l.conversationId as string))];
    const replies: Array<{ conversationId: string; createdAt: Date }> = await p.message.findMany({
      where: { organizationId, conversationId: { in: convIds }, direction: "out", authorType: "human", isPrivate: false, createdAt: { gte: since } },
      select: { conversationId: true, createdAt: true },
      orderBy: { createdAt: "asc" },
      take: 2000,
    });
    const byConv = new Map<string, Date[]>();
    for (const r of replies) {
      const list = byConv.get(r.conversationId) ?? [];
      list.push(r.createdAt);
      byConv.set(r.conversationId, list);
    }
    const delays: number[] = [];
    for (const log of logs) {
      const first = (byConv.get(log.conversationId as string) ?? []).find((d) => d.getTime() > log.createdAt.getTime());
      if (first) delays.push(first.getTime() - log.createdAt.getTime());
    }
    return delays;
  }

  async function members(destination: V2Destination, departmentId: string | null): Promise<{ agents: number; userIds: string[] | null }> {
    if (destination.type === "department") {
      if (!departmentId) throw new Error("destination_unresolved");
      const scope = readRoutingScopeInput(config);
      if (scope && destination.id && readiness.scopeMembers) {
        const ids = await readiness.scopeMembers(departmentId, scope);
        let n = 0;
        for (const id of ids) {
          const r = await readiness.userEligible(id);
          if (countAvailable([{ eligible: r.eligible, blockedReasons: r.reasons }]) > 0) n += 1;
        }
        return { agents: n, userIds: null };
      }
      const views = await readiness.departmentMembers(departmentId, { explicit: Boolean(destination.id?.trim()), departmentDistribution: config.handoff?.departmentDistribution });
      return { agents: countAvailable(views), userIds: null };
    }
    if (destination.type === "user") {
      if (!destination.id || !(await readiness.userUsable(destination.id))) return { agents: 0, userIds: null };
      const r = await readiness.userEligible(destination.id);
      return { agents: countAvailable([{ eligible: r.eligible, blockedReasons: r.reasons }]), userIds: null };
    }
    // distribution_rule
    const ids = destination.id ? await readiness.ruleMembers(destination.id) : null;
    // Regra inexistente ou de outra organização: sem previsão (não é "ninguém disponível").
    if (!ids) throw new Error("destination_not_in_org");
    let n = 0;
    for (const id of ids) if (await readiness.agentAvailable(id)) n += 1;
    return { agents: n, userIds: ids };
  }

  async function load(destination: V2Destination, policy: WaitEstimatePolicy, conversationId?: string): Promise<WaitFacts> {
    const now = new Date();
    let departmentId: string | null = null;
    if (destination.type === "department") {
      departmentId = destination.id?.trim() || (conversationId ? await readiness.conversationDepartmentId(conversationId) : null);
      // Departamento de outra organização (ou inexistente): sem previsão.
      if (departmentId && destination.id && !(await readiness.departmentExists(departmentId))) throw new Error("destination_not_in_org");
    } else if (destination.type === "user") {
      if (!destination.id || !(await readiness.userUsable(destination.id))) throw new Error("destination_not_in_org");
    }
    const team = await members(destination, departmentId);
    let ahead = 0;
    let logWhere: Record<string, unknown>;
    if (destination.type === "department") {
      if (!departmentId) throw new Error("destination_unresolved");
      ahead = await countAhead(
        { departmentId, OR: [{ assignedToId: null }, { assignedTo: { type: "HUMAN" } }] },
        await pendingInDepartment(departmentId),
      );
      logWhere = { departmentId };
    } else if (destination.type === "user") {
      ahead = await countAhead({ assignedToId: destination.id });
      logWhere = { selectedUserId: destination.id };
    } else {
      const ids = team.userIds ?? [];
      // Regra sem membros: não há destino para calcular.
      if (ids.length === 0) throw new Error("destination_unresolved");
      ahead = await countAhead({ assignedToId: { in: ids } });
      logWhere = { selectedUserId: { in: ids } };
    }
    const delays = await replyDelays(logWhere, policy.windowMinutes * 60_000, now);
    const median7dMin = delays.length >= policy.minSamples ? null : medianMinutes(await replyDelays(logWhere, 7 * 86_400_000, now));
    return { ahead, agents: team.agents, samples: delays.length, medianDelayMin: medianMinutes(delays), median7dMin };
  }

  return {
    now: () => new Date(),
    loadFacts: async (destination, policy, ctx) => {
      const departmentId = destination.type === "department" && !destination.id?.trim() && ctx.conversationId
        ? await readiness.conversationDepartmentId(ctx.conversationId)
        : null;
      const key = waitCacheKey(organizationId, destination, policy.windowMinutes, departmentId);
      return withTimeout(cachedFacts(key, () => load(destination, policy, ctx.conversationId)), WAIT_QUERY_TIMEOUT_MS);
    },
  };
}

/** Ponto de entrada do motor. Sem política: nada é consultado. */
export async function gateWaitEstimate(
  input: EstimateInput & { organizationId: string },
): Promise<{ policy: WaitEstimatePolicy; result: EstimateResult } | null> {
  const policy = readWaitEstimatePolicy(input.config);
  if (!policy) return null;
  const deps = await defaultWaitEstimateDeps(input.organizationId, input.config);
  const result = await estimateWait(input, policy, deps);
  return result ? { policy, result } : null;
}

/** Registro estruturado do turno: números e códigos, nunca texto de cliente. */
export function buildWaitEstimateFact(policy: WaitEstimatePolicy, result: EstimateResult, outcome: WaitOfferDecision["kind"]) {
  return {
    mode: policy.mode,
    state: result.state,
    outcome,
    ahead: result.ahead,
    agents: result.agents,
    concurrent: result.concurrent,
    samples: result.samples,
    windowMinutes: result.windowMinutes,
    ...(result.method ? { method: result.method } : {}),
    ...(result.raw !== undefined ? { raw: result.raw } : {}),
    ...(result.minutes !== undefined ? { limited: result.minutes } : {}),
    ...(result.range ? { range: result.range } : {}),
    ...(result.origin ? { origin: result.origin } : {}),
  };
}

// ---------------------------------------------------------------------------
// Resposta do cliente à oferta e efeitos
// ---------------------------------------------------------------------------

/** Qual botão (ou número, ou rótulo digitado) o cliente escolheu. */
export function waitChoiceOf(labels: readonly string[], chosenLabel: string | null): "wait" | "later" | null {
  if (!chosenLabel || labels.length !== 2) return null;
  if (chosenLabel === labels[0]) return "wait";
  if (chosenLabel === labels[1]) return "later";
  return null;
}

/** Confirmação curta ao cliente (resposta na sessão aberta, nunca proativa). */
export function waitChoiceReply(choice: "wait" | "later", action: WaitLaterAction): string {
  if (choice === "wait") return WAIT_CONFIRM_MESSAGE;
  if (action === "close") return LATER_CLOSE_MESSAGE;
  if (action === "callback_task") return LATER_TASK_MESSAGE;
  return LATER_KEEP_MESSAGE;
}

/** Nota privada para a equipe (só números e a escolha). Nunca lança. */
export async function writeWaitNote(args: { organizationId: string; conversationId: string; content: string }): Promise<void> {
  try {
    const [{ prisma }, { noteMessageRowChange }] = await Promise.all([import("@/lib/prisma"), import("@/lib/cache/message-versions")]);
    const row = await prisma.message.create({
      data: {
        organizationId: args.organizationId,
        conversationId: args.conversationId,
        content: args.content,
        direction: "out",
        messageType: "note",
        isPrivate: true,
        authorType: "bot",
        senderName: "Agente IA",
      },
    });
    void noteMessageRowChange(row, "new");
  } catch {
    // Nota é só informação: nunca derruba a transferência.
  }
}

/** "Chamar depois" que cria tarefa ou encerra: os efeitos no banco (a mensagem e o encerramento ficam com o motor). */
export async function runLaterEffects(args: {
  action: WaitLaterAction;
  organizationId: string;
  conversationId: string;
  contactId: string;
  agentUserId: string;
  destination?: V2Destination | null;
  tabulationId?: string;
}): Promise<{ taskId?: string; tabulated?: boolean; error?: string }> {
  try {
    if (args.action === "callback_task") {
      const { createAgentTask } = await import("./agent-task");
      const task = await createAgentTask({
        contactId: args.contactId,
        agentUserId: args.agentUserId,
        destination: args.destination ?? null,
        title: "Retornar o contato",
        content: "O cliente preferiu ser chamado depois, em vez de aguardar na fila. Retornar o contato.",
      });
      return { taskId: task.id };
    }
    if (args.action === "close") {
      const { prisma } = await import("@/lib/prisma");
      let tabulated = false;
      if (args.tabulationId) {
        const { applyConversationTabulation } = await import("@/services/ai/tabulation-classify");
        const res = await applyConversationTabulation({
          conversationId: args.conversationId,
          organizationId: args.organizationId,
          tabulationId: args.tabulationId,
          contactId: args.contactId,
          source: "AI_AGENT",
          closeIfOpen: false,
        });
        tabulated = res.ok;
      }
      // Cancela a espera na distribuição só se a conversa vai mesmo encerrar (tabulação aplicada);
      // senão ela segue na fila e a distribuição precisa continuar valendo.
      if (tabulated) {
        await (prisma as any).distributionPending.updateMany({
          where: { organizationId: args.organizationId, conversationId: args.conversationId, status: "PENDING" },
          data: { status: "CANCELLED" },
        });
      }
      return { tabulated };
    }
    return {};
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
