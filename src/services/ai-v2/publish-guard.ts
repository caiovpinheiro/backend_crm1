/**
 * Guarda da publicação do agente v2 (E0.2 — publicação sem bypass).
 *
 * Três regras:
 *  1. Validador que lança exceção barra a publicação (falha fechada).
 *  2. Achado que bloqueia só é contornável quando o código está na lista
 *     explícita de flexibilizáveis (`BREAK_GLASS_FLEXIBLE_CODES`). Código
 *     novo, desconhecido ou crítico nunca é contornável: a lista é de
 *     permissão, não de proibição.
 *  3. Contornar exige quebra de vidro: permissão própria, motivo, validade
 *     curta, uso único, trilha e alerta. Nenhuma quebra de vidro passa por
 *     cima de referência a outra organização, configuração que não passa no
 *     schema (integridade da versão) ou validador indisponível.
 *
 * A quebra de vidro mora na trilha `ai_agent_config_audits`, que só este
 * código escreve. Não usa `organization_settings`: a rota genérica de
 * configurações da org grava qualquer chave, e a autorização seria forjável.
 */

import { prisma } from "@/lib/prisma";
import { prismaBase } from "@/lib/prisma-base";
import { validateV2Config } from "@/lib/ai-v2/config";
import { getLogger } from "@/lib/logger";
import type { ValidationFinding } from "./config-validators";

const log = getLogger("ai-v2.publish-guard");

// ─── Classificação dos achados ───────────────────────────────────────────

/**
 * Achados que bloqueiam e que uma quebra de vidro pode contornar: defeitos de
 * qualidade da configuração (destino apagado, campo inexistente, folha de
 * tabulação inativa…). Nenhum deles mexe em organização, consentimento,
 * segurança ou integridade da versão. Fora desta lista, todo achado que
 * bloqueia é crítico.
 */
export const BREAK_GLASS_FLEXIBLE_CODES: ReadonlySet<string> = new Set([
  "destino_sem_id",
  "destino_inexistente",
  "autotransferencia",
  "destino_desligado",
  "ciclo_entre_agentes",
  "aviso_sem_inicio",
  "pausa_invalida",
  "campo_variante_acento",
  "campo_inexistente",
  "tabulacao_inexistente",
]);

/** Códigos dos validadores críticos desta guarda (nunca contornáveis). */
export const CRITICAL_CODES = {
  crossOrg: "referencia_outra_organizacao",
  invalidSchema: "configuracao_invalida",
} as const;

export type ClassifiedFindings = {
  /** Bloqueiam e nenhuma quebra de vidro contorna. */
  critical: ValidationFinding[];
  /** Bloqueiam, mas a quebra de vidro pode contornar. */
  flexible: ValidationFinding[];
};

/** Separa os achados que bloqueiam em críticos e flexibilizáveis. Avisos ficam de fora. */
export function classifyBlockingFindings(findings: ValidationFinding[]): ClassifiedFindings {
  const critical: ValidationFinding[] = [];
  const flexible: ValidationFinding[] = [];
  for (const f of findings) {
    if (f.severity !== "bloqueia") continue;
    if (BREAK_GLASS_FLEXIBLE_CODES.has(f.code)) flexible.push(f);
    else critical.push(f);
  }
  return { critical, flexible };
}

// ─── Validadores críticos ────────────────────────────────────────────────

/** A configuração do rascunho passa no schema? Sem isso, não há versão íntegra para gravar. */
export function schemaFindings(agentId: string, raw: unknown): ValidationFinding[] {
  if (raw == null) {
    return [{ code: CRITICAL_CODES.invalidSchema, severity: "bloqueia", agentId, path: "", message: "Nenhuma configuração para publicar." }];
  }
  const parsed = validateV2Config(raw);
  if (parsed.ok) return [];
  const first = parsed.errors.issues[0];
  return [{
    code: CRITICAL_CODES.invalidSchema,
    severity: "bloqueia",
    agentId,
    path: first?.path?.join(".") ?? "",
    message: "A configuração não passa na validação de formato: não dá para gravar uma versão íntegra.",
    evidence: `${parsed.errors.issues.length} problema(s) de formato`,
  }];
}

