/** Entrada e recusas das rotas de rascunho, publicação e volta de versão. */
import { NextResponse } from "next/server";

import { getLogger } from "@/lib/logger";
import { AutomationDraftError, type AutomationDraftInput } from "@/services/automation-drafts";

const log = getLogger("automation-draft-http");

export function draftErrorResponse(err: unknown, fallback: string): NextResponse {
  if (err instanceof AutomationDraftError) {
    return NextResponse.json({ message: err.message, code: err.code, ...err.details }, { status: err.status });
  }
  log.error({ err }, fallback);
  return NextResponse.json({ message: fallback }, { status: 500 });
}

export function readRevision(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Campo presente com tipo errado é recusado, nunca ignorado. `active` não faz parte do rascunho. */
export function parseDraftBody(
  body: unknown,
): { input: AutomationDraftInput; expectedRevision: number } | { message: string } {
  if (!isObject(body)) return { message: "Corpo inválido." };
  const expectedRevision = readRevision(body.expectedRevision);
  if (expectedRevision === null) return { message: "expectedRevision é obrigatório." };

  const input: AutomationDraftInput = {};
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) return { message: "Nome inválido." };
    input.name = body.name.trim();
  }
  if (body.description !== undefined) {
    if (body.description !== null && typeof body.description !== "string") return { message: "Descrição inválida." };
    input.description = body.description?.trim() || null;
  }
  if (body.triggerType !== undefined) {
    if (typeof body.triggerType !== "string" || !body.triggerType.trim()) return { message: "Gatilho inválido." };
    input.triggerType = body.triggerType;
  }
  if (body.triggerConfig !== undefined) {
    if (!isObject(body.triggerConfig)) return { message: "Configuração do gatilho inválida." };
    input.triggerConfig = body.triggerConfig;
  }
  for (const key of ["allowManualRun", "keepRunningOnAgentReply"] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") return { message: `${key} deve ser verdadeiro ou falso.` };
    input[key] = value;
  }
  if (body.steps !== undefined) {
    if (!Array.isArray(body.steps)) return { message: "steps deve ser um array." };
    const steps: NonNullable<AutomationDraftInput["steps"]> = [];
    for (const step of body.steps) {
      if (!isObject(step)) return { message: "Passo de automação inválido." };
      if (typeof step.type !== "string" || !step.type.trim()) return { message: "Cada passo precisa de type." };
      if (!isObject(step.config)) return { message: "Cada passo precisa de config." };
      steps.push({
        ...(typeof step.id === "string" ? { id: step.id } : {}),
        type: step.type,
        config: step.config as (typeof steps)[number]["config"],
      });
    }
    input.steps = steps;
  }
  if (Object.keys(input).length === 0) return { message: "Nenhum campo para salvar." };
  return { input, expectedRevision };
}
