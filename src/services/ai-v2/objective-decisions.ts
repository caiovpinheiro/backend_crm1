/**
 * Registro `objective_followup_decision` (e `completion_observed`).
 *
 * Tabela só de acréscimo (`ai_v2_objective_decisions`), SEM conteúdo: só ids,
 * códigos de catálogo e números. Nada de texto de cliente, de resposta, nome,
 * telefone, e-mail nem valor de campo. Seguro para o papel de leitura.
 *
 * Idempotente: `idempotencyKey` único por organização, `ON CONFLICT DO
 * NOTHING`. O código confere a existência da tabela (`to_regclass`): sem a
 * migration, o registro é pulado e o envio segue a regra (nunca derruba o
 * worker).
 */

import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import type { V2Objective } from "@/lib/ai-v2/types";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import type { FactState } from "./objective";

const log = getLogger("ai-v2.objective-decisions");

const db = prismaBase as unknown as {
  $queryRawUnsafe: <T = unknown>(q: string, ...v: unknown[]) => Promise<T>;
  $executeRawUnsafe: (q: string, ...v: unknown[]) => Promise<number>;
};

export const OBJECTIVE_DECISION_SCHEMA_VERSION = 1;

export const OBJECTIVE_ENTRY_POINTS = [
  "agenda_plan", "agenda_gate", "agenda_presend", "inactivity", "voice_presend", "voice_job", "voice_reconcile",
] as const;
export type ObjectiveEntryPoint = (typeof OBJECTIVE_ENTRY_POINTS)[number];

/** Catálogo fechado: fora dele vira "other". */
export const OBJECTIVE_REASONS = [
  "objective_pending", "objective_met", "objective_unknown", "objective_unknown_expired", "conflict",
  "window_closed", "cap_reached", "send_disabled", "presend_changed",
  "superseded_by_inbound", "delivery_uncertain", "delivered_late", "fallback_sent", "uncertain_final",
  // Travas que cortam antes da porta (só para linha com objetivo, para fechar o funil).
  "opt_out", "client_replied", "human", "other_agent", "stage_changed", "deal_closed", "conversation_closed",
  "conversation_missing", "daily_cap", "agent_off", "channel", "not_allowed", "automation_recent", "sent",
  "send_failed", "other",
] as const;
export type ObjectiveReason = (typeof OBJECTIVE_REASONS)[number];

export const OBJECTIVE_CHANNELS = ["text", "template", "voice", "none"] as const;
export type ObjectiveChannel = (typeof OBJECTIVE_CHANNELS)[number];

const FACT_SOURCE_CODES = ["deal_field", "contact_field", "contact_tag", "deal_tag", "deal_stage", "deal_event", "collected_variable"] as const;
const VERSION_MATCHES = ["exact", "mismatch", "no_published_version", "lookup_failed"] as const;

/** Formato de id aceito no registro (mesmo critério de `decision-record.configId`, mais ids de banco). */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const PHONE_LIKE_RE = /^\+?\d{8,}$/;

export function safeRecordId(v: unknown): string | null {
  return typeof v === "string" && ID_RE.test(v) && !PHONE_LIKE_RE.test(v) ? v : null;
}

export type ObjectiveDecisionInput = {
  kind?: "objective_followup_decision" | "completion_observed";
  decision: "send" | "cancel" | "hold" | null;
  reason: string;
  objective: Pick<V2Objective, "id" | "sendEnabled"> & Partial<V2Objective>;
  entryPoint: ObjectiveEntryPoint;
  channel: ObjectiveChannel;
  factState: FactState | "not_evaluated";
  factSources: string[];
  shadowDecision?: "send" | null;
  costTokens?: { input: number; output: number } | null;
  costTts?: { chars: number } | null;
  completionEventId?: string | null;
  organizationId: string;
  conversationId: string;
  agentId: string;
  scheduledSendId?: string | null;
  messageId?: string | null;
  /** Distingue tentativas (ex.: o passo da régua). */
  attempt?: string | number;
  /** JSON cru da configuração do agente (para achar a versão publicada). */
  rawConfig?: unknown;
};

