/**
 * Silêncio de regra que solta a conversa para a fila humana (opcional).
 *
 * A ação `no_reply` de regra não responde e não muda de dono: a conversa fica
 * com a IA, fora da fila e sem prazo. `releaseTo` deixa o dono do agente
 * escolher. Ausente ou "none" = comportamento de sempre.
 */

import type { V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";

export type NoReplyReleaseTo = "none" | "queue" | "department";

export function parseReleaseTo(value: unknown): NoReplyReleaseTo {
  return value === "queue" || value === "department" ? value : "none";
}

/**
 * Destino da soltura, ou null quando nenhuma ação `no_reply` pede para soltar.
 * Sempre um destino de gente (nunca agente de IA, automação ou pessoa fixa):
 * "queue" usa o destino padrão do agente se for departamento ou regra de
 * distribuição, senão o departamento da conversa; "department" usa o
 * departamento da própria ação.
 */
export function noReplyReleaseDestination(
  actions: ReadonlyArray<{ type: string; releaseTo?: unknown; destination?: unknown }>,
  config: Pick<V2AgentConfig, "handoff">,
): V2Destination | null {
  for (const a of actions) {
    if (a.type !== "no_reply") continue;
    const mode = parseReleaseTo(a.releaseTo);
    if (mode === "none") continue;
    if (mode === "department") {
      const d = a.destination as V2Destination | undefined;
      return d?.type === "department" ? { type: "department", ...(d.id ? { id: d.id } : {}) } : { type: "department" };
    }
    const fallback = config.handoff?.defaultDestination;
    if (fallback && (fallback.type === "department" || fallback.type === "distribution_rule")) {
      return { type: fallback.type, ...(fallback.id ? { id: fallback.id } : {}) };
    }
    return { type: "department" };
  }
  return null;
}
