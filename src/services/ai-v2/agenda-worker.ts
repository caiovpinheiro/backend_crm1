/**
 * Worker da agenda do agente v2 (retomada agendada e follow-up por etapa).
 * Roda no mesmo tick da inatividade (`ai-agent-inactivity-worker.ts`):
 *
 * 1. SENDING parado além do lease → FAILED ("interrupted"). Nunca volta a
 *    PENDING: antes perder um envio do que mandar duas vezes.
 * 2. Planeja o próximo passo das réguas (uma linha por passo, chave única).
 * 3. Envia o que venceu: trava PENDING→SENDING, confere tudo de novo
 *    (`decideAgendaSend`) e manda texto (24 h / Baileys) ou modelo da Meta.
 *
 * Cross-tenant: as consultas usam `prismaBase` com `organizationId`
 * explícito, como o worker de inatividade; o envio roda dentro do contexto
 * da org (`withSystemContext`). Nenhum domínio de cliente.
 */

import { firstNameOf, greetingFirstNameOnly, isPlaceholderContactName } from "@/lib/ai-v2/contact-privacy";
import { randomUUID } from "node:crypto";
import { normalizeV2Config } from "@/lib/ai-v2/config";
import { buildVariableMap, defaultFormatter, renderMessage } from "@/lib/ai-v2/message-render";
import type { V2AgentConfig, V2FollowUpSequence, V2Objective } from "@/lib/ai-v2/types";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import {
  AGENDA_SENDING_LEASE_MS,
  AGENT_CLOSE_REASONS,
  AUTOMATION_DEFER_MAX_DAYS,
  FOLLOWUP_STEP_FALLBACK_MESSAGE,
  SCHEDULE_FALLBACK_MESSAGE,
  agendaTimezone,
  decideAgendaSend,
  followUpKey,
  isOptOut,
  matchSequence,
  planFollowUp,
  rankTemplates,
  sortedSteps,
  templateCandidates,
  type AgendaOutcome,
  type AgendaRowLite,
  type AgentTemplateRow,
  type TemplateCandidate,
} from "./agenda";
import { PROACTIVE_SENDS_STOPPED_CODE, ProactiveSendHeldError } from "@/lib/proactive-send-guard";
import { evaluateObjective, gateReason } from "./objective-gate";
import { findObjective, objectiveSendWindow, resolveObjectiveFact } from "./objective-facts";
import { recordCompletionObserved, recordObjectiveDecision, type ObjectiveChannel, type ObjectiveEntryPoint, type ObjectiveReason } from "./objective-decisions";
import type { FactResolution } from "./objective";
import { VOICE_UNCERTAIN_FINAL_MS } from "./voice-delivery-state";

const log = getLogger("ai-v2.agenda");

const DAY_MS = 24 * 60 * 60 * 1000;
/** Âncora mais velha que isto não entra no planejamento (passos ≤ 30 dias + "no fim" ≤ 30 dias). */
const PLAN_LOOKBACK_DAYS = 62;

// prismaBase: worker cross-tenant (todas as orgs num tick), como a inatividade.
const db = prismaBase as unknown as {
  $queryRawUnsafe: <T = unknown>(q: string, ...v: unknown[]) => Promise<T>;
  $executeRawUnsafe: (q: string, ...v: unknown[]) => Promise<number>;
};

let tableCheck: { at: number; ok: boolean } | null = null;

/**
 * A tabela já existe? Código no ar antes da migration (operador roda o
 * `migrate deploy` depois) não pode derrubar a inatividade nem o tick:
 * sem tabela, a agenda fica parada. Conferido a cada 5 min.
 */
export async function agendaTableReady(now = Date.now()): Promise<boolean> {
  if (tableCheck && now - tableCheck.at < 5 * 60_000) return tableCheck.ok;
  try {
    const [r] = await db.$queryRawUnsafe<Array<{ ok: boolean }>>(
      `SELECT to_regclass('public.ai_v2_scheduled_sends') IS NOT NULL AS ok`,
    );
    tableCheck = { at: now, ok: r?.ok === true };
  } catch {
    tableCheck = { at: now, ok: false };
  }
  return tableCheck.ok;
}

export function resetAgendaTableCheckForTest(): void {
  tableCheck = null;
}

export type AgendaRow = {
  id: string;
  organizationId: string;
  conversationId: string;
  contactId: string;
  agentId: string;
  agentUserId: string;
  kind: "scheduled" | "followup";
  sequenceId: string | null;
  stepIndex: number | null;
  anchorMessageId: string | null;
  /** Hora da âncora (mensagem do agente sem resposta que abriu a régua). */
  anchorAt?: Date | null;
  dealId: string | null;
  dealStageIdAtCreate: string | null;
  dueAt: Date;
  reason: string | null;
  resumeContext: string | null;
  createdAt: Date;
  /** Marcador da 1ª retenção pelo kill switch (`proactive_hold_since=<ISO>`). */
  lastError?: string | null;
};

// ───────────────────────── estado das linhas ─────────────────────────

/** Só a dona do SENDING muda a linha. */
async function finish(id: string, status: "SENT" | "CANCELLED" | "SKIPPED" | "FAILED", fields: {
  outcome?: AgendaOutcome | null;
  sentVia?: string;
  templateName?: string | null;
  sentMessageId?: string | null;
  lastError?: string | null;
} = {}): Promise<void> {
  await db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends"
        SET "status" = $2, "outcome" = $3, "sentVia" = $4, "templateName" = $5, "sentMessageId" = $6,
            "lastError" = $7,
            "sentAt" = CASE WHEN $2 = 'SENT' THEN now() ELSE "sentAt" END,
            "cancelledAt" = CASE WHEN $2 IN ('CANCELLED','SKIPPED') THEN now() ELSE "cancelledAt" END,
            "updatedAt" = now()
      WHERE "id" = $1 AND "status" = 'SENDING'`,
    id,
    status,
    fields.outcome ?? null,
    fields.sentVia ?? null,
    fields.templateName ?? null,
    fields.sentMessageId ?? null,
    fields.lastError ? fields.lastError.slice(0, 500) : null,
  );
}

/** Linha retida pelo kill switch de envio proativo: nova leitura em 5 min. */
export const AGENDA_PROACTIVE_HOLD_MS = 5 * 60_000;

const HOLD_MARK = "proactive_hold_since=";

/** Momento da 1ª retenção gravado na linha (sobrevive às novas leituras). */
export function agendaHoldSince(row: Pick<AgendaRow, "lastError">): Date | null {
  const v = row.lastError ?? "";
  if (!v.startsWith(HOLD_MARK)) return null;
  const d = new Date(v.slice(HOLD_MARK.length));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** SENDING → PENDING com novo horário, guardando quando a retenção começou. */
async function holdAgendaRow(id: string, at: Date, since: Date): Promise<void> {
  // raw-sql-revisado: worker de sistema sem contexto de org; atualiza por id a própria linha já lida em listDue (mesmo padrão de reschedule), sem dado pessoal
  await db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends" SET "status" = 'PENDING', "dueAt" = $2, "lastError" = $3, "updatedAt" = now()
      WHERE "id" = $1 AND "status" = 'SENDING'`,
    id,
    at,
    `${HOLD_MARK}${since.toISOString()}`,
  );
}

async function reschedule(id: string, at: Date): Promise<void> {
  await db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends" SET "status" = 'PENDING', "dueAt" = $2, "updatedAt" = now()
      WHERE "id" = $1 AND "status" = 'SENDING'`,
    id,
    at,
  );
}

const OBJECTIVE_HOLD_MARK = "objective_hold_since=";

/** Desde quando o fato do objetivo está desconhecido para esta linha (gravado na própria linha). */
export function objectiveHeldSince(row: Pick<AgendaRow, "lastError">): Date | null {
  const v = row.lastError ?? "";
  if (!v.startsWith(OBJECTIVE_HOLD_MARK)) return null;
  const d = new Date(v.slice(OBJECTIVE_HOLD_MARK.length));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** SENDING → PENDING até a próxima conferência do objetivo, guardando quando o desconhecido começou. */
async function holdObjectiveRow(id: string, at: Date, since: Date): Promise<void> {
  // raw-sql-revisado: worker de sistema sem contexto de org; atualiza por id a própria linha já lida em listDue (mesmo padrão de holdAgendaRow), sem dado pessoal
  await db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends" SET "status" = 'PENDING', "dueAt" = $2, "lastError" = $3, "updatedAt" = now()
      WHERE "id" = $1 AND "status" = 'SENDING'`,
    id,
    at,
    `${OBJECTIVE_HOLD_MARK}${since.toISOString()}`,
  );
}

