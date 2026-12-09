/**
 * Modo de propriedade de uma transferência (por destino).
 *
 * O que a transferência leva além da conversa. Ausente = o comportamento de
 * sempre, e esse estado nunca vira um dos quatro valores por padrão:
 * quem recebe `undefined` segue o caminho legado exato.
 *
 *  - follow_department: o departamento efetivo decide. `keepDealOwner` ligado
 *    nele e dono humano → só a conversa; senão `take_over`.
 *  - conversation_only: só o responsável da conversa.
 *  - take_over: conversa, contato e negócios abertos (responsável único).
 *  - take_over_unless_human: conversa sempre; contato e negócio em escopo só
 *    se estiverem sem dono ou com dono IA. Dono humano nunca é trocado.
 *
 * Sem nome de área, etapa ou tag aqui: a escolha é da configuração.
 */

import type { OwnershipMode } from "@/lib/ownership-modes";
import { resolveKeepDealOwner } from "./deal-owner-scope";

export { OWNERSHIP_MODES, parseOwnershipMode, type OwnershipMode } from "@/lib/ownership-modes";

/** O que de fato se aplica no instante da atribuição. */
export type OwnershipPlan = "conversation_only" | "take_over" | "unless_human";

/**
 * Resolve o modo explícito no plano concreto. `follow_department` olha o
 * departamento efetivo: o informado (destino departamento) ou, sem ele
 * (`undefined`), o da própria conversa.
 */
export async function resolveOwnershipPlan(args: {
  mode: OwnershipMode;
  conversationId: string | null | undefined;
  contactId?: string | null;
  dealId?: string | null;
  departmentId?: string | null;
}): Promise<OwnershipPlan> {
  switch (args.mode) {
    case "conversation_only":
      return "conversation_only";
    case "take_over":
      return "take_over";
    case "take_over_unless_human":
      return "unless_human";
    case "follow_department": {
      const keep = await resolveKeepDealOwner({
        conversationId: args.conversationId,
        contactId: args.contactId ?? null,
        dealId: args.dealId ?? null,
        departmentId: args.departmentId,
      });
      return keep ? "conversation_only" : "take_over";
    }
  }
}
