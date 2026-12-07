/**
 * "Logs" do CRM no MCP (escopo `logs:read`) — as abas da tela /logs:
 *   list_activity_log  → Eventos (quem fez o quê, em qualquer entidade)
 *   get_activity_stats → Estatísticas (por ator, entidade, tipo, dia e hora)
 *   list_calls         → Chamadas (+ resumo do período)
 *   get_system_usage   → Uso do sistema (tempo de uso do CRM por usuário)
 *
 * Só admin e gestor, como a tela (`requireManager`): operador recebe erro
 * mesmo com o escopo ligado. Tudo no `prisma` escopado pela org da conexão
 * (as agregações em SQL recebem o `organizationId` explícito).
 *
 * O que NUNCA sai: o `meta` cru dos eventos (onde ficam prévias de
 * mensagens, notas internas e comentários), a URL da gravação das chamadas e
 * o e-mail dos usuários. Telefone/e-mail que aparecerem em valores de campo,
 * rótulos ou no número da chamada seguem o toggle de PII da organização.
 */
import type { CallDirection, CallStatus, Prisma } from "@prisma/client";

import { requirePermissionForUser } from "@/lib/authz/resource-policy";
import { maskEmail, maskPhone } from "@/lib/pii-mask";
import { prisma } from "@/lib/prisma";
import { loadActivityFeedStats, parseActivityStatsWindow } from "@/services/activity-feed-stats";
import { getSystemActivityAggregate } from "@/services/system-activity";

import { parseBound, tabulationPaths } from "./tools-conversations";
import {
  OWN_ONLY_DENIED,
  resolvePeriod,
  ToolError,
  truncate,
  type PeriodArgs,
  type ToolEnv,
} from "./tools";

function managerOnly(env: ToolEnv) {
  if (env.ownOnly) throw new ToolError("forbidden", OWN_ONLY_DENIED);
}

// ──────────────────────────────────────────────────────────────────────
// PII em texto solto (valores de campo, rótulos)
// ──────────────────────────────────────────────────────────────────────

const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
const PHONE_RE = /\+?\d[\d\s().-]{7,}\d/g;

/** Mascara e-mails e telefones dentro de um texto quando a org não libera PII. */
export function maskPiiText(env: Pick<ToolEnv, "exposeContactPii">, v: string | null | undefined, max = 200) {
  const t = truncate(v ?? null, max);
  if (!t || env.exposeContactPii) return t;
  return t.replace(EMAIL_RE, (m) => maskEmail(m)).replace(PHONE_RE, (m) => maskPhone(m));
}

// ──────────────────────────────────────────────────────────────────────
// list_activity_log — aba "Eventos"
// ──────────────────────────────────────────────────────────────────────

const ACTOR_IN: Record<string, string> = {
  pessoa: "HUMAN",
  ia: "AI",
  automacao: "AUTOMATION",
  integracao: "INTEGRATION",
  sistema: "SYSTEM",
};
const ACTOR_OUT: Record<string, string> = Object.fromEntries(Object.entries(ACTOR_IN).map(([k, v]) => [v, k]));

export const LOG_ENTITY_TYPES = [
  "DEAL",
  "CONTACT",
  "CONVERSATION",
  "MESSAGE",
  "ACTIVITY",
  "NOTE",
  "TAG",
  "PIPELINE",
  "STAGE",
  "AUTOMATION",
  "PRODUCT",
] as const;
export const LOG_ACTOR_TYPES = ["pessoa", "ia", "automacao", "integracao", "sistema"] as const;

/** Tipos cujos valores antes/depois são texto livre (mensagem, nota, comentário): não saem. */
function isFreeTextType(type: string): boolean {
  return /MESSAGE|NOTE|COMMENT/.test(type);
}

export type ActivityLogArgs = {
  entityTypes?: string[];
  actorTypes?: string[];
  types?: string[];
  actorUserId?: string;
  dealId?: string;
  contactId?: string;
  conversationId?: string;
  from?: string;
  to?: string;
  search?: string;
  pipelineId?: string;
  stageFromId?: string;
  stageToId?: string;
  cursor?: string;
  limit?: number;
};

function stageRef(side: "from" | "to", id: string): Prisma.ActivityEventWhereInput {
  return {
    OR: [
      side === "from" ? { fromStageId: id } : { toStageId: id },
      { meta: { path: [side, "id"], equals: id } },
      { meta: { path: [side], equals: id } },
    ],
  };
}