/** PENDING → SENDING: só uma passada recebe 1. */
export async function claimAgendaRow(id: string): Promise<boolean> {
  const n = await db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends" SET "status" = 'SENDING', "updatedAt" = now()
      WHERE "id" = $1 AND "status" = 'PENDING'`,
    id,
  );
  return n === 1;
}

/** SENDING parado (processo caiu no meio) → FAILED. Não reenvia. */
export async function failStaleSending(now: Date): Promise<number> {
  return db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends"
        SET "status" = 'FAILED', "outcome" = 'interrupted', "lastError" = 'envio interrompido; não reenviado', "updatedAt" = now()
      WHERE "status" = 'SENDING' AND "updatedAt" < $1`,
    new Date(now.getTime() - AGENDA_SENDING_LEASE_MS),
  );
}

// ───────────────────────── planejamento da régua ─────────────────────────

type PlanCandidate = {
  conversation_id: string;
  organization_id: string;
  contact_id: string;
  agent_user_id: string;
  agent_config_id: string;
  simple_config: unknown;
  last_inbound_at: Date | null;
  last_out_id: string;
  last_out_at: Date;
  deal_id: string | null;
  deal_stage_id: string | null;
  stage_name: string | null;
  pipeline_name: string | null;
};

/**
 * Conversas em que a régua pode andar: agente v2 com régua configurada, a
 * última mensagem é do agente, o cliente não respondeu depois, o ticket
 * está aberto (com o agente, sem responsável ou com uma pessoa que ainda
 * não escreveu depois dele — a última mensagem é do agente) ou encerrado
 * pelo próprio agente, e é o ticket mais recente do contato. Outro agente
 * de IA com a conversa: fora. Sem passo aberto (PENDING/SENDING).
 */
async function listPlanCandidates(now: Date): Promise<PlanCandidate[]> {
  return db.$queryRawUnsafe<PlanCandidate[]>(
    `SELECT c."id" AS conversation_id, c."organizationId" AS organization_id, c."contactId" AS contact_id,
            last_out."aiAgentUserId" AS agent_user_id, a."id" AS agent_config_id, a."simpleConfig" AS simple_config,
            c."lastInboundAt" AS last_inbound_at, last_out."id" AS last_out_id, last_out."createdAt" AS last_out_at,
            d."id" AS deal_id, d."stageId" AS deal_stage_id, st."name" AS stage_name, p."name" AS pipeline_name
       FROM "conversations" c
       LEFT JOIN "ai_simple_conversation_states" s ON s."conversationId" = c."id"
       JOIN LATERAL (
         SELECT m."id", m."createdAt", m."aiAgentUserId" FROM "messages" m
          WHERE m."conversationId" = c."id" AND m."direction" = 'out'
            AND COALESCE(m."isPrivate", false) = false AND m."messageType" <> 'note'
          ORDER BY m."createdAt" DESC LIMIT 1
       ) last_out ON true
       JOIN "users" u ON u."id" = last_out."aiAgentUserId" AND u."type" = 'AI'
       JOIN "ai_agent_configs" a ON a."userId" = u."id" AND a."active" = true AND a."engine" = 'simple'
       LEFT JOIN "users" assignee ON assignee."id" = c."assignedToId"
       JOIN LATERAL (
         SELECT dd."id", dd."stageId" FROM "deals" dd
          WHERE dd."status" = 'OPEN' AND dd."organizationId" = c."organizationId"
            AND (dd."id" = s."selectedDealId" OR dd."contactId" = c."contactId")
          ORDER BY COALESCE(dd."id" = s."selectedDealId", false) DESC, dd."updatedAt" DESC
          LIMIT 1
       ) d ON true
       LEFT JOIN "stages" st ON st."id" = d."stageId"
       LEFT JOIN "pipelines" p ON p."id" = st."pipelineId"
      WHERE jsonb_typeof(a."simpleConfig"->'followUpSequences') = 'array'
        AND jsonb_array_length(a."simpleConfig"->'followUpSequences') > 0
        AND c."updatedAt" > $1::timestamptz - make_interval(days => ${PLAN_LOOKBACK_DAYS})
        AND (c."assignedToId" IS NULL OR c."assignedToId" = last_out."aiAgentUserId" OR assignee."type" IS DISTINCT FROM 'AI')
        AND (c."lastInboundAt" IS NULL OR c."lastInboundAt" <= last_out."createdAt")
        AND (c."status" <> 'RESOLVED'
          OR (s."stage" = 'closed' AND s."closeReason" = ANY($2::text[])))
        AND NOT EXISTS (
          SELECT 1 FROM "ai_v2_scheduled_sends" x
           WHERE x."conversationId" = c."id" AND x."kind" = 'followup' AND x."status" IN ('PENDING','SENDING'))
        AND NOT EXISTS (
          SELECT 1 FROM "conversations" c2
           WHERE c2."contactId" = c."contactId" AND c2."id" <> c."id" AND c2."createdAt" > c."createdAt")
      ORDER BY last_out."createdAt" DESC
      LIMIT 300`,
    now,
    [...AGENT_CLOSE_REASONS],
  );
}

type FollowUpRowDb = AgendaRowLite & { anchorAt: Date | null; sentMessageId: string | null };

async function followUpRowsSince(conversationId: string, since: Date | null): Promise<FollowUpRowDb[]> {
  return db.$queryRawUnsafe<FollowUpRowDb[]>(
    `SELECT "stepIndex", "status", "outcome", "anchorMessageId", "anchorAt", "sentAt", "sentMessageId", "sequenceId", "sentVia"
       FROM "ai_v2_scheduled_sends"
      WHERE "conversationId" = $1 AND "kind" = 'followup' AND "createdAt" > $2
      ORDER BY "createdAt" ASC`,
    conversationId,
    since ?? new Date(0),
  );
}

/**
 * De onde a régua conta: a última mensagem do agente que não saiu da
 * própria régua. Se a última é um passo (reconhecido pelo id gravado), a
 * âncora é a desse passo.
 */
export function followUpAnchor(
  lastOut: { id: string; at: Date },
  rows: Array<Pick<FollowUpRowDb, "sentMessageId" | "anchorMessageId" | "anchorAt">>,
): { id: string; at: Date } {
  const own = rows.find((r) => r.sentMessageId && r.sentMessageId === lastOut.id);
  if (own?.anchorMessageId && own.anchorAt) return { id: own.anchorMessageId, at: new Date(own.anchorAt) };
  return lastOut;
}

async function insertFollowUpRow(
  c: PlanCandidate,
  seq: V2FollowUpSequence,
  anchor: { id: string; at: Date },
  stepIndex: number,
  dueAt: Date,
  skipped: boolean,
  cancelled?: AgendaOutcome,
): Promise<void> {
  await db.$executeRawUnsafe(
    `INSERT INTO "ai_v2_scheduled_sends"
       ("id","organizationId","conversationId","contactId","agentId","agentUserId","kind","sequenceId","stepIndex",
        "anchorMessageId","anchorAt","dealId","dealStageIdAtCreate","dueAt","status","outcome","cancelledAt","idempotencyKey","createdAt","updatedAt")
     VALUES ($1,$2,$3,$4,$5,$6,'followup',$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,now(),now())
     ON CONFLICT DO NOTHING`,
    randomUUID(),
    c.organization_id,
    c.conversation_id,
    c.contact_id,
    c.agent_config_id,
    c.agent_user_id,
    seq.id,
    stepIndex,
    anchor.id,
    anchor.at,
    c.deal_id,
    c.deal_stage_id,
    dueAt,
    cancelled ? "CANCELLED" : skipped ? "SKIPPED" : "PENDING",
    cancelled ?? (skipped ? "late" : null),
    cancelled || skipped ? new Date() : null,
    followUpKey(c.conversation_id, seq.id, anchor.id, stepIndex),
  );
}

