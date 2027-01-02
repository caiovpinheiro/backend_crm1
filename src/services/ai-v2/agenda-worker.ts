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
import type { V2AgentConfig, V2FollowUpSequence } from "@/lib/ai-v2/types";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import { exitMarkActive, exitMarkActiveSql, readGatewayState } from "@/services/ai-gateway/conv-state";
import { contactStopState } from "@/services/ai-gateway/switch";
import {
  AGENDA_SENDING_LEASE_MS,
  AGENT_CLOSE_REASONS,
  FOLLOWUP_STEP_FALLBACK_MESSAGE,
  RESUME_DEFAULT_GAP_MIN,
  RESUME_EVENT_GAP_CAP_MIN,
  RESUME_TURN_DEFER_MS,
  SCHEDULE_FALLBACK_MESSAGE,
  agendaTimezone,
  decideAgendaSend,
  followUpKey,
  formatWhen,
  isNoiseInbound,
  isOptOut,
  matchSequence,
  planFollowUp,
  rankTemplates,
  resumeTextProblem,
  sortedSteps,
  templateCandidates,
  type AgendaKind,
  type AgendaOutcome,
  type AgendaRowLite,
  type AgentTemplateRow,
  type TemplateCandidate,
} from "./agenda";
import { PROACTIVE_SENDS_STOPPED_CODE, ProactiveSendHeldError } from "@/lib/proactive-send-guard";
import { mayClaim } from "@/services/ai-gateway/claims-gate";
import type { ResumeFacts, StopPoint } from "./resume-context";

const log = getLogger("ai-v2.agenda");

const DAY_MS = 24 * 60 * 60 * 1000;
/** Âncora mais velha que isto não entra no planejamento (passos ≤ 30 dias + "no fim" ≤ 30 dias). */
const PLAN_LOOKBACK_DAYS = 62;
/** Passada leve: relê o que mudou desde a última passada, com esta sobra. */
const PLAN_RECENT_OVERLAP_MS = 15 * 60_000;
/** Teto de conversas por passada. Bateu no teto: pode ter sobrado, e a próxima é completa. */
const PLAN_LIMIT = 300;
/** Passada completa que falhou: nova tentativa só depois disto (a leve segue). */
const PLAN_FULL_RETRY_MS = 5 * 60_000;

/** Intervalo entre passadas completas (padrão 1 h). `0` = toda passada é completa. */
function planFullPassMs(): number {
  const raw = process.env.AI_V2_AGENDA_FULL_PASS_MS?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : 60 * 60_000;
}

/** Estado do planejamento neste processo: quem reinicia começa pela completa. */
const planState = { nextFullAt: 0, lastOkAt: null as number | null, sequences: new Set<string>() };

export function resetAgendaPlanStateForTest(): void {
  planState.nextFullAt = 0;
  planState.lastOkAt = null;
  planState.sequences = new Set();
}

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
  kind: AgendaKind;
  sequenceId: string | null;
  stepIndex: number | null;
  anchorMessageId: string | null;
  dealId: string | null;
  dealStageIdAtCreate: string | null;
  dueAt: Date;
  reason: string | null;
  resumeContext: string | null;
  createdAt: Date;
  anchorAt?: Date | null;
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
} = {}): Promise<number> {
  return db.$executeRawUnsafe(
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
  const d = new Date(v.slice(HOLD_MARK.length).split(";")[0]);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Retenção por leitura da etiqueta de parar que falhou (só existe com o gateway ligado): a marca leva este sufixo; a do kill switch não. */
const STOP_READ_HOLD_SUFFIX = ";stop_tag_unreadable";
function heldByStopRead(row: Pick<AgendaRow, "lastError">): boolean {
  const v = row.lastError ?? "";
  return v.startsWith(HOLD_MARK) && v.endsWith(STOP_READ_HOLD_SUFFIX);
}

/** SENDING → PENDING com novo horário, guardando quando a retenção começou. */
async function holdAgendaRow(id: string, at: Date, since: Date, stopRead = false): Promise<void> {
  // raw-sql-revisado: worker de sistema sem contexto de org; atualiza por id a própria linha já lida em listDue (mesmo padrão de reschedule), sem dado pessoal
  await db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends" SET "status" = 'PENDING', "dueAt" = $2, "lastError" = $3, "updatedAt" = now()
      WHERE "id" = $1 AND "status" = 'SENDING'`,
    id,
    at,
    `${HOLD_MARK}${since.toISOString()}${stopRead ? STOP_READ_HOLD_SUFFIX : ""}`,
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

/** Adiamento normal (janela, teto diário) de linha retida pela leitura da etiqueta: a marca sai, para a linha não vencer cedo por um atraso que já acabou. */
async function rescheduleClearingStopReadMark(id: string, at: Date): Promise<void> {
  // raw-sql-revisado: worker de sistema sem contexto de org; atualiza por id a própria linha já lida em listDue (mesmo padrão de reschedule), sem dado pessoal
  await db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends" SET "status" = 'PENDING', "dueAt" = $2, "lastError" = NULL, "updatedAt" = now()
      WHERE "id" = $1 AND "status" = 'SENDING'`,
    id,
    at,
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
  const events = await failStaleEvents(now);
  return events + await db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends"
        SET "status" = 'FAILED', "outcome" = 'interrupted', "lastError" = 'envio interrompido; não reenviado', "updatedAt" = now()
      WHERE "status" = 'SENDING' AND "updatedAt" < $1`,
    new Date(now.getTime() - AGENDA_SENDING_LEASE_MS),
  );
}

/** Evento interrompido no meio do envio: além de FAILED, vira tarefa (pode ter saído ou não). */
async function failStaleEvents(now: Date): Promise<number> {
  // raw-sql-revisado: worker de sistema cross-tenant; muda só linhas da própria agenda paradas em SENDING e devolve cada uma com a sua organização, usada na tarefa; lê motivo/resposta (pode ter dado pessoal) para a tarefa da mesma org
  const rows = await db.$queryRawUnsafe<AgendaRow[]>(
    `UPDATE "ai_v2_scheduled_sends" /* stale_events */
        SET "status" = 'FAILED', "outcome" = 'interrupted', "lastError" = 'envio interrompido; não reenviado', "updatedAt" = now()
      WHERE "kind" = 'event' AND "status" = 'SENDING' AND "updatedAt" < $1
      RETURNING "id","organizationId","conversationId","contactId","agentId","agentUserId","kind","dealId","dueAt","reason","resumeContext","createdAt"`,
    new Date(now.getTime() - AGENDA_SENDING_LEASE_MS),
  );
  for (const row of rows) await taskForUnsentEvent(row, "interrupted");
  return rows.length;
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

type PlanAgent = { userId: string; organizationId: string; sequences: string };

/** Agentes v2 ativos com régua, e a impressão da régua (mudou → passada completa). */
async function listPlanAgents(): Promise<PlanAgent[]> {
  // raw-sql-revisado: worker de sistema cross-tenant (como a consulta de candidatos logo abaixo); lê só id do usuário, org e o hash da régua dos agentes, sem dado pessoal
  return db.$queryRawUnsafe<PlanAgent[]>(
    `SELECT "userId", "organizationId", md5(("simpleConfig"->'followUpSequences')::text) AS sequences FROM "ai_agent_configs"
      WHERE "active" = true AND "engine" = 'simple'
        AND jsonb_typeof("simpleConfig"->'followUpSequences') = 'array'
        AND jsonb_array_length("simpleConfig"->'followUpSequences') > 0`,
  );
}

/**
 * Conversas em que algo mudou desde `since` e que por isso podem ter entrado
 * na régua: mensagem do agente, conversa alterada (responsável, status),
 * negócio do contato alterado (etapa, reabertura) ou passo da régua que saiu
 * de aberto. Só ids: quem decide é `listPlanCandidates`.
 */
async function listRecentlyChangedConversations(agents: PlanAgent[], since: Date): Promise<string[]> {
  // raw-sql-revisado: worker de sistema cross-tenant; restrito às orgs dos agentes com régua e devolve só ids de conversa, sem dado pessoal
  const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT m."conversationId" AS id FROM "messages" m
      WHERE m."aiAgentUserId" = ANY($2::text[]) AND m."createdAt" > $1::timestamptz
     UNION
     SELECT c."id" FROM "conversations" c
      WHERE c."organizationId" = ANY($3::text[]) AND c."updatedAt" > $1::timestamptz
     UNION
     SELECT c."id" FROM "deals" d
       JOIN "conversations" c ON c."contactId" = d."contactId" AND c."organizationId" = d."organizationId"
      WHERE d."organizationId" = ANY($3::text[]) AND d."updatedAt" > $1::timestamptz
     UNION
     SELECT x."conversationId" FROM "ai_v2_scheduled_sends" x
      WHERE x."organizationId" = ANY($3::text[]) AND x."kind" = 'followup' AND x."updatedAt" > $1::timestamptz`,
    since,
    [...new Set(agents.map((a) => a.userId))],
    [...new Set(agents.map((a) => a.organizationId))],
  );
  return rows.map((r) => r.id);
}

/** Agente com `resume` também retoma depois de mensagem de automação (segunda consulta, só para eles). */
async function listAllPlanCandidates(now: Date, agents: PlanAgent[], conversationIds: string[] | null): Promise<PlanCandidate[]> {
  const own = await listPlanCandidates(now, agents, conversationIds);
  // Falha só da parte de quem tem `resume` não derruba o planejamento dos demais.
  try {
    const resume = new Set((await listResumeAgents()).map((a) => a.userId));
    const withResume = agents.filter((a) => resume.has(a.userId));
    if (withResume.length === 0) return own;
    return [...own, ...(await listPlanCandidates(now, withResume, conversationIds, true))];
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] âncora de automação falhou; segue sem ela");
    return own;
  }
}