// Identificadores gerados pelo banco: cuid (Prisma `@default(cuid())`) e uuid.
const CUID_RE = /^c[a-z0-9]{20,31}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Todo valor da configuração com cara de identificador do banco, com o campo
 * de onde veio. Varre a árvore inteira em vez de uma lista de campos: campo
 * novo que guarde um id entra na checagem sem ninguém lembrar de incluí-lo.
 */
export function collectIdCandidates(value: unknown, path = "", out: Array<{ id: string; path: string }> = []): Array<{ id: string; path: string }> {
  if (typeof value === "string") {
    const v = value.trim();
    if (CUID_RE.test(v) || UUID_RE.test(v)) out.push({ id: v, path });
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => collectIdCandidates(item, `${path}[${i}]`, out));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // A chave também pode ser id (ex.: `tabulation.byTheme`, mapa por id).
      if (CUID_RE.test(k) || UUID_RE.test(k)) out.push({ id: k, path: path ? `${path}.${k}` : k });
      collectIdCandidates(v, path ? `${path}.${k}` : k, out);
    }
  }
  return out;
}

/**
 * Tabelas cujos ids a configuração do agente pode referenciar. Todas têm
 * `organizationId`; `users.organizationId` é nulo só para super-admin, que
 * também não é destino válido.
 */
export const CROSS_ORG_TABLES: ReadonlyArray<{ table: string; label: string }> = [
  { table: "ai_agent_configs", label: "agente de IA" },
  { table: "users", label: "pessoa" },
  { table: "departments", label: "departamento" },
  { table: "distribution_rules", label: "regra de distribuição" },
  { table: "automations", label: "fluxo de automação" },
  { table: "channels", label: "número/canal" },
  { table: "tabulations", label: "folha de tabulação" },
  { table: "whatsapp_flow_definitions", label: "formulário do WhatsApp" },
  { table: "pipelines", label: "funil" },
  { table: "stages", label: "etapa" },
  { table: "loss_reasons", label: "motivo de perda" },
  { table: "message_templates", label: "modelo de mensagem" },
];

type RawDb = { $queryRawUnsafe: <T = unknown>(sql: string, ...values: unknown[]) => Promise<T> };

/**
 * Referências da configuração que existem, mas em OUTRA organização.
 *
 * Usa `prismaBase` de propósito: o cliente com escopo de organização só
 * enxerga a org da sessão e devolveria "não existe" — que é exatamente o que
 * esconde o vazamento. Só ids e o nome da tabela voltam; nenhum dado da outra
 * organização sai daqui. Erro de banco propaga (a rota responde 503).
 */
export async function crossOrgReferenceFindings(
  organizationId: string,
  agentId: string,
  raw: unknown,
  db: RawDb = prismaBase as unknown as RawDb,
): Promise<ValidationFinding[]> {
  const candidates = collectIdCandidates(raw);
  if (candidates.length === 0) return [];
  const ids = [...new Set(candidates.map((c) => c.id))];
  const sql = CROSS_ORG_TABLES.map(
    (t) => `SELECT id, '${t.table}' AS tbl FROM "${t.table}" WHERE id = ANY($1::text[]) AND "organizationId" IS DISTINCT FROM $2`,
  ).join(" UNION ALL ");
  const rows = await db.$queryRawUnsafe<Array<{ id: string; tbl: string }>>(sql, ids, organizationId);
  if (!rows?.length) return [];
  const labelOf = new Map(CROSS_ORG_TABLES.map((t) => [t.table, t.label]));
  const foreign = new Map(rows.map((r) => [r.id, labelOf.get(r.tbl) ?? r.tbl]));
  return candidates
    .filter((c) => foreign.has(c.id))
    .map((c) => ({
      code: CRITICAL_CODES.crossOrg,
      severity: "bloqueia" as const,
      agentId,
      path: c.path,
      message: `O campo aponta para ${foreign.get(c.id)} de outra organização. Isso nunca é publicado, nem com quebra de vidro.`,
      evidence: foreign.get(c.id),
    }));
}

// ─── Quebra de vidro ─────────────────────────────────────────────────────