function decodeLogCursor(raw: string): { at: Date; id: string } {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { at: string; id: string };
    const at = new Date(c.at);
    if (typeof c.id !== "string" || Number.isNaN(at.getTime())) throw new Error("cursor");
    return { at, id: c.id };
  } catch {
    throw new ToolError("invalid_argument", "cursor inválido (use o nextCursor da mesma consulta).");
  }
}

function metaOf(m: unknown): Record<string, unknown> {
  return m && typeof m === "object" && !Array.isArray(m) ? (m as Record<string, unknown>) : {};
}
function idIn(v: unknown): string | null {
  if (typeof v === "string" && v) return v;
  const id = metaOf(v).id;
  return typeof id === "string" && id ? id : null;
}

export async function listActivityLog(env: ToolEnv, args: ActivityLogArgs) {
  managerOnly(env);
  const limit = Math.min(100, Math.max(1, args.limit ?? 50));
  const and: Prisma.ActivityEventWhereInput[] = [];

  const entityTypes = (args.entityTypes ?? []).filter((t) => (LOG_ENTITY_TYPES as readonly string[]).includes(t));
  if (entityTypes.length) and.push({ entityType: { in: entityTypes as never } });
  const actorTypes = (args.actorTypes ?? []).map((a) => ACTOR_IN[a]).filter(Boolean);
  if (actorTypes.length) and.push({ actorType: { in: actorTypes as never } });
  const stageTransition = Boolean(args.pipelineId || args.stageFromId || args.stageToId);
  if (stageTransition) {
    and.push({ type: "STAGE_CHANGED" });
    if (args.stageFromId) and.push(stageRef("from", args.stageFromId));
    if (args.stageToId) and.push(stageRef("to", args.stageToId));
    if (args.pipelineId && !args.stageFromId && !args.stageToId) {
      and.push({
        OR: [
          { pipelineId: args.pipelineId },
          { meta: { path: ["pipelineId"], equals: args.pipelineId } },
          { meta: { path: ["from", "pipelineId"], equals: args.pipelineId } },
          { meta: { path: ["to", "pipelineId"], equals: args.pipelineId } },
        ],
      });
    }
  } else if (args.types?.length) {
    and.push({ type: { in: args.types.map((t) => t.trim().toUpperCase()).filter(Boolean) } });
  }
  if (args.actorUserId) and.push({ actorUserId: args.actorUserId === "me" ? env.user.id : args.actorUserId });
  if (args.dealId) and.push({ dealId: args.dealId });
  if (args.contactId) and.push({ contactId: args.contactId });
  if (args.conversationId) and.push({ conversationId: args.conversationId });

  const gte = parseBound(args.from, false, "from");
  const lte = parseBound(args.to, true, "to");
  if (gte && lte && gte > lte) throw new ToolError("invalid_argument", "from depois de to.");
  if (gte || lte) and.push({ occurredAt: { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } });

  const q = args.search?.trim();
  if (q) {
    and.push({
      OR: [
        { entityLabel: { contains: q, mode: "insensitive" } },
        { actorLabel: { contains: q, mode: "insensitive" } },
        { type: { contains: q, mode: "insensitive" } },
      ],
    });
  }
  if (args.cursor) {
    const c = decodeLogCursor(args.cursor);
    and.push({ OR: [{ occurredAt: { lt: c.at } }, { occurredAt: c.at, id: { lt: c.id } }] });
  }

  const rows = await prisma.activityEvent.findMany({
    where: and.length ? { AND: and } : {},
    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: {
      id: true,
      occurredAt: true,
      type: true,
      entityType: true,
      entityId: true,
      entityLabel: true,
      dealId: true,
      contactId: true,
      conversationId: true,
      pipelineId: true,
      fromStageId: true,
      toStageId: true,
      tabulationId: true,
      departmentId: true,
      channel: true,
      source: true,
      actorType: true,
      actorLabel: true,
      actorSublabel: true,
      actorUser: { select: { id: true, name: true } },
      field: true,
      oldValue: true,
      newValue: true,
      meta: true,
    },
  });
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;

  // Nomes de etapa/funil/departamento/tabulação e do contato — por id, na org.
  const stageIds = new Set<string>();
  const deptIds = new Set<string>();
  const contactIds = new Set<string>();
  for (const r of items) {
    const m = metaOf(r.meta);
    for (const s of [r.fromStageId, r.toStageId, idIn(m.from), idIn(m.to)]) if (s) stageIds.add(s);
    if (r.departmentId) deptIds.add(r.departmentId);
    if (r.contactId) contactIds.add(r.contactId);
  }
  const [stages, depts, contacts, tabPaths] = await Promise.all([
    stageIds.size
      ? prisma.stage.findMany({
          where: { id: { in: [...stageIds] } },
          select: { id: true, name: true, pipeline: { select: { name: true } } },
        })
      : [],
    deptIds.size ? prisma.department.findMany({ where: { id: { in: [...deptIds] } }, select: { id: true, name: true } }) : [],
    contactIds.size ? prisma.contact.findMany({ where: { id: { in: [...contactIds] } }, select: { id: true, name: true } }) : [],
    tabulationPaths(items.map((r) => r.tabulationId).filter((v): v is string => Boolean(v))),
  ]);
  const stageById = new Map(stages.map((s) => [s.id, s]));
  const deptById = new Map(depts.map((d) => [d.id, d.name]));
  const contactById = new Map(contacts.map((c) => [c.id, c.name]));
  const stageOut = (id: string | null) => {
    const s = id ? stageById.get(id) : undefined;
    return s ? { id: s.id, name: s.name, pipeline: s.pipeline?.name ?? null } : id ? { id, name: null, pipeline: null } : null;
  };

  const events = items.map((r) => {
    const m = metaOf(r.meta);
    const freeText = isFreeTextType(r.type);
    const fromStage = r.fromStageId ?? idIn(m.from);
    const toStage = r.toStageId ?? idIn(m.to);
    const label = typeof m.label === "string" ? m.label : null;
    return {
      id: r.id,
      at: r.occurredAt.toISOString(),
      type: r.type,
      entity: { type: r.entityType, id: r.entityId, label: maskPiiText(env, r.entityLabel, 120) },
      actor: {
        type: ACTOR_OUT[String(r.actorType)] ?? String(r.actorType).toLowerCase(),
        userId: r.actorUser?.id ?? null,
        name: r.actorUser?.name ?? maskPiiText(env, r.actorLabel, 120),
        detail: maskPiiText(env, r.actorSublabel, 120),
      },
      dealId: r.dealId,
      contact: r.contactId ? { id: r.contactId, name: contactById.get(r.contactId) ?? null } : null,
      conversationId: r.conversationId,
      ...(r.field || label ? { field: label ?? r.field } : {}),
      ...(freeText
        ? {}
        : r.oldValue != null || r.newValue != null
          ? { from: maskPiiText(env, r.oldValue), to: maskPiiText(env, r.newValue) }
          : {}),
      ...(fromStage || toStage ? { stage: { from: stageOut(fromStage), to: stageOut(toStage) } } : {}),
      ...(r.tabulationId ? { tabulation: { id: r.tabulationId, path: tabPaths.get(r.tabulationId) ?? null } } : {}),
      ...(r.departmentId ? { department: deptById.get(r.departmentId) ?? null } : {}),
      ...(r.channel ? { channel: r.channel } : {}),
      ...(r.source ? { source: r.source } : {}),
      ...(typeof m.reason === "string" && m.reason ? { reason: truncate(m.reason, 200) } : {}),
    };
  });
  const last = items[items.length - 1];
  return {
    hasMore,
    nextCursor:
      hasMore && last
        ? Buffer.from(JSON.stringify({ at: last.occurredAt.toISOString(), id: last.id })).toString("base64url")
        : null,
    items: events,
  };
}

