import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";

export type ProductButtonAction =
  | { type: "move_queue"; departmentId: string }
  | { type: "start_automation"; automationId: string }
  | { type: "add_tag"; tagId: string }
  | { type: "add_note"; text: string };

export type ProductMessageButton = {
  id: string;
  label: string;
  kind: "grade" | "custom";
  actions: ProductButtonAction[];
};

export const GRADE_BUTTON_LABEL = "Ver grade curricular";

/** Limites da Meta para botões de resposta: até 3 botões, rótulo até 20 caracteres. */
export const PRODUCT_MESSAGE_MAX_BUTTONS = 3;
export const PRODUCT_BUTTON_LABEL_MAX = 20;
const MAX_BUTTONS = PRODUCT_MESSAGE_MAX_BUTTONS;
const MAX_LABEL = PRODUCT_BUTTON_LABEL_MAX;
const REPLY_PREFIX = "pm";
const MAX_REPLY_ID = 256;
/** Id de botão informado pelo cliente acima disso é regenerado (mantém o reply id curto). */
const MAX_BUTTON_ID = 64;

function newButtonId(): string {
  return randomUUID().replace(/-/g, "");
}

export function defaultCourseButtons(): ProductMessageButton[] {
  return [{ id: newButtonId(), label: GRADE_BUTTON_LABEL, kind: "grade", actions: [] }];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Normaliza uma ação; devolve null se o formato for inválido. */
function normalizeAction(raw: unknown): ProductButtonAction | null {
  if (!isRecord(raw)) return null;
  switch (raw.type) {
    case "move_queue": {
      const departmentId = str(raw.departmentId).trim();
      return departmentId ? { type: "move_queue", departmentId } : null;
    }
    case "start_automation": {
      const automationId = str(raw.automationId).trim();
      return automationId ? { type: "start_automation", automationId } : null;
    }
    case "add_tag": {
      const tagId = str(raw.tagId).trim();
      return tagId ? { type: "add_tag", tagId } : null;
    }
    case "add_note": {
      const text = str(raw.text).trim();
      return text ? { type: "add_note", text } : null;
    }
    default:
      return null;
  }
}

export function parseStoredButtons(raw: unknown): ProductMessageButton[] {
  if (!Array.isArray(raw)) return [];
  const out: ProductMessageButton[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = str(item.id).trim();
    const label = str(item.label).trim();
    if (!id || id.includes(":") || !label) continue;
    const kind = item.kind === "grade" ? "grade" : item.kind === "custom" ? "custom" : null;
    if (!kind) continue;
    const actions =
      kind === "grade"
        ? []
        : (Array.isArray(item.actions) ? item.actions : [])
            .map(normalizeAction)
            .filter((a): a is ProductButtonAction => a !== null);
    out.push({ id, label, kind, actions });
  }
  return out;
}

type ValidationResult = { ok: true; buttons: ProductMessageButton[] } | { ok: false; message: string };

export async function validateButtonsInput(raw: unknown): Promise<ValidationResult> {
  if (!Array.isArray(raw)) return { ok: false, message: "Lista de botões inválida." };
  if (raw.length > MAX_BUTTONS) return { ok: false, message: "Máximo de 3 botões." };

  const buttons: ProductMessageButton[] = [];
  const seenLabels = new Set<string>();
  const seenIds = new Set<string>();
  let gradeCount = 0;

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const n = i + 1;
    if (!isRecord(item)) return { ok: false, message: `Botão ${n} inválido.` };

    const kind = item.kind === "grade" ? "grade" : item.kind === "custom" ? "custom" : null;
    if (!kind) return { ok: false, message: `Botão ${n}: tipo inválido.` };

    const label = str(item.label).trim();
    if (!label) return { ok: false, message: `Botão ${n}: informe o texto do botão.` };
    if (label.length > MAX_LABEL) {
      return { ok: false, message: `Botão ${n}: o texto deve ter no máximo ${MAX_LABEL} caracteres.` };
    }
    const key = label.toLowerCase();
    if (seenLabels.has(key)) {
      return { ok: false, message: `Botão ${n}: já existe outro botão com o texto "${label}".` };
    }
    seenLabels.add(key);

    if (kind === "grade") {
      gradeCount++;
      if (gradeCount > 1) {
        return { ok: false, message: "Só pode haver um botão de grade curricular." };
      }
    }

    let actions: ProductButtonAction[] = [];
    if (kind === "custom") {
      const rawActions = Array.isArray(item.actions) ? item.actions : [];
      if (rawActions.length === 0) {
        return { ok: false, message: `Botão ${n}: adicione pelo menos uma ação.` };
      }
      for (const ra of rawActions) {
        const a = normalizeAction(ra);
        if (!a) return { ok: false, message: `Botão ${n}: ação inválida ou incompleta.` };
        const err = await checkActionTarget(a, n);
        if (err) return { ok: false, message: err };
        actions.push(a);
      }
    } else {
      actions = [];
    }

    let id = str(item.id).trim();
    if (!id || id.includes(":") || id.length > MAX_BUTTON_ID || seenIds.has(id)) id = newButtonId();
    seenIds.add(id);

    buttons.push({ id, label, kind, actions });
  }

  return { ok: true, buttons };
}

/** Confere (no escopo da org) se o alvo da ação existe e pode ser usado. */
async function checkActionTarget(action: ProductButtonAction, n: number): Promise<string | null> {
  switch (action.type) {
    case "move_queue": {
      const dep = await prisma.department.findFirst({
        where: { id: action.departmentId },
        select: { id: true },
      });
      return dep ? null : `Botão ${n}: departamento não encontrado.`;
    }
    case "add_tag": {
      const tag = await prisma.tag.findFirst({ where: { id: action.tagId }, select: { id: true } });
      return tag ? null : `Botão ${n}: tag não encontrada.`;
    }
    case "start_automation": {
      const auto = await prisma.automation.findFirst({
        where: { id: action.automationId },
        select: { id: true, active: true, triggerType: true, allowManualRun: true },
      });
      if (!auto) return `Botão ${n}: automação não encontrada.`;
      if (!auto.active) return `Botão ${n}: a automação está inativa.`;
      if (auto.triggerType !== "manual" && auto.allowManualRun !== true) {
        return `Botão ${n}: a automação não permite execução manual.`;
      }
      return null;
    }
    case "add_note":
      return null;
  }
}

export function buildButtonReplyId(buttonId: string, productId: string, dealId: string): string {
  return `${REPLY_PREFIX}:${buttonId}:${productId}:${dealId}`;
}

export function parseButtonReplyId(
  id: string | null | undefined,
): { buttonId: string; productId: string; dealId: string } | null {
  if (!id || id.length > MAX_REPLY_ID) return null;
  const parts = id.split(":");
  if (parts.length !== 4 || parts[0] !== REPLY_PREFIX) return null;
  const [, buttonId, productId, dealId] = parts;
  if (!buttonId || !productId || !dealId) return null;
  return { buttonId, productId, dealId };
}

export function buttonsForProduct(buttons: ProductMessageButton[], hasGrade: boolean): ProductMessageButton[] {
  return hasGrade ? buttons : buttons.filter((b) => b.kind !== "grade");
}
