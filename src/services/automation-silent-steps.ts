/**
 * Passos que nunca falam com o cliente (lista fechada). Qualquer tipo fora
 * daqui conta como "falou" em `continueFromStep` e fica no comportamento
 * legado de `processIncomingMessage` (tipos novos, delay, webhook,
 * transferências, e-mail, encerrar/tabular conversa).
 */
export const SILENT_STEP_TYPES: ReadonlySet<string> = new Set([
  "condition",
  "move_stage",
  "move_to_stage",
  "mark_deal_won",
  "mark_deal_lost",
  "assign_owner",
  "transfer_department",
  "execute_distribution",
  "round_robin",
  "add_tag",
  "remove_tag",
  "update_field",
  "create_activity",
  "update_lead_score",
  "set_variable",
  "goto",
  "finish",
  "stop_automation",
  "create_deal",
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

