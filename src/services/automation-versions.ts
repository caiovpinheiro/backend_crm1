/**
 * Versões das automações: uma cópia do conteúdo a cada salvamento. A maior
 * `versionNumber` é o que está no ar. O motor segue `Automation` e
 * `AutomationStep`; só lê daqui para quem começou numa versão anterior, com a
 * chave da org ligada (`automation-pinned-run.ts`).
 *
 * Ligar e desligar não cria versão; salvar sem mudar nada também não.
 * Guardar nunca lança: roda DEPOIS do salvamento e não pode desfazê-lo (no
 * deploy, outro processo pode subir antes de a tabela existir).
 */
import { createHash } from "node:crypto";

import { Prisma } from "@prisma/client";

import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { isNumericPublicId } from "@/lib/public-id";
import { getActorContext, getRequestContext } from "@/lib/request-context";

const log = getLogger("automation-versions");

const MAX_ATTEMPTS = 4;

export type AutomationVersionContent = {
  name: string;
  description: string | null;
  triggerType: string;
  triggerConfig: unknown;
  allowManualRun: boolean;
  keepRunningOnAgentReply: boolean;
  steps: { id: string; type: string; config: unknown }[];
};

export const CONTENT_SELECT = {
  organizationId: true,
  name: true,
  description: true,
  triggerType: true,
  triggerConfig: true,
  allowManualRun: true,
  keepRunningOnAgentReply: true,
  steps: { select: { id: true, type: true, config: true }, orderBy: { position: "asc" } },
} satisfies Prisma.AutomationSelect;

export function contentOf(a: AutomationVersionContent): AutomationVersionContent {
  return {
    name: a.name,
    description: a.description,
    triggerType: a.triggerType,
    triggerConfig: a.triggerConfig,
    allowManualRun: a.allowManualRun,
    keepRunningOnAgentReply: a.keepRunningOnAgentReply,
    steps: a.steps.map((s) => ({ id: s.id, type: s.type, config: s.config })),
  };
}

/** A ordem das chaves não conta (o jsonb reordena). */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Impressão digital do conteúdo: diz se o que está no ar mudou. */
export function contentHash(content: AutomationVersionContent): string {
  return createHash("sha256").update(stable(content)).digest("hex");
}

/** Mesmos passos, na mesma ordem e com a mesma configuração. */
export function sameAutomationSteps(
  a: { id: string; type: string; config: unknown }[],
  b: { id: string; type: string; config: unknown }[],
): boolean {
  const pick = (steps: typeof a) => steps.map((s) => ({ id: s.id, type: s.type, config: s.config }));
  return Array.isArray(a) && stable(pick(a)) === stable(pick(b));
}

export function isRetryable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  // P2002: outro salvamento pegou o mesmo número. P2034: conflito de transação.
  return code === "P2002" || code === "P2034";
}

/**
 * Guarda o conteúdo atual da automação, se ele mudou desde a última versão.
 * `before` = conteúdo de antes do salvamento: automação que ainda não tem
 * versões ganha primeiro a inicial, sem autor, para ser possível voltar a ela.
 * Devolve o número da versão criada, ou `null`.
 */
export async function saveAutomationVersion(
  automationId: string,
  opts: { before?: Partial<AutomationVersionContent>; source?: string } = {},
): Promise<number | null> {
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        return await writeVersion(automationId, opts);
      } catch (err) {
        if (attempt >= MAX_ATTEMPTS || !isRetryable(err)) throw err;
      }
    }
  } catch (err) {
    log.warn({ err, automationId }, "versão da automação não guardada");
    return null;
  }
}

/**
 * Última versão e conteúdo saem da MESMA fotografia do banco. Em salvamentos
 * simultâneos, quem leu a fotografia velha colide no número e tenta de novo:
 * a última versão sempre termina igual ao que está no ar.
 */