export const BREAK_GLASS_PERMISSION = "ai_agent:publish_break_glass";
export const BREAK_GLASS_DEFAULT_MINUTES = 30;
export const BREAK_GLASS_MAX_MINUTES = 60;
export const BREAK_GLASS_REASON_MIN = 15;
export const BREAK_GLASS_REASON_MAX = 500;
const CLOCK_SKEW_MS = 2 * 60_000;

/** Eventos da trilha `ai_agent_config_audits` (coluna `source`). */
export const AUDIT_EVENTS = {
  put: "put",
  putRefused: "put_refused",
  publish: "publish",
  publishRefused: "publish_refused",
  breakGlassOpen: "break_glass_open",
  breakGlassUsed: "break_glass_used",
  restore: "restore",
} as const;
export type AuditEvent = (typeof AUDIT_EVENTS)[keyof typeof AUDIT_EVENTS];

export type AuditDiffEntry = { field: string; before?: unknown; after?: unknown };

type AuditDb = {
  aIAgentConfigAudit: {
    create: (args: { data: Record<string, unknown> }) => Promise<{ id: string }>;
    findMany: (args: unknown) => Promise<Array<{ id: string; userId: string | null; changedAt: Date; diff: unknown; source: string }>>;
  };
};

/** Grava uma linha da trilha. Dentro de transação, falha aqui desfaz a mudança. */
export async function writeConfigAudit(
  db: unknown,
  input: { organizationId: string; agentId: string; userId: string | null | undefined; event: AuditEvent; diff: AuditDiffEntry[] },
): Promise<{ id: string }> {
  return (db as AuditDb).aIAgentConfigAudit.create({
    data: {
      organizationId: input.organizationId,
      agentId: input.agentId,
      userId: input.userId ?? null,
      source: input.event,
      diff: input.diff,
    },
  });
}

/** Igual, fora de transação: recusa que não grava a trilha não deve virar 500. */
export async function writeConfigAuditSafe(
  db: unknown,
  input: Parameters<typeof writeConfigAudit>[1],
): Promise<void> {
  try {
    // Só grava para agente desta organização: id de outra org (ou inexistente)
    // não ganha linha na trilha desta.
    const owned = await (db as { aIAgentConfig: { findFirst: (args: unknown) => Promise<{ id: string } | null> } }).aIAgentConfig.findFirst({
      where: { id: input.agentId, organizationId: input.organizationId },
      select: { id: true },
    });
    if (!owned) return;
    await writeConfigAudit(db, input);
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : err, agentId: input.agentId, event: input.event }, "[publish-guard] trilha não gravada");
  }
}

export class BreakGlassInputError extends Error {
  readonly code = "BREAK_GLASS_INVALID";
}

/** Valida motivo e validade pedidos. Validade é limitada a `BREAK_GLASS_MAX_MINUTES`. */
export function parseBreakGlassInput(body: unknown): { reason: string; minutes: number } {
  const b = (body && typeof body === "object" ? body : {}) as { reason?: unknown; minutes?: unknown };
  const reason = typeof b.reason === "string" ? b.reason.replace(/\s+/g, " ").trim() : "";
  if (reason.length < BREAK_GLASS_REASON_MIN) {
    throw new BreakGlassInputError(`Explique o motivo em pelo menos ${BREAK_GLASS_REASON_MIN} caracteres.`);
  }
  if (reason.length > BREAK_GLASS_REASON_MAX) {
    throw new BreakGlassInputError(`O motivo tem no máximo ${BREAK_GLASS_REASON_MAX} caracteres.`);
  }
  let minutes = BREAK_GLASS_DEFAULT_MINUTES;
  if (b.minutes !== undefined) {
    const n = typeof b.minutes === "number" ? b.minutes : Number.NaN;
    if (!Number.isInteger(n) || n < 1 || n > BREAK_GLASS_MAX_MINUTES) {
      throw new BreakGlassInputError(`A validade vai de 1 a ${BREAK_GLASS_MAX_MINUTES} minutos.`);
    }
    minutes = n;
  }
  return { reason, minutes };
}

export type BreakGlassGrant = { id: string; userId: string; expiresAt: Date; reason: string };

