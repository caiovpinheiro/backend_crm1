/**
 * O que a config do agente decide no repasse para a equipe, num lugar só.
 * Fica fora de `handoff.ts` (que fala com o banco) para ser puro e para o
 * resumo da transferência poder usá-lo sem puxar a distribuição.
 */

import type { V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";
import { leadsHandoffOption, type HandoffArgs } from "./handoff";

/**
 * Por leads, distribuição do departamento e "o que transferir". Quem chama o
 * handoff espalha este objeto: opção nova não fica de fora de um dos caminhos.
 * Sem nada configurado devolve o padrão de sempre ("org", segue o departamento).
 */
export function handoffRoutingOptions(
  config: Pick<V2AgentConfig, "handoff">,
): Pick<HandoffArgs, "leads" | "departmentDistribution" | "keepDealOwner"> {
  const h = config.handoff;
  return {
    leads: leadsHandoffOption(config),
    departmentDistribution: h?.departmentDistribution ?? "org",
    keepDealOwner: h?.transferScope === "conversation_only" ? true : null,
  };
}

/** Motivo do resumo da transferência: "só marcou o departamento" não é "foi para a equipe". */
export function handoffSummaryReason(
  destination: Pick<V2Destination, "type">,
  config: Pick<V2AgentConfig, "handoff">,
): string {
  const h = config.handoff;
  if (destination.type === "department" && !h?.leads?.enabled && h?.departmentDistribution === "tag_only") {
    return "department_tag_only";
  }
  return destination.type;
}
