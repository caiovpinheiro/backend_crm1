import type { Job } from "bullmq";

import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { fireTrigger, notifyDealStageChanged } from "@/services/automation-triggers";
import {
  createDealEventsMany,
  invalidateBoardsForPipelines,
  markDealLost,
  markDealsTerminalBatch,
  markDealWon,
  type DealEventInput,
  type DealsTerminalBatchResult,
} from "@/services/deals";
import type { BulkMarkStatusPayload } from "@/lib/queue";

import { createEffectQueue, runWithConcurrency } from "./_concurrency";
import {
  type BulkOperationErrorEntry,
  incrementOperationProgress,
  isOperationCancelled,
  markOperationFailed,
  markOperationFinished,
  markOperationStarted,
  truncateErrorMessage,
} from "./_update-progress";

const log = getLogger("jobs.leads.bulk-mark-status");

export const BULK_MARK_STATUS_CHUNK_SIZE = 50;
/** Mesmo ritmo do `bulk-change-owner`: rede de segurança entre blocos. */
export const BULK_MARK_STATUS_CHUNK_PAUSE_MS = 1_000;
/** Estoque, cotas e pós-venda em voo, por bloco. */
const SIDE_EFFECT_CONCURRENCY = 3;
/** Gatilhos em voo, somando todos os blocos do job. */
const TRIGGER_CONCURRENCY = 3;

/**
 * Handler do job `bulk-mark-status` (ações `mark_won` / `mark_lost` do
 * board) da fila `leads-bulk`.
 *
 * Por bloco de 50 negócios, com número fixo de comandos (antes era uma
 * transação de `markDealWon`/`markDealLost` por negócio):
 *   1. lê o status e a etapa atuais dos negócios do bloco;
 *   2. `markDealsTerminalBatch`: status, data, motivo, etapa final e posição
 *      num UPDATE, com as regras de `markDealWon`/`markDealLost`;
 *   3. estoque/cotas/pós-venda de quem usa, logo depois do commit, com no
 *      máximo 3 em voo, aguardados;
 *   4. board invalidado uma vez com os funis do bloco;
 *   5. histórico em lote (`createDealEventsMany`);
 *   6. gatilhos na fila do job, com no máximo 3 em voo somando os blocos.
 *
 * Automação lenta não segura os blocos seguintes: o job só espera a fila de
 * gatilhos no fim, depois de concluir ou de ver o cancelamento. Num erro de
 * bloco ele não espera: a nova tentativa segue enquanto a fila termina.
 *
 * Se a transação do bloco falhar, o bloco é refeito negócio a negócio com
 * `markDealWon`/`markDealLost` (sucesso parcial preservado, erro por
 * negócio). Idempotente: deal que já está no status alvo conta como sucesso,
 * sem evento nem gatilho.
 */
