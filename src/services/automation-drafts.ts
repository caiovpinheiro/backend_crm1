/**
 * Rascunho, publicação e volta de versão das automações.
 *
 * O rascunho vive separado e não afeta o que está no ar. Publicar e voltar uma
 * versão escrevem em `Automation`/`AutomationStep` (o que o motor segue) e
 * guardam a versão na MESMA transação; nunca ligam nem desligam a automação.
 * Salvar pela rota de sempre (`PUT /api/automations/:id`) continua indo direto
 * ao ar e não mexe no rascunho: quem for publicar é avisado (`LIVE_CHANGED`).
 */
import { Prisma } from "@prisma/client";

import { auditAutomation, type AuditIssue } from "@/lib/automation-auditor";
import { prisma } from "@/lib/prisma";
import { queryRawForOrg } from "@/lib/raw-sql/org-scoped";
import { getRequestContext } from "@/lib/request-context";
import { recordAutomationChange, recordDraftDiscarded } from "@/services/automation-history";
import {
  CONTENT_SELECT,
  contentHash,
  contentOf,
  findAutomationId,
  isRetryable,
  latestNumber,
  writeVersionIn,
  type AutomationVersionContent,
} from "@/services/automation-versions";
import {
  prepareStepsForReplace,
  validateAutomationTriggerConfig,
  validateFirstMessageChannelForOrg,
  writeAutomation,
  type CreateAutomationStepInput,
} from "@/services/automations";

const MAX_ATTEMPTS = 4;

export type AutomationCheckIssue = AuditIssue & { blocking: boolean };

/** Recusa prevista: a rota devolve `status`, `code` e os detalhes. */
export class AutomationDraftError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "AutomationDraftError";
  }
}

const draftChanged = (revision: number) =>
  new AutomationDraftError(409, "DRAFT_CHANGED", "O rascunho foi alterado por outra pessoa. Recarregue antes de continuar.", {
    revision,
  });
const noDraft = (revision: number) =>
  new AutomationDraftError(409, "NO_DRAFT", "Esta automação não tem rascunho aberto.", { revision });

/**
 * Conferência do conteúdo. Só impede o que quebra com certeza: caminho para
 * passo que não existe (num passo que o fluxo alcança), primeiro envio sem
 * canal e gatilho inválido. O resto é aviso.
 */
export async function checkAutomationContent(
  id: string,
  active: boolean,
  content: AutomationVersionContent,
): Promise<AutomationCheckIssue[]> {
  const { issues } = auditAutomation({ id, active, ...content });
  const unreachable = new Set(issues.filter((i) => i.code === "unreachable_step").map((i) => i.stepId));
  const out: AutomationCheckIssue[] = issues.map((i) => ({
    ...i,
    blocking: i.code === "broken_reference" && !unreachable.has(i.stepId),
  }));
  if (await validateFirstMessageChannelForOrg(content.steps, content)) {
    out.unshift({
      code: "MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP",
      severity: "error",
      message: "Selecione o canal do primeiro passo de mensagem — a organização tem mais de um canal conectado.",
      blocking: true,
    });
  }
  if (!validateAutomationTriggerConfig(content.triggerType, content.triggerConfig)) {
    out.unshift({
      code: "INVALID_TRIGGER_CONFIG",
      severity: "error",
      message: "A configuração do gatilho é inválida.",
      blocking: true,
    });
  }
  return out;
}

async function loadLive(id: string) {
  const row = await prisma.automation.findUnique({ where: { id }, select: { ...CONTENT_SELECT, active: true } });
  return row ? { active: row.active, content: contentOf(row) } : null;
}

/** `null` = automação inexistente nesta organização. */
export async function getAutomationDraft(organizationId: string, idOrNumber: string) {
  const automation = await findAutomationId(organizationId, idOrNumber);
  const live = automation && (await loadLive(automation.id));
  if (!automation || !live) return null;
  const [row, liveVersion] = await Promise.all([
    prisma.automationDraft.findUnique({ where: { automationId: automation.id } }),
    latestNumber(automation.id),
  ]);
  const liveToken = contentHash(live.content);
  const base = {
    revision: row?.revision ?? 0,
    live: { versionNumber: liveVersion || null, token: liveToken },
  };
  if (!row?.config) return { ...base, draft: null, liveChanged: false, issues: [] };

  const content = row.config as unknown as AutomationVersionContent;
  const author = row.updatedById
    ? await prisma.user.findFirst({
        where: { id: row.updatedById, organizationId },
        select: { id: true, name: true },
      })
    : null;
  return {
    ...base,
    draft: {
      content,
      baseVersionNumber: row.baseVersionNumber,
      updatedAt: row.updatedAt.toISOString(),
      updatedBy: author ? { id: author.id, name: author.name } : null,
    },
    /** O que está no ar mudou depois que o rascunho foi aberto. */
    liveChanged: row.baseHash !== liveToken,
    issues: await checkAutomationContent(automation.id, live.active, content),
  };
}