/**
 * Candidatas desta passada. A cada minuto, a leve: só o que mudou desde a
 * última passada que deu certo (com sobra). A completa, que relê 62 dias,
 * roda no início do processo, a cada hora e quando a régua de um agente é
 * ligada ou alterada; é a rede de segurança do que a leve não enxerga. Se a
 * completa falha, a leve continua nas passadas seguintes.
 */
async function nextPlanCandidates(now: Date): Promise<PlanCandidate[]> {
  const agents = await listPlanAgents();
  const sequences = new Set(agents.map((a) => `${a.userId}:${a.sequences}`));
  const changed = [...sequences].some((k) => !planState.sequences.has(k));
  planState.sequences = sequences;
  if (agents.length === 0) return [];

  const at = now.getTime();
  if (changed || at >= planState.nextFullAt) {
    planState.nextFullAt = at + Math.min(PLAN_FULL_RETRY_MS, planFullPassMs());
    const all = await listAllPlanCandidates(now, agents, null);
    planState.nextFullAt = all.length >= PLAN_LIMIT ? at : at + planFullPassMs();
    planState.lastOkAt = at;
    return all;
  }
  const ids = await listRecentlyChangedConversations(agents, new Date((planState.lastOkAt ?? at) - PLAN_RECENT_OVERLAP_MS));
  const recent = ids.length > 0 ? await listAllPlanCandidates(now, agents, ids) : [];
  if (recent.length >= PLAN_LIMIT) planState.nextFullAt = at;
  planState.lastOkAt = at;
  return recent;
}

/**
 * Conversas em que a régua pode andar: agente v2 com régua configurada, a
 * última mensagem é do agente, o cliente não respondeu depois, o ticket
 * está aberto (com o agente, sem responsável ou com uma pessoa que ainda
 * não escreveu depois dele — a última mensagem é do agente) ou encerrado
 * pelo próprio agente, e é o ticket mais recente do contato. Outro agente
 * de IA com a conversa: fora. Sem passo aberto (PENDING/SENDING).
 *
 * Custo: só olha as conversas das orgs dos agentes com régua e cuja última
 * saída é de um deles. Mesmo assim, sem `conversationIds` relê 62 dias dessas
 * orgs (~3 s em 12/2026); com a lista, só as conversas dela (milissegundos).
 * Os critérios são os mesmos nos dois casos: é uma consulta só.
 */
async function listPlanCandidates(now: Date, agents: PlanAgent[], conversationIds: string[] | null, automation = false): Promise<PlanCandidate[]> {
  const agentUserIds = [...new Set(agents.map((a) => a.userId))];
  const orgIds = [...new Set(agents.map((a) => a.organizationId))];
  return db.$queryRawUnsafe<PlanCandidate[]>(
    `SELECT c."id" AS conversation_id, c."organizationId" AS organization_id, c."contactId" AS contact_id,
            ${automation ? `u."id"` : `last_out."aiAgentUserId"`} AS agent_user_id, a."id" AS agent_config_id, a."simpleConfig" AS simple_config,
            c."lastInboundAt" AS last_inbound_at, last_out."id" AS last_out_id, last_out."createdAt" AS last_out_at,
            d."id" AS deal_id, d."stageId" AS deal_stage_id, st."name" AS stage_name, p."name" AS pipeline_name
       FROM "conversations" c
       LEFT JOIN "ai_simple_conversation_states" s ON s."conversationId" = c."id"
       JOIN LATERAL (
         SELECT m."id", m."createdAt", m."aiAgentUserId"${automation ? `, m."authorType"` : ""} FROM "messages" m
          WHERE m."conversationId" = c."id" AND m."direction" = 'out'
            AND COALESCE(m."isPrivate", false) = false AND m."messageType" <> 'note'
          ORDER BY m."createdAt" DESC LIMIT 1
       ) last_out ON true
       ${automation
         // Última saída não é de agente: vale o responsável; sem responsável, o último agente que falou.
         ? `JOIN "users" u ON u."type" = 'AI' AND u."id" = COALESCE(c."assignedToId", (
              SELECT m2."aiAgentUserId" FROM "messages" m2
               WHERE m2."conversationId" = c."id" AND m2."direction" = 'out' AND m2."aiAgentUserId" IS NOT NULL
               ORDER BY m2."createdAt" DESC LIMIT 1))`
         : `JOIN "users" u ON u."id" = last_out."aiAgentUserId" AND u."type" = 'AI'`}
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
        AND c."organizationId" = ANY($3::text[])
        AND ${automation ? `u."id"` : `last_out."aiAgentUserId"`} = ANY($4::text[])${conversationIds ? `
        AND c."id" = ANY($5::text[])` : ""}
        AND c."updatedAt" > $1::timestamptz - make_interval(days => ${PLAN_LOOKBACK_DAYS})
        ${automation
          // Automação só serve de âncora até 24 h depois da pessoa, e sem fala da equipe desde então.
          ? `AND last_out."authorType" = 'bot' AND last_out."aiAgentUserId" IS NULL /* resume_anchor */
        AND c."lastInboundAt" IS NOT NULL AND c."lastInboundAt" <= last_out."createdAt"
        AND last_out."createdAt" <= c."lastInboundAt" + interval '24 hours'
        AND NOT EXISTS (
          SELECT 1 FROM "messages" h
           WHERE h."conversationId" = c."id" AND h."direction" = 'out' AND h."authorType" = 'human'
             AND COALESCE(h."isPrivate", false) = false AND h."createdAt" > c."lastInboundAt")`
          : `AND (c."assignedToId" IS NULL OR c."assignedToId" = last_out."aiAgentUserId" OR assignee."type" IS DISTINCT FROM 'AI')
        AND (c."lastInboundAt" IS NULL OR c."lastInboundAt" <= last_out."createdAt")`}
        AND (NOT ${exitMarkActiveSql("s", "c")}
          OR (a."simpleConfig"->'resume'->>'enabled' = 'true' AND a."simpleConfig"->'resume'->'afterSpaceMinutes' IS NOT NULL
            AND s."collectedVariables"->'gateway'->'exit'->>'kind' = 'space'))
        AND (c."status" <> 'RESOLVED'
          OR (s."stage" = 'closed' AND s."closeReason" = ANY($2::text[])))
        AND NOT EXISTS (
          SELECT 1 FROM "ai_v2_scheduled_sends" x
           WHERE x."conversationId" = c."id" AND x."kind" = 'followup' AND x."status" IN ('PENDING','SENDING'))
        AND NOT EXISTS (
          SELECT 1 FROM "conversations" c2
           WHERE c2."contactId" = c."contactId" AND c2."id" <> c."id" AND c2."createdAt" > c."createdAt")
      ORDER BY last_out."createdAt" DESC
      LIMIT ${PLAN_LIMIT}`,
    now,
    [...AGENT_CLOSE_REASONS],
    orgIds,
    agentUserIds,
    ...(conversationIds ? [conversationIds] : []),
  );
}

/**
 * O cliente escreveu depois da âncora: o passo (ou o "no fim") ainda pendente
 * dela não vale mais. Cancelado já nesta passada, e não só quando vencer:
 * uma linha aberta por conversa barra o planejamento da âncora nova.
 */
async function cancelRepliedFollowUps(): Promise<number> {
  // raw-sql-revisado: worker de sistema cross-tenant; só muda o estado de linhas PENDING da própria agenda, casando conversa e org, sem dado pessoal
  return db.$executeRawUnsafe(
    `UPDATE "ai_v2_scheduled_sends" x
        SET "status" = 'CANCELLED', "outcome" = 'client_replied', "cancelledAt" = now(), "updatedAt" = now()
       FROM "conversations" c
      WHERE c."id" = x."conversationId" AND c."organizationId" = x."organizationId"
        AND x."kind" = 'followup' AND x."status" = 'PENDING' AND c."lastInboundAt" > x."anchorAt"`,
  );
}

type FollowUpRowDb = AgendaRowLite & { anchorAt: Date | null; sentMessageId: string | null };

