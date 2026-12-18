/**
 * Registro de "por qual saída o contato saiu do passo".
 *
 * Alimenta o % por saída no canvas (`GET /api/automations/:id/stats` →
 * `routes`). Uma linha `ROUTED` por decisão, com a chave da saída em
 * `message`:
 *  - `btn_<i>`  → botão/opção na posição i de `buttons`/`rows`
 *  - `else`     → "Outra resposta"
 *  - `timeout`  → "Caso o contato não responda"
 *  - `received` → wait_for_reply respondido
 *  - `next`     → "Próximo passo"
 *  - `to:<id>`  → desvio por `gotoStepId` (condição, horário, distribuição…);
 *                 o front casa com a saída cujo destino é esse id.
 *
 * "Caso ocorrer erro no envio" não grava aqui: já é o `FAILED_HANDLED`.
 *
 * Falha de escrita só gera warn — telemetria não pode derrubar o fluxo.
 */
import type { Prisma } from "@prisma/client";

import { getLogger } from "@/lib/logger";
import type { PendingEndReason } from "@/lib/pending-action";
import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";

const log = getLogger("automation-route-log");

export const ROUTED_LOG_STATUS = "ROUTED";

export async function logAutomationRoute(args: {
  organizationId?: string | null;
  automationId: string;
  contactId?: string | null;
  dealId?: string | null;
  stepId: string;
  stepType?: string | null;
  route: string | null | undefined;
}): Promise<void> {
  const route = args.route?.trim();
  if (!route) return;
  const data = {
    automationId: args.automationId,
    contactId: args.contactId ?? null,
    dealId: args.dealId ?? null,
    stepId: args.stepId,
    stepType: args.stepType ?? null,
    status: ROUTED_LOG_STATUS,
    message: route,
  };
  try {
    await prisma.automationLog.create({
      data: args.organizationId
        ? { ...data, organizationId: args.organizationId }
        : withOrgFromCtx(data),
    });
  } catch (err) {
    log.warn(
      `falha ao gravar saída ${route} — auto=${args.automationId} step=${args.stepId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export const INBOUND_LOG_STATUS = "INBOUND";

/**
 * Desfecho da mensagem do cliente numa espera (`released_silent`,
 * `released_stale` ou `kept_silent`). Telemetria separada de `ROUTED`, que
 * soma o % por saída no canvas. Sem texto do cliente.
 */
export async function logInboundOutcome(args: {
  organizationId?: string | null;
  automationId: string;
  contactId?: string | null;
  stepId: string;
  stepType?: string | null;
  outcome: string;
}): Promise<void> {
  const data = {
    automationId: args.automationId,
    contactId: args.contactId ?? null,
    stepId: args.stepId,
    stepType: args.stepType ?? null,
    status: INBOUND_LOG_STATUS,
    message: args.outcome,
  };
  try {
    await prisma.automationLog.create({
      data: args.organizationId
        ? { ...data, organizationId: args.organizationId }
        : withOrgFromCtx(data),
    });
  } catch (err) {
    log.warn(
      `falha ao gravar desfecho ${args.outcome} — auto=${args.automationId} step=${args.stepId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export const WAIT_ENDED_LOG_STATUS = "WAIT_ENDED";

/** Quem encerrou a conversa que a espera estava vinculada. */
export type WaitEndedClosedBy = "human" | "ai" | "automation" | "rule";

/**
 * Espera de automação terminada porque a conversa vinculada foi encerrada
 * (`end` em `automations.staleConversationPolicy`). Auditável, sem conteúdo:
 * `message` é o código do catálogo (`PENDING_END_REASONS`) e o `payload` só
 * leva ids e códigos. Não conta como erro nem como sucesso nas estatísticas.
 */
export async function logWaitEnded(args: {
  organizationId?: string | null;
  automationId: string;
  contactId?: string | null;
  stepId?: string | null;
  stepType?: string | null;
  reason: PendingEndReason;
  conversationId: string;
  /** Ausente quando quem detecta (a guarda da entrada) não sabe quem encerrou. */
  closedBy?: WaitEndedClosedBy | null;
  closingAutomationId?: string | null;
}): Promise<void> {
  const data = {
    automationId: args.automationId,
    contactId: args.contactId ?? null,
    stepId: args.stepId ?? null,
    stepType: args.stepType ?? null,
    status: WAIT_ENDED_LOG_STATUS,
    message: args.reason,
    payload: {
      conversationId: args.conversationId,
      ...(args.closedBy ? { closedBy: args.closedBy } : {}),
      ...(args.closingAutomationId ? { closingAutomationId: args.closingAutomationId } : {}),
    } as Prisma.InputJsonValue,
  };
  try {
    await prisma.automationLog.create({
      data: args.organizationId
        ? { ...data, organizationId: args.organizationId }
        : withOrgFromCtx(data),
    });
  } catch (err) {
    log.warn(
      `falha ao gravar fim de espera ${args.reason} — auto=${args.automationId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
