/**
 * Execução presa à versão em que começou. Com a chave da org ligada, quem está
 * no meio do fluxo termina nos passos de quando entrou, mesmo que a automação
 * seja editada; quem entra depois segue a versão nova.
 *
 * O número da versão fica em `AutomationContext.variables` e viaja com a
 * execução (`continueFromStep` recebe as variáveis). Chave desligada, execução
 * sem a marca ou versão não encontrada = passos no ar, como sempre foi.
 */
import type { Prisma } from "@prisma/client";

import { getLogger } from "@/lib/logger";
import { getOrgSettingBool } from "@/lib/org-settings";
import { prisma } from "@/lib/prisma";
import {
  ensureInitialAutomationVersion,
  sameAutomationSteps,
  type AutomationVersionContent,
} from "@/services/automation-versions";

const log = getLogger("automation-pinned-run");

/** Chave da org. Desligada por padrão. */
export const PIN_RUNS_TO_VERSION_KEY = "automations.pinRunsToVersion";

/** Versão em que a execução começou, nas variáveis do contexto. */
export const AUTOMATION_VERSION_VAR = "__automationVersion";

export function runsArePinned(): Promise<boolean> {
  return getOrgSettingBool(PIN_RUNS_TO_VERSION_KEY, false);
}

export function pinnedVersionOf(variables: unknown): number | null {
  const n =
    variables && typeof variables === "object"
      ? (variables as Record<string, unknown>)[AUTOMATION_VERSION_VAR]
      : null;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
}

type Step = { id: string; type: string; config: unknown };

/**
 * Número da versão que está no ar, para marcar quem começa agora. `null` (a
 * execução segue os passos no ar) com a chave desligada ou se a última versão
 * guardada não é a que foi carregada (salvamento em andamento).
 */
export async function versionForNewRun(automation: { id: string; steps: Step[] }): Promise<number | null> {
  try {
    if (!(await runsArePinned())) return null;
    const find = () =>
      prisma.automationVersion.findFirst({
        where: { automationId: automation.id },
        orderBy: { versionNumber: "desc" },
        select: { versionNumber: true, config: true },
      });
    let last = await find();
    if (!last) {
      await ensureInitialAutomationVersion(automation.id);
      last = await find();
    }
    const content = last?.config as AutomationVersionContent | undefined;
    if (last && content && sameAutomationSteps(content.steps, automation.steps)) return last.versionNumber;
    log.info(`execução sem versão fixada — a última versão guardada não é a carregada auto=${automation.id}`);
  } catch (err) {
    log.warn({ err, automationId: automation.id }, "versão da execução não definida");
  }
  return null;
}

type RunRef = { automationId: string; currentStepId: string | null; variables: unknown };

const refKey = (automationId: string, version: number) => `${automationId}:${version}`;

/**
 * Falha de leitura sobe, como a do próprio contexto: seguir os passos no ar por
 * um erro passageiro encerraria quem espera num passo que já foi apagado.
 */
async function loadPinnedContents(refs: RunRef[]): Promise<Map<string, AutomationVersionContent>> {
  const wanted = new Map<string, { automationId: string; versionNumber: number }>();
  for (const r of refs) {
    const versionNumber = pinnedVersionOf(r.variables);
    if (versionNumber) wanted.set(refKey(r.automationId, versionNumber), { automationId: r.automationId, versionNumber });
  }
  if (wanted.size === 0 || !(await runsArePinned())) return new Map();
  const rows = await prisma.automationVersion.findMany({
    where: { OR: [...wanted.values()] },
    select: { automationId: true, versionNumber: true, config: true },
  });
  return new Map(
    rows.map((r) => [
      refKey(r.automationId, r.versionNumber),
      r.config as unknown as AutomationVersionContent,
    ]),
  );
}

/**
 * Conteúdo da versão da execução. `null` = usar os passos no ar, inclusive
 * quando o passo atual não é daquela versão (a chave foi desligada e religada
 * com a execução no meio).
 */
function contentFor(
  contents: Map<string, AutomationVersionContent>,
  ref: RunRef,
): AutomationVersionContent | null {
  const version = pinnedVersionOf(ref.variables);
  const content = version ? contents.get(refKey(ref.automationId, version)) : undefined;
  if (!content || !Array.isArray(content.steps)) return null;
  if (ref.currentStepId && !content.steps.some((s) => s.id === ref.currentStepId)) return null;
  return content;
}

function overlay<A extends { steps: Step[] }>(automation: A, automationId: string, content: AutomationVersionContent): A {
  const out: Record<string, unknown> = {
    ...automation,
    steps: content.steps.map((s, position) => ({ ...s, position, automationId })),
  };
  for (const key of ["triggerType", "triggerConfig", "keepRunningOnAgentReply"] as const) {
    if (key in automation) out[key] = content[key];
  }
  return out as A;
}

/** Troca os passos no ar pelos da versão de cada execução. */
export async function withPinnedSteps<C extends RunRef & { automation: { steps: Step[] } }>(
  contexts: C[],
): Promise<C[]> {
  const contents = await loadPinnedContents(contexts);
  if (contents.size === 0) return contexts;
  return contexts.map((c) => {
    const content = contentFor(contents, c);
    return content ? { ...c, automation: overlay(c.automation, c.automationId, content) } : c;
  });
}

/** A automação carregada, nos passos da versão da execução. `version` nulo = passos no ar. */
export async function automationForRun<A extends { id: string; steps: Step[] }>(
  automation: A,
  run: { currentStepId: string | null; variables: unknown },
): Promise<{ automation: A; version: number | null }> {
  const ref = { automationId: automation.id, ...run };
  const content = contentFor(await loadPinnedContents([ref]), ref);
  return content
    ? { automation: overlay(automation, automation.id, content), version: pinnedVersionOf(run.variables) }
    : { automation, version: null };
}

/** Passo atual de cada execução presa a uma versão, pelo id do contexto. */
export async function pinnedCurrentSteps<C extends RunRef & { id: string }>(contexts: C[]): Promise<Map<string, Step>> {
  const contents = await loadPinnedContents(contexts);
  const out = new Map<string, Step>();
  if (contents.size === 0) return out;
  for (const c of contexts) {
    const step = contentFor(contents, c)?.steps.find((s) => s.id === c.currentStepId);
    if (step) out.set(c.id, step);
  }
  return out;
}

/**
 * Execuções vivas numa versão anterior à que está no ar. `null` com a chave
 * desligada (todo mundo segue os passos no ar) ou sem versão guardada.
 */
export async function oldRunsWhere(automationId: string): Promise<Prisma.AutomationContextWhereInput | null> {
  if (!(await runsArePinned())) return null;
  const last = await prisma.automationVersion.findFirst({
    where: { automationId },
    orderBy: { versionNumber: "desc" },
    select: { versionNumber: true },
  });
  if (!last) return null;
  return {
    automationId,
    status: { in: ["RUNNING", "PAUSED"] },
    variables: { path: [AUTOMATION_VERSION_VAR], lt: last.versionNumber },
  };
}

export async function countOldRuns(automationId: string): Promise<number> {
  const where = await oldRunsWhere(automationId);
  return where ? prisma.automationContext.count({ where }) : 0;
}