async function followUpRowsSince(conversationId: string, since: Date | null): Promise<FollowUpRowDb[]> {
  return db.$queryRawUnsafe<FollowUpRowDb[]>(
    `SELECT "stepIndex", "status", "outcome", "anchorMessageId", "anchorAt", "sentAt", "dueAt", "sentMessageId", "sequenceId", "sentVia"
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

async function insertFollowUpRow(c: PlanCandidate, seq: V2FollowUpSequence, anchor: { id: string; at: Date }, stepIndex: number, dueAt: Date, skipped: boolean): Promise<void> {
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
    skipped ? "SKIPPED" : "PENDING",
    skipped ? "late" : null,
    skipped ? new Date() : null,
    followUpKey(c.conversation_id, seq.id, anchor.id, stepIndex),
  );
}

export async function planFollowUpsV2(now: Date): Promise<number> {
  await cancelRepliedFollowUps().catch((err) => log.warn({ err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] cancelamento de passos respondidos falhou"));
  const candidates = await nextPlanCandidates(now);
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
      let resume: { minGapMinutes: number; askedTimeAfterMin?: number } | undefined;
      if (config.resume?.enabled) {
        if (await onlyNoiseInbound(c.conversation_id)) continue;
        const state = await readResumeState({
          organizationId: c.organization_id, conversationId: c.conversation_id, contactId: c.contact_id,
          agentUserId: c.agent_user_id, dealId: c.deal_id, config, kind: "followup",
        });
        if (state.block) continue;
        const after = config.resume.afterSpaceMinutes;
        if (state.spaceMark && !after) continue;
        resume = {
          minGapMinutes: config.autoSend?.minGapMinutes ?? RESUME_DEFAULT_GAP_MIN,
          ...(state.askedTime && after ? { askedTimeAfterMin: after } : {}),
        };
      }
      const plan = planFollowUp({
        ...(resume ? { resume } : {}),
        sequence: seq,
        anchorMessageId: anchor.id,
        anchorAt: anchor.at,
        rows,
        now,
        window: config.autoSend?.sendWindow,
        timeZone: agendaTimezone(config),
      });
      if (plan.action === "none") continue;
      await insertFollowUpRow(c, seq, anchor, plan.stepIndex, plan.dueAt ?? now, plan.action === "skip");
      if (plan.action === "plan") planned++;
    } catch (err) {
      log.warn({ conv: c.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] planejamento falhou");
    }
  }
  return planned;
}

// ───────────────────────── retomada com contexto (`resume`) ─────────────────────────

type ResumeAgent = { userId: string; organizationId: string };

/** Agentes ativos com `resume` ligado. */
async function listResumeAgents(): Promise<ResumeAgent[]> {
  // raw-sql-revisado: worker de sistema cross-tenant; lê só id do usuário e org dos agentes, sem dado pessoal
  return db.$queryRawUnsafe<ResumeAgent[]>(
    `SELECT "userId", "organizationId" FROM "ai_agent_configs" /* resume_agents */
      WHERE "active" = true AND "engine" = 'simple' AND "simpleConfig"->'resume'->>'enabled' = 'true'`,
  );
}

type ResumeTarget = {
  organizationId: string;
  conversationId: string;
  contactId: string;
  agentUserId: string;
  dealId: string | null;
  config: V2AgentConfig;
  kind: AgendaKind;
  rowId?: string;
};

type ResumeState = { block: AgendaOutcome | null; askedTime: boolean; spaceMark: boolean };

/**
 * O que suspende a retomada agora, lido do banco. Vale no planejamento, no
 * disparo e na reconferência. Retorno combinado, dúvida e sinal só suspendem
 * a régua; pessoa da equipe responsável suspende tudo, fila só a régua.
 */
async function readResumeState(t: ResumeTarget): Promise<ResumeState> {
  // raw-sql-revisado: worker de sistema sem contexto de org; conversa por id E organizationId da linha; lê collectedVariables (pode ter dado pessoal) só para as marcas do gateway, sem gravar nem registrar
  const [r] = await db.$queryRawUnsafe<Array<{
    assigned_to_id: string | null; assigned_to_type: string | null; owner: string | null; vars: unknown; last_inbound_at: Date | null;
    queued: boolean | null; scheduled: boolean | null; open_question: boolean | null;
  }>>(
    `SELECT c."assignedToId" AS assigned_to_id, u."type"::text AS assigned_to_type, s."owner", s."collectedVariables" AS vars, c."lastInboundAt" AS last_inbound_at,
            EXISTS (SELECT 1 FROM "distribution_pending" p WHERE p."conversationId" = c."id" AND p."organizationId" = c."organizationId" AND p."status" = 'PENDING') AS queued,
            EXISTS (SELECT 1 FROM "ai_v2_scheduled_sends" x WHERE x."conversationId" = c."id" AND x."kind" = 'scheduled' AND x."status" IN ('PENDING','SENDING') AND x."id" <> $3) AS scheduled,
            EXISTS (SELECT 1 FROM "activities" t WHERE t."organizationId" = c."organizationId" AND t."completed" = false
                      AND COALESCE(s."collectedVariables"->'gateway'->'openQuestions', '[]'::jsonb) ? t."id") AS open_question
       FROM "conversations" c /* resume_state */
       LEFT JOIN "users" u ON u."id" = c."assignedToId"
       LEFT JOIN "ai_simple_conversation_states" s ON s."conversationId" = c."id"
      WHERE c."id" = $1 AND c."organizationId" = $2`,
    t.conversationId,
    t.organizationId,
    t.rowId ?? "",
  );
  const gateway = readGatewayState(r?.vars);
  const spaceMark = gateway.exit?.kind === "space" && exitMarkActive(gateway.exit, r?.last_inbound_at ?? null);
  const askedTime = spaceMark || gateway.read?.saida === "adiamento";
  const withPerson = !!r?.assigned_to_id && r.assigned_to_id !== t.agentUserId && !!r.assigned_to_type && r.assigned_to_type !== "AI";
  const queued = !!r && !r.assigned_to_id && (r.queued === true || r.owner === "pessoa");
  let block: AgendaOutcome | null = null;
  if (withPerson || (t.kind === "followup" && queued)) block = "with_team";
  else if (t.kind === "followup") {
    if (r?.scheduled) block = "scheduled_pending";
    else if (r?.open_question) block = "question_open";
    else {
      const [{ withSystemContext }, { loadResumeSignal }] = await Promise.all([import("@/lib/webhook-context"), import("./resume-context")]);
      const signal = await withSystemContext(t.organizationId, () => loadResumeSignal({ config: t.config, contactId: t.contactId, dealId: t.dealId }));
      if (signal?.followUp === "hold") block = "signal_hold";
    }
  }
  return { block, askedTime, spaceMark };
}

/** A pessoa só mandou link, figurinha ou resposta automática: não abre régua. */
async function onlyNoiseInbound(conversationId: string): Promise<boolean> {
  // raw-sql-revisado: worker de sistema; conversationId vem da candidata já filtrada por org em listPlanCandidates; lê texto da pessoa só para classificar ruído em memória, sem gravar nem registrar
  const rows = await db.$queryRawUnsafe<Array<{ content: string | null; messageType: string | null }>>(
    `SELECT "content", "messageType" FROM "messages" /* resume_noise */
      WHERE "conversationId" = $1 AND "direction" = 'in' AND COALESCE("isPrivate", false) = false
      ORDER BY "createdAt" DESC LIMIT 20`,
    conversationId,
  );
  if (rows.length === 0) return false;
  const { isAutomatedBusinessReply } = await import("./conversation-profile");
  return rows.every((m) => isNoiseInbound(m, isAutomatedBusinessReply));
}

/** Turno do agente em andamento na conversa (parado há mais de 10 min não conta). */
async function turnInProgress(row: Pick<AgendaRow, "conversationId" | "organizationId">, now: Date): Promise<boolean> {
  // raw-sql-revisado: worker de sistema; filtra conversationId E organizationId da linha e devolve só contagem, sem dado pessoal
  const [r] = await db.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT COUNT(*)::int AS n FROM "conversation_turns" /* resume_turn */
      WHERE "conversationId" = $1 AND "organizationId" = $2 AND "status" IN ('RECEIVING','STABILIZING','READY','PROCESSING') AND "updatedAt" > $3`,
    row.conversationId,
    row.organizationId,
    new Date(now.getTime() - 10 * 60_000),
  );
  return (r?.n ?? 0) > 0;
}

async function automationTimes(row: AgendaRow, now: Date, gapMinutes: number): Promise<{ lastAutomationAt: Date | null; nextAutomationAt: Date | null }> {
  // raw-sql-revisado: worker de sistema; mensagens pela conversa da própria linha e automações por contactId E organizationId; devolve só horários, sem dado pessoal
  const [r] = await db.$queryRawUnsafe<Array<{ last_at: Date | null; next_at: Date | null }>>(
    `SELECT (SELECT MAX(m."createdAt") FROM "messages" m
              WHERE m."conversationId" = $1 AND m."direction" = 'out' AND m."authorType" = 'bot' AND m."aiAgentUserId" IS NULL
                AND COALESCE(m."isPrivate", false) = false AND m."messageType" <> 'note' AND m."createdAt" > $4) AS last_at,
            (SELECT MIN(x."timeoutAt") FROM "automation_contexts" x
              WHERE x."contactId" = $2 AND x."organizationId" = $3 AND x."status" IN ('RUNNING','PAUSED')
                AND x."timeoutAt" > $5 AND x."timeoutAt" <= $6) AS next_at /* resume_automation */`,
    row.conversationId,
    row.contactId,
    row.organizationId,
    new Date(now.getTime() - DAY_MS),
    now,
    new Date(now.getTime() + gapMinutes * 60_000),
  );
  return { lastAutomationAt: r?.last_at ?? null, nextAutomationAt: r?.next_at ?? null };
}

