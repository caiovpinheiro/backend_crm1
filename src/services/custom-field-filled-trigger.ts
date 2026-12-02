import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { fireTrigger, hasActiveAutomations } from "@/services/automation-triggers";

const log = getLogger("custom-field-filled-trigger");

export type FilledChange = {
  fieldId: string;
  previousValue: string;
  value: string;
  firstTime: boolean;
};

/**
 * Decide o que mudou: só conta valor novo não vazio e diferente do anterior
 * (comparação com valores aparados). Apagar ou regravar igual não conta.
 */
export function computeFilledChanges(
  previous: { fieldId: string; value: string | null }[],
  next: { fieldId: string; value: string }[],
): FilledChange[] {
  const prevMap = new Map<string, string>();
  for (const p of previous) prevMap.set(p.fieldId, (p.value ?? "").trim());
  const out: FilledChange[] = [];
  const seen = new Set<string>();
  for (const n of next) {
    if (seen.has(n.fieldId)) continue;
    const value = (n.value ?? "").trim();
    if (!value) continue;
    const previousValue = prevMap.get(n.fieldId) ?? "";
    if (value === previousValue) continue;
    seen.add(n.fieldId);
    out.push({ fieldId: n.fieldId, previousValue, value, firstTime: previousValue === "" });
  }
  return out;
}

/**
 * Há automação `custom_field_filled` ativa? Para quem grava valor a valor só
 * ler o valor anterior quando ele vai ser usado. Nunca lança (falha = `false`,
 * o mesmo desfecho do `notifyCustomFieldsFilled`, que também desiste).
 */
export async function watchesFilledFields(): Promise<boolean> {
  try {
    return await hasActiveAutomations("custom_field_filled");
  } catch {
    return false;
  }
}

/**
 * Ponto central do gatilho `custom_field_filled`. Fire-and-forget, nunca lança.
 */
export async function notifyCustomFieldsFilled(opts: {
  entity: "contact" | "deal";
  entityId: string;
  previous: { fieldId: string; value: string | null }[];
  next: { fieldId: string; value: string }[];
  depth?: number;
  sourceAutomationId?: string | null;
}): Promise<void> {
  try {
    if (!(await hasActiveAutomations("custom_field_filled"))) return;
    const changes = computeFilledChanges(opts.previous, opts.next);
    if (changes.length === 0) return;

    const fields = await prisma.customField.findMany({
      where: { id: { in: changes.map((c) => c.fieldId) } },
      select: { id: true, name: true },
    });
    const nameById = new Map(fields.map((f) => [f.id, f.name]));

    let contactId: string | undefined;
    let dealIds: (string | undefined)[];
    if (opts.entity === "deal") {
      const deal = await prisma.deal.findUnique({
        where: { id: opts.entityId },
        select: { contactId: true },
      });
      contactId = deal?.contactId ?? undefined;
      dealIds = [opts.entityId];
    } else {
      contactId = opts.entityId;
      const deals = await prisma.deal.findMany({
        where: { contactId: opts.entityId, status: "OPEN" },
        select: { id: true },
      });
      dealIds = deals.length > 0 ? deals.map((d) => d.id) : [undefined];
    }

    for (const change of changes) {
      const field = nameById.get(change.fieldId);
      if (!field) continue;
      for (const dealId of dealIds) {
        await fireTrigger("custom_field_filled", {
          contactId,
          dealId,
          data: {
            entity: opts.entity,
            field,
            customFieldId: change.fieldId,
            previousValue: change.previousValue,
            value: change.value,
            firstTime: change.firstTime,
            ...(opts.sourceAutomationId
              ? { sourceAutomationId: opts.sourceAutomationId }
              : {}),
          },
          depth: opts.depth ?? 0,
        });
      }
    }
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : err },
      "[notifyCustomFieldsFilled] falha ao disparar custom_field_filled",
    );
  }
}
