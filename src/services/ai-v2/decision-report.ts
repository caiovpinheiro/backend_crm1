/**
 * Relatório de decisões por versão (leitor da E1.4). Para um agente numa
 * janela, agrupado pela versão publicada carregada no turno (E1.1): cobertura
 * do registro, quem fixou o desfecho, desfecho escolhido, tipo de propensão,
 * descartes por motivo e camada, origem das observações, trilha e operação, e
 * o intervalo entre a decisão e a gravação.
 *
 * Lê só `facts.decision`, `facts.loadedVersion` e as contagens de tokens do
 * log de turno. Nenhum texto de mensagem.
 * Nenhum domínio de cliente.
 */

import { prismaBase } from "@/lib/prisma-base";
import { ensureV2AgentSchema } from "./ensure-schema";

export const DECISION_REPORT_LIMITS = { maxTurns: 20000, maxDays: 62 };

export type DecisionReportRow = {
  createdAt: Date | string;
  inputTokens: number | null;
  versionNumber: number | null;
  decision: unknown;
};

type Counts = Record<string, number>;

export type DecisionVersionBucket = {
  /** Número da versão publicada carregada; `null` = turno sem versão casada. */
  versionNumber: number | null;
  turns: number;
  /** Turnos anteriores ao primeiro registro de decisão na janela (antes da E1.4): não contam na cobertura. */
  legacyTurns: number;
  /** Turnos a partir do primeiro registro de decisão na janela. */
  newTurns: number;
  newTurnsWithDecision: number;
  /** Turnos novos que chamaram o modelo (tokens de entrada > 0). */
  llmTurns: number;
  llmTurnsWithDecision: number;
  nonLlmTurns: number;
  nonLlmTurnsWithDecision: number;
  /** newTurnsWithDecision / newTurns. */
  coverage: number | null;
  /** llmTurnsWithDecision / llmTurns (critério de aceite: 100%). */
  llmCoverage: number | null;
  nonLlmCoverage: number | null;
  schemaVersions: Counts;
  statuses: Counts;
  /** `trilha|base` (a base separa perfil explícito de perfil ausente). */
  tracks: Counts;
  operations: Counts;
  operationBases: Counts;
  decidedBy: Counts;
  modelInfluenced: number;
  strategies: Counts;
  chosenActions: Counts;
  failedActions: Counts;
  propensityKinds: Counts;
  /** Média da probabilidade do escolhido, quando conhecida, e as políticas que sortearam. */
  knownProbabilityMean: number | null;
  policyRefs: Counts;
  decidedAtBases: Counts;
  handoffCauses: Counts;
  rules: Counts;
  eligibleEvaluated: number;
  eligibleNotEvaluated: number;
  eligibleActions: Counts;
  eligibleStrategies: Counts;
  /** `kind|type|reason|layer` */
  discards: Counts;
  /** `key|origin|source|independente ou dependente` */
  observations: Counts;
  /** Milissegundos entre `decidedAt` e a gravação do log (só `decision_point`). */
  decisionLagMs: { p50: number | null; max: number | null };
};

export type DecisionReport = {
  agentId: string;
  from: string;
  to: string;
  truncated: boolean;
  versions: DecisionVersionBucket[];
};

const bump = (c: Counts, k: string | null | undefined, n = 1) => {
  if (!k) return;
  c[k] = (c[k] ?? 0) + n;
};
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function emptyBucket(versionNumber: number | null): DecisionVersionBucket & { _lags: number[]; _probSum: number; _probN: number } {
  return {
    versionNumber,
    turns: 0,
    legacyTurns: 0,
    newTurns: 0,
    newTurnsWithDecision: 0,
    llmTurns: 0,
    llmTurnsWithDecision: 0,
    nonLlmTurns: 0,
    nonLlmTurnsWithDecision: 0,
    coverage: null,
    llmCoverage: null,
    nonLlmCoverage: null,
    schemaVersions: {},
    statuses: {},
    tracks: {},
    operations: {},
    operationBases: {},
    decidedBy: {},
    modelInfluenced: 0,
    strategies: {},
    chosenActions: {},
    failedActions: {},
    propensityKinds: {},
    knownProbabilityMean: null,
    policyRefs: {},
    decidedAtBases: {},
    handoffCauses: {},
    rules: {},
    eligibleEvaluated: 0,
    eligibleNotEvaluated: 0,
    eligibleActions: {},
    eligibleStrategies: {},
    discards: {},
    observations: {},
    decisionLagMs: { p50: null, max: null },
    _lags: [],
    _probSum: 0,
    _probN: 0,
  };
}