/** Etapa atual do negócio, para saber se a mesma régua ainda a cobre. */
async function sequenceCoversDeal(row: AgendaRow, config: V2AgentConfig, sequenceId: string): Promise<boolean> {
  if (!row.dealId) return false;
  // raw-sql-revisado: worker de sistema; negócio por id E organizationId da linha; devolve só etapa e funil, sem dado pessoal
  const [d] = await db.$queryRawUnsafe<Array<{ stage_id: string | null; stage_name: string | null; pipeline_name: string | null }>>(
    `SELECT d."stageId" AS stage_id, st."name" AS stage_name, p."name" AS pipeline_name
       FROM "deals" d /* resume_stage */
       LEFT JOIN "stages" st ON st."id" = d."stageId"
       LEFT JOIN "pipelines" p ON p."id" = st."pipelineId"
      WHERE d."id" = $1 AND d."organizationId" = $2`,
    row.dealId,
    row.organizationId,
  );
  return !!d && matchSequence(config, { stageId: d.stage_id, stageName: d.stage_name, pipelineName: d.pipeline_name })?.id === sequenceId;
}

/** Etapa mudou: a régua antiga cai já nesta passada, para a da etapa nova poder começar. */
async function cancelStaleStageRows(agents: ResumeAgent[]): Promise<void> {
  // raw-sql-revisado: worker de sistema cross-tenant; restrito aos agentes com resume e às orgs deles
  const rows = await db.$queryRawUnsafe<Array<{ id: string; sequence_id: string | null; simple_config: unknown; stage_id: string | null; stage_name: string | null; pipeline_name: string | null }>>(
    `SELECT x."id", x."sequenceId" AS sequence_id, a."simpleConfig" AS simple_config, d."stageId" AS stage_id, st."name" AS stage_name, p."name" AS pipeline_name
       FROM "ai_v2_scheduled_sends" x /* resume_stale_stage */
       JOIN "ai_agent_configs" a ON a."id" = x."agentId" AND a."organizationId" = x."organizationId"
       JOIN "deals" d ON d."id" = x."dealId" AND d."organizationId" = x."organizationId"
       LEFT JOIN "stages" st ON st."id" = d."stageId"
       LEFT JOIN "pipelines" p ON p."id" = st."pipelineId"
      WHERE x."kind" = 'followup' AND x."status" = 'PENDING' AND x."agentUserId" = ANY($1::text[]) AND x."organizationId" = ANY($2::text[])
        AND d."stageId" IS DISTINCT FROM x."dealStageIdAtCreate"`,
    agents.map((a) => a.userId),
    [...new Set(agents.map((a) => a.organizationId))],
  );
  for (const r of rows) {
    const config = normalizeV2Config(r.simple_config);
    const seq = (config.followUpSequences ?? []).find((s) => s.id === r.sequence_id);
    if (!seq || seq.stopOnStageChange === false) continue;
    if (matchSequence(config, { stageId: r.stage_id, stageName: r.stage_name, pipelineName: r.pipeline_name })?.id === seq.id) continue;
    // raw-sql-revisado: worker de sistema; cancela por id linha PENDING já lida acima com agente, negócio e org casados, sem dado pessoal
    await db.$executeRawUnsafe(
      `UPDATE "ai_v2_scheduled_sends" SET "status" = 'CANCELLED', "outcome" = 'stage_changed', "cancelledAt" = now(), "updatedAt" = now()
        WHERE "id" = $1 AND "status" = 'PENDING'`,
      r.id,
    );
  }
}

/** Tarefa para a equipe quando a retomada não pode sair e alguém precisa agir. Falha fica no log. */
async function teamTask(row: AgendaRow, config: V2AgentConfig, why: AgendaOutcome): Promise<void> {
  const tz = agendaTimezone(config);
  const at = new Date(row.dueAt);
  const detail = [row.reason, row.resumeContext].filter(Boolean).join(" — ");
  // Data por extenso: a tarefa é lida em outro dia ("hoje" envelheceria).
  const title = row.kind === "scheduled"
    ? `Retorno combinado para ${formatWhen(at, new Date(at.getTime() - 30 * DAY_MS), tz)}`
    : "Retomada não enviada: precisa de atendimento";
  try {
    const { createAgentTask } = await import("./agent-task");
    await createAgentTask({
      contactId: row.contactId,
      dealId: row.dealId,
      agentUserId: row.agentUserId,
      destination: config.handoff?.defaultDestination,
      type: "TASK",
      title,
      content: why === "interrupted"
        ? `O envio da retomada foi interrompido: confira na conversa se a mensagem saiu.${detail ? ` Motivo: ${detail}` : ""}`
        : `O agente não enviou a retomada (${why}).${detail ? ` Motivo: ${detail}` : ""}`,
      appendIfOpen: true,
    });
  } catch (err) {
    log.error({ id: row.id, organizationId: row.organizationId, err: err instanceof Error ? err.message : String(err) }, "[ai-v2 agenda] tarefa para a equipe falhou");
  }
}

/** Evento que termina sem mensagem só dispensa tarefa nestes casos. */
const EVENT_WITHOUT_TASK = new Set<AgendaOutcome>(["client_replied", "opt_out", "deal_closed", "superseded", "agent_off"]);

/** Evento que caiu fora do despacho normal (exceção, envio interrompido, retenção vencida) → tarefa. */
async function taskForUnsentEvent(row: AgendaRow, why: AgendaOutcome): Promise<void> {
  if (row.kind !== "event") return;
  try {
    // raw-sql-revisado: worker de sistema; agente por id E organizationId da linha; lê só a configuração, sem dado pessoal
    const [agent] = await db.$queryRawUnsafe<Array<{ simpleConfig: unknown }>>(
      `SELECT "simpleConfig" FROM "ai_agent_configs" WHERE "id" = $1 AND "organizationId" = $2`,
      row.agentId,
      row.organizationId,
    );
    // Configuração ilegível não impede a tarefa: sai sem destino e com o fuso padrão.
    let config: V2AgentConfig;
    try {
      config = normalizeV2Config(agent?.simpleConfig);
    } catch {
      config = {} as V2AgentConfig;
    }
    const { withSystemContext } = await import("@/lib/webhook-context");
    await withSystemContext(row.organizationId, () => teamTask(row, config, why));
  } catch (err) {
    log.error({ id: row.id, organizationId: row.organizationId, err: err instanceof Error ? err.message : String(err) }, "[ai-v2 agenda] tarefa do evento não enviado falhou");
  }
}

/** Pessoa da equipe assumiu: retorno combinado e evento viram tarefa já nesta passada. */
async function moveTeamRows(agents: ResumeAgent[], now: Date): Promise<void> {
  // raw-sql-revisado: worker de sistema cross-tenant; restrito aos agentes com resume e às orgs deles; lê motivo/pergunta/resposta (pode ter dado pessoal) para a tarefa ou o evento da mesma org
  const rows = await db.$queryRawUnsafe<Array<AgendaRow & { simpleConfig: unknown }>>(
    `SELECT x."id", x."organizationId", x."conversationId", x."contactId", x."agentId", x."agentUserId", x."kind", x."dealId",
            x."dueAt", x."reason", x."resumeContext", x."createdAt", a."simpleConfig"
       FROM "ai_v2_scheduled_sends" x /* resume_team_rows */
       JOIN "ai_agent_configs" a ON a."id" = x."agentId" AND a."organizationId" = x."organizationId"
       JOIN "conversations" c ON c."id" = x."conversationId" AND c."organizationId" = x."organizationId"
       JOIN "users" u ON u."id" = c."assignedToId" AND u."type" <> 'AI'
      WHERE x."kind" IN ('scheduled','event') AND x."status" = 'PENDING' AND x."agentUserId" = ANY($1::text[]) AND x."organizationId" = ANY($2::text[])
      LIMIT 50`,
    agents.map((a) => a.userId),
    [...new Set(agents.map((a) => a.organizationId))],
  );
  if (rows.length === 0) return;
  const [{ withSystemContext }, { logV2Turn }] = await Promise.all([import("@/lib/webhook-context"), import("./log")]);
  for (const row of rows) {
    if (!(await claimAgendaRow(row.id))) continue;
    const config = normalizeV2Config(row.simpleConfig);
    await withSystemContext(row.organizationId, async () => {
      await teamTask(row, config, "with_team");
      await finish(row.id, "CANCELLED", { outcome: "with_team" });
      await logV2Turn(turnRecord(row, now, [{ action: { type: "no_reply", agenda: row.kind, resume: { rowId: row.id, outcome: "with_team" } }, ok: true }])).catch(() => undefined);
    });
  }
}

