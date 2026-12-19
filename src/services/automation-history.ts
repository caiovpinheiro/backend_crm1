/**
 * Histórico de mudanças das automações: quem criou, editou, ligou, desligou,
 * importou ou excluiu, quando e o que mudou. Usa `AuditLog` (entity
 * `automation`), a mesma trilha que a régua de inscrição já gravava.
 *
 * Gravar nunca lança: a mudança na automação já aconteceu e não pode ser
 * desfeita nem virar erro na tela por causa do registro.
 *
 * Não confundir com `AutomationLog` (execuções) nem com as rotas `audit`
 * (conferência da configuração).
 */
import { logAudit } from "@/lib/audit/log";
import {
  describeChange,
  diffAutomation,
  type AutomationChange,
  type AutomationSnapshot,
} from "@/lib/automation-change-diff";
import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isNumericPublicId } from "@/lib/public-id";
import { getActorContext, getRequestContext } from "@/lib/request-context";

const log = getLogger("automation-history");

const ENTITY = "automation";

/** Estado da automação como o Prisma devolve (com os passos em ordem). */
type AutomationRow = AutomationSnapshot & {
  id: string;
  organizationId: string;
  number?: number;
};

export type AutomationAuditOptions = {
  /** De onde veio a mudança (ex.: `import:kommo`). Padrão: `app`. */
  source?: string;
  /** Criação por importação de arquivo. */
  imported?: boolean;
  /** Versão criada por esta mudança (ver `automation-versions.ts`). */
  versionNumber?: number | null;
  /** Edição que foi publicação de rascunho ou volta a uma versão anterior. */
  action?: "publish" | "restore";
  /** `restore`: número da versão de onde veio o conteúdo. */
  restoredVersion?: number;
};

function summaryOf(row: AutomationRow) {
  return {
    name: row.name,
    number: row.number ?? null,
    active: row.active,
    triggerType: row.triggerType,
    allowManualRun: row.allowManualRun,
    keepRunningOnAgentReply: row.keepRunningOnAgentReply,
    stepCount: row.steps.length,
  };
}

/**
 * `before` nulo = criação; `after` nulo = exclusão. Edição que não mudou nada
 * não gera registro.
 */
export async function recordAutomationChange(
  before: AutomationRow | null,
  after: AutomationRow | null,
  opts: AutomationAuditOptions = {},
): Promise<void> {
  try {
    const row = after ?? before;
    if (!row) return;
    const changes = before && after ? diffAutomation(before, after) : [];
    if (before && after && changes.length === 0) return;

    const onlyActive = changes.length === 1 && changes[0].kind === "active" ? changes[0] : null;
    const action = !before
      ? opts.imported
        ? "import"
        : "create"
      : !after
        ? "delete"
        : onlyActive
          ? onlyActive.to
            ? "activate"
            : "deactivate"
          : (opts.action ?? "update");

    const actor = getActorContext();
    await logAudit({
      entity: ENTITY,
      action,
      entityId: row.id,
      organizationId: row.organizationId,
      before: before ? summaryOf(before) : undefined,
      after: after ? summaryOf(after) : undefined,
      metadata: {
        source: opts.source ?? "app",
        ...(changes.length > 0 ? { changes } : {}),
        ...(opts.versionNumber ? { versionNumber: opts.versionNumber } : {}),
        ...(opts.restoredVersion ? { restoredVersion: opts.restoredVersion } : {}),
        // Sem `actor.ref`: em token de API ele deriva do próprio token.
        actorType: actor?.type ?? (getRequestContext()?.userId ? "HUMAN" : "SYSTEM"),
        ...(actor?.label ? { actorLabel: actor.label } : {}),
      },
    });
  } catch (err) {
    log.warn({ err, automationId: after?.id ?? before?.id }, "registro de mudança não gravado");
  }
}

/** "Encerrar quem está na versão antiga": quantas execuções foram encerradas. */
export function recordOldRunsEnded(
  automation: { id: string; organizationId: string },
  ended: number,
): Promise<void> {
  return recordAction(automation, "end_old_runs", { ended });
}

export function recordDraftDiscarded(automation: { id: string; organizationId: string }): Promise<void> {
  return recordAction(automation, "discard_draft");
}

/** Ação que não muda o conteúdo no ar. */
async function recordAction(
  automation: { id: string; organizationId: string },
  action: AutomationHistoryAction,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const actor = getActorContext();
  await logAudit({
    entity: ENTITY,
    action,
    entityId: automation.id,
    organizationId: automation.organizationId,
    metadata: {
      source: "app",
      ...extra,
      actorType: actor?.type ?? "HUMAN",
      ...(actor?.label ? { actorLabel: actor.label } : {}),
    },
  });
}

export type AutomationHistoryAction =
  | "create"
  | "import"
  | "update"
  | "activate"
  | "deactivate"
  | "delete"
  | "end_old_runs"
  | "publish"
  | "restore"
  | "discard_draft";

export type AutomationHistoryItem = {
  id: string;
  action: AutomationHistoryAction;
  createdAt: string;
  actor: { type: string; id: string | null; name: string };
  summary: string;
  changes: { kind: string; text: string }[];
  source: string;
  /** Versão criada por esta mudança; `null` se não criou (ligar, desligar, excluir). */
  versionNumber: number | null;
};

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Registros da régua trazem só `before`/`after`; os demais, `changes`. */
function readChanges(before: unknown, after: unknown, metadata: unknown): AutomationChange[] {
  const stored = asObject(metadata).changes;
  if (Array.isArray(stored)) return stored as AutomationChange[];
  const b = asObject(before);
  const a = asObject(after);
  const out: AutomationChange[] = [];
  const route = asObject(a.rota);
  if (str(route.chave) && typeof route.ligada === "boolean") {
    out.push({ kind: "route", route: str(route.chave), to: route.ligada });
  }
  if (typeof a.active === "boolean" && typeof b.active === "boolean" && a.active !== b.active) {
    out.push({ kind: "active", to: a.active });
  }
  return out;
}