// ──────────────────────────────────────────────────────────────────────
// get_activity_stats — aba "Estatísticas"
// ──────────────────────────────────────────────────────────────────────

export async function getActivityStats(env: ToolEnv, args: PeriodArgs & { from?: string; to?: string }) {
  managerOnly(env);
  const sp = new URLSearchParams();
  if (args.from) sp.set("from", args.from);
  if (args.to) sp.set("to", args.to);
  if (!args.from && !args.to) {
    sp.set("period", args.period ?? "last_30");
    if (args.startDate) sp.set("startDate", args.startDate);
    if (args.endDate) sp.set("endDate", args.endDate);
  }
  const parsed = parseActivityStatsWindow(sp);
  if (!parsed.ok) throw new ToolError("invalid_argument", parsed.message);
  const { from, to, rangeClamped } = parsed.window;
  const stats = await loadActivityFeedStats(env.user.organizationId, { from, to });
  const byActor = Object.fromEntries(
    Object.entries(stats.totals.byActorType).map(([k, v]) => [ACTOR_OUT[k] ?? k.toLowerCase(), v]),
  );
  return {
    window: stats.window,
    rangeClamped,
    total: stats.totals.total,
    byActorType: byActor,
    byEntityType: stats.totals.byEntityType,
    topTypes: stats.totals.byType,
    perDay: stats.timelineByActor.map((d) => ({
      day: d.day,
      total: d.HUMAN + d.AI + d.AUTOMATION + d.INTEGRATION + d.SYSTEM,
      pessoa: d.HUMAN,
      ia: d.AI,
      automacao: d.AUTOMATION,
      integracao: d.INTEGRATION,
      sistema: d.SYSTEM,
    })),
    perHour: stats.hourly,
  };
}