export type ObjectiveDecisionRecord = {
  kind: "objective_followup_decision" | "completion_observed";
  schemaVersion: number;
  decision: "send" | "cancel" | "hold" | null;
  reason: ObjectiveReason;
  objectiveId: string;
  configVersionId: string | null;
  configVersionNumber: number | null;
  configVersionMatch: (typeof VERSION_MATCHES)[number];
  objectiveHash: string;
  entryPoint: ObjectiveEntryPoint;
  channel: ObjectiveChannel;
  factState: FactState | "not_evaluated";
  factSources: string[];
  shadow: boolean;
  shadowDecision: "send" | null;
  costTokens: { input: number; output: number } | null;
  costTts: { chars: number } | null;
  completionEventId: string | null;
  organizationId: string;
  conversationId: string;
  agentId: string;
  scheduledSendId: string | null;
  messageId: string | null;
  idempotencyKey: string;
};

/** Hash curto do objetivo normalizado: mostra que a definição mudou sem guardar a definição. */
export function objectiveHash(o: Partial<V2Objective> & { id: string }): string {
  return createHash("sha256").update(JSON.stringify(o)).digest("hex").slice(0, 12);
}

const nonNegInt = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);

/** Monta o registro só com o que é permitido; o que não casa vira nulo ou "other". */
export function buildObjectiveDecisionRecord(
  i: ObjectiveDecisionInput,
  version: { id: string | null; number: number | null; match: (typeof VERSION_MATCHES)[number] } = { id: null, number: null, match: "lookup_failed" },
): ObjectiveDecisionRecord | null {
  const objectiveId = safeRecordId(i.objective.id);
  const organizationId = safeRecordId(i.organizationId);
  const conversationId = safeRecordId(i.conversationId);
  const agentId = safeRecordId(i.agentId);
  if (!objectiveId || !organizationId || !conversationId || !agentId) return null;
  const kind = i.kind ?? "objective_followup_decision";
  const scheduledSendId = safeRecordId(i.scheduledSendId);
  const reason = (OBJECTIVE_REASONS as readonly string[]).includes(i.reason) ? (i.reason as ObjectiveReason) : "other";
  const idempotencyKey = kind === "completion_observed"
    ? `completion:${conversationId}:${objectiveId}`
    : `${i.entryPoint}:${scheduledSendId ?? conversationId}:${objectiveId}:${String(i.attempt ?? "0").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 32) || "0"}:${i.decision ?? "none"}`;
  const tokens = i.costTokens ? { input: nonNegInt(i.costTokens.input), output: nonNegInt(i.costTokens.output) } : null;
  return {
    kind,
    schemaVersion: OBJECTIVE_DECISION_SCHEMA_VERSION,
    decision: kind === "completion_observed" ? null : i.decision,
    reason,
    objectiveId,
    configVersionId: safeRecordId(version.id),
    configVersionNumber: version.number !== null && Number.isInteger(version.number) ? version.number : null,
    configVersionMatch: (VERSION_MATCHES as readonly string[]).includes(version.match) ? version.match : "lookup_failed",
    objectiveHash: objectiveHash({ ...(i.objective as V2Objective), id: objectiveId }),
    entryPoint: (OBJECTIVE_ENTRY_POINTS as readonly string[]).includes(i.entryPoint) ? i.entryPoint : "agenda_gate",
    channel: (OBJECTIVE_CHANNELS as readonly string[]).includes(i.channel) ? i.channel : "none",
    factState: i.factState,
    factSources: i.factSources.filter((s) => (FACT_SOURCE_CODES as readonly string[]).includes(s)),
    shadow: i.objective.sendEnabled !== true,
    shadowDecision: i.shadowDecision === "send" ? "send" : null,
    costTokens: tokens,
    costTts: i.costTts ? { chars: nonNegInt(i.costTts.chars) } : null,
    completionEventId: safeRecordId(i.completionEventId),
    organizationId,
    conversationId,
    agentId,
    scheduledSendId,
    messageId: safeRecordId(i.messageId),
    idempotencyKey: idempotencyKey.slice(0, 250),
  };
}

