/**
 * Relatório diário de linhagem (leitor da E1.1). Por dia e por agente: quantos
 * turnos casam com uma versão publicada, quantos não casam e por quê, e o
 * rótulo de produção ou teste. Turno que não casa vira achado.
 *
 * Lê só as chaves `loadedVersion`, `source` e `sourceBasis` do registro de
 * fatos, agregadas no banco: nenhum texto de mensagem sai daqui.
 * Nenhum domínio de cliente.
 */

import { prismaBase } from "@/lib/prisma-base";
import { getLogger } from "@/lib/logger";
import { ensureV2AgentSchema } from "./ensure-schema";

const log = getLogger("ai-v2.lineage-report");

/** Fuso dos dias do relatório (o mesmo das telas do CRM). */
export const LINEAGE_REPORT_TIME_ZONE = "America/Sao_Paulo";
export const LINEAGE_REPORT_MAX_DAYS = 62;

/** Linha agregada vinda do banco: um grupo (dia, agente, combinação das chaves). */
export type LineageGroupRow = {
  day: string;
  agentId: string;
  /** `loadedVersion.match`; nulo quando o turno não tem a chave. */
  match: string | null;
  basis: string | null;
  /** A versão carregada é de outro agente que não o do registro. */
  agentDiffers: boolean;
  source: string | null;
  sourceBasis: string | null;
  /** O turno é posterior ao primeiro turno com a chave na janela (já com a E1.1 no ar). */
  afterFirstKeyed: boolean;
  n: number;
};

export type LineageDay = {
  day: string;
  agentId: string;
  turns: number;
  /** Turnos com a chave `loadedVersion`. */
  withKey: number;
  exact: number;
  mismatch: number;
  noPublishedVersion: number;
  lookupFailed: number;
  loadedInTurn: number;
  resolvedAtLog: number;
  /** Versão carregada de um agente diferente do registro (transferência no meio do turno). */
  loadedAgentDiffers: number;
  production: number;
  test: number;
  /** Rótulo resolvido na gravação (registro fora do motor). */
  sourceAtLog: number;
  /** Rótulo que não pôde ser resolvido (gravado como teste). */
  sourceUnresolved: number;
  /** Sem chave e anterior à E1.1 na janela: legado, não é achado. */
  legacyWithoutKey: number;
  /** Sem chave depois que a E1.1 já gravava: achado. */
  missingKey: number;
  missingSource: number;
};

export type LineageFindingKind =
  | "mismatch"
  | "no_published_version"
  | "lookup_failed"
  | "missing_key"
  | "missing_source"
  | "source_unresolved";

export type LineageFinding = { day: string; agentId: string; kind: LineageFindingKind; count: number };

export type LineageReport = {
  from: string;
  to: string;
  timeZone: string;
  days: LineageDay[];
  findings: LineageFinding[];
  totals: {
    turns: number;
    /** Turnos posteriores ao primeiro turno com a chave: denominador da métrica. */
    newTurns: number;
    /** Turnos novos que casam com uma versão publicada. */
    newTurnsExact: number;
    /** newTurnsExact / newTurns; nulo sem turno novo. */
    matchRate: number | null;
    newTurnsLabeled: number;
    labelRate: number | null;
  };
};

const emptyDay = (day: string, agentId: string): LineageDay => ({
  day,
  agentId,
  turns: 0,
  withKey: 0,
  exact: 0,
  mismatch: 0,
  noPublishedVersion: 0,
  lookupFailed: 0,
  loadedInTurn: 0,
  resolvedAtLog: 0,
  loadedAgentDiffers: 0,
  production: 0,
  test: 0,
  sourceAtLog: 0,
  sourceUnresolved: 0,
  legacyWithoutKey: 0,
  missingKey: 0,
  missingSource: 0,
});

/** Agregação pura (testável sem banco). */
export function aggregateLineage(rows: LineageGroupRow[], range: { from: string; to: string }): LineageReport {
  const byKey = new Map<string, LineageDay>();
  let newTurns = 0;
  let newTurnsExact = 0;
  let newTurnsLabeled = 0;
  let turns = 0;
  for (const r of rows) {
    const n = Number(r.n) || 0;
    if (n <= 0) continue;
    const key = `${r.day}|${r.agentId}`;
    const d = byKey.get(key) ?? emptyDay(r.day, r.agentId);
    byKey.set(key, d);
    d.turns += n;
    turns += n;
    const labeled = r.source === "production" || r.source === "test";
    if (r.source === "production") d.production += n;
    if (r.source === "test") d.test += n;
    if (labeled && r.sourceBasis === "agent_config_at_log") d.sourceAtLog += n;
    if (labeled && r.sourceBasis === "fallback_unresolved") d.sourceUnresolved += n;
    if (r.match) {
      d.withKey += n;
      if (r.match === "exact") d.exact += n;
      else if (r.match === "mismatch") d.mismatch += n;
      else if (r.match === "no_published_version") d.noPublishedVersion += n;
      else d.lookupFailed += n;
      if (r.basis === "loaded_in_turn") d.loadedInTurn += n;
      if (r.basis === "resolved_at_log") d.resolvedAtLog += n;
      if (r.agentDiffers) d.loadedAgentDiffers += n;
    }
    if (r.afterFirstKeyed) {
      newTurns += n;
      if (r.match === "exact") newTurnsExact += n;
      if (labeled) newTurnsLabeled += n;
      if (!r.match) d.missingKey += n;
      if (!labeled) d.missingSource += n;
    } else if (!r.match) {
      d.legacyWithoutKey += n;
    }
  }
  const days = [...byKey.values()].sort((a, b) => (a.day === b.day ? a.agentId.localeCompare(b.agentId) : a.day.localeCompare(b.day)));
  const findings: LineageFinding[] = [];
  for (const d of days) {
    const push = (kind: LineageFindingKind, count: number) => {
      if (count > 0) findings.push({ day: d.day, agentId: d.agentId, kind, count });
    };
    push("mismatch", d.mismatch);
    push("no_published_version", d.noPublishedVersion);
    push("lookup_failed", d.lookupFailed);
    push("missing_key", d.missingKey);
    push("missing_source", d.missingSource);
    push("source_unresolved", d.sourceUnresolved);
  }
  return {
    from: range.from,
    to: range.to,
    timeZone: LINEAGE_REPORT_TIME_ZONE,
    days,
    findings,
    totals: {
      turns,
      newTurns,
      newTurnsExact,
      matchRate: newTurns > 0 ? newTurnsExact / newTurns : null,
      newTurnsLabeled,
      labelRate: newTurns > 0 ? newTurnsLabeled / newTurns : null,
    },
  };
}