export async function processBulkMarkStatus(
  payload: BulkMarkStatusPayload,
  job: Job<BulkMarkStatusPayload>,
): Promise<void> {
  const { operationId, organizationId, dealIds, status, lostReason, initiatedByUserId } = payload;
  const ctx = log.child({
    operationId,
    organizationId,
    jobId: job.id,
    attempt: job.attemptsMade + 1,
    status,
    dealCount: dealIds.length,
  });
  ctx.info("Iniciando bulk-mark-status");

  if (dealIds.length === 0) {
    await markOperationFailed(operationId, organizationId, "dealIds vazio");
    return;
  }

  await markOperationStarted(operationId, organizationId);

  const triggerQueue = createEffectQueue(TRIGGER_CONCURRENCY);
  for (let i = 0; i < dealIds.length; i += BULK_MARK_STATUS_CHUNK_SIZE) {
    if (i > 0) await sleep(BULK_MARK_STATUS_CHUNK_PAUSE_MS);
    if (await isOperationCancelled(operationId, organizationId)) {
      ctx.info("Operação cancelada — interrompendo chunks restantes");
      await triggerQueue.idle();
      return;
    }
    const chunkIds = dealIds.slice(i, i + BULK_MARK_STATUS_CHUNK_SIZE);
    const chunkErrors: BulkOperationErrorEntry[] = [];
    let chunkSucceeded = 0;
    const events: DealEventInput[] = [];
    const triggers: (() => Promise<unknown>)[] = [];
    const errorFor = (itemId: string, message: string): BulkOperationErrorEntry => ({
      itemId,
      message,
      attempt: job.attemptsMade + 1,
      at: new Date().toISOString(),
    });

    const deals = await prisma.deal.findMany({
      where: { id: { in: chunkIds } },
      select: { id: true, status: true, stageId: true },
    });
    const found = new Set(deals.map((d) => d.id));
    for (const dealId of chunkIds) {
      if (found.has(dealId)) continue;
      chunkErrors.push(errorFor(dealId, "Deal não encontrado ou não pertence à organização"));
    }

    const changing = deals.filter((d) => d.status !== status);
    chunkSucceeded += deals.length - changing.length;

    let batch: DealsTerminalBatchResult | null = null;
    if (changing.length > 0) {
      try {
        batch = await markDealsTerminalBatch(
          changing.map((d) => d.id),
          status,
          lostReason ?? null,
        );
      } catch (err) {
        ctx.warn(
          { err: truncateErrorMessage(err), chunkStart: i },
          "Transação do bloco falhou — refazendo negócio a negócio",
        );
      }
    }
    // Antes de qualquer outra gravação: numa queda aqui, a nova tentativa
    // conta estes negócios como "já no status" e a baixa não seria refeita.
    if (batch) await runWithConcurrency(batch.effects, SIDE_EFFECT_CONCURRENCY);

    const stageAfter = new Map(batch?.updated.map((u) => [u.dealId, u.stageId]));
    const rejected = new Map(batch?.rejected.map((r) => [r.dealId, r.error]));

    for (const deal of changing) {
      try {
        const refused = rejected.get(deal.id);
        if (refused) throw refused;
        // Fora do lote: a transação falhou, ou o negócio sumiu/mudou de etapa no meio.
        const toStageId =
          stageAfter.get(deal.id) ??
          (status === "WON"
            ? await markDealWon(deal.id)
            : await markDealLost(deal.id, lostReason ?? null)
          ).stageId;
        events.push({
          dealId: deal.id,
          userId: initiatedByUserId,
          type: "STATUS_CHANGED",
          outcomeSource: "bulk",
          meta:
            status === "LOST"
              ? { from: deal.status, to: "LOST", lostReason: lostReason ?? "" }
              : { from: deal.status, to: "WON" },
        });
        triggers.push(() =>
          fireTrigger(status === "WON" ? "deal_won" : "deal_lost", {
            dealId: deal.id,
            data:
              status === "LOST"
                ? { fromStatus: deal.status, lostReason: lostReason ?? "" }
                : { fromStatus: deal.status },
          }).catch((err: unknown) => {
            ctx.warn(
              { dealId: deal.id, err: truncateErrorMessage(err) },
              "fireTrigger falhou (fire-and-forget)",
            );
          }),
        );
        // Ganho/Perdido move para o estágio terminal — dispara também
        // "mudança de fase" pra automações "quando entra na fase X".
        triggers.push(() =>
          notifyDealStageChanged(deal.id, deal.stageId, toStageId).catch(() => {}),
        );
        chunkSucceeded++;
      } catch (err) {
        chunkErrors.push(errorFor(deal.id, truncateErrorMessage(err)));
      }
    }

    if (batch) await invalidateBoardsForPipelines(batch.pipelineIds);
    await createDealEventsMany(events).catch((err: unknown) => {
      ctx.warn({ err: truncateErrorMessage(err) }, "createDealEventsMany falhou (best-effort)");
    });
    triggerQueue.push(triggers);

    await incrementOperationProgress(
      operationId,
      organizationId,
      {
        processed: chunkIds.length,
        succeeded: chunkSucceeded,
        failed: chunkErrors.length,
      },
      chunkErrors.length > 0 ? chunkErrors : undefined,
    );
  }

  await markOperationFinished(operationId, organizationId);
  ctx.info("bulk-mark-status finalizado");
  await triggerQueue.idle();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