let tableCheck: { at: number; ok: boolean } | null = null;

export async function objectiveDecisionsTableReady(now = Date.now()): Promise<boolean> {
  if (tableCheck && now - tableCheck.at < 5 * 60_000) return tableCheck.ok;
  try {
    // raw-sql-revisado: confere só a existência da tabela (catálogo), sem dado de negócio.
    const [r] = await db.$queryRawUnsafe<Array<{ ok: boolean }>>(`SELECT to_regclass('public.ai_v2_objective_decisions') IS NOT NULL AS ok`);
    tableCheck = { at: now, ok: r?.ok === true };
  } catch {
    tableCheck = { at: now, ok: false };
  }
  return tableCheck.ok;
}

export function resetObjectiveDecisionsTableCheckForTest(): void {
  tableCheck = null;
}

async function loadVersion(i: ObjectiveDecisionInput) {
  if (i.rawConfig === undefined) return undefined;
  try {
    const { resolveLoadedVersion } = await import("./version-lineage");
    const v = await resolveLoadedVersion({ agentId: i.agentId, organizationId: i.organizationId, rawConfig: i.rawConfig, basis: "loaded_in_turn" });
    return { id: v.versionId, number: v.versionNumber, match: v.match };
  } catch {
    return undefined;
  }
}

/**
 * Grava o registro. Nunca lança e nunca decide nada: falha de registro não
 * muda o envio nem o cancelamento. Devolve o id do registro (ou null).
 */
export async function recordObjectiveDecision(i: ObjectiveDecisionInput): Promise<string | null> {
  try {
    if (!(await objectiveDecisionsTableReady())) return null;
    const rec = buildObjectiveDecisionRecord(i, await loadVersion(i));
    if (!rec) return null;
    const id = randomUUID();
    // raw-sql-revisado: INSERT só de ids, códigos de catálogo e números (sem conteúdo nem dado pessoal), idempotente por (organizationId, idempotencyKey).
    const n = await db.$executeRawUnsafe(
      `INSERT INTO "ai_v2_objective_decisions"
         ("id","organizationId","conversationId","agentId","scheduledSendId","messageId","kind","schemaVersion","decision","reason",
          "objectiveId","configVersionId","configVersionNumber","configVersionMatch","objectiveHash","entryPoint","channel",
          "factState","factSources","shadow","shadowDecision","costInputTokens","costOutputTokens","costTtsChars",
          "completionEventId","idempotencyKey","createdAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::text[],$20,$21,$22,$23,$24,$25,$26,now())
       ON CONFLICT ("organizationId","idempotencyKey") DO NOTHING`,
      id, rec.organizationId, rec.conversationId, rec.agentId, rec.scheduledSendId, rec.messageId, rec.kind, rec.schemaVersion,
      rec.decision, rec.reason, rec.objectiveId, rec.configVersionId, rec.configVersionNumber, rec.configVersionMatch,
      rec.objectiveHash, rec.entryPoint, rec.channel, rec.factState, rec.factSources, rec.shadow, rec.shadowDecision,
      rec.costTokens?.input ?? null, rec.costTokens?.output ?? null, rec.costTts?.chars ?? null,
      rec.completionEventId, rec.idempotencyKey,
    );
    return n === 1 ? id : null;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "[ai-v2 objetivo] registro da decisão falhou");
    return null;
  }
}

/** Primeira vez que o objetivo é visto concluído nesta conversa (base do custo por conclusão). */
export async function recordCompletionObserved(i: Omit<ObjectiveDecisionInput, "kind" | "decision" | "reason" | "channel" | "factState">): Promise<void> {
  await recordObjectiveDecision({ ...i, kind: "completion_observed", decision: null, reason: "objective_met", channel: "none", factState: "concluded" });
}