/** O objetivo da régua já está cumprido na hora de planejar? Qualquer outro estado planeja como hoje (o despacho decide de verdade). */
async function objectiveMetAtPlan(c: PlanCandidate, config: V2AgentConfig, seq: V2FollowUpSequence, anchor: { id: string; at: Date }, now: Date): Promise<boolean> {
  const objective = findObjective(config, seq.objectiveId);
  if (!objective) return false;
  try {
    const r = await resolveObjectiveFact({
      organizationId: c.organization_id,
      conversationId: c.conversation_id,
      contactId: c.contact_id,
      dealId: c.deal_id,
      objective,
      anchorAt: anchor.at,
      rowCreatedAt: now,
      now,
      timeZone: agendaTimezone(config),
    });
    if (r.fact.state !== "concluded") return false;
    const base = {
      objective, organizationId: c.organization_id, conversationId: c.conversation_id, agentId: c.agent_config_id,
      rawConfig: c.simple_config, factSources: r.fact.sources, completionEventId: r.fact.completionEventId ?? null,
    };
    await recordObjectiveDecision({ ...base, decision: "cancel", reason: "objective_met", entryPoint: "agenda_plan", channel: "none", factState: "concluded", attempt: `${seq.id}-${anchor.id}` });
    await recordCompletionObserved({ ...base, entryPoint: "agenda_plan" });
    return true;
  } catch (err) {
    log.warn({ conv: c.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] objetivo no planejamento falhou");
    return false;
  }
}

export async function planFollowUpsV2(now: Date): Promise<number> {
  const candidates = await listPlanCandidates(now);
  let planned = 0;
  for (const c of candidates) {
    let config: V2AgentConfig;
    try {
      config = normalizeV2Config(c.simple_config);
    } catch {
      continue;
    }
    const seq = matchSequence(config, { stageId: c.deal_stage_id, stageName: c.stage_name, pipelineName: c.pipeline_name });
    if (!seq) continue;
    try {
      const rows = await followUpRowsSince(c.conversation_id, c.last_inbound_at ? new Date(c.last_inbound_at) : null);
      const anchor = followUpAnchor({ id: c.last_out_id, at: new Date(c.last_out_at) }, rows);
      const plan = planFollowUp({
        sequence: seq,
        anchorMessageId: anchor.id,
        anchorAt: anchor.at,
        rows,
        now,
        window: config.autoSend?.sendWindow,
        timeZone: agendaTimezone(config),
      });
      if (plan.action === "none") continue;
      // Objetivo já cumprido: o passo nasce CANCELADO (a régua para nesta âncora; a chave única impede outro plano).
      if (plan.action === "plan" && seq.objectiveId) {
        const met = await objectiveMetAtPlan(c, config, seq, anchor, now);
        if (met) {
          await insertFollowUpRow(c, seq, anchor, plan.stepIndex, plan.dueAt, false, "objective_met");
          continue;
        }
      }
      await insertFollowUpRow(c, seq, anchor, plan.stepIndex, plan.action === "plan" ? plan.dueAt : now, plan.action === "skip");
      if (plan.action === "plan") planned++;
    } catch (err) {
      log.warn({ conv: c.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] planejamento falhou");
    }
  }
  return planned;
}

// ───────────────────────── envio ─────────────────────────

async function listDue(now: Date): Promise<AgendaRow[]> {
  return db.$queryRawUnsafe<AgendaRow[]>(
    `SELECT "id","organizationId","conversationId","contactId","agentId","agentUserId","kind","sequenceId","stepIndex",
            "anchorMessageId","anchorAt","dealId","dealStageIdAtCreate","dueAt","reason","resumeContext","createdAt","lastError"
       FROM "ai_v2_scheduled_sends"
      WHERE "status" = 'PENDING' AND "dueAt" <= $1
      ORDER BY "dueAt" ASC
      LIMIT 50`,
    now,
  );
}

type ConvRow = {
  status: string;
  assigned_to_id: string | null;
  assigned_to_type?: string | null;
  last_inbound_at: Date | null;
  channel: string | null;
  provider: string | null;
  contact_name: string | null;
  contact_phone: string | null;
};

const META_CHANNELS = new Set(["whatsapp", "whatsapp_meta", "meta_whatsapp"]);

function channelKindOf(conv: Pick<ConvRow, "channel" | "provider">): "meta" | "baileys" | "other" {
  if (conv.provider === "BAILEYS_MD") return "baileys";
  return META_CHANNELS.has((conv.channel ?? "").toLowerCase()) ? "meta" : "other";
}

async function loadSnapshotData(row: AgendaRow, optOutDays: number) {
  const [conv] = await db.$queryRawUnsafe<ConvRow[]>(
    `SELECT c."status", c."assignedToId" AS assigned_to_id, u."type"::text AS assigned_to_type, c."lastInboundAt" AS last_inbound_at, c."channel",
            ch."provider", ct."name" AS contact_name, ct."phone" AS contact_phone
       FROM "conversations" c
       LEFT JOIN "channels" ch ON ch."id" = c."channelId"
       LEFT JOIN "contacts" ct ON ct."id" = c."contactId"
       LEFT JOIN "users" u ON u."id" = c."assignedToId"
      WHERE c."id" = $1 AND c."organizationId" = $2`,
    row.conversationId,
    row.organizationId,
  );
  const [state] = await db.$queryRawUnsafe<Array<{ owner: string | null; stage: string | null; closeReason: string | null }>>(
    `SELECT "owner", "stage", "closeReason" FROM "ai_simple_conversation_states" WHERE "conversationId" = $1`,
    row.conversationId,
  );
  // Mensagens do cliente em qualquer ticket do contato: depois da linha (voltou
  // a falar) e nos últimos dias (pediu para parar).
  const since = new Date(Math.min(new Date(row.createdAt).getTime(), Date.now() - optOutDays * DAY_MS));
  const inbound = await db.$queryRawUnsafe<Array<{ content: string | null; createdAt: Date }>>(
    `SELECT m."content", m."createdAt" FROM "messages" m
       JOIN "conversations" c2 ON c2."id" = m."conversationId"
      WHERE c2."contactId" = $1 AND c2."organizationId" = $2 AND m."direction" = 'in' AND m."createdAt" > $3
      ORDER BY m."createdAt" DESC LIMIT 200`,
    row.contactId,
    row.organizationId,
    since,
  );
  // Pessoa da equipe que escreveu depois da última mensagem do agente (sem
  // mensagem do agente, depois da criação da linha).
  const [human] = await db.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT COUNT(*)::int AS n FROM "messages"
      WHERE "conversationId" = $1 AND "direction" = 'out' AND "authorType" = 'human'
        AND COALESCE("isPrivate", false) = false
        AND "createdAt" > COALESCE(
          (SELECT MAX(a."createdAt") FROM "messages" a
            WHERE a."conversationId" = $1 AND a."direction" = 'out' AND a."authorType" = 'bot' AND a."aiAgentUserId" = $3),
          $2)`,
    row.conversationId,
    row.createdAt,
    row.agentUserId,
  );
  // Automações e campanhas (robô sem agente de IA) também contam no teto do dia.
  const [automation] = await db.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT COUNT(*)::int AS n FROM "messages"
      WHERE "conversationId" = $1 AND "direction" = 'out' AND "authorType" = 'bot' AND "aiAgentUserId" IS NULL
        AND COALESCE("isPrivate", false) = false AND "messageType" <> 'note' AND "createdAt" > $2`,
    row.conversationId,
    new Date(Date.now() - DAY_MS),
  );
  const [deal] = row.dealId
    ? await db.$queryRawUnsafe<Array<{ status: string | null; stageId: string | null }>>(
        `SELECT "status"::text AS status, "stageId" FROM "deals" WHERE "id" = $1 AND "organizationId" = $2`,
        row.dealId,
        row.organizationId,
      )
    : [];
  const [sent] = await db.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT COUNT(*)::int AS n FROM "ai_v2_scheduled_sends"
      WHERE "conversationId" = $1 AND "status" = 'SENT' AND "sentVia" IN ('text','template') AND "sentAt" > $2`,
    row.conversationId,
    new Date(Date.now() - DAY_MS),
  );
  const [agent] = await db.$queryRawUnsafe<Array<{ active: boolean; simpleConfig: unknown; userId: string }>>(
    `SELECT "active", "simpleConfig", "userId" FROM "ai_agent_configs" WHERE "id" = $1 AND "organizationId" = $2`,
    row.agentId,
    row.organizationId,
  );
  return { conv: conv ?? null, state: state ?? null, inbound, humanCount: human?.n ?? 0, automationLast24h: automation?.n ?? 0, deal: deal ?? null, sentLast24h: sent?.n ?? 0, agent: agent ?? null };
}

/** Número dentro da lista de teste do agente (vazia = qualquer um). */
async function agentPhoneAllowed(config: V2AgentConfig, phone: string | null): Promise<boolean> {
  const allowed = config.allowedPhoneNumbers ?? [];
  if (allowed.length === 0) return true;
  if (!phone) return false;
  const { normalizePhoneDigits, phoneMatchesAllowlist } = await import("@/services/ai/phone-allowlist");
  return phoneMatchesAllowlist(phone, new Set(allowed.map((a) => normalizePhoneDigits(a)).filter(Boolean)));
}

const WRITER_SYSTEM = [
  "Você escreve UMA mensagem curta para retomar um atendimento por mensagem com um cliente.",
  "Até 2 frases, no tom do atendente. Retome o ponto combinado ou em que a conversa parou e convide o cliente a continuar.",
  "Não traga informação nova, não cite números, datas, valores, prazos ou links, não prometa nada e não se despeça.",
  "Responda só com o texto da mensagem.",
].join(" ");

/** Texto escrito pelo agente com as últimas mensagens e o motivo; null = usa o texto fixo. */
async function writeAgendaMessage(config: V2AgentConfig, agentConfigId: string, conversationId: string, purpose: string, usage?: { input: number; output: number }): Promise<string | null> {
  try {
    const { tryGetAgentApiKey } = await import("@/services/ai/agent-key");
    const apiKey = await tryGetAgentApiKey(agentConfigId).catch(() => null);
    if (!apiKey) return null;
    const rows = await db.$queryRawUnsafe<Array<{ direction: string; content: string | null }>>(
      `SELECT m."direction", m."content" FROM "messages" m
        WHERE m."conversationId" = $1 AND COALESCE(m."isPrivate", false) = false AND m."messageType" <> 'note'
        ORDER BY m."createdAt" DESC LIMIT 8`,
      conversationId,
    );
    const history = rows.reverse().filter((r) => r.content?.trim())
      .map((r) => `${r.direction === "out" ? "Atendente" : "Cliente"}: ${String(r.content).slice(0, 500)}`).join("\n");
    const { generateWithTools } = await import("@/services/ai/provider");
    const { v2FastAuxModel } = await import("@/lib/ai-v2/models");
    const res = await generateWithTools({
      model: v2FastAuxModel(config.model),
      apiKey,
      system: `${WRITER_SYSTEM}${config.tone ? ` Tom do atendente: ${config.tone}.` : ""}`,
      messages: [{ role: "user", content: `${purpose ? `Motivo da retomada: ${purpose.slice(0, 400)}\n\n` : ""}Conversa:\n${history || "(sem mensagens)"}` }] as never,
      temperature: 0.3,
      maxOutputTokens: 120,
      maxSteps: 1,
    });
    if (usage) {
      usage.input += res.inputTokens ?? 0;
      usage.output += res.outputTokens ?? 0;
    }
    const { acceptableGeneratedFollowUp } = await import("./inactivity");
    return acceptableGeneratedFollowUp(res.text);
  } catch {
    return null;
  }
}

/** Entre vários modelos, o agente escolhe o que melhor serve ao envio; reserva: afinidade de palavras. */
export async function chooseTemplate(config: V2AgentConfig, agentConfigId: string, candidates: TemplateCandidate[], purpose: string): Promise<TemplateCandidate | null> {
  if (candidates.length === 0) return null;
  const ranked = rankTemplates(candidates, purpose);
  if (ranked.length === 1) return ranked[0];
  try {
    const { tryGetAgentApiKey } = await import("@/services/ai/agent-key");
    const apiKey = await tryGetAgentApiKey(agentConfigId).catch(() => null);
    if (!apiKey) return ranked[0];
    const { generateWithTools } = await import("@/services/ai/provider");
    const { v2FastAuxModel } = await import("@/lib/ai-v2/models");
    const list = ranked.slice(0, 12).map((t, i) => `${i + 1}. ${t.name}${t.purpose ? ` — ${t.purpose}` : ""}${t.preview ? `\n   Texto: ${t.preview.slice(0, 300)}` : ""}`).join("\n");
    const res = await generateWithTools({
      model: v2FastAuxModel(config.model),
      apiKey,
      system: "Escolha o modelo de mensagem que melhor retoma o contato com o cliente para o motivo dado. Responda só com o número do modelo.",
      messages: [{ role: "user", content: `Motivo: ${purpose.slice(0, 400) || "retomar o atendimento"}\n\nModelos:\n${list}` }] as never,
      temperature: 0,
      maxOutputTokens: 5,
      maxSteps: 1,
    });
    const n = Number(String(res.text ?? "").match(/\d+/)?.[0]);
    return Number.isInteger(n) && n >= 1 && n <= Math.min(12, ranked.length) ? ranked[n - 1] : ranked[0];
  } catch {
    return ranked[0];
  }
}

async function agentTemplates(organizationId: string): Promise<AgentTemplateRow[]> {
  return db.$queryRawUnsafe<AgentTemplateRow[]>(
    `SELECT "meta_template_name" AS name, "language", "label", "body_preview" AS "bodyPreview", "has_variables" AS "hasVariables"
       FROM "whatsapp_template_configs"
      WHERE "organizationId" = $1 AND "agent_enabled" = true AND "hidden_at" IS NULL
      ORDER BY "updatedAt" DESC LIMIT 50`,
    organizationId,
  );
}

async function lastAgentMessageId(conversationId: string, agentUserId: string, since: Date): Promise<string | null> {
  const [m] = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT "id" FROM "messages"
      WHERE "conversationId" = $1 AND "direction" = 'out' AND "aiAgentUserId" = $2 AND "createdAt" >= $3
      ORDER BY "createdAt" DESC LIMIT 1`,
    conversationId,
    agentUserId,
    new Date(since.getTime() - 2000),
  );
  return m?.id ?? null;
}

