import type { Job } from "bullmq";

import { getLogger } from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { fireTrigger } from "@/services/automation-triggers";
import {
  assignDealOwner,
  assignDealOwnersBatch,
  createDealEventsMany,
  invalidateBoardsForPipelines,
  logConversationAssigneeChangesMany,
  type DealEventInput,
  type DealOwnersBatchResult,
} from "@/services/deals";
import type { BulkChangeOwnerPayload } from "@/lib/queue";

import { runWithConcurrency } from "./_concurrency";
import {
  type BulkOperationErrorEntry,
  incrementOperationProgress,
  isOperationCancelled,
  markOperationFailed,
  markOperationFinished,
  markOperationStarted,
  truncateErrorMessage,
} from "./_update-progress";

const log = getLogger("jobs.leads.bulk-change-owner");

export const BULK_CHANGE_OWNER_CHUNK_SIZE = 50;

/**
 * Pausa entre blocos. O custo do bloco já é fixo (ver abaixo); a pausa é
 * só a rede de segurança para não emendar blocos num banco já carregado.
 */
export const BULK_CHANGE_OWNER_CHUNK_PAUSE_MS = 1_000;

/** `agent_changed` em voo por bloco. Ver `runWithConcurrency`. */
const SIDE_EFFECT_CONCURRENCY = 3;

/**
 * Handler do job `bulk-change-owner` da fila `leads-bulk`.
 *
 * Por bloco de 50 negócios, com número fixo de comandos (antes era uma
 * transação de `assignDealOwner` por negócio, com log e espelho no chat
 * conversa a conversa — 18/12: 1.306 negócios e ~1.290 conversas
 * travaram o CRM de todas as orgs por 2 min):
 *   1. lê o dono atual dos negócios do bloco;
 *   2. `assignDealOwnersBatch`: uma transação com um update dos negócios
 *      (+ irmãos OPEN), um dos contatos e um das conversas — mesmas regras
 *      de `assignDealOwner`/`propagateOwnerToContactAndChat`;
 *   3. histórico em lote: OWNER_CHANGED (`createDealEventsMany`) e
 *      ASSIGNEE_CHANGED das conversas + texto no chat
 *      (`logConversationAssigneeChangesMany`); os avisos SSE de hoje saem
 *      depois da gravação;
 *   4. board invalidado uma vez com os funis do bloco;
 *   5. `agent_changed` com no máximo 3 em voo, aguardados.
 *
 * Se a transação do bloco falhar, o bloco é refeito negócio a negócio
 * com `assignDealOwner` (sucesso parcial preservado, erro por negócio).
 * Idempotente: deal que já está com o responsável alvo conta como
 * sucesso sem evento nem gatilho.
 */
