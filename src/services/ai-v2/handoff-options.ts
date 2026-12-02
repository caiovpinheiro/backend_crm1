/**
 * O que a config do agente decide no repasse para a equipe, num lugar só.
 * Fica fora de `handoff.ts` (que fala com o banco) para ser puro e para o
 * resumo da transferência poder usá-lo sem puxar a distribuição.
 */

import type { V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";
import { parseOwnershipMode } from "@/lib/ownership-modes";
import { leadsHandoffOption, type HandoffArgs } from "./handoff";

/**
 * Por leads, distribuição do departamento e "o que transferir". Quem chama o
 * handoff espalha este objeto: opção nova não fica de fora de um dos caminhos.
 * Sem nada configurado devolve o padrão de sempre ("org", segue o departamento).
 *
 * `destination` é o destino EFETIVO (já com laço/limite resolvidos). Se a
 * configuração deu a ele um modo de propriedade, o modo vai junto e vale
 * mais que "o que transferir" do agente (`transferScope`), que só vale em
 * destino departamento. Sem modo no destino, nada muda: a chave `ownership`
 * nem aparece no resultado.
 */
export function handoffRoutingOptions(
  config: Pick<V2AgentConfig, "handoff">,
  destination?: Partial<V2Destination> | null,
): Pick<HandoffArgs, "leads" | "departmentDistribution" | "keepDealOwner" | "ownership"> {
  const h = config.handoff;
  const ownership = parseOwnershipMode(destination?.ownership);
  return {
    leads: leadsHandoffOption(config),
    departmentDistribution: h?.departmentDistribution ?? "org",
    keepDealOwner: !ownership && h?.transferScope === "conversation_only" ? true : null,
    ...(ownership ? { ownership } : {}),
  };
}

/** Todos os destinos que a configuração define (padrão, assuntos, atalhos, etapas, sequências). */
function configuredDestinations(config: Partial<Pick<V2AgentConfig, "handoff" | "themes" | "rules" | "onboarding" | "followUpSequences">>): V2Destination[] {
  const out: V2Destination[] = [];
  const add = (d: V2Destination | undefined | null) => { if (d && typeof d === "object") out.push(d); };
  add(config.handoff?.defaultDestination);
  for (const t of config.themes ?? []) add(t.handoffDestination);
  for (const r of config.rules ?? []) for (const a of r.actions ?? []) if (a.type === "handoff") add(a.destination);
  for (const st of config.onboarding?.steps ?? []) add(st.handoffOnStuck);
  for (const fu of config.followUpSequences ?? []) add(fu.onEnd?.destination);
  return out;
}

/**
 * Destino que veio da saída do modelo: o `ownership` que ele trouxer é
 * descartado. O modo vale só se a configuração tiver um destino igual (mesmo
 * tipo e id) com modo; se houver mais de um com modos diferentes, é ambíguo e
 * fica ausente (caminho de sempre).
 */
export function destinationFromModel(
  config: Partial<Pick<V2AgentConfig, "handoff" | "themes" | "rules" | "onboarding" | "followUpSequences">>,
  raw: V2Destination,
): V2Destination {
  const { ownership: _discarded, ...clean } = raw as V2Destination & { ownership?: unknown };
  const modes = new Set(
    configuredDestinations(config)
      .filter((d) => d.type === clean.type && (d.id ?? null) === (clean.id ?? null))
      .map((d) => parseOwnershipMode(d.ownership)),
  );
  const only = modes.size === 1 ? [...modes][0] : undefined;
  return only ? { ...clean, ownership: only } : clean;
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