/**
 * Ticket encerrado pelo próprio agente: volta a abrir com o agente, depois
 * do envio, para a resposta do cliente cair aqui com o histórico.
 */
async function reopenForAgent(row: AgendaRow): Promise<void> {
  const { prisma } = await import("@/lib/prisma");
  const { upsertV2ConversationState } = await import("./state");
  await prisma.conversation.updateMany({
    where: { id: row.conversationId, status: "RESOLVED" },
    data: { status: "OPEN", closedAt: null },
  });
  await upsertV2ConversationState({
    organizationId: row.organizationId,
    conversationId: row.conversationId,
    agentId: row.agentId,
    stage: "active",
    owner: "agente",
    postCloseWindowEndAt: null,
    closeReason: null,
  });
}

function autonomy(config: V2AgentConfig): "AUTONOMOUS" | "DRAFT" {
  return config.autonomyMode === "auto" ? "AUTONOMOUS" : "DRAFT";
}

type DispatchResult = "sent" | "cancelled" | "skipped" | "rescheduled" | "failed";

// ───────────────────────── objetivo da missão ─────────────────────────

/** Automação ou campanha falou com o cliente há menos que isto: o passo da IA espera (não duplica a régua da automação). */
export const OBJECTIVE_AUTOMATION_QUIET_MS = 60 * 60_000;

const GATE_OUTCOME: Record<string, AgendaOutcome> = {
  objective_met: "objective_met",
  objective_unknown: "objective_unknown",
  objective_unknown_expired: "objective_unknown_expired",
  window_closed: "objective_window_closed",
  cap_reached: "objective_cap",
};

const OUTCOME_REASON: Partial<Record<AgendaOutcome, ObjectiveReason>> = {
  opt_out: "opt_out", client_replied: "client_replied", human: "human", other_agent: "other_agent", stage_changed: "stage_changed",
  deal_closed: "deal_closed", conversation_closed: "conversation_closed", conversation_missing: "conversation_missing",
  daily_cap: "daily_cap", agent_off: "agent_off", channel: "channel", not_allowed: "not_allowed", automation_recent: "automation_recent",
};

type ObjectiveRun = {
  objective: V2Objective;
  fact: FactResolution;
  heldSince: Date | null;
  firstPendingAt: Date | null;
  sent: number;
  rawConfig: unknown;
  /** Tokens do texto escrito pelo modelo (custo), acumulados no despacho. */
  usage: { input: number; output: number };
};

async function lastAutomationAfter(row: AgendaRow, since: Date): Promise<Date | null> {
  // raw-sql-revisado: última mensagem de automação (robô sem agente) da conversa da linha, só a data; sem conteúdo.
  const [r] = await db.$queryRawUnsafe<Array<{ at: Date | null }>>(
    `SELECT MAX(m."createdAt") AS "at" FROM "messages" m
      WHERE m."conversationId" = $1 AND m."direction" = 'out' AND m."authorType" = 'bot' AND m."aiAgentUserId" IS NULL
        AND COALESCE(m."isPrivate", false) = false AND m."messageType" <> 'note' AND m."createdAt" > $2`,
    row.conversationId,
    since,
  );
  return r?.at ? new Date(r.at) : null;
}

async function objectiveTotals(row: AgendaRow, config: V2AgentConfig, objective: V2Objective): Promise<{ sent: number; first: Date | null }> {
  const seqIds = (config.followUpSequences ?? []).filter((s) => s.objectiveId === objective.id).map((s) => s.id);
  // raw-sql-revisado: contagem e 1ª data das linhas da própria conversa, das réguas ligadas ao objetivo; sem dado pessoal.
  const [agg] = await db.$queryRawUnsafe<Array<{ sent: number | null; first: Date | null }>>(
    `SELECT COUNT(*) FILTER (WHERE "status" = 'SENT' AND "sentVia" IN ('text','template'))::int AS "sent", MIN("createdAt") AS "first"
       FROM "ai_v2_scheduled_sends"
      WHERE "conversationId" = $1 AND "kind" = 'followup' AND "sequenceId" = ANY($2::text[])`,
    row.conversationId,
    seqIds,
  );
  return { sent: agg?.sent ?? 0, first: agg?.first ? new Date(agg.first) : null };
}

