import type { Job } from "bullmq";

import { invalidateInboxTabCounts } from "@/lib/cache/keys";
import { getLogger } from "@/lib/logger";
import type { BulkAssignConversationsPayload } from "@/lib/queue";
import { assignConversationsBatch } from "@/services/conversations";

import {
  incrementOperationProgress,
  isOperationCancelled,
  markOperationFailed,
  markOperationFinished,
  markOperationStarted,
} from "./_update-progress";

const log = getLogger("jobs.leads.bulk-assign-conversations");

/** Conversas por bloco (mesmo tamanho dos outros jobs da fila). */
export const BULK_ASSIGN_CHUNK_SIZE = 50;
/**
 * Pausa entre blocos. O bloco grava com número fixo de comandos
 * (`assignConversationsBatch`); a pausa fica como rede de segurança — cada
 * conversa ainda gera 2 eventos SSE entregues a todas as conexões da org.
 */
export const BULK_ASSIGN_CHUNK_PAUSE_MS = 1_000;

/**
 * Handler do job `bulk-assign-conversations` da fila `leads-bulk`.
 *
 * A rota produtora (`POST /api/conversations/bulk`) já aplicou visibilidade
 * e RBAC de rota. Cada bloco vai para `assignConversationsBatch` (mesmas
 * regras do assign da API, gravadas em lote; quem não é ADMIN, ou falha da
 * transação, cai no `assignConversationsInline` de um por um). Anda em
 * blocos, com pausa entre eles e progresso gravado a cada bloco (a tela
 * acompanha pela `BulkOperation`).
 */
export async function processBulkAssignConversations(
  payload: BulkAssignConversationsPayload,
  job: Job<BulkAssignConversationsPayload>,
): Promise<void> {
  const {
    operationId,
    organizationId,
    conversationIds,
    assignedToId,
    initiatedByUserId,
    actorRole,
    canReassignOthers,
    canTransfer,
  } = payload;
  const ctx = log.child({
    operationId,
    organizationId,
    jobId: job.id,
    conversationCount: conversationIds.length,
  });
  ctx.info("Iniciando bulk-assign-conversations");

  if (conversationIds.length === 0) {
    await markOperationFailed(operationId, organizationId, "conversationIds vazio");
    return;
  }

  await markOperationStarted(operationId, organizationId);

  let updatedTotal = 0;
  let skippedTotal = 0;
  for (let i = 0; i < conversationIds.length; i += BULK_ASSIGN_CHUNK_SIZE) {
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, BULK_ASSIGN_CHUNK_PAUSE_MS));
    }
    if (await isOperationCancelled(operationId, organizationId)) {
      ctx.info("Operação cancelada — interrompendo blocos restantes");
      await invalidateInboxTabCounts(organizationId);
      return;
    }
    const chunkIds = conversationIds.slice(i, i + BULK_ASSIGN_CHUNK_SIZE);
    const { updated, skipped } = await assignConversationsBatch({
      ids: chunkIds,
      assignedToId,
      actor: {
        id: initiatedByUserId ?? "system",
        role: actorRole,
        canReassignOthers,
        canTransfer,
      },
      organizationId,
      source: "bulk-async",
      keepDealOwner:
        typeof payload.keepDealOwner === "boolean" ? payload.keepDealOwner : null,
    });
    updatedTotal += updated;
    skippedTotal += skipped.length;
    await incrementOperationProgress(operationId, organizationId, {
      processed: chunkIds.length,
      succeeded: updated,
      failed: skipped.length,
    });
  }

  await invalidateInboxTabCounts(organizationId);
  await markOperationFinished(operationId, organizationId);
  ctx.info(
    { updated: updatedTotal, skipped: skippedTotal },
    "bulk-assign-conversations finalizado",
  );
}
