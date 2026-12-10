/**
 * Passos que nunca falam com o cliente e não disparam nada depois (lista
 * fechada). Qualquer tipo fora daqui conta como "falou" em `continueFromStep`
 * e fica no comportamento legado de `processIncomingMessage`: tipos novos,
 * delay, webhook, e-mail, encerrar/tabular conversa e os passos que mudam
 * negócio, etiqueta, campo ou dono (move_stage, mark_deal_won/lost,
 * add_tag/remove_tag, update_field, create_deal, assign_owner,
 * execute_distribution, round_robin), porque enfileiram gatilho ou
 * distribuição que atende o cliente.
 */
export const SILENT_STEP_TYPES: ReadonlySet<string> = new Set([
  "condition",
  "transfer_department",
  "create_activity",
  "update_lead_score",
  "set_variable",
  "goto",
  "finish",
  "stop_automation",
  "create_conversation_note",
  "business_hours",
  "check_agent_status",
  "consume_stock",
  "decrement_stock",
  "inventory.adjust",
  "inventory_adjust",
  "allocation.adjust",
  "allocation_adjust",
  "stakeholder.notify",
  "stakeholder_notify",
  "wait_for_reply",
  "wait_for_document",
]);

/**
 * Passos silenciosos que mexem em responsável/departamento. Se o fluxo
 * rodou um deles, o webhook não pode entregar a conversa ao 1º atendimento
 * IA depois (a atribuição do fluxo vale).
 */
export const ROUTING_STEP_TYPES: ReadonlySet<string> = new Set([
  "transfer_department",
  "assign_owner",
  "execute_distribution",
  "round_robin",
]);