function recordBase(row: AgendaRow, run: Pick<ObjectiveRun, "objective" | "rawConfig">) {
  return {
    objective: run.objective,
    organizationId: row.organizationId,
    conversationId: row.conversationId,
    agentId: row.agentId,
    scheduledSendId: row.id,
    rawConfig: run.rawConfig,
  };
}

/**
 * Porta do objetivo na linha vencida. Roda DEPOIS de todas as travas atuais
 * (`decideAgendaSend` fica intocada). Devolve `null` para seguir com o envio,
 * ou o resultado do despacho quando a porta cancelou, segurou ou reagendou.
 */
async function applyObjectiveGate(args: {
  row: AgendaRow; config: V2AgentConfig; objective: V2Objective; isEnd: boolean; now: Date; rawConfig: unknown; dealId: string | null;
  traceStep: TraceFn; label: string;
}): Promise<{ result: DispatchResult } | { run: ObjectiveRun }> {
  const { row, config, objective, isEnd, now } = args;
  const totals = await objectiveTotals(row, config, objective);
  const heldSince = objectiveHeldSince(row);
  const ev = await evaluateObjective({
    objective,
    organizationId: row.organizationId,
    conversationId: row.conversationId,
    contactId: row.contactId,
    dealId: row.dealId ?? args.dealId,
    anchorAt: row.anchorAt ? new Date(row.anchorAt) : null,
    rowCreatedAt: new Date(row.createdAt),
    now,
    timeZone: agendaTimezone(config),
    heldSince,
    firstPendingAt: totals.first,
    sentForObjective: totals.sent,
    endStep: isEnd,
  });
  const run: ObjectiveRun = { objective, fact: ev.fact, heldSince, firstPendingAt: totals.first, sent: totals.sent, rawConfig: args.rawConfig, usage: { input: 0, output: 0 } };
  const base = {
    ...recordBase(row, run),
    entryPoint: "agenda_gate" as ObjectiveEntryPoint,
    channel: "none" as ObjectiveChannel,
    factState: ev.fact.state,
    factSources: ev.fact.sources,
    completionEventId: ev.fact.completionEventId ?? null,
  };
  if (ev.fact.state === "concluded") await recordCompletionObserved({ ...base, entryPoint: "agenda_gate" });
  const g = ev.gate;
  if (g.action === "cancel") {
    args.traceStep("agenda", `${args.label} cancelado pelo objetivo "${objective.id}" (${objective.description}): ${g.reason}`);
    await finish(row.id, "CANCELLED", { outcome: GATE_OUTCOME[g.reason] ?? "objective_unknown" });
    await recordObjectiveDecision({ ...base, decision: "cancel", reason: gateReason(g), attempt: "gate" });
    return { result: "cancelled" };
  }
  if (g.action === "hold") {
    if (g.until === null) {
      // Envio desligado do objetivo (modo sombra): a decisão fica registrada e a linha não roda para sempre.
      args.traceStep("agenda", `${args.label}: objetivo "${objective.id}" com envio desligado (modo sombra): nada sai`);
      await finish(row.id, "CANCELLED", { outcome: "objective_send_disabled" });
      await recordObjectiveDecision({ ...base, decision: "hold", reason: "send_disabled", shadowDecision: g.shadow ?? null, attempt: "gate" });
      return { result: "cancelled" };
    }
    args.traceStep("agenda", `${args.label}: fato do objetivo "${objective.id}" desconhecido → reconfere às ${g.until.toISOString()}`);
    await holdObjectiveRow(row.id, g.until, heldSince ?? now);
    // Um registro por linha (o início da espera); as reconferências seguintes não repetem.
    if (!heldSince) await recordObjectiveDecision({ ...base, decision: "hold", reason: gateReason(g), attempt: "gate" });
    return { result: "rescheduled" };
  }
  // Passo da régua, não o "no fim": automação ou campanha que falou há pouco segura o passo.
  if (!isEnd) {
    const auto = await lastAutomationAfter(row, new Date(now.getTime() - OBJECTIVE_AUTOMATION_QUIET_MS));
    if (auto) {
      if (now.getTime() - new Date(row.createdAt).getTime() > AUTOMATION_DEFER_MAX_DAYS * DAY_MS) {
        await finish(row.id, "CANCELLED", { outcome: "automation_recent" });
        await recordObjectiveDecision({ ...base, decision: "cancel", reason: "automation_recent", attempt: "gate" });
        return { result: "cancelled" };
      }
      args.traceStep("agenda", `${args.label}: automação falou com o cliente há pouco → espera`);
      await reschedule(row.id, new Date(auto.getTime() + OBJECTIVE_AUTOMATION_QUIET_MS));
      return { result: "rescheduled" };
    }
  }
  return { run };
}

/**
 * Reconferência logo antes do envio (o texto escrito pelo modelo leva
 * segundos): mensagem nova do cliente, pedido de parar, objetivo e automação.
 * `null` = pode enviar.
 */
async function agendaPresendCheck(args: {
  row: AgendaRow; config: V2AgentConfig; run: ObjectiveRun | null; now: Date; startedAt: Date; dealId: string | null;
}): Promise<null | { kind: "cancel"; outcome: AgendaOutcome; reason: ObjectiveReason; fact?: FactResolution } | { kind: "reschedule"; at: Date }> {
  const { row, config, run } = args;
  // raw-sql-revisado: mensagens de entrada do contato depois da criação da linha (mesma consulta de loadSnapshotData, com limite); só para decidir, conteúdo não é registrado.
  const inbound = await db.$queryRawUnsafe<Array<{ content: string | null; createdAt: Date }>>(
    `SELECT m."content", m."createdAt" FROM "messages" m
       JOIN "conversations" c2 ON c2."id" = m."conversationId"
      WHERE c2."contactId" = $1 AND c2."organizationId" = $2 AND m."direction" = 'in' AND m."createdAt" > $3
      ORDER BY m."createdAt" DESC LIMIT 20`,
    row.contactId,
    row.organizationId,
    new Date(row.createdAt),
  );
  const fresh = (inbound ?? []).filter((m) => new Date(m.createdAt).getTime() > new Date(row.createdAt).getTime());
  if (fresh.length > 0) {
    const optOut = fresh.some((m) => isOptOut(m.content, config.autoSend?.optOutTerms));
    return { kind: "cancel", outcome: optOut ? "opt_out" : "client_replied", reason: optOut ? "opt_out" : "client_replied" };
  }
  if (run) {
    const ev = await evaluateObjective({
      objective: run.objective,
      organizationId: row.organizationId,
      conversationId: row.conversationId,
      contactId: row.contactId,
      dealId: row.dealId ?? args.dealId,
      anchorAt: row.anchorAt ? new Date(row.anchorAt) : null,
      rowCreatedAt: new Date(row.createdAt),
      now: args.now,
      timeZone: agendaTimezone(config),
      heldSince: run.heldSince,
      firstPendingAt: run.firstPendingAt,
      sentForObjective: run.sent,
    });
    if (ev.gate.action !== "send") return { kind: "cancel", outcome: "objective_presend_changed", reason: "presend_changed", fact: ev.fact };
    const auto = await lastAutomationAfter(row, args.startedAt);
    if (auto) return { kind: "reschedule", at: new Date(auto.getTime() + OBJECTIVE_AUTOMATION_QUIET_MS) };
  }
  return null;
}