/** Agregação pura (testável sem banco). */
const hasDecision = (v: unknown) => typeof asRecord(v).schemaVersion === "number";
const timeOf = (v: Date | string) => new Date(v).getTime();

export function aggregateDecisions(rows: DecisionReportRow[]): DecisionVersionBucket[] {
  const buckets = new Map<string, ReturnType<typeof emptyBucket>>();
  // Antes do primeiro registro na janela é legado (a E1.4 ainda não gravava).
  const firstDecisionAt = rows.filter((r) => hasDecision(r.decision)).reduce((min, r) => Math.min(min, timeOf(r.createdAt)), Infinity);
  for (const r of rows) {
    const vn = typeof r.versionNumber === "number" && Number.isFinite(r.versionNumber) ? r.versionNumber : null;
    const key = vn === null ? "none" : String(vn);
    const b = buckets.get(key) ?? emptyBucket(vn);
    buckets.set(key, b);
    b.turns += 1;
    const isNew = timeOf(r.createdAt) >= firstDecisionAt;
    if (!isNew) {
      b.legacyTurns += 1;
      continue;
    }
    b.newTurns += 1;
    const llm = (r.inputTokens ?? 0) > 0;
    if (llm) b.llmTurns += 1;
    else b.nonLlmTurns += 1;
    const d = asRecord(r.decision);
    if (!hasDecision(d)) continue;
    b.newTurnsWithDecision += 1;
    if (llm) b.llmTurnsWithDecision += 1;
    else b.nonLlmTurnsWithDecision += 1;
    bump(b.schemaVersions, String(d.schemaVersion));
    bump(b.statuses, str(d.status));
    bump(b.tracks, `${str(d.track) ?? "sem_trilha"}|${str(d.operationBasis) ?? "?"}`);
    bump(b.operations, str(d.operation));
    bump(b.operationBases, str(d.operationBasis));
    bump(b.decidedBy, str(d.decidedBy));
    if (d.modelInfluenced === true) b.modelInfluenced += 1;
    bump(b.handoffCauses, str(d.handoffCause));
    bump(b.rules, str(d.appliedRuleId));
    bump(b.decidedAtBases, str(d.decidedAtBasis));
    const chosen = asRecord(d.chosen);
    bump(b.strategies, str(chosen.strategy));
    for (const a of asArray(chosen.actions)) bump(b.chosenActions, str(a));
    for (const a of asArray(asRecord(d.execution).failedActions)) bump(b.failedActions, str(a));
    const p = asRecord(d.propensity);
    bump(b.propensityKinds, str(p.kind));
    if (p.kind === "known_probability" && typeof p.value === "number") {
      b._probSum += p.value;
      b._probN += 1;
      bump(b.policyRefs, str(p.policyRef));
    }
    if (d.eligible && typeof d.eligible === "object") {
      b.eligibleEvaluated += 1;
      const el = asRecord(d.eligible);
      for (const a of asArray(el.actions)) bump(b.eligibleActions, str(a));
      for (const s of asArray(el.strategies)) bump(b.eligibleStrategies, str(s));
    } else {
      b.eligibleNotEvaluated += 1;
    }
    for (const x of asArray(d.discarded)) {
      const o = asRecord(x);
      bump(b.discards, [o.kind, o.type, o.reason, o.layer].map((v) => str(v) ?? "?").join("|"));
    }
    for (const x of asArray(d.observations)) {
      const o = asRecord(x);
      bump(b.observations, [str(o.key) ?? "?", str(o.origin) ?? "?", str(o.source) ?? "?", o.independentOfReply === true ? "independente" : "dependente"].join("|"));
    }
    const decided = typeof d.decidedAt === "string" ? Date.parse(d.decidedAt) : NaN;
    const recorded = timeOf(r.createdAt);
    if (d.decidedAtBasis === "decision_point" && Number.isFinite(decided) && Number.isFinite(recorded)) b._lags.push(Math.max(0, recorded - decided));
  }
  return [...buckets.values()]
    .map(({ _lags, _probSum, _probN, ...b }) => {
      const lags = _lags.sort((x, y) => x - y);
      return {
        ...b,
        coverage: b.newTurns > 0 ? b.newTurnsWithDecision / b.newTurns : null,
        llmCoverage: b.llmTurns > 0 ? b.llmTurnsWithDecision / b.llmTurns : null,
        nonLlmCoverage: b.nonLlmTurns > 0 ? b.nonLlmTurnsWithDecision / b.nonLlmTurns : null,
        knownProbabilityMean: _probN > 0 ? _probSum / _probN : null,
        decisionLagMs: { p50: lags.length ? lags[Math.floor((lags.length - 1) / 2)] : null, max: lags.length ? lags[lags.length - 1] : null },
      };
    })
    .sort((a, b) => (b.versionNumber ?? -1) - (a.versionNumber ?? -1));
}