export type AutomationDraftInput = Partial<Omit<AutomationVersionContent, "steps">> & {
  steps?: CreateAutomationStepInput[];
};

/**
 * Guarda o rascunho. O que não vier no corpo fica como no rascunho aberto (ou,
 * sem rascunho, como no ar). `expectedRevision` = a que a tela leu (0 se nunca
 * houve rascunho).
 */
export async function saveAutomationDraft(
  organizationId: string,
  idOrNumber: string,
  input: AutomationDraftInput,
  expectedRevision: number,
) {
  const automation = await findAutomationId(organizationId, idOrNumber);
  const live = automation && (await loadLive(automation.id));
  if (!automation || !live) return null;
  const automationId = automation.id;

  const row = await prisma.automationDraft.findUnique({ where: { automationId } });
  if ((row?.revision ?? 0) !== expectedRevision) throw draftChanged(row?.revision ?? 0);

  const open = (row?.config ?? null) as unknown as AutomationVersionContent | null;
  const { steps, ...fields } = input;
  const content = contentOf({
    ...(open ?? live.content),
    ...fields,
    // Passo sem id ganha um agora: a referência entre passos não muda depois.
    ...(steps ? { steps: prepareStepsForReplace(steps, new Set()) as AutomationVersionContent["steps"] } : {}),
  });
  const config = content as unknown as Prisma.InputJsonValue;
  const updatedById = getRequestContext()?.userId || null;
  const base = open
    ? {}
    : { baseHash: contentHash(live.content), baseVersionNumber: (await latestNumber(automationId)) || null };

  if (!row) {
    try {
      await prisma.automationDraft.create({
        data: {
          automationId,
          organizationId,
          config,
          updatedById,
          baseHash: contentHash(live.content),
          ...base,
        },
      });
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === "P2002") throw draftChanged(1);
      throw err;
    }
  } else {
    const { count } = await prisma.automationDraft.updateMany({
      where: { automationId, revision: expectedRevision },
      data: { config, updatedById, revision: { increment: 1 }, ...base },
    });
    if (count === 0) throw draftChanged(expectedRevision + 1);
  }
  return getAutomationDraft(organizationId, automationId);
}

/** Joga o rascunho fora. O que está no ar não muda. */
export async function discardAutomationDraft(organizationId: string, idOrNumber: string, expectedRevision: number) {
  const automation = await findAutomationId(organizationId, idOrNumber);
  if (!automation) return null;
  const automationId = automation.id;
  const row = await prisma.automationDraft.findUnique({ where: { automationId } });
  if (!row?.config) throw noDraft(row?.revision ?? 0);
  const { count } = await prisma.automationDraft.updateMany({
    where: { automationId, revision: expectedRevision },
    data: { config: Prisma.DbNull, revision: { increment: 1 } },
  });
  if (count === 0) throw draftChanged(row.revision);
  await recordDraftDiscarded({ id: automationId, organizationId });
  return { revision: expectedRevision + 1 };
}

type GoLive = {
  automationId: string;
  organizationId: string;
  content: AutomationVersionContent;
  source: "publish" | "restore";
  restoredVersion?: number;
  /** Roda com a automação travada, antes de escrever. Lança para desistir. */
  guard?: (tx: Prisma.TransactionClient, live: AutomationVersionContent) => Promise<void>;
};