export async function processBulkChangeOwner(
  payload: BulkChangeOwnerPayload,
  job: Job<BulkChangeOwnerPayload>,
): Promise<void> {
  const { operationId, organizationId, dealIds, ownerId, initiatedByUserId } = payload;
  const ctx = log.child({
    operationId,
    organizationId,
    jobId: job.id,
    attempt: job.attemptsMade + 1,
    ownerId,
    dealCount: dealIds.length,
  });
  ctx.info("Iniciando bulk-change-owner");

  if (dealIds.length === 0) {
    await markOperationFailed(operationId, organizationId, "dealIds vazio");
    return;
  }

  await markOperationStarted(operationId, organizationId);

  const owner = ownerId
    ? await prisma.user.findUnique({
        where: { id: ownerId },
        select: { type: true, name: true },
      })
    : null;
  const ownerName = ownerId ? owner?.name ?? ownerId : null;

  for (let i = 0; i < dealIds.length; i += BULK_CHANGE_OWNER_CHUNK_SIZE) {
    if (i > 0) await sleep(BULK_CHANGE_OWNER_CHUNK_PAUSE_MS);
    if (await isOperationCancelled(operationId, organizationId)) {
      ctx.info("Operação cancelada — interrompendo chunks restantes");
      return;
    }
    const chunkIds = dealIds.slice(i, i + BULK_CHANGE_OWNER_CHUNK_SIZE);
    const chunkErrors: BulkOperationErrorEntry[] = [];
    let chunkSucceeded = 0;
    const events: DealEventInput[] = [];
    const errorFor = (itemId: string, message: string): BulkOperationErrorEntry => ({
      itemId,
      message,
      attempt: job.attemptsMade + 1,
      at: new Date().toISOString(),
    });

    const deals = await prisma.deal.findMany({
      where: { id: { in: chunkIds } },
      select: { id: true, ownerId: true, owner: { select: { name: true } } },
    });
    const found = new Set(deals.map((d) => d.id));
    for (const dealId of chunkIds) {
      if (found.has(dealId)) continue;
      chunkErrors.push(errorFor(dealId, "Deal não encontrado ou não pertence à organização"));
    }

    const changing = deals.filter((d) => d.ownerId !== ownerId);
    chunkSucceeded += deals.length - changing.length;
    const ownerChangedEvent = (deal: (typeof deals)[number]): DealEventInput => ({
      dealId: deal.id,
      userId: initiatedByUserId,
      type: "OWNER_CHANGED",
      meta: {
        from: deal.ownerId ? { id: deal.ownerId, name: deal.owner?.name ?? "" } : null,
        to: ownerId ? { id: ownerId, name: ownerName } : null,
      },
    });

    let batch: DealOwnersBatchResult | null = null;
    if (changing.length > 0) {
      try {
        batch = await assignDealOwnersBatch(
          changing.map((d) => d.id),
          ownerId,
          { owner },
        );
      } catch (err) {
        ctx.warn(
          { err: truncateErrorMessage(err), chunkStart: i },
          "Transação do bloco falhou — refazendo negócio a negócio",
        );
      }
    }

    if (batch) {
      const missing = new Set(batch.missingDealIds);
      for (const deal of changing) {
        if (missing.has(deal.id)) {
          chunkErrors.push(errorFor(deal.id, "Deal não encontrado ou não pertence à organização"));
          continue;
        }
        events.push(ownerChangedEvent(deal));
        chunkSucceeded++;
      }

      // Sem ASSIGNEE_CHANGED na conversa, o próximo inbound trata o
      // consultor como herança e apaga o dono para o 1º atendimento da IA.
      await logConversationAssigneeChangesMany(batch.conversationChanges);
      await invalidateBoardsForPipelines(batch.pipelineIds);
      await createDealEventsMany(events).catch((err: unknown) => {
        ctx.warn({ err: truncateErrorMessage(err) }, "createDealEventsMany falhou (best-effort)");
      });
      await runWithConcurrency(
        batch.agentChanged.map((t) => () =>
          fireTrigger("agent_changed", {
            dealId: t.dealId,
            contactId: t.contactId ?? undefined,
            data: { fromOwnerId: t.fromOwnerId, toOwnerId: ownerId },
          }).catch((err: unknown) => {
            ctx.warn(
              { dealId: t.dealId, err: truncateErrorMessage(err) },
              "fireTrigger agent_changed falhou",
            );
          }),
        ),
        SIDE_EFFECT_CONCURRENCY,
      );
    } else {
      for (const deal of changing) {
        try {
          await assignDealOwner(deal.id, ownerId);
          events.push(ownerChangedEvent(deal));
          chunkSucceeded++;
        } catch (err) {
          chunkErrors.push(errorFor(deal.id, truncateErrorMessage(err)));
        }
      }
      await createDealEventsMany(events).catch((err: unknown) => {
        ctx.warn({ err: truncateErrorMessage(err) }, "createDealEventsMany falhou (best-effort)");
      });
    }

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
  ctx.info("bulk-change-owner finalizado");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
