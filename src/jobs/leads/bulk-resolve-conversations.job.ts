import type { Job } from "bullmq";

import { getLogger } from "@/lib/logger";
import { invalidateInboxTabCounts } from "@/lib/cache/keys";
import type { BulkResolveConversationsPayload } from "@/lib/queue";
import { resolveConversationsInline } from "@/services/conversations";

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
 * Pausa entre blocos. O bloco grava com número fixo de comandos e espera os
 * próprios gatilhos; a pausa é a rede de segurança para não emendar blocos
 * num banco já carregado.
 */
export const BULK_RESOLVE_CHUNK_PAUSE_MS = 1_000;

/**
 * Handler do job `bulk-resolve-conversations` da fila `leads-bulk`.
 *
 * A rota produtora (`POST /api/conversations/bulk`) já aplicou visibilidade
 * e tabulação. O close em si é o mesmo `resolveConversationsInline` da API
 * (updateMany + eventos) — um só caminho de persistência. Anda em blocos,
 * com pausa entre eles e progresso gravado a cada bloco.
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
      return;
    }
    const chunkIds = conversationIds.slice(i, i + BULK_RESOLVE_CHUNK_SIZE);
    const { updated, missing } = await resolveConversationsInline({
      ids: chunkIds,
      keepAgent,
      keepDepartment,
      tabulation,
      skipAutomations,
      awaitSideEffects: true,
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
}
