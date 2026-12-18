import type { Job } from "bullmq";

import { getLogger } from "@/lib/logger";
import { invalidateInboxTabCounts } from "@/lib/cache/keys";
import type { BulkResolveConversationsPayload } from "@/lib/queue";
import { resolveConversationsInline } from "@/services/conversations";

import { createEffectQueue } from "./_concurrency";
import {
  isOperationCancelled,
  markOperationFailed,
  markOperationFinished,
  markOperationStarted,
  incrementOperationProgress,
} from "./_update-progress";

const log = getLogger("jobs.leads.bulk-resolve-conversations");

/** Conversas por bloco (mesmo bloco interno do `resolveConversationsInline`). */
export const BULK_RESOLVE_CHUNK_SIZE = 50;
/**
 * Pausa entre blocos: rede de segurança para não emendar blocos num banco já
 * carregado. O bloco em si grava com número fixo de comandos.
 */
export const BULK_RESOLVE_CHUNK_PAUSE_MS = 1_000;
/** Gatilhos de encerramento em voo, somando todos os blocos do job. */
const TRIGGER_CONCURRENCY = 3;

/**
 * Handler do job `bulk-resolve-conversations` da fila `leads-bulk`.
 *
 * A rota produtora (`POST /api/conversations/bulk`) já aplicou visibilidade
 * e tabulação. O close em si é o mesmo `resolveConversationsInline` da API
 * (updateMany + eventos) — um só caminho de persistência. Anda em blocos,
 * com pausa entre eles e progresso gravado a cada bloco.
 *
 * Os gatilhos vão para uma fila do job: automação lenta não segura o
 * encerramento dos blocos seguintes. O job só espera essa fila no fim,
 * depois de concluir ou de ver o cancelamento. Num erro de bloco ele não
 * espera: a nova tentativa encerra o resto enquanto a fila termina.
 */
export async function processBulkResolveConversations(
  payload: BulkResolveConversationsPayload,
  job: Job<BulkResolveConversationsPayload>,
): Promise<void> {
  const {
    operationId,
    organizationId,
    conversationIds,
    keepAgent,
    keepDepartment,
    tabulationId,
    tabulationDepartmentId,
    tabulationName,
    tabulationNumber,
    tabulationAncestorIds,
    skipAutomations,
  } = payload;
  const ctx = log.child({
    operationId,
    organizationId,
    jobId: job.id,
    attempt: job.attemptsMade + 1,
    conversationCount: conversationIds.length,
  });
  ctx.info("Iniciando bulk-resolve-conversations");

  if (conversationIds.length === 0) {
    await markOperationFailed(operationId, organizationId, "conversationIds vazio");
    ctx.warn("Payload vazio — operação marcada como FAILED");
    return;
  }

  await markOperationStarted(operationId, organizationId);

  const tabulation =
    tabulationId &&
    tabulationDepartmentId &&
    tabulationName != null &&
    tabulationNumber != null
      ? {
          tabulationId,
          departmentId: tabulationDepartmentId,
          name: tabulationName,
          number: tabulationNumber,
          ancestorIds: tabulationAncestorIds ?? [],
        }
      : null;

  const triggerQueue = createEffectQueue(TRIGGER_CONCURRENCY);
  let updatedTotal = 0;
  let missingTotal = 0;
  let alreadyResolvedTotal = 0;
  for (let i = 0; i < conversationIds.length; i += BULK_RESOLVE_CHUNK_SIZE) {
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, BULK_RESOLVE_CHUNK_PAUSE_MS));
    }
    if (await isOperationCancelled(operationId, organizationId)) {
      ctx.info("Operação cancelada — interrompendo blocos restantes");
      await invalidateInboxTabCounts(organizationId);
      await triggerQueue.idle();
      return;
    }
    const chunkIds = conversationIds.slice(i, i + BULK_RESOLVE_CHUNK_SIZE);
    const { updated, missing } = await resolveConversationsInline({
      ids: chunkIds,
      keepAgent,
      keepDepartment,
      tabulation,
      skipAutomations,
      triggerQueue,
    });
    const alreadyResolved = Math.max(0, chunkIds.length - updated - missing);
    updatedTotal += updated;
    missingTotal += missing;
    alreadyResolvedTotal += alreadyResolved;
    await incrementOperationProgress(operationId, organizationId, {
      processed: chunkIds.length,
      succeeded: updated + alreadyResolved,
      failed: missing,
    });
  }

  await invalidateInboxTabCounts(organizationId);
  await markOperationFinished(operationId, organizationId);
  ctx.info(
    {
      updated: updatedTotal,
      missing: missingTotal,
      alreadyResolved: alreadyResolvedTotal,
    },
    "bulk-resolve-conversations finalizado",
  );
  await triggerQueue.idle();
}