/** Tarefa de dúvida concluída com comentário de pessoa → evento com a pergunta e a resposta. */
async function createQuestionEvents(agents: ResumeAgent[], now: Date): Promise<void> {
  // raw-sql-revisado: worker de sistema cross-tenant; restrito aos agentes com resume e às orgs deles; lê motivo/pergunta/resposta (pode ter dado pessoal) para a tarefa ou o evento da mesma org
  const rows = await db.$queryRawUnsafe<Array<{
    task_id: string; title: string; answer: string | null; deal_id: string | null; conversation_id: string; contact_id: string; organization_id: string;
    agent_id: string; agent_user_id: string; simple_config: unknown; last_inbound_at: Date | null;
  }>>(
    `SELECT t."id" AS task_id, t."title", t."dealId" AS deal_id, c."id" AS conversation_id, c."contactId" AS contact_id, c."organizationId" AS organization_id,
            a."id" AS agent_id, a."userId" AS agent_user_id, a."simpleConfig" AS simple_config, c."lastInboundAt" AS last_inbound_at,
            (SELECT k."content" FROM "activity_comments" k JOIN "users" w ON w."id" = k."authorId" AND w."type" <> 'AI'
              WHERE k."activityId" = t."id" AND k."organizationId" = t."organizationId" AND k."deletedAt" IS NULL
              ORDER BY k."createdAt" DESC LIMIT 1) AS answer
       FROM "activities" t /* resume_questions */
       JOIN "ai_agent_configs" a ON a."userId" = t."createdById" AND a."organizationId" = t."organizationId"
       JOIN "ai_simple_conversation_states" s ON s."collectedVariables"->'gateway'->'openQuestions' ? t."id"
       JOIN "conversations" c ON c."id" = s."conversationId" AND c."organizationId" = t."organizationId"
      WHERE t."completed" = true AND t."completedAt" > $1 AND t."createdById" = ANY($2::text[]) AND t."organizationId" = ANY($3::text[])
        -- Só o que falta: já respondida por pessoa e ainda sem evento; a mais antiga primeiro (a resposta nova entra depois).
        AND EXISTS (SELECT 1 FROM "activity_comments" k JOIN "users" w ON w."id" = k."authorId" AND w."type" <> 'AI'
              WHERE k."activityId" = t."id" AND k."organizationId" = t."organizationId" AND k."deletedAt" IS NULL AND btrim(k."content") <> '')
        AND NOT EXISTS (SELECT 1 FROM "ai_v2_scheduled_sends" x
              WHERE x."organizationId" = t."organizationId" AND x."idempotencyKey" = 'evt:question:' || t."id")
      ORDER BY t."completedAt" ASC
      LIMIT 50`,
    new Date(now.getTime() - DAY_MS),
    agents.map((a) => a.userId),
    [...new Set(agents.map((a) => a.organizationId))],
  );
  const answered = rows.filter((r) => r.answer?.trim());
  if (answered.length === 0) return;
  const [{ withSystemContext }, { createEventSend, questionEventKey, TEAM_ANSWER_PREFIX }, { OPEN_QUESTION_TITLE_PREFIX }] =
    await Promise.all([import("@/lib/webhook-context"), import("./agenda-event"), import("./resume-context")]);
  for (const r of answered) {
    const question = r.title.startsWith(OPEN_QUESTION_TITLE_PREFIX) ? r.title.slice(OPEN_QUESTION_TITLE_PREFIX.length) : r.title;
    await withSystemContext(r.organization_id, () => createEventSend({
      conversationId: r.conversation_id,
      contactId: r.contact_id,
      agentId: r.agent_id,
      agentUserId: r.agent_user_id,
      dealId: r.deal_id,
      key: questionEventKey(r.task_id),
      reason: `A equipe respondeu a uma dúvida da pessoa: ${question}`,
      resumeContext: `${TEAM_ANSWER_PREFIX}${r.answer!.trim()}`,
      config: normalizeV2Config(r.simple_config),
      lastInboundAt: r.last_inbound_at,
      now,
    })).catch((err) => log.warn({ task: r.task_id, err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] evento da dúvida falhou"));
  }
}

async function runResumeSweeps(now: Date): Promise<void> {
  const agents = await listResumeAgents();
  if (agents.length === 0) return;
  const warn = (what: string) => (err: unknown) => log.warn({ err: err instanceof Error ? err.message : err }, `[ai-v2 agenda] ${what} falhou`);
  await cancelStaleStageRows(agents).catch(warn("cancelamento por etapa"));
  await moveTeamRows(agents, now).catch(warn("linhas com a equipe"));
  await createQuestionEvents(agents, now).catch(warn("eventos de dúvida"));
}

// ───────────────────────── redator ─────────────────────────

const RESUME_WRITER_SYSTEM = [
  "Você decide se vale retomar um atendimento por mensagem e, se valer, escreve UMA mensagem curta, de até 2 frases, no tom do atendente.",
  "A mensagem precisa trazer algo que a pessoa ainda não recebeu. Não repita pergunta nem tentativa de retomada já feita.",
  "Não cite o que não está nos fatos, não ofereça condição nova, não prometa ação, não inclua link e não se despeça.",
  "Se não há nada novo a dizer, não envie.",
  'Responda só com JSON: {"enviar": boolean, "motivo": string, "mensagem": string}. Em "motivo", explique em poucas palavras, sem copiar a conversa.',
].join(" ");

const RESUME_CHECK_SYSTEM = "Você confere uma mensagem de atendimento antes do envio, comparando com os fatos. Aponte as frases que afirmam que algo foi feito, ou prometem ação, prazo, aprovação ou retorno de alguém, sem que os fatos mostrem isso. Copie cada frase apontada, uma por linha. Se não houver, responda só OK.";

export type ResumeWrite =
  | { ok: true; text: string; motivo: string }
  | { ok: false; outcome: "no_news" | "repeat" | "unproven_claim" | "writer_failed"; motivo: string };

function parseWriter(raw: string): { enviar: boolean; motivo: string; mensagem: string } | null {
  try {
    const o = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Record<string, unknown>;
    if (typeof o.enviar !== "boolean") return null;
    return { enviar: o.enviar, motivo: typeof o.motivo === "string" ? o.motivo : "", mensagem: typeof o.mensagem === "string" ? o.mensagem.trim() : "" };
  } catch {
    return null;
  }
}

/** Redator da retomada: só os fatos, a conversa rotulada e a orientação do negócio. Nunca lança. */
export async function writeResume(args: {
  config: V2AgentConfig;
  agentConfigId: string;
  facts: ResumeFacts;
  point: StopPoint;
  purpose: string;
}): Promise<ResumeWrite> {
  const { config, facts, point, purpose } = args;
  const failed = (motivo: string): ResumeWrite => ({ ok: false, outcome: "writer_failed", motivo });
  try {
    const { tryGetAgentApiKey } = await import("@/services/ai/agent-key");
    const apiKey = await tryGetAgentApiKey(args.agentConfigId).catch(() => null);
    if (!apiKey) return failed("sem chave");
    const [{ generateWithTools }, { v2FastAuxModel }, { renderStopPoint }] =
      await Promise.all([import("@/services/ai/provider"), import("@/lib/ai-v2/models"), import("./resume-context")]);
    // Mascarado antes de cortar: o corte não pode deixar metade de um dado passar.
    const { maskSensitive } = await import("./sensitive");
    const mask = (s: string) => maskSensitive(s).text;
    const label = (m: ResumeFacts["messages"][number]) =>
      m.direction === "in" ? "Cliente" : m.aiAgentUserId ? "Atendente" : m.authorType === "human" ? "Equipe" : "Automático";
    const history = facts.messages.filter((m) => m.content?.trim()).slice(-12)
      .map((m) => `${label(m)}: ${mask(String(m.content)).slice(0, 500)}`).join("\n");
    const block = renderStopPoint(point);
    const input = mask([
      `Fatos:\n${block}`,
      config.resume?.guidance ? `Orientação do negócio:\n${config.resume.guidance}` : "",
      config.objective ? `Objetivo do atendimento: ${config.objective}` : "",
      config.tone ? `Tom do atendente: ${config.tone}` : "",
      purpose ? `Motivo da retomada: ${mask(purpose).slice(0, 4500)}` : "",
      `Conversa:\n${history || "(sem mensagens)"}`,
    ].filter(Boolean).join("\n\n"));
    const model = v2FastAuxModel(config.model);
    const ask = (system: string, content: string, maxOutputTokens: number) =>
      generateWithTools({ model, apiKey, system, messages: [{ role: "user", content }] as never, temperature: 0.3, maxOutputTokens, maxSteps: 1 });

    let out = parseWriter(String((await ask(RESUME_WRITER_SYSTEM, input, 400)).text ?? ""));
    const problemOf = (o: typeof out) => (!o ? "resposta fora do formato" : !o.enviar ? null : resumeTextProblem(o.mensagem, [point.signalNote, purpose]));
    const problem = problemOf(out);
    if (problem) {
      out = parseWriter(String((await ask(RESUME_WRITER_SYSTEM, `${input}\n\nA redação anterior foi recusada (${problem}). Refaça sem esse problema.`, 400)).text ?? ""));
      const still = problemOf(out);
      if (still) return failed(still);
    }
    if (!out) return failed("resposta fora do formato");
    if (!out.enviar) return { ok: false, outcome: "no_news", motivo: out.motivo };
    const text = out.mensagem;
    const { isNearDuplicateBotText } = await import("@/services/ai/human-queue-policy");
    const tried = facts.attempts.map((a) => facts.messages.find((m) => m.id === a.sentMessageId)?.content ?? "").filter(Boolean);
    if (tried.some((t) => isNearDuplicateBotText(text, t))) return { ok: false, outcome: "repeat", motivo: out.motivo };
    if (mayClaim(text)) {
      const check = await ask(RESUME_CHECK_SYSTEM, `${input}\n\nMensagem a conferir:\n${text}`, 200).catch(() => null);
      if (!/^\s*ok\b\.?\s*$/i.test(String(check?.text ?? ""))) return { ok: false, outcome: "unproven_claim", motivo: out.motivo };
    }
    return { ok: true, text, motivo: out.motivo };
  } catch (err) {
    return failed(err instanceof Error ? err.message : "erro");
  }
}

function turnRecord(
  row: Pick<AgendaRow, "organizationId" | "conversationId" | "agentId" | "kind">,
  startedAt: Date,
  executed: Array<{ action: { type: string; [k: string]: unknown }; ok: boolean }>,
) {
  return {
    organizationId: row.organizationId,
    conversationId: row.conversationId,
    agentId: row.agentId,
    inboundText: "",
    crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
    prompt: row.kind === "scheduled" ? "scheduled_send" : row.kind === "event" ? "event_send" : "followup",
    executedActions: executed as never,
    discardedActions: [],
    handoff: false,
    latencyMs: Math.max(0, Date.now() - startedAt.getTime()),
    inputTokens: 0,
    outputTokens: 0,
    owner: "agente" as const,
    stage: "active" as const,
  };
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
  const [stateRow] = await db.$queryRawUnsafe<Array<{ owner: string | null; stage: string | null; closeReason: string | null; gw_exit?: unknown }>>(
    `SELECT "owner", "stage", "closeReason", "collectedVariables"->'gateway'->'exit' AS gw_exit FROM "ai_simple_conversation_states" WHERE "conversationId" = $1`,
    row.conversationId,
  );
  const state = stateRow ? { owner: stateRow.owner, stage: stateRow.stage, closeReason: stateRow.closeReason } : undefined;
  // Marca de despedida (só o gateway a grava): vale enquanto o cliente não escreveu depois.
  const departed = exitMarkActive(readGatewayState({ gateway: { exit: stateRow?.gw_exit } }).exit, conv?.last_inbound_at ?? null);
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
  const [sent] = await db.$queryRawUnsafe<Array<{ n: number; last_at?: Date | null }>>(
    `SELECT MAX("sentAt") AS last_at, COUNT(*)::int AS n FROM "ai_v2_scheduled_sends"
      WHERE "conversationId" = $1 AND "status" = 'SENT' AND "sentVia" IN ('text','template') AND "sentAt" > $2`,
    row.conversationId,
    new Date(Date.now() - DAY_MS),
  );
  const [agent] = await db.$queryRawUnsafe<Array<{ active: boolean; simpleConfig: unknown; userId: string }>>(
    `SELECT "active", "simpleConfig", "userId" FROM "ai_agent_configs" WHERE "id" = $1 AND "organizationId" = $2`,
    row.agentId,
    row.organizationId,
  );
  const exit = readGatewayState({ gateway: { exit: stateRow?.gw_exit } }).exit ?? null;
  const exitKind = exit?.kind ?? null;
  const refusedAfterCreated = departed && exit?.kind === "farewell" && Date.parse(exit.inboundAt) > new Date(row.createdAt).getTime();
  return { refusedAfterCreated, exitKind, conv: conv ?? null, state: state ?? null, departed, inbound, humanCount: human?.n ?? 0, automationLast24h: automation?.n ?? 0, deal: deal ?? null, sentLast24h: sent?.n ?? 0, lastSentAt: sent?.last_at ?? null, agent: agent ?? null };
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
async function writeAgendaMessage(config: V2AgentConfig, agentConfigId: string, conversationId: string, purpose: string): Promise<string | null> {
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

/** A âncora do passo é mensagem de automação (robô sem agente de IA)? */
async function anchoredOnAutomation(row: Pick<AgendaRow, "anchorMessageId" | "conversationId" | "organizationId">): Promise<boolean> {
  if (!row.anchorMessageId) return false;
  // raw-sql-revisado: worker de sistema; mensagem por id, pela conversa E organizationId da própria linha; devolve só se é de automação, sem dado pessoal
  const [m] = await db.$queryRawUnsafe<Array<{ hit: number }>>(
    `SELECT 1 AS hit FROM "messages" /* resume_off_anchor */
      WHERE "id" = $1 AND "conversationId" = $2 AND "organizationId" = $3 AND "authorType" = 'bot' AND "aiAgentUserId" IS NULL`,
    row.anchorMessageId,
    row.conversationId,
    row.organizationId,
  );
  return m?.hit === 1;
}

type DispatchResult = "sent" | "cancelled" | "skipped" | "rescheduled" | "failed";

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
  const resumeOn = config?.resume?.enabled === true;
  const seq = row.kind === "followup" ? (config?.followUpSequences ?? []).find((s) => s.id === row.sequenceId) ?? null : null;
  const steps = seq ? sortedSteps(seq) : [];
  const isEnd = row.kind === "followup" && seq != null && row.stepIndex === steps.length;
  // Chave desligada: passo ancorado em mensagem de automação só existe por causa dela.
  const leftover = !resumeOn && row.kind === "followup" && (await anchoredOnAutomation(row));
  const configured = leftover
    ? false
    : row.kind === "event"
    ? resumeOn
    : row.kind === "scheduled"
    ? config?.scheduling?.enabled === true
    : !!seq && seq.enabled !== false && (isEnd ? (seq.onEnd?.action ?? "none") !== "none" : (row.stepIndex ?? -1) < steps.length);
  const createdAt = new Date(row.createdAt);
  const byText = data.inbound.some((m) => isOptOut(m.content, config?.autoSend?.optOutTerms));
  const stopState = byText ? "stopped" : await contactStopState(row.organizationId, row.agentId, row.contactId);
  if (stopState === "unknown") {
    // Etiqueta de parar ilegível: não é pedido de parar. Nada sai nem se cancela; a linha volta a PENDING e a próxima passada tenta de novo.
    traceStep("agenda", "Etiqueta de parar ilegível → linha adiada (não cancelada, nada enviado)");
    // Mesma retenção do kill switch (guarda o início): passada a validade, a linha é cancelada e não sai atrasada.
    await holdAgendaRow(row.id, new Date(now.getTime() + AGENDA_PROACTIVE_HOLD_MS), agendaHoldSince(row) ?? now, true);
    return "rescheduled";
  }
  // Retomada com contexto: bloqueios, turno em andamento e automações, lidos agora.
  const target: ResumeTarget | null = resumeOn && config
    ? { organizationId: row.organizationId, conversationId: row.conversationId, contactId: row.contactId, agentUserId: row.agentUserId, dealId: row.dealId, config, kind: row.kind, rowId: row.id }
    : null;
  const gapMinutes = config?.autoSend?.minGapMinutes || RESUME_DEFAULT_GAP_MIN;
  // Evento tem espaço próprio: retoma logo depois do que o provocou, não no ritmo da régua.
  const eventGapMinutes = config?.resume?.eventGapMinutes ?? Math.min(gapMinutes, RESUME_EVENT_GAP_CAP_MIN);
  const resumeSnapshot = target && config
    ? {
        block: (await readResumeState(target)).block,
        turnInProgress: await turnInProgress(row, now),
        ...((row.kind === "followup" && !isEnd) || row.kind === "event" ? await automationTimes(row, now, gapMinutes) : {}),
        automationGapMinutes: eventGapMinutes,
      }
    : null;
  const stageCovered = !!resumeSnapshot && row.kind === "followup" && !!seq && !!data.deal && data.deal.stageId !== row.dealStageIdAtCreate
    && (await sequenceCoversDeal(row, config!, seq.id));
  // Pediu tempo: a tentativa única (marcada para depois do prazo) passa pela marca de espaço.
  const afterSpace = resumeOn ? config?.resume?.afterSpaceMinutes : undefined;
  const spaceAttempt = !!afterSpace && data.exitKind === "space" && !!row.anchorAt
    && new Date(row.dueAt).getTime() - new Date(row.anchorAt).getTime() >= afterSpace * 60_000;
  const decision = decideAgendaSend({
    ...(resumeSnapshot ? { resume: resumeSnapshot } : {}),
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
    stopOnStageChange: row.kind === "followup"
      ? seq?.stopOnStageChange !== false && !stageCovered
      : row.kind === "scheduled" && config?.scheduling?.stopOnStageChange === true,
    phoneAllowed: config ? await agentPhoneAllowed(config, data.conv?.contact_phone ?? null) : false,
    optedOut: stopState === "stopped",
    // O "no fim" é ação sem mensagem (fechar, mover, etiquetar, transferir): segue; só o passo que envia mensagem cai.
    departed: data.departed && !isEnd && !spaceAttempt,
    refusedAfterCreated: data.refusedAfterCreated,
    // O "no fim" não conta no teto de envios.
    sentLast24h: isEnd ? 0 : data.sentLast24h,
    automationSentLast24h: isEnd || config?.autoSend?.dailyCapCountsAutomations === false ? 0 : data.automationLast24h,
    maxPerDay: config?.autoSend?.maxPerDay ?? 2,
    // Só entre lembretes: o "no fim" já tem prazo próprio contado do último envio.
    minGapMinutes: isEnd ? undefined
      : resumeOn && row.kind === "followup" ? gapMinutes
      : row.kind === "event" ? config?.resume?.eventGapMinutes ?? (config?.autoSend?.minGapMinutes ? eventGapMinutes : undefined)
      : config?.autoSend?.minGapMinutes,
    lastSentAt: data.lastSentAt,
    window: config?.autoSend?.sendWindow,
    timeZone: config ? agendaTimezone(config) : "America/Sao_Paulo",
  });
  const label = row.kind === "scheduled" ? "Retomada agendada" : row.kind === "event" ? "Retomada por evento" : `Follow-up "${seq?.name || row.sequenceId}" passo ${(row.stepIndex ?? 0) + 1}`;

  const startedAt = new Date();
  // Registro para medição (só com `resume`): o que estava na conversa quando saiu, ou por que não saiu.
  const record: Record<string, unknown> = { rowId: row.id };
  let facts: ResumeFacts | null = null;
  let point: StopPoint | null = null;
  const loadFacts = async (): Promise<void> => {
    if (!target || !config || facts) return;
    try {
      const { loadResumeFacts, buildStopPoint, stopMark } = await import("./resume-context");
      facts = await loadResumeFacts({
        organizationId: row.organizationId, conversationId: row.conversationId, contactId: row.contactId,
        agentUserId: row.agentUserId, dealId: row.dealId, config, excludeRowId: row.id,
      });
      point = buildStopPoint(facts, now);
      Object.assign(record, {
        code: point.code, ...(point.signal ? { signalId: point.signal.id } : {}), attempt: facts.attempts.length + 1,
        repliedToAgent: point.repliedToAgent, windowOpen: point.windowOpen,
      });
      if (row.kind === "followup") {
        // raw-sql-revisado: worker de sistema; grava por id, na própria linha em SENDING, só o código do ponto de parada (e o id do sinal configurado), sem dado pessoal
        await db.$executeRawUnsafe(`UPDATE "ai_v2_scheduled_sends" SET "reason" = $2 WHERE "id" = $1 AND "status" = 'SENDING'`, row.id, stopMark(point));
      }
    } catch (err) {
      log.warn({ id: row.id, err: err instanceof Error ? err.message : String(err) }, "[ai-v2 agenda] fatos da retomada indisponíveis");
    }
  };
  const turnLog = (reply: string | undefined, executed: Array<{ action: { type: string; [k: string]: unknown }; ok: boolean }>, extra: { handoff?: boolean; closed?: boolean; owner?: "agente" | "pessoa"; error?: string } = {}) =>
    logV2Turn({
      organizationId: row.organizationId,
      conversationId: row.conversationId,
      agentId: row.agentId,
      inboundText: "",
      crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
      prompt: row.kind === "scheduled" ? "scheduled_send" : row.kind === "event" ? "event_send" : "followup",
      ...(reply ? { reply } : {}),
      executedActions: (target ? executed.map((e) => ({ ...e, action: { ...e.action, resume: { ...record } } })) : executed) as never,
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
  /** Não saiu (só com `resume`): registra, e o evento sem mensagem vira tarefa. */
  const notSent = async (status: "CANCELLED" | "SKIPPED", outcome: AgendaOutcome, promiseBroken = false): Promise<DispatchResult> => {
    traceStep("agenda", `${label} não enviada: ${outcome}`);
    const team = row.kind === "event"
      ? !EVENT_WITHOUT_TASK.has(outcome)
      : row.kind === "scheduled" && (promiseBroken || ["with_team", "human", "template_already_sent"].includes(outcome));
    if (team) await teamTask(row, config!, outcome);
    await finish(row.id, status, { outcome });
    record.outcome = outcome;
    await turnLog(undefined, [{ action: { type: "no_reply", agenda: row.kind }, ok: true }]);
    return status === "CANCELLED" ? "cancelled" : "skipped";
  };

  if (decision.action === "cancel") {
    if (target) {
      await loadFacts();
      return notSent("CANCELLED", decision.outcome);
    }
    traceStep("agenda", `${label} cancelada: ${decision.outcome}`);
    await finish(row.id, "CANCELLED", { outcome: decision.outcome });
    log.info({ id: row.id, conv: row.conversationId, outcome: decision.outcome }, "[ai-v2 agenda] cancelado");
    return "cancelled";
  }
  if (decision.action === "reschedule") {
    if (heldByStopRead(row)) await rescheduleClearingStopReadMark(row.id, decision.at);
    else await reschedule(row.id, decision.at);
    if (decision.why) log.info({ kind: row.kind, conv: row.conversationId, why: decision.why, at: decision.at.toISOString() }, "[ai-v2 agenda] adiado");
    return "rescheduled";
  }
  if (!config || !data.conv) {
    await finish(row.id, "CANCELLED", { outcome: "agent_off" });
    return "cancelled";
  }

  // Nome de cadastro que é rótulo da org (origem, campanha) não é pessoa: sem
  // nome, como no contexto do turno. Primeiro nome pela mesma regra da saudação
  // (e-mail ou número no campo de nome não vira "Oi maria@x.com").
  const rawContactName = data.conv.contact_name ?? "";
  const contactName = isPlaceholderContactName(rawContactName, config.privacy?.contactPlaceholderNames ?? []) ? "" : rawContactName;
  const firstName = greetingFirstNameOnly(config) ? firstNameOf(contactName) : (contactName.trim().split(/\s+/)[0] ?? "");
  const vars = buildVariableMap(config.variables, null, null, { id: row.contactId, name: contactName, firstName }, undefined, undefined, config.privacy);
  const channel = channelKindOf(data.conv) === "baileys" ? "baileys" : "meta";
  const purpose = row.kind !== "followup"
    ? [row.reason, row.resumeContext].filter(Boolean).join(" — ")
    : seq?.name ?? "";
  const step = !isEnd && seq ? steps[row.stepIndex ?? 0] : null;

  /** Alguma leitura da reconferência falhou: sem saber, nada sai. */
  let recheckUnread = false;
  const unread = (err?: unknown): { defer: true } => {
    recheckUnread = true;
    log.warn({ id: row.id, err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] reconferência sem leitura; envio adiado");
    return { defer: true };
  };
  const reread = async (): Promise<{ outcome: AgendaOutcome } | { defer: true } | null> => {
    if (!target) return null;
    const fresh = await loadSnapshotData(row, config!.autoSend?.optOutDays ?? 30);
    const before = data.conv?.last_inbound_at ? new Date(data.conv.last_inbound_at).getTime() : 0;
    const after = fresh.conv?.last_inbound_at ? new Date(fresh.conv.last_inbound_at).getTime() : 0;
    if (after > before || fresh.inbound.length > data.inbound.length) return { outcome: "client_replied" };
    if (fresh.humanCount > 0) return { outcome: "human" };
    if (fresh.conv?.assigned_to_id && fresh.conv.assigned_to_id !== row.agentUserId && fresh.conv.assigned_to_type === "AI") return { outcome: "other_agent" };
    const dealStatus = (fresh.deal?.status ?? "").toUpperCase();
    if (dealStatus === "WON" || dealStatus === "LOST") return { outcome: "deal_closed" };
    // Etapa trocada enquanto o texto era escrito: vale a regra do disparo.
    if (fresh.deal && data.deal && fresh.deal.stageId !== data.deal.stageId) {
      const stops = row.kind === "followup"
        ? !!seq && seq.stopOnStageChange !== false && !(await sequenceCoversDeal(row, config!, seq.id))
        : row.kind === "scheduled" && config!.scheduling?.stopOnStageChange === true;
      if (stops) return { outcome: "stage_changed" };
    }
    const block = (await readResumeState(target)).block;
    if (block) return { outcome: block };
    const stopNow = await contactStopState(row.organizationId, row.agentId, row.contactId);
    if (stopNow === "stopped") return { outcome: "opt_out" };
    if (stopNow === "unknown") return unread();
    return (await turnInProgress(row, now)) ? { defer: true } : null;
  };
  /** Reconferência logo antes do envio: algo mudou enquanto o texto era escrito? Nunca lança. */
  const recheck = () => reread().catch(unread);
  const abort = async (why: { outcome: AgendaOutcome } | { defer: true }): Promise<DispatchResult> => {
    if ("outcome" in why) return notSent("CANCELLED", why.outcome);
    const at = new Date(now.getTime() + RESUME_TURN_DEFER_MS);
    // Leitura que falha usa a retenção com validade: não tenta para sempre.
    if (recheckUnread) await holdAgendaRow(row.id, at, agendaHoldSince(row) ?? now, true);
    else await reschedule(row.id, at);
    return "rescheduled";
  };

  const sendText = async (text: string): Promise<{ sent: boolean; reason?: string }> => {
    const { sendV2TextMessage, v2HumanBehavior } = await import("./actions");
    // Falha do provedor vira rascunho: para a agenda é falha, não envio.
    const r = await sendV2TextMessage({
      conversationId: row.conversationId,
      contactId: row.contactId,
      agentUserId: row.agentUserId,
      text,
      channel,
      autonomyMode: autonomy(config!),
      humanBehavior: target
        ? { ...v2HumanBehavior(config!), abortIf: async () => (await recheck()) !== null }
        : v2HumanBehavior(config!),
      // Responsável humano que ainda não falou não barra o passo.
      bypassAssignee: data.conv!.assigned_to_id !== row.agentUserId,
    });
    return r.failed ? { sent: false, reason: r.failed } : r;
  };
  /** O envio foi abortado no último instante: por quê. */
  const superseded = async () => (await recheck()) ?? (recheckUnread ? { defer: true as const } : { outcome: "client_replied" as const });
  // "No fim" da régua.
  await loadFacts();
  if (isEnd && seq?.onEnd) {
    const changed = await recheck();
    if (changed) return abort(changed);
    record.outcome = "end_action";
    const ended = await runEndAction(row, config, seq, data.conv.status, decision.via === "text", decision.reopen, vars, sendText, turnLog, traceStep, !!target);
    // A pessoa respondeu enquanto a despedida saía: a ação final não acontece.
    return ended === "superseded" ? abort(await superseded()) : ended;
  }

  if (decision.via === "text") {
    let text: string;
    // Com `resume`, quem escreve é o redator (também no passo sem texto configurado): a régua nunca cai no texto genérico.
    if (target && (row.kind !== "followup" || step?.mode === "generated" || !step?.message?.trim())) {
      // Régua sem fato novo desde o último passo enviado: não se pede outro texto ao modelo.
      if (row.kind === "followup" && facts && point) {
        const { nothingNewSince, stopMark } = await import("./resume-context");
        if (nothingNewSince(facts, stopMark(point), { sequenceId: row.sequenceId, stageId: data.deal?.stageId ?? null })) {
          record.writer = "not_called";
          return notSent("SKIPPED", "no_news");
        }
      }
      const written: ResumeWrite = facts && point
        ? await writeResume({ config, agentConfigId: row.agentId, facts, point, purpose })
        : { ok: false, outcome: "writer_failed", motivo: "sem fatos da conversa" };
      if (written.ok) text = written.text;
      else {
        // Retorno combinado é promessa: sai o texto configurado. Para quem voltou a escrever depois, não: o texto fixo ignora o que ela disse.
        const wroteSince = data.inbound.some((m) => new Date(m.createdAt).getTime() > createdAt.getTime());
        if (row.kind !== "scheduled") return notSent("SKIPPED", written.outcome);
        if (wroteSince) {
          // Parar, negócio encerrado ou conversa ativa agora dispensam a tarefa; senão o retorno prometido vai para a equipe.
          const changed = await recheck();
          return changed ? abort(changed) : notSent("SKIPPED", written.outcome, true);
        }
        record.writer = written.outcome;
        text = renderMessage(config.scheduling?.fallbackMessage?.trim() || SCHEDULE_FALLBACK_MESSAGE, vars, defaultFormatter());
      }
    } else if (row.kind === "scheduled" || step?.mode === "generated") {
      const written = await writeAgendaMessage(config, row.agentId, row.conversationId, purpose);
      const fallback = row.kind === "scheduled"
        ? config.scheduling?.fallbackMessage?.trim() || SCHEDULE_FALLBACK_MESSAGE
        : step?.message?.trim() || FOLLOWUP_STEP_FALLBACK_MESSAGE;
      text = written ?? renderMessage(fallback, vars, defaultFormatter());
      if (!written) traceStep("agenda", "Texto escrito pelo agente indisponível ou com dado → texto fixo");
    } else {
      text = renderMessage(step?.message?.trim() || FOLLOWUP_STEP_FALLBACK_MESSAGE, vars, defaultFormatter());
    }
    const changed = await recheck();
    if (changed) return abort(changed);
    traceStep("agenda", `${label} → texto (dentro da janela de 24 h${channel === "baileys" ? " / WhatsApp QR" : ""})`);
    const res = await sendText(text);
    if (!res.sent && target && res.reason === "superseded") {
      return abort(await superseded());
    }
    if (!res.sent) {
      record.outcome = "send_failed";
      if (target && row.kind === "event") await teamTask(row, config, "send_failed");
      await finish(row.id, "FAILED", { outcome: "send_failed", lastError: res.reason ?? "não enviado" });
      await turnLog(undefined, [{ action: { type: "send_message", agenda: row.kind }, ok: false }]);
      return "failed";
    }
    const messageId = await lastAgentMessageId(row.conversationId, row.agentUserId, startedAt);
    await finish(row.id, "SENT", { sentVia: "text", sentMessageId: messageId });
    record.outcome = "sent";
    if (decision.reopen) await reopenForAgent(row);
    await turnLog(text, [{ action: { type: "send_message", agenda: row.kind }, ok: true }]);
    return "sent";
  }

  // Fora das 24 h (Meta): modelo aprovado.
  if (target) {
    // raw-sql-revisado: worker de sistema; conversationId da própria linha, já conferida com organizationId em loadSnapshotData; devolve só contagem, sem dado pessoal
    const [sentTemplate] = await db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT COUNT(*)::int AS n FROM "messages" /* resume_template */
        WHERE "conversationId" = $1 AND "direction" = 'out' AND "messageType" = 'template' AND "createdAt" > $2`,
      row.conversationId,
      data.conv.last_inbound_at ?? new Date(0),
    );
    if ((sentTemplate?.n ?? 0) > 0) return notSent("SKIPPED", "template_already_sent");
  }
  // O modelo é escolhido pelo ponto de parada e pelo significado do sinal.
  // Vão na frente: a escolha corta o texto, e um motivo longo não pode tirar o sinal.
  const templatePurpose = [(point as StopPoint | null)?.signal?.meaning, (point as StopPoint | null)?.code, purpose].filter(Boolean).join(" — ");
  const candidates = templateCandidates({ step, autoSend: config.autoSend, agentTemplates: await agentTemplates(row.organizationId).catch(() => []) });
  const chosen = await chooseTemplate(config, row.agentId, candidates, target ? (await import("./sensitive")).maskSensitive(templatePurpose).text : purpose);
  if (!chosen) {
    record.outcome = "no_template";
    // O evento sem modelo sempre vira tarefa, mesmo com outra política de "sem modelo".
    if (target && row.kind === "event" && (config.autoSend?.noTemplate ?? "task") !== "task") await teamTask(row, config, "no_template");
    return handleNoTemplate(row, config, label, purpose, turnLog, traceStep);
  }
  const changed = await recheck();
  if (changed) return abort(changed);
  traceStep("agenda", `${label} → modelo "${chosen.name}" (fora da janela de 24 h; ${candidates.length} candidato(s))`);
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
    record.outcome = "send_failed";
    if (target && row.kind === "event") await teamTask(row, config, "send_failed");
    await finish(row.id, "FAILED", { outcome: "send_failed", templateName: chosen.name, lastError: res.error });
    await turnLog(undefined, [{ action: { type: "send_whatsapp_template", templateName: chosen.name, agenda: row.kind }, ok: false }]);
    return "failed";
  }
  await finish(row.id, "SENT", { sentVia: "template", templateName: chosen.name, sentMessageId: res.messageId });
  record.outcome = "sent";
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
        ...(row.kind === "event" ? { appendIfOpen: true } : {}),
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
  stopIfSuperseded: boolean,
): Promise<DispatchResult | "superseded"> {
  const end = seq.onEnd!;
  traceStep("agenda", `Follow-up "${seq.name || seq.id}" terminou sem resposta → ${end.action}`);
  let reply: string | undefined;
  const executed: Array<{ action: { type: string; [k: string]: unknown }; ok: boolean }> = [];
  let endHandoff: { ok: boolean; owner: "agente" | "pessoa" } | null = null;
  try {
    const message = end.message?.trim() ? renderMessage(end.message, vars, defaultFormatter()) : "";
    if (end.action === "close") {
      if (convStatus !== "RESOLVED") {
        if (message && canText) {
          const res = await sendText(message);
          if (stopIfSuperseded && res.reason === "superseded") return "superseded";
          if (res.sent) reply = message;
        }
        const { closeState } = await import("./engine");
        await closeState(row.organizationId, row.conversationId, row.agentId, row.dealId ?? undefined, config, undefined, "inactivity", row.contactId, {}, null);
      }
      executed.push({ action: { type: "close_conversation" }, ok: true });
    } else if (end.action === "handoff") {
      if (reopen) await reopenForAgent(row);
      if (message && canText) {
        const res = await sendText(message);
        if (stopIfSuperseded && res.reason === "superseded") return "superseded";
        if (res.sent) reply = message;
      }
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
  await runResumeSweeps(now).catch((err) => log.warn({ err: err instanceof Error ? err.message : err }, "[ai-v2 agenda] varredura da retomada falhou"));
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
      // Vencida por leitura da etiqueta de parar que falhou (kill switch liberado): motivo próprio, sem culpar o kill switch.
      const byStopRead = gate.allowed && heldByStopRead(row);
      noteProactiveHoldExpired("agenda", byStopRead ? "stop_tag_unreadable" : gate.allowed ? "stopped" : gate.reason, row.organizationId);
      const done = await finish(row.id, "CANCELLED", { outcome: "proactive_hold_expired", lastError: byStopRead ? "retida pela leitura da etiqueta de parar que falhou, além da validade; não enviada" : "retida pelo kill switch além da validade; não enviada" }).catch(() => 0);
      if (done === 1) await taskForUnsentEvent(row, "proactive_hold_expired");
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
      const done = await finish(row.id, "FAILED", { outcome: "send_failed", lastError: msg }).catch(() => 0);
      // 0 = a linha já tinha saído quando o erro veio: nada a pedir à equipe.
      if (done === 1) await taskForUnsentEvent(row, "send_failed");
    }
  }
  if (planned + sent + cancelled > 0) log.info({ planejados: planned, enviados: sent, cancelados: cancelled }, "[ai-v2 agenda] resumo");
  return { planned, sent, cancelled };
}