async function writeVersion(
  automationId: string,
  opts: { before?: Partial<AutomationVersionContent>; source?: string },
): Promise<number | null> {
  return prisma.$transaction((tx) => writeVersionIn(tx as unknown as Prisma.TransactionClient, automationId, opts), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

/** Grava a versão dentro da transação de quem chama. Lança em conflito de número (P2002). */
export async function writeVersionIn(
  tx: Prisma.TransactionClient,
  automationId: string,
  { before, source = "app" }: { before?: Partial<AutomationVersionContent>; source?: string },
): Promise<number | null> {
  const last = await tx.automationVersion.findFirst({
    where: { automationId },
    orderBy: { versionNumber: "desc" },
    select: { versionNumber: true, config: true },
  });
  const row = await tx.automation.findUnique({ where: { id: automationId }, select: CONTENT_SELECT });
  if (!row) return null;
  const current = contentOf(row);
  if (last && stable(last.config) === stable(current)) return null;

  const data = (versionNumber: number, content: AutomationVersionContent) => ({
    organizationId: row.organizationId,
    automationId,
    versionNumber,
    name: content.name,
    stepCount: content.steps.length,
    config: content as unknown as Prisma.InputJsonValue,
  });

  let next = (last?.versionNumber ?? 0) + 1;
  if (!last && before) {
    const initial = contentOf({ ...current, ...before });
    if (stable(initial) === stable(current)) return null;
    await tx.automationVersion.create({ data: { ...data(next, initial), source: "initial" } });
    next += 1;
  }
  const actor = getActorContext();
  const userId = getRequestContext()?.userId || null;
  await tx.automationVersion.create({
    data: {
      ...data(next, current),
      createdById: userId,
      actorType: actor?.type ?? (userId ? "HUMAN" : "SYSTEM"),
      actorLabel: actor?.label ?? null,
      source,
    },
  });
  return next;
}

/** Guarda a versão inicial (sem autor) de uma automação que ainda não tem nenhuma. */
export async function ensureInitialAutomationVersion(automationId: string): Promise<void> {
  const row = await prisma.automation.findUnique({ where: { id: automationId }, select: CONTENT_SELECT });
  if (!row) return;
  const content = contentOf(row);
  try {
    await prisma.automationVersion.create({
      data: {
        organizationId: row.organizationId,
        automationId,
        versionNumber: 1,
        name: content.name,
        stepCount: content.steps.length,
        config: content as unknown as Prisma.InputJsonValue,
        source: "initial",
      },
    });
  } catch (err) {
    // Outro processo guardou primeiro.
    if ((err as { code?: unknown } | null)?.code !== "P2002") throw err;
  }
}

// ── Leitura ──────────────────────────────────────────────────────

const ITEM_SELECT = {
  id: true,
  versionNumber: true,
  name: true,
  stepCount: true,
  createdById: true,
  actorType: true,
  actorLabel: true,
  source: true,
  createdAt: true,
} satisfies Prisma.AutomationVersionSelect;

type VersionRow = Prisma.AutomationVersionGetPayload<{ select: typeof ITEM_SELECT }>;

export async function findAutomationId(organizationId: string, idOrNumber: string) {
  const numeric = isNumericPublicId(idOrNumber);
  if (numeric && !Number.isSafeInteger(Number(idOrNumber))) return null;
  return prisma.automation.findFirst({
    where: numeric
      ? { organizationId, number: Number(idOrNumber) }
      : { organizationId, id: idOrNumber },
    select: { id: true },
  });
}

async function toItems(organizationId: string, rows: VersionRow[], latest: number) {
  const userIds = [...new Set(rows.map((r) => r.createdById).filter((v): v is string => Boolean(v)))];
  const users =
    userIds.length > 0
      ? await prisma.user.findMany({
          where: { organizationId, id: { in: userIds } },
          select: { id: true, name: true },
        })
      : [];
  const nameById = new Map(users.map((u) => [u.id, u.name?.trim() || ""]));
  return rows.map((r) => {
    const label = r.actorLabel?.trim() || "";
    const actor =
      r.actorType === null
        ? null
        : r.actorType === "HUMAN"
          ? {
              type: r.actorType,
              id: r.createdById,
              name: (r.createdById && nameById.get(r.createdById)) || label || "Usuário removido",
            }
          : {
              type: r.actorType,
              id: null,
              name: label || (r.actorType === "INTEGRATION" ? "Integração" : "Sistema"),
            };
    return {
      id: r.id,
      versionNumber: r.versionNumber,
      isCurrent: r.versionNumber === latest,
      name: r.name,
      stepCount: r.stepCount,
      createdAt: r.createdAt.toISOString(),
      actor,
      source: r.source,
    };
  });
}

export async function latestNumber(automationId: string): Promise<number> {
  const row = await prisma.automationVersion.findFirst({
    where: { automationId },
    orderBy: { versionNumber: "desc" },
    select: { versionNumber: true },
  });
  return row?.versionNumber ?? 0;
}

/** `null` = automação inexistente nesta organização. */
export async function listAutomationVersions(
  organizationId: string,
  idOrNumber: string,
  params: { page?: number; perPage?: number } = {},
) {
  const page = Math.max(1, params.page ?? 1);
  const perPage = Math.min(100, Math.max(1, params.perPage ?? 20));
  const automation = await findAutomationId(organizationId, idOrNumber);
  if (!automation) return null;
  const where = { organizationId, automationId: automation.id };
  const [rows, total, latest] = await Promise.all([
    prisma.automationVersion.findMany({
      where,
      orderBy: { versionNumber: "desc" },
      skip: (page - 1) * perPage,
      take: perPage,
      select: ITEM_SELECT,
    }),
    prisma.automationVersion.count({ where }),
    latestNumber(automation.id),
  ]);
  return { items: await toItems(organizationId, rows, latest), total, page, perPage };
}

/** Uma versão com o conteúdo completo. `null` = não existe nesta organização. */
export async function getAutomationVersion(
  organizationId: string,
  idOrNumber: string,
  versionNumber: number,
) {
  const automation = await findAutomationId(organizationId, idOrNumber);
  if (!automation) return null;
  const row = await prisma.automationVersion.findFirst({
    where: { organizationId, automationId: automation.id, versionNumber },
    select: { ...ITEM_SELECT, config: true },
  });
  if (!row) return null;
  const { config, ...item } = row;
  const [head] = await toItems(organizationId, [item], await latestNumber(automation.id));
  return { ...head, config };
}