const ACTIONS = new Set<string>([
  "create",
  "import",
  "update",
  "activate",
  "deactivate",
  "delete",
  "end_old_runs",
  "publish",
  "restore",
  "discard_draft",
]);

function readAction(action: string, changes: AutomationChange[]): AutomationHistoryAction {
  if (action === "update" && changes.length === 1 && changes[0].kind === "active") {
    return changes[0].to ? "activate" : "deactivate";
  }
  return ACTIONS.has(action) ? (action as AutomationHistoryAction) : "update";
}

function stepCountText(snapshot: unknown): string {
  const n = asObject(snapshot).stepCount;
  if (typeof n !== "number") return "";
  return n === 1 ? " com 1 passo" : ` com ${n} passos`;
}

function summarize(
  action: AutomationHistoryAction,
  texts: string[],
  before: unknown,
  after: unknown,
  metadata: Record<string, unknown>,
): string {
  if (action === "end_old_runs") {
    const n = typeof metadata.ended === "number" ? metadata.ended : 0;
    return `Encerrou ${n === 1 ? "1 execução" : `${n} execuções`} na versão antiga`;
  }
  if (action === "publish") return "Publicou o rascunho";
  if (action === "restore") {
    const n = metadata.restoredVersion;
    return typeof n === "number" ? `Voltou para a versão ${n}` : "Voltou para uma versão anterior";
  }
  if (action === "discard_draft") return "Descartou o rascunho";
  if (action === "create") {
    const on = asObject(after).active === true ? ", já ligada" : "";
    return `Criou a automação${stepCountText(after)}${on}`;
  }
  if (action === "import") return `Importou a automação${stepCountText(after)}`;
  if (action === "delete") {
    const name = str(asObject(before).name);
    return name ? `Excluiu a automação “${name}”` : "Excluiu a automação";
  }
  if (texts.length === 0) return "Alterou a automação";
  const rest = texts.length - 1;
  if (rest === 0) return texts[0];
  return `${texts[0]} e mais ${rest === 1 ? "1 alteração" : `${rest} alterações`}`;
}

/**
 * Resolve o id da URL (CUID ou número da org). Automação excluída continua com
 * histórico, pelo CUID: o registro sobrevive a ela.
 */
async function resolveAutomationId(
  organizationId: string,
  idOrNumber: string,
): Promise<{ id: string; exists: boolean } | null> {
  const numeric = isNumericPublicId(idOrNumber);
  if (numeric && !Number.isSafeInteger(Number(idOrNumber))) return null;
  const row = await prisma.automation.findFirst({
    where: numeric
      ? { organizationId, number: Number(idOrNumber) }
      : { organizationId, id: idOrNumber },
    select: { id: true },
  });
  if (row) return { id: row.id, exists: true };
  return numeric ? null : { id: idOrNumber, exists: false };
}

/** `null` = automação inexistente nesta organização. */
export async function listAutomationHistory(
  organizationId: string,
  idOrNumber: string,
  params: { page?: number; perPage?: number } = {},
) {
  const page = Math.max(1, params.page ?? 1);
  const perPage = Math.min(100, Math.max(1, params.perPage ?? 20));

  const target = await resolveAutomationId(organizationId, idOrNumber);
  if (!target) return null;

  // `AuditLog` não é filtrado pela extensão de organização: o filtro é aqui.
  const where = { organizationId, entity: ENTITY, entityId: target.id };
  const [rows, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * perPage,
      take: perPage,
      select: {
        id: true,
        action: true,
        actorId: true,
        before: true,
        after: true,
        metadata: true,
        createdAt: true,
      },
    }),
    prisma.auditLog.count({ where }),
  ]);
  if (!target.exists && total === 0) return null;

  const userIds = [...new Set(rows.map((r) => r.actorId).filter((v): v is string => Boolean(v)))];
  const users =
    userIds.length > 0
      ? await prisma.user.findMany({
          where: { organizationId, id: { in: userIds } },
          select: { id: true, name: true },
        })
      : [];
  const nameById = new Map(users.map((u) => [u.id, u.name?.trim() || ""]));

  const items: AutomationHistoryItem[] = rows.map((r) => {
    const meta = asObject(r.metadata);
    const changes = readChanges(r.before, r.after, r.metadata);
    const action = readAction(r.action, changes);
    const texts = changes.map(describeChange);
    const type = str(meta.actorType) || (r.actorId ? "HUMAN" : "SYSTEM");
    const label = str(meta.actorLabel);
    // Pessoa: nome atual; quem saiu da equipe fica com o nome da época.
    // Integração: o nome do token, não o do dono dele.
    const name =
      type === "HUMAN"
        ? (r.actorId && nameById.get(r.actorId)) || label || "Usuário removido"
        : label || (type === "INTEGRATION" ? "Integração" : "Sistema");
    return {
      id: r.id,
      action,
      createdAt: r.createdAt.toISOString(),
      actor: { type, id: type === "HUMAN" ? r.actorId : null, name },
      summary: summarize(action, texts, r.before, r.after, meta),
      changes: changes.map((c, i) => ({ kind: c.kind, text: texts[i] })),
      source: str(meta.source) || "app",
      versionNumber: typeof meta.versionNumber === "number" ? meta.versionNumber : null,
    };
  });

  return { items, total, page, perPage };
}