const db = prismaBase as unknown as {
  $queryRawUnsafe: <T = unknown>(q: string, ...v: unknown[]) => Promise<T>;
};

/**
 * `null` quando o agente não é da organização da sessão: a organização vem
 * sempre da sessão (nunca de parâmetro) e o agente precisa pertencer a ela.
 */
export async function getDecisionReport(args: { organizationId: string; agentId: string; from: Date; to: Date }): Promise<DecisionReport | null> {
  if (!args.organizationId) throw new Error("organizationId obrigatório");
  const owned = await (prismaBase as unknown as {
    aIAgentConfig: { findFirst: (a: { where: { id: string; organizationId: string }; select: { id: true } }) => Promise<{ id: string } | null> };
  }).aIAgentConfig.findFirst({ where: { id: args.agentId, organizationId: args.organizationId }, select: { id: true } });
  if (!owned) return null;
  await ensureV2AgentSchema().catch(() => undefined);
  const to = Number.isFinite(args.to.getTime()) ? args.to : new Date();
  const minFrom = new Date(to.getTime() - DECISION_REPORT_LIMITS.maxDays * 86_400_000);
  let from = Number.isFinite(args.from.getTime()) ? args.from : new Date(to.getTime() - 7 * 86_400_000);
  if (from < minFrom) from = minFrom;
  // raw-sql-revisado: chaves de decisão e de versão do log de turno de um agente, organização como parâmetro ligado ($1), sem texto
  const rows = await db.$queryRawUnsafe<DecisionReportRow[]>(
    `SELECT l."createdAt", l."inputTokens",
            NULLIF(l."contextSnapshot"->'facts'->'loadedVersion'->>'versionNumber', '')::int AS "versionNumber",
            l."contextSnapshot"->'facts'->'decision' AS "decision"
       FROM "ai_simple_turn_logs" l
      WHERE l."organizationId" = $1 AND l."agentId" = $2 AND l."createdAt" >= $3 AND l."createdAt" < $4
      ORDER BY l."createdAt" DESC
      LIMIT $5`,
    args.organizationId,
    args.agentId,
    from,
    to,
    DECISION_REPORT_LIMITS.maxTurns + 1,
  );
  const truncated = rows.length > DECISION_REPORT_LIMITS.maxTurns;
  return {
    agentId: args.agentId,
    from: from.toISOString(),
    to: to.toISOString(),
    truncated,
    versions: aggregateDecisions(truncated ? rows.slice(0, DECISION_REPORT_LIMITS.maxTurns) : rows),
  };
}