/** O último áudio da conversa segue sem desfecho conhecido (`counters.voiceDelivery`, estado incerto e recente)? */
async function voiceDeliveryUncertain(row: AgendaRow, now: Date): Promise<boolean> {
  try {
    // raw-sql-revisado: lê só o estado da entrega de voz (código e data) da própria conversa da linha; sem conteúdo.
    const [r] = await db.$queryRawUnsafe<Array<{ since?: string | null }>>(
      `SELECT s."counters"->'voiceDelivery'->>'since' AS "since" FROM "ai_simple_conversation_states" s
        WHERE s."conversationId" = $1 AND s."organizationId" = $2 AND s."counters"->'voiceDelivery'->>'state' = 'delivery_uncertain'`,
      row.conversationId,
      row.organizationId,
    );
    const since = typeof r?.since === "string" ? new Date(r.since).getTime() : NaN;
    return Number.isFinite(since) && now.getTime() - since < VOICE_UNCERTAIN_FINAL_MS;
  } catch (err) {
    // Sem ler o estado do áudio, não se sabe se há entrega pendente: o passo espera (desconhecido = não envia).
    log.warn({ id: row.id, err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] estado do áudio ilegível: passo espera");
    return true;
  }
}

/** Uma linha vencida (já em SENDING). Exportado para os testes. */
export async function dispatchAgendaRow(row: AgendaRow, now: Date): Promise<DispatchResult> {
  const [{ traceStep }, { logV2Turn }] = await Promise.all([import("./trace"), import("./log")]);
  const data0 = await db.$queryRawUnsafe<Array<{ simpleConfig: unknown }>>(
    `SELECT "simpleConfig" FROM "ai_agent_configs" WHERE "id" = $1 AND "organizationId" = $2`,
    row.agentId,
    row.organizationId,
  );
  let config: V2AgentConfig | null = null;
  try {
    config = data0[0] ? normalizeV2Config(data0[0].simpleConfig) : null;
  } catch {
    config = null;
  }
  const data = await loadSnapshotData(row, config?.autoSend?.optOutDays ?? 30);
  const seq = row.kind === "followup" ? (config?.followUpSequences ?? []).find((s) => s.id === row.sequenceId) ?? null : null;
  const steps = seq ? sortedSteps(seq) : [];
  // Objetivo ligado à régua. Id sem objetivo na configuração: ignorado (comportamento de antes); a publicação barra o id órfão.
  const objective = config && seq?.objectiveId ? findObjective(config, seq.objectiveId) : null;
  const rawConfig = data0[0]?.simpleConfig;
  const isEnd = row.kind === "followup" && seq != null && row.stepIndex === steps.length;
  const configured = row.kind === "scheduled"
    ? config?.scheduling?.enabled === true
    : !!seq && seq.enabled !== false && (isEnd ? (seq.onEnd?.action ?? "none") !== "none" : (row.stepIndex ?? -1) < steps.length);
  const createdAt = new Date(row.createdAt);
  const decision = decideAgendaSend({
    kind: row.kind,
    now,
    createdAt,
    conversation: data.conv
      ? { status: data.conv.status, assignedToId: data.conv.assigned_to_id, channelKind: channelKindOf(data.conv), lastInboundAt: data.conv.last_inbound_at ? new Date(data.conv.last_inbound_at) : null }
      : null,
    agentUserId: row.agentUserId,
    agentActive: data.agent?.active === true && data.agent.userId === row.agentUserId,
    configured,
    state: data.state,
    inboundSinceCreated: data.inbound.filter((m) => new Date(m.createdAt).getTime() > createdAt.getTime()).map((m) => m.content ?? ""),
    humanOutboundAfterAgent: data.humanCount > 0,
    assignedToOtherAi: !!data.conv?.assigned_to_id && data.conv.assigned_to_id !== row.agentUserId && data.conv.assigned_to_type === "AI",
    deal: data.deal,
    dealStageIdAtCreate: row.dealStageIdAtCreate,
    stopOnStageChange: row.kind === "followup" ? seq?.stopOnStageChange !== false : config?.scheduling?.stopOnStageChange === true,
    phoneAllowed: config ? await agentPhoneAllowed(config, data.conv?.contact_phone ?? null) : false,
    optedOut: data.inbound.some((m) => isOptOut(m.content, config?.autoSend?.optOutTerms)),
    // O "no fim" não conta no teto de envios.
    sentLast24h: isEnd ? 0 : data.sentLast24h,
    automationSentLast24h: isEnd ? 0 : data.automationLast24h,
    maxPerDay: config?.autoSend?.maxPerDay ?? 2,
    window: config ? objectiveSendWindow(config, objective?.id) : undefined,
    timeZone: config ? agendaTimezone(config) : "America/Sao_Paulo",
  });
  const label = row.kind === "scheduled" ? "Retomada agendada" : `Follow-up "${seq?.name || row.sequenceId}" passo ${(row.stepIndex ?? 0) + 1}`;

  if (decision.action === "cancel") {
    traceStep("agenda", `${label} cancelada: ${decision.outcome}`);
    await finish(row.id, "CANCELLED", { outcome: decision.outcome });
    log.info({ id: row.id, conv: row.conversationId, outcome: decision.outcome }, "[ai-v2 agenda] cancelado");
    // Funil: a trava cortou antes da porta do objetivo (o fato não foi lido).
    if (objective) {
      await recordObjectiveDecision({
        ...recordBase(row, { objective, rawConfig }), entryPoint: "agenda_gate", channel: "none", decision: "cancel",
        reason: OUTCOME_REASON[decision.outcome] ?? "other", factState: "not_evaluated", factSources: [], attempt: "gate",
      });
    }
    return "cancelled";
  }
  if (decision.action === "reschedule") {
    await reschedule(row.id, decision.at);
    return "rescheduled";
  }
  if (!config || !data.conv) {
    await finish(row.id, "CANCELLED", { outcome: "agent_off" });
    return "cancelled";
  }

  // Áudio da conversa com entrega incerta (pode ainda chegar): o passo espera, para não somar uma segunda mensagem.
  if (await voiceDeliveryUncertain(row, now)) {
    traceStep("agenda", `${label}: áudio anterior com entrega incerta → espera`);
    await reschedule(row.id, new Date(now.getTime() + AGENDA_PROACTIVE_HOLD_MS));
    return "rescheduled";
  }

  // Objetivo da missão: depois de todas as travas atuais, antes de escrever o texto.
  let run: ObjectiveRun | null = null;
  if (objective) {
    const gated = await applyObjectiveGate({ row, config, objective, isEnd, now, rawConfig, dealId: null, traceStep, label });
    if ("result" in gated) return gated.result;
    run = gated.run;
  }
  const presend = objective != null || config.autoSend?.presendRecheck === true;
  /** Reconferência logo antes do envio. `null` = sai; senão a linha já foi cancelada ou reagendada. */
  const recheckBeforeSend = async (channelKind: ObjectiveChannel): Promise<DispatchResult | null> => {
    if (!presend || isEnd) return null;
    const c = await agendaPresendCheck({ row, config, run, now: new Date(), startedAt, dealId: null });
    if (!c) return null;
    if (c.kind === "reschedule") {
      traceStep("agenda", `${label}: automação falou com o cliente durante a escrita → espera`);
      await reschedule(row.id, c.at);
      return "rescheduled";
    }
    traceStep("agenda", `${label} não enviado na reconferência: ${c.outcome}`);
    await finish(row.id, "CANCELLED", { outcome: c.outcome });
    if (run) {
      await recordObjectiveDecision({
        ...recordBase(row, run), entryPoint: "agenda_presend", channel: channelKind, decision: "cancel", reason: c.reason,
        factState: c.fact?.state ?? run.fact.state, factSources: c.fact?.sources ?? run.fact.sources,
        costTokens: run.usage.input + run.usage.output > 0 ? run.usage : null, attempt: "presend",
      });
    }
    return "cancelled";
  };
  const recordSend = async (channelKind: ObjectiveChannel, messageId: string | null, reason: ObjectiveReason, ok: boolean) => {
    if (!run) return;
    await recordObjectiveDecision({
      ...recordBase(row, run), entryPoint: "agenda_gate", channel: channelKind, decision: "send",
      reason: ok ? (run.fact.state === "unknown" ? "objective_unknown" : reason) : "send_failed",
      factState: run.fact.state, factSources: run.fact.sources, completionEventId: null, messageId,
      costTokens: run.usage.input + run.usage.output > 0 ? run.usage : null, attempt: "send",
    });
  };

  // Nome de cadastro que é rótulo da org (origem, campanha) não é pessoa: sem
  // nome, como no contexto do turno. Primeiro nome pela mesma regra da saudação
  // (e-mail ou número no campo de nome não vira "Oi maria@x.com").
  const rawContactName = data.conv.contact_name ?? "";
  const contactName = isPlaceholderContactName(rawContactName, config.privacy?.contactPlaceholderNames ?? []) ? "" : rawContactName;
  const firstName = greetingFirstNameOnly(config) ? firstNameOf(contactName) : (contactName.trim().split(/\s+/)[0] ?? "");
  const vars = buildVariableMap(config.variables, null, null, { id: row.contactId, name: contactName, firstName }, undefined, undefined, config.privacy);
  const channel = channelKindOf(data.conv) === "baileys" ? "baileys" : "meta";
  const startedAt = new Date();
  const purpose = row.kind === "scheduled"
    ? [row.reason, row.resumeContext].filter(Boolean).join(" — ")
    : seq?.name ?? "";
  const step = !isEnd && seq ? steps[row.stepIndex ?? 0] : null;

  const sendText = async (text: string) => {
    const { sendV2TextMessage, v2HumanBehavior } = await import("./actions");
    return sendV2TextMessage({
      conversationId: row.conversationId,
      contactId: row.contactId,
      agentUserId: row.agentUserId,
      text,
      channel,
      autonomyMode: autonomy(config!),
      humanBehavior: v2HumanBehavior(config!),
      // Responsável humano que ainda não falou não barra o passo.
      bypassAssignee: data.conv!.assigned_to_id !== row.agentUserId,
    });
  };
  const turnLog = (reply: string | undefined, executed: Array<{ action: { type: string; [k: string]: unknown }; ok: boolean }>, extra: { handoff?: boolean; closed?: boolean; owner?: "agente" | "pessoa"; error?: string } = {}) =>
    logV2Turn({
      organizationId: row.organizationId,
      conversationId: row.conversationId,
      agentId: row.agentId,
      inboundText: "",
      crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
      prompt: row.kind === "scheduled" ? "scheduled_send" : "followup",
      ...(reply ? { reply } : {}),
      executedActions: executed as never,
      discardedActions: [],
      handoff: extra.handoff === true,
      ...(extra.error ? { error: extra.error } : {}),
      ...(extra.closed ? { closed: true } : {}),
      latencyMs: Date.now() - startedAt.getTime(),
      inputTokens: 0,
      outputTokens: 0,
      owner: extra.owner ?? "agente",
      stage: extra.closed ? "closed" : "active",
    }).catch(() => undefined);

  // "No fim" da régua.
  if (isEnd && seq?.onEnd) {
    return runEndAction(row, config, seq, data.conv.status, decision.via === "text", decision.reopen, vars, sendText, turnLog, traceStep);
  }

  if (decision.via === "text") {
    let text: string;
    if (row.kind === "scheduled" || step?.mode === "generated") {
      const written = await writeAgendaMessage(config, row.agentId, row.conversationId, purpose, run?.usage);
      const fallback = row.kind === "scheduled"
        ? config.scheduling?.fallbackMessage?.trim() || SCHEDULE_FALLBACK_MESSAGE
        : step?.message?.trim() || FOLLOWUP_STEP_FALLBACK_MESSAGE;
      text = written ?? renderMessage(fallback, vars, defaultFormatter());
      if (!written) traceStep("agenda", "Texto escrito pelo agente indisponível ou com dado → texto fixo");
    } else {
      text = renderMessage(step?.message?.trim() || FOLLOWUP_STEP_FALLBACK_MESSAGE, vars, defaultFormatter());
    }
    traceStep("agenda", `${label} → texto (dentro da janela de 24 h${channel === "baileys" ? " / WhatsApp QR" : ""})`);
    const held = await recheckBeforeSend("text");
    if (held) return held;
    const res = await sendText(text);
    if (!res.sent) {
      await finish(row.id, "FAILED", { outcome: "send_failed", lastError: res.reason ?? "não enviado" });
      await recordSend("text", null, "objective_pending", false);
      await turnLog(undefined, [{ action: { type: "send_message", agenda: row.kind }, ok: false }]);
      return "failed";
    }
    const messageId = await lastAgentMessageId(row.conversationId, row.agentUserId, startedAt);
    await finish(row.id, "SENT", { sentVia: "text", sentMessageId: messageId });
    await recordSend("text", messageId, "objective_pending", true);
    if (decision.reopen) await reopenForAgent(row);
    await turnLog(text, [{ action: { type: "send_message", agenda: row.kind }, ok: true }]);
    return "sent";
  }

  // Fora das 24 h (Meta): modelo aprovado.
  const candidates = templateCandidates({ step, autoSend: config.autoSend, agentTemplates: await agentTemplates(row.organizationId).catch(() => []) });
  const chosen = await chooseTemplate(config, row.agentId, candidates, purpose);
  if (!chosen) {
    return handleNoTemplate(row, config, label, purpose, turnLog, traceStep);
  }
  traceStep("agenda", `${label} → modelo "${chosen.name}" (fora da janela de 24 h; ${candidates.length} candidato(s))`);
  const heldTpl = await recheckBeforeSend("template");
  if (heldTpl) return heldTpl;
  const { sendV2WhatsappTemplate } = await import("./actions");
  const res = await sendV2WhatsappTemplate({
    proactiveOrigin: "agenda",
    conversationId: row.conversationId,
    contactId: row.contactId,
    agentUserId: row.agentUserId,
    templateName: chosen.name,
    languageCode: chosen.language,
    bodyVariables: chosen.variables.map((v) => renderMessage(v, vars, defaultFormatter())),
  });
  if (!res.ok && res.error === PROACTIVE_SENDS_STOPPED_CODE) {
    // Kill switch acionado entre a leitura e o Graph: o laço reagenda.
    throw new ProactiveSendHeldError("agenda", "stopped");
  }
  if (!res.ok) {
    await finish(row.id, "FAILED", { outcome: "send_failed", templateName: chosen.name, lastError: res.error });
    await recordSend("template", null, "objective_pending", false);
    await turnLog(undefined, [{ action: { type: "send_whatsapp_template", templateName: chosen.name, agenda: row.kind }, ok: false }]);
    return "failed";
  }
  await finish(row.id, "SENT", { sentVia: "template", templateName: chosen.name, sentMessageId: res.messageId });
  await recordSend("template", res.messageId ?? null, "objective_pending", true);
  if (decision.reopen) await reopenForAgent(row);
  await turnLog(undefined, [{ action: { type: "send_whatsapp_template", templateName: chosen.name, agenda: row.kind }, ok: true }]);
  return "sent";
}

type TurnLogFn = (reply: string | undefined, executed: Array<{ action: { type: string; [k: string]: unknown }; ok: boolean }>, extra?: { handoff?: boolean; closed?: boolean; owner?: "agente" | "pessoa"; error?: string }) => Promise<unknown>;
type TraceFn = (step: string, detail: string) => void;

/** Título fixo da tarefa da agenda: com ele, passos seguintes da mesma conversa reaproveitam a tarefa aberta. */
export const AGENDA_TASK_TITLE = "Retomada não enviada: fora da janela de 24 h e sem modelo";

/** Fora das 24 h sem modelo possível: tarefa para a equipe (padrão), transferência ou só o registro. */
async function handleNoTemplate(row: AgendaRow, config: V2AgentConfig, label: string, purpose: string, turnLog: TurnLogFn, traceStep: TraceFn): Promise<DispatchResult> {
  const mode = config.autoSend?.noTemplate ?? "task";
  traceStep("agenda", `${label}: fora da janela de 24 h e sem modelo da Meta → ${mode === "task" ? "tarefa para a equipe" : mode === "handoff" ? "transferência" : "só registro"}`);
  // A falha da ação não muda o destino da linha (nada foi enviado), mas fica
  // registrada: na linha (`lastError`), no log do turno (`ok: false`) e no log.
  let actionError: string | null = null;
  let deduped = false;
  try {
    if (mode === "task") {
      const { createAgentTask } = await import("./agent-task");
      // Uma tarefa aberta por contato e agente: o passo seguinte da régua
      // (ou outra retomada) não empilha tarefa igual enquanto a equipe não
      // concluir a primeira.
      const task = await createAgentTask({
        contactId: row.contactId,
        dealId: row.dealId,
        agentUserId: row.agentUserId,
        destination: config.handoff?.defaultDestination,
        type: "TASK",
        title: AGENDA_TASK_TITLE,
        content: `${label} não enviada pelo agente: fora da janela de 24 h do WhatsApp e sem modelo aprovado.${purpose ? ` Motivo: ${purpose}` : ""}`,
      });
      deduped = task.deduped === true;
      if (deduped) traceStep("agenda", `${label}: já existe tarefa aberta para este contato — não cria outra`);
    } else if (mode === "handoff") {
      const { simpleHandoff } = await import("./handoff");
      const { handoffTurnRecord, handoffSlaMinutes, HANDOFF_FAILED } = await import("./handoff-outcome");
      const { handoffRoutingOptions } = await import("./handoff-options");
      const { upsertV2ConversationState } = await import("./state");
      const outcome = await simpleHandoff({
        conversationId: row.conversationId,
        contactId: row.contactId,
        dealId: row.dealId ?? undefined,
        destination: config.handoff.defaultDestination,
        ...handoffRoutingOptions(config, config.handoff.defaultDestination),
        moveToStageId: config.handoff?.moveToStageId,
      });
      const slaMinutes = handoffSlaMinutes(config, config.handoff.defaultDestination, outcome);
      await upsertV2ConversationState({
        organizationId: row.organizationId, conversationId: row.conversationId, agentId: row.agentId,
        owner: handoffTurnRecord(outcome).owner, ...(slaMinutes ? { handoffSla: { minutes: slaMinutes } } : {}),
      });
      // Rota que falhou não vira "ok": o registro e o estado da linha mostram a falha.
      if (!outcome.ok) actionError = HANDOFF_FAILED;
    }
  } catch (err) {
    actionError = err instanceof Error ? err.message : String(err);
    log.error({ id: row.id, organizationId: row.organizationId, mode, err: actionError }, "[ai-v2 agenda] sem modelo: ação falhou");
  }
  await finish(row.id, "SKIPPED", {
    outcome: "no_template",
    lastError: actionError ? `${mode === "task" ? "tarefa não criada" : "transferência falhou"}: ${actionError}` : null,
  });
  const handedOff = mode === "handoff" && !actionError;
  await turnLog(undefined, [{ action: { type: mode === "task" ? "create_activity" : mode === "handoff" ? "handoff" : "no_reply", agenda: row.kind, ...(actionError ? { error: actionError } : {}), ...(deduped ? { deduped: true } : {}) }, ok: !actionError }], handedOff ? { handoff: true, owner: "pessoa" } : mode === "handoff" && actionError === "handoff_failed" ? { error: "handoff_failed" } : {});
  return "skipped";
}

/** Só para teste de integração: a saída "sem modelo" isolada do resto do despacho. */
export const handleNoTemplateForTest = handleNoTemplate;

/** O que acontece depois do último passo sem resposta. */
async function runEndAction(
  row: AgendaRow,
  config: V2AgentConfig,
  seq: V2FollowUpSequence,
  convStatus: string,
  canText: boolean,
  reopen: boolean,
  vars: Record<string, unknown>,
  sendText: (text: string) => Promise<{ sent: boolean; reason?: string }>,
  turnLog: TurnLogFn,
  traceStep: TraceFn,
): Promise<DispatchResult> {
  const end = seq.onEnd!;
  traceStep("agenda", `Follow-up "${seq.name || seq.id}" terminou sem resposta → ${end.action}`);
  let reply: string | undefined;
  const executed: Array<{ action: { type: string; [k: string]: unknown }; ok: boolean }> = [];
  let endHandoff: { ok: boolean; owner: "agente" | "pessoa" } | null = null;
  try {
    const message = end.message?.trim() ? renderMessage(end.message, vars, defaultFormatter()) : "";
    if (end.action === "close") {
      if (convStatus !== "RESOLVED") {
        if (message && canText && (await sendText(message)).sent) reply = message;
        const { closeState } = await import("./engine");
        await closeState(row.organizationId, row.conversationId, row.agentId, row.dealId ?? undefined, config, undefined, "inactivity", row.contactId, {}, null);
      }
      executed.push({ action: { type: "close_conversation" }, ok: true });
    } else if (end.action === "handoff") {
      if (reopen) await reopenForAgent(row);
      if (message && canText && (await sendText(message)).sent) reply = message;
      const { simpleHandoff } = await import("./handoff");
      const { handoffTurnRecord, handoffSlaMinutes, HANDOFF_FAILED } = await import("./handoff-outcome");
      const { handoffRoutingOptions } = await import("./handoff-options");
      const { upsertV2ConversationState } = await import("./state");
      const destination = end.destination?.type ? end.destination : config.handoff.defaultDestination;
      const outcome = await simpleHandoff({
        conversationId: row.conversationId,
        contactId: row.contactId,
        dealId: row.dealId ?? undefined,
        destination,
        ...handoffRoutingOptions(config, destination),
        moveToStageId: config.handoff?.moveToStageId,
      });
      const slaMinutes = handoffSlaMinutes(config, destination, outcome);
      await upsertV2ConversationState({
        organizationId: row.organizationId, conversationId: row.conversationId, agentId: row.agentId,
        owner: handoffTurnRecord(outcome).owner, ...(slaMinutes ? { handoffSla: { minutes: slaMinutes } } : {}),
      });
      endHandoff = { ok: outcome.ok, owner: handoffTurnRecord(outcome).owner };
      executed.push(outcome.ok
        ? { action: { type: "handoff", destination }, ok: true }
        : { action: { type: "handoff", destination, error: HANDOFF_FAILED }, ok: false });
    } else if (end.action === "move_stage" && end.stageId && row.dealId) {
      const { prisma } = await import("@/lib/prisma");
      const { updateDeal } = await import("@/services/deals");
      const before = await prisma.deal.findUnique({ where: { id: row.dealId }, select: { stageId: true } });
      await updateDeal(row.dealId, { stageId: end.stageId });
      if (before?.stageId !== end.stageId) {
        const { notifyDealStageChanged } = await import("@/services/automation-triggers");
        void notifyDealStageChanged(row.dealId, before?.stageId, end.stageId, { contactId: row.contactId, depth: 0 });
      }
      executed.push({ action: { type: "move_stage", stageId: end.stageId }, ok: true });
    } else if (end.action === "add_tag" && end.tag) {
      const { applyExistingTagToContact } = await import("@/services/tags");
      const ok = await applyExistingTagToContact({ contactId: row.contactId, tagName: end.tag, source: "ai-v2" });
      executed.push({ action: { type: "add_tag", tag: end.tag }, ok: ok === true });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await finish(row.id, "FAILED", { outcome: "send_failed", lastError: msg });
    log.warn({ id: row.id, err: msg }, "[ai-v2 agenda] fim da régua falhou");
    return "failed";
  }
  await finish(row.id, "SENT", { sentVia: "action" });
  await turnLog(reply, executed, {
    handoff: end.action === "handoff" && endHandoff?.ok !== false,
    closed: end.action === "close",
    owner: end.action === "handoff" ? (endHandoff?.owner ?? "pessoa") : "agente",
    ...(endHandoff?.ok === false ? { error: "handoff_failed" } : {}),
  });
  return "sent";
}

/** Uma passada da agenda. */
export async function processAgendaV2(now: Date = new Date()): Promise<{ planned: number; sent: number; cancelled: number }> {
  if (!(await agendaTableReady())) return { planned: 0, sent: 0, cancelled: 0 };
  await failStaleSending(now).catch((err) => log.warn({ err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] lease falhou"));
  const planned = await planFollowUpsV2(now).catch((err) => {
    log.warn({ err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] planejamento falhou");
    return 0;
  });
  const due = await listDue(now);
  let sent = 0;
  let cancelled = 0;
  if (due.length === 0) return { planned, sent, cancelled };
  const { withSystemContext } = await import("@/lib/webhook-context");
  const { runWithV2Trace } = await import("./trace");
  const { checkProactiveSend, isProactiveSendHeldError, noteProactiveHoldExpired, proactiveHoldExpired, readProactiveHoldLimitMs, withProactiveSendScope } =
    await import("@/lib/proactive-send-guard");
  for (const row of due) {
    if (!(await claimAgendaRow(row.id))) continue;
    // Kill switch de envio proativo (E0.1): retida, a linha volta a PENDING
    // e é relida na próxima janela; nada é cancelado nem enviado.
    // Validade (E0.1): retida além do prazo é cancelada e registrada, nunca
    // enviada atrasada — nem na passada que se segue à retirada da chave.
    const since = agendaHoldSince(row);
    const gate = await checkProactiveSend({ organizationId: row.organizationId, origin: "agenda" });
    const expired = gate.allowed
      ? since !== null && now.getTime() - since.getTime() > (await readProactiveHoldLimitMs(row.organizationId))
      : proactiveHoldExpired(gate, since ?? now, now.getTime());
    if (expired) {
      noteProactiveHoldExpired("agenda", gate.allowed ? "stopped" : gate.reason, row.organizationId);
      await finish(row.id, "CANCELLED", { outcome: "proactive_hold_expired", lastError: "retida pelo kill switch além da validade; não enviada" }).catch(() => undefined);
      cancelled++;
      continue;
    }
    if (!gate.allowed) {
      await holdAgendaRow(row.id, new Date(now.getTime() + AGENDA_PROACTIVE_HOLD_MS), since ?? now).catch(() => undefined);
      continue;
    }
    try {
      const r = await withSystemContext(row.organizationId, () =>
        withProactiveSendScope("agenda", () => runWithV2Trace(() => dispatchAgendaRow(row, now)), row.organizationId),
      );
      if (r === "sent") sent++;
      if (r === "cancelled") cancelled++;
    } catch (err) {
      if (isProactiveSendHeldError(err)) {
        // Acionado durante o despacho: retém em vez de marcar falha.
        await holdAgendaRow(row.id, new Date(now.getTime() + AGENDA_PROACTIVE_HOLD_MS), since ?? now).catch(() => undefined);
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ id: row.id, err: msg }, "[ai-v2 agenda] envio falhou");
      await finish(row.id, "FAILED", { outcome: "send_failed", lastError: msg }).catch(() => undefined);
    }
  }
  if (planned + sent + cancelled > 0) log.info({ planejados: planned, enviados: sent, cancelados: cancelled }, "[ai-v2 agenda] resumo");
  return { planned, sent, cancelled };
}
