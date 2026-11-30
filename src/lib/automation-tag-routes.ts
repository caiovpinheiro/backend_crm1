/**
 * Gatilho "Tag adicionada" com vários caminhos: `triggerConfig.tagRoutes`
 * lista as tags e, para cada uma, o primeiro passo do fluxo
 * (`nextStepId`). Tag X adicionada → segue pelo caminho de X; tag Y → pelo
 * de Y. Sem `tagRoutes` o gatilho funciona como antes (uma tag, um
 * caminho, entrada = primeiro passo).
 *
 * Espelho no front: `frontend: src/lib/automation-tag-routes.ts`.
 */
export type TagRoute = {
  id: string;
  tagId?: string;
  tagName: string;
  nextStepId?: string;
};

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function readTagRoutes(triggerConfig: unknown): TagRoute[] {
  const raw = asRecord(triggerConfig).tagRoutes;
  if (!Array.isArray(raw)) return [];
  const out: TagRoute[] = [];
  for (const item of raw) {
    const r = asRecord(item);
    const id = str(r.id);
    const tagName = str(r.tagName);
    const tagId = str(r.tagId);
    if (!id || (!tagName && !tagId)) continue;
    const nextStepId = str(r.nextStepId);
    out.push({
      id,
      tagName,
      ...(tagId ? { tagId } : {}),
      ...(nextStepId && nextStepId !== "__none__" ? { nextStepId } : {}),
    });
  }
  return out;
}

/** Caminho da tag adicionada (por id, senão por nome sem diferenciar maiúsculas). */
export function matchTagRoute(
  routes: TagRoute[],
  data: Record<string, unknown> | null | undefined,
): TagRoute | null {
  const dataTagId = str(data?.tagId);
  const dataTagName = str(data?.tagName).toLowerCase();
  for (const r of routes) {
    if (r.tagId && dataTagId && r.tagId === dataTagId) return r;
    if (r.tagName && dataTagName && r.tagName.toLowerCase() === dataTagName) return r;
  }
  return null;
}