// ──────────────────────────────────────────────────────────────────────
// list_calls — aba "Chamadas"
// ──────────────────────────────────────────────────────────────────────

export type ListCallsArgs = {
  direction?: CallDirection;
  status?: CallStatus;
  contactId?: string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  sortBy?: "startedAt" | "durationSeconds";
  order?: "asc" | "desc";
  page?: number;
  perPage?: number;
};

export async function listCallsTool(env: ToolEnv, args: ListCallsArgs) {
  managerOnly(env);
  // Mesma checagem de GET /api/calls: `call:view` ou liberação "Chamadas" por usuário.
  if (await requirePermissionForUser(env.user, "call:view")) {
    throw new ToolError("forbidden", "Seu usuário no CRM não tem acesso ao histórico de chamadas.");
  }
  const perPage = Math.min(50, Math.max(1, args.perPage ?? 20));
  const base = {
    contactId: args.contactId,
    search: args.search?.trim() || undefined,
    dateFrom: args.dateFrom,
    dateTo: args.dateTo,
  };
  // Import tardio: `services/calls` puxa `auth-helpers` (next-auth), que as
  // outras ferramentas não precisam carregar.
  const { getCallsStats, listCalls } = await import("@/services/calls");
  const [result, summary] = await Promise.all([
    listCalls({
      ...base,
      direction: args.direction,
      status: args.status,
      sortBy: args.sortBy,
      sortDir: args.order,
      page: args.page ?? 1,
      perPage,
    }),
    getCallsStats(base),
  ]);
  const phone = (v: string | null | undefined) => (v ? (env.exposeContactPii ? v : maskPhone(v)) : null);
  return {
    summary,
    total: result.total,
    page: result.page,
    perPage: result.perPage,
    calls: result.calls.map((c) => ({
      id: c.id,
      direction: c.direction,
      status: c.status,
      phone: phone(c.direction === "INBOUND" ? c.fromNumber : c.toNumber),
      contact: c.contact ? { id: c.contact.id, name: c.contact.name ?? null } : null,
      agent: c.agent ? { id: c.agent.id, name: c.agent.name } : null,
      dealId: c.dealId ?? null,
      startedAt: (c.startedAt ?? c.createdAt)?.toISOString() ?? null,
      answeredAt: c.answeredAt?.toISOString() ?? null,
      endedAt: c.endedAt?.toISOString() ?? null,
      durationSeconds: c.durationSeconds ?? null,
      hasRecording: Boolean(c.recordingUrl),
    })),
  };
}

// ──────────────────────────────────────────────────────────────────────
// get_system_usage — aba "Uso do sistema"
// ──────────────────────────────────────────────────────────────────────

export async function getSystemUsage(env: ToolEnv, args: PeriodArgs) {
  managerOnly(env);
  const range = resolvePeriod({ ...args, period: args.period ?? "today" });
  let rows: Awaited<ReturnType<typeof getSystemActivityAggregate>>;
  try {
    rows = await getSystemActivityAggregate({ organizationId: env.user.organizationId, from: range.from, to: range.to });
  } catch (err) {
    if (String((err as Error)?.message).includes("system_activity_sessions")) rows = [];
    else throw err;
  }
  const min = (s: number) => Math.round((s / 60) * 10) / 10;
  return {
    window: { from: range.from.toISOString(), to: range.to.toISOString() },
    users: rows.map((r) => ({
      userId: r.userId,
      name: r.userName,
      activeNow: r.activeNow,
      lastActivityAt: r.lastActivityAt,
      totalMinutes: min(r.totalSeconds),
      sessions: r.sessionCount,
      averageSessionMinutes: min(r.averageSessionSeconds),
      interactions: r.interactionCount,
    })),
  };
}
