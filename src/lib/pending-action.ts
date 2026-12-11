/**
 * Catálogo único de motivos de fim de ação pendente e tipos da visão
 * `PendingActionView` (desenho do ciclo de vida das ações, seção 4.1).
 *
 * Só tipos e catálogo, sem tabela nem serviço. O núcleo da correção da espera
 * vinculada à conversa encerrada (#422) usa apenas `PENDING_END_REASONS`;
 * a visão fica declarada para as próximas entregas do roadmap.
 */

/** Morre no encerramento da conversa × sobrevive a ele. */
export type PendingScope = "conversation" | "relationship";

/** Catálogo fechado: mesmo vocabulário para automação, agenda e mensagem agendada. */
export const PENDING_END_REASONS = [
  "completed",
  "client_replied",
  "human",
  "other_agent",
  "owner_changed",
  "conversation_closed",
  "stale_on_inbound",
  "conversation_closed_timeout",
  "opt_out",
  "deal_closed",
  "stage_changed",
  "objective_met",
  "superseded",
  "expired",
  "proactive_hold_expired",
  "manual",
  "other",
] as const;

export type PendingEndReason = (typeof PENDING_END_REASONS)[number];

export type PendingActionView = {
  origin:
    | "automation_wait"
    | "automation_delay"
    | "ai_agenda"
    | "ai_inactivity"
    | "scheduled_message"
    | "campaign"
    | "distribution"
    | "activity"
    | "handoff_sla"
    | "silent_release";
  /** Id da linha de origem. */
  sourceId: string;
  organizationId: string;
  /** Código: tipo do passo, kind+reason, objectiveId. */
  objective: string;
  context: { contactId: string; conversationId?: string; dealId?: string; armedAt: Date };
  owner: { kind: "automation" | "agent" | "user" | "department" | "system"; id?: string };
  /** timeoutAt, dueAt, scheduledAt, validUntil. */
  validUntil?: Date;
  /** Código. */
  completion: string;
  scope: PendingScope;
  reevaluation: "at_due" | "on_event" | "both";
};