const db = prismaBase as unknown as {
  $queryRawUnsafe: <T = unknown>(q: string, ...v: unknown[]) => Promise<T>;
};

/** Dia "AAAA-MM-DD" no fuso de Brasília; `end` = início do dia seguinte. */
export function parseReportDay(s: string | null, end: boolean): Date | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00-03:00`);
  if (end) d.setUTCDate(d.getUTCDate() + 1);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Período limitado e coerente: `to` exclusivo, no máximo `LINEAGE_REPORT_MAX_DAYS`. */
export function clampLineageRange(from: Date, to: Date): { from: Date; to: Date } {
  const end = Number.isFinite(to.getTime()) ? to : new Date();
  const maxSpan = LINEAGE_REPORT_MAX_DAYS * 86_400_000;
  let start = Number.isFinite(from.getTime()) ? from : new Date(end.getTime() - 7 * 86_400_000);
  if (start.getTime() >= end.getTime()) start = new Date(end.getTime() - 86_400_000);
  if (end.getTime() - start.getTime() > maxSpan) start = new Date(end.getTime() - maxSpan);
  return { from: start, to: end };
}

export async function getLineageReport(args: {
  organizationId: string;
  from: Date;
  to: Date;
  agentId?: string;
}): Promise<LineageReport> {
  if (!args.organizationId) throw new Error("organizationId obrigatório");
  await ensureV2AgentSchema().catch(() => undefined);
  const { from, to } = clampLineageRange(args.from, args.to);
  const params: unknown[] = [args.organizationId, from, to, LINEAGE_REPORT_TIME_ZONE];
  const agentFilter = args.agentId ? ` AND l."agentId" = $5` : "";
  if (args.agentId) params.push(args.agentId);
  // raw-sql-revisado: agregado por dia sobre chaves de linhagem do log de turno, organização como parâmetro ligado ($1), sem texto
  const rows = await db.$queryRawUnsafe<LineageGroupRow[]>(
    `WITH t AS (
       SELECT l."agentId", l."createdAt", l."contextSnapshot"->'facts' AS f
         FROM "ai_simple_turn_logs" l
        WHERE l."organizationId" = $1 AND l."createdAt" >= $2 AND l."createdAt" < $3${agentFilter}
     ), first_keyed AS (
       SELECT MIN(t."createdAt") AS at FROM t WHERE (t.f->'loadedVersion') IS NOT NULL
     )
     SELECT to_char(t."createdAt" AT TIME ZONE $4, 'YYYY-MM-DD') AS "day",
            t."agentId",
            t.f->'loadedVersion'->>'match' AS "match",
            t.f->'loadedVersion'->>'basis' AS "basis",
            COALESCE((t.f->'loadedVersion'->>'agentId') IS DISTINCT FROM t."agentId" AND (t.f->'loadedVersion') IS NOT NULL, false) AS "agentDiffers",
            t.f->>'source' AS "source",
            t.f->>'sourceBasis' AS "sourceBasis",
            COALESCE(fk.at IS NOT NULL AND t."createdAt" >= fk.at, false) AS "afterFirstKeyed",
            COUNT(*)::int AS "n"
       FROM t CROSS JOIN first_keyed fk
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8`,
    ...params,
  );
  return aggregateLineage(rows, { from: from.toISOString(), to: to.toISOString() });
}

/**
 * Passada diária: relatório do dia anterior para cada organização com agente
 * do motor v2, e um aviso no log por achado. Só lê.
 */
export async function runDailyLineageCheck(now = new Date()): Promise<{ organizations: number; findings: number; byOrganization: Array<{ organizationId: string; findings: LineageFinding[]; totals: LineageReport["totals"] }> }> {
  const to = new Date(now);
  const from = new Date(now.getTime() - 86_400_000);
  const orgs = (await (prismaBase as unknown as {
    aIAgentConfig: { findMany: (a: unknown) => Promise<Array<{ organizationId: string }>> };
  }).aIAgentConfig.findMany({
    where: { engine: "simple" },
    distinct: ["organizationId"],
    select: { organizationId: true },
  })) ?? [];
  const byOrganization: Array<{ organizationId: string; findings: LineageFinding[]; totals: LineageReport["totals"] }> = [];
  let findings = 0;
  for (const { organizationId } of orgs) {
    const report = await getLineageReport({ organizationId, from, to });
    byOrganization.push({ organizationId, findings: report.findings, totals: report.totals });
    for (const f of report.findings) {
      findings += 1;
      log.warn({ organizationId, ...f }, "[ai-v2] achado de linhagem: turno sem versão publicada casada ou sem rótulo");
    }
  }
  return { organizations: orgs.length, findings, byOrganization };
}