function diffValue(diff: unknown, field: string): unknown {
  if (!Array.isArray(diff)) return undefined;
  const entry = diff.find((d) => d && typeof d === "object" && (d as AuditDiffEntry).field === field) as AuditDiffEntry | undefined;
  return entry?.after;
}

/**
 * Autorização vigente para o agente, aberta por `userId`, ainda não usada e
 * não vencida. Quem chama dentro da publicação já segura o lock da linha do
 * agente, então duas publicações não consomem a mesma autorização.
 */
export async function findActiveBreakGlass(
  db: unknown,
  input: { organizationId: string; agentId: string; userId: string; now?: Date },
): Promise<BreakGlassGrant | null> {
  const now = input.now ?? new Date();
  const since = new Date(now.getTime() - BREAK_GLASS_MAX_MINUTES * 60_000 - CLOCK_SKEW_MS);
  const rows = await (db as AuditDb).aIAgentConfigAudit.findMany({
    where: {
      organizationId: input.organizationId,
      agentId: input.agentId,
      source: { in: [AUDIT_EVENTS.breakGlassOpen, AUDIT_EVENTS.breakGlassUsed] },
      changedAt: { gte: since },
    },
    orderBy: { changedAt: "desc" },
    select: { id: true, userId: true, changedAt: true, diff: true, source: true },
  });
  const used = new Set(
    rows.filter((r) => r.source === AUDIT_EVENTS.breakGlassUsed).map((r) => String(diffValue(r.diff, "grantId") ?? "")),
  );
  for (const r of rows) {
    if (r.source !== AUDIT_EVENTS.breakGlassOpen) continue;
    if (r.userId !== input.userId || used.has(r.id)) continue;
    const expiresAt = new Date(String(diffValue(r.diff, "expiresAt") ?? ""));
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) continue;
    // Nunca vale mais que o teto, mesmo que a linha diga outra coisa
    // (folga de 2 min para diferença de relógio entre a API e o banco).
    if (expiresAt.getTime() - new Date(r.changedAt).getTime() > BREAK_GLASS_MAX_MINUTES * 60_000 + CLOCK_SKEW_MS) continue;
    return { id: r.id, userId: r.userId, expiresAt, reason: String(diffValue(r.diff, "reason") ?? "") };
  }
  return null;
}

/**
 * Abre a quebra de vidro para um agente: grava a autorização (motivo,
 * validade) na trilha. Ela vale para uma publicação deste usuário neste
 * agente, até vencer. Quem chama já conferiu as duas permissões.
 */
export async function openPublishBreakGlass(input: {
  organizationId: string;
  agentId: string;
  userId: string;
  reason: string;
  minutes: number;
  now?: Date;
  db?: unknown;
}): Promise<{ grantId: string; expiresAt: Date }> {
  const db = (input.db ?? prisma) as AuditDb & { aIAgentConfig: { findFirst: (args: unknown) => Promise<{ id: string } | null> } };
  const agent = await db.aIAgentConfig.findFirst({
    where: { id: input.agentId, organizationId: input.organizationId, engine: "simple" },
    select: { id: true },
  });
  if (!agent) throw new Error("Agente não encontrado.");
  const minutes = Math.min(Math.max(1, Math.trunc(input.minutes)), BREAK_GLASS_MAX_MINUTES);
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + minutes * 60_000);
  const row = await writeConfigAudit(db, {
    organizationId: input.organizationId,
    agentId: input.agentId,
    userId: input.userId,
    event: AUDIT_EVENTS.breakGlassOpen,
    diff: [
      { field: "reason", after: input.reason },
      { field: "minutes", after: minutes },
      { field: "expiresAt", after: expiresAt.toISOString() },
    ],
  });
  return { grantId: row.id, expiresAt };
}

/** Alerta operacional da quebra de vidro: linha de log estável para regra de alerta. */
export function alertBreakGlass(event: "open" | "used", fields: Record<string, unknown>): void {
  log.warn({ alert: "ai_agent_publish_break_glass", event, ...fields }, `[ALERTA] quebra de vidro na publicação de agente (${event})`);
}