/** Põe o conteúdo no ar e guarda a versão, tudo ou nada. */
async function goLive({ automationId, organizationId, content, source, restoredVersion, guard }: GoLive) {
  const run = () =>
    prisma.$transaction(async (client) => {
      const tx = client as unknown as Prisma.TransactionClient;
      // Publicações da mesma automação entram em fila.
      await queryRawForOrg(
        tx,
        organizationId,
        Prisma.sql`SELECT "id" FROM "automations" WHERE "id" = ${automationId} AND "organizationId" = ${organizationId} FOR UPDATE`,
      );
      const before = await tx.automation.findUnique({
        where: { id: automationId },
        include: { steps: { orderBy: { position: "asc" } } },
      });
      if (!before) throw new AutomationDraftError(404, "NOT_FOUND", "Automação não encontrada.");
      const live = contentOf(before);
      await guard?.(tx, live);
      const after = await writeAutomation(tx, automationId, {
        ...content,
        triggerConfig: content.triggerConfig as Prisma.InputJsonValue,
        steps: content.steps as CreateAutomationStepInput[],
      });
      const versionNumber = await writeVersionIn(tx, automationId, { before: live, source });
      return { before, after, versionNumber };
    });

  for (let attempt = 1; ; attempt++) {
    try {
      const { before, after, versionNumber } = await run();
      await recordAutomationChange(before, after, { source: "app", action: source, versionNumber, restoredVersion });
      return {
        automation: after,
        /** `false` = já estava igual ao que está no ar; nenhuma versão nova. */
        changed: versionNumber !== null,
        versionNumber: versionNumber ?? ((await latestNumber(automationId)) || null),
      };
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS || !isRetryable(err)) throw err;
    }
  }
}

/**
 * Publica o rascunho. Só vale para a revisão que a pessoa viu. Se o que está no
 * ar mudou depois de aberto o rascunho, recusa com `LIVE_CHANGED`, a menos que
 * venha `overwriteLive` com o `live.token` atual: a pessoa viu ESSA mudança e
 * quer passar por cima.
 */
export async function publishAutomationDraft(
  organizationId: string,
  idOrNumber: string,
  opts: { expectedRevision: number; overwriteLive?: string },
) {
  const automation = await findAutomationId(organizationId, idOrNumber);
  const live = automation && (await loadLive(automation.id));
  if (!automation || !live) return null;
  const automationId = automation.id;

  const row = await prisma.automationDraft.findUnique({ where: { automationId } });
  if (!row?.config) throw noDraft(row?.revision ?? 0);
  if (row.revision !== opts.expectedRevision) throw draftChanged(row.revision);
  const content = row.config as unknown as AutomationVersionContent;

  const issues = await checkAutomationContent(automationId, live.active, content);
  if (issues.some((i) => i.blocking)) {
    throw new AutomationDraftError(409, "PUBLISH_BLOCKED", "Corrija os problemas que impedem a publicação.", { issues });
  }

  const result = await goLive({
    automationId,
    organizationId,
    content,
    source: "publish",
    guard: async (tx, current) => {
      const token = contentHash(current);
      if (token !== row.baseHash && token !== opts.overwriteLive) {
        throw new AutomationDraftError(
          409,
          "LIVE_CHANGED",
          "O que está no ar mudou depois que este rascunho foi aberto. Confira antes de publicar.",
          { live: { versionNumber: (await latestNumber(automationId)) || null, token } },
        );
      }
      const { count } = await tx.automationDraft.updateMany({
        where: { automationId, revision: row.revision },
        data: { config: Prisma.DbNull, revision: { increment: 1 } },
      });
      if (count === 0) throw draftChanged(row.revision + 1);
    },
  });
  return { ...result, revision: row.revision + 1, issues };
}

/**
 * Volta o conteúdo de uma versão ao ar, como versão NOVA: o histórico nunca é
 * reescrito. O rascunho aberto fica como está. Só impede o que a rota de
 * salvar já impede; o resto da conferência vira aviso, porque o conteúdo já
 * esteve no ar.
 */
export async function restoreAutomationVersion(organizationId: string, idOrNumber: string, versionNumber: number) {
  const automation = await findAutomationId(organizationId, idOrNumber);
  const live = automation && (await loadLive(automation.id));
  if (!automation || !live) return null;
  const version = await prisma.automationVersion.findFirst({
    where: { organizationId, automationId: automation.id, versionNumber },
    select: { config: true },
  });
  if (!version) return null;
  const content = version.config as unknown as AutomationVersionContent;

  const issues = (await checkAutomationContent(automation.id, live.active, content)).map((i) => ({
    ...i,
    blocking:
      i.code === "INVALID_TRIGGER_CONFIG" || (live.active && i.code === "MISSING_CHANNEL_ON_FIRST_MESSAGE_STEP"),
  }));
  if (issues.some((i) => i.blocking)) {
    throw new AutomationDraftError(409, "PUBLISH_BLOCKED", "Esta versão não pode voltar ao ar como está.", { issues });
  }
  const result = await goLive({
    automationId: automation.id,
    organizationId,
    content,
    source: "restore",
    restoredVersion: versionNumber,
  });
  return { ...result, issues };
}
