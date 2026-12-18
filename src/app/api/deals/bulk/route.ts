import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import type { AppUserRole } from "@/lib/auth-types";
import { loadAuthzContext } from "@/lib/authz";
import { filterDealIdsByFunnel, funnelDealWhere } from "@/lib/authz/funnel-visibility";
import {
  requirePermissionForUser,
  requirePipelineScope,
  requireStageScope,
} from "@/lib/authz/resource-policy";
import { prisma } from "@/lib/prisma";
import {
  LEADS_BULK_JOB_NAMES,
  enqueueLeadsBulk,
  type LeadsBulkJobName,
  type LeadsBulkPayload,
} from "@/lib/queue";
import { getVisibilityFilter } from "@/lib/visibility";
import { fireTrigger, notifyDealStageChanged } from "@/services/automation-triggers";
import {
  activeDealMovedSelect,
  assertLostReasonAllowed,
  assertStageEntryFields,
  assignDealOwner,
  createDealEvent,
  invalidateBoardsForPipelines,
  StageFieldsRequiredError,
  isValidDealStatus,
  markDealLost,
  markDealWon,
  repriceOnReopen,
  resolveBoardDealIds,
  syncBoardsAfterDealChanges,
  type ActiveDealMovedRow,
  type DealBoardChange,
} from "@/services/deals";
import { parseAdvancedDealFilters } from "@/services/kanban-filters";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/deals/bulk");

const VALID_ACTIONS = ["move_stage", "change_owner", "mark_won", "mark_lost", "delete"] as const;
type BulkAction = (typeof VALID_ACTIONS)[number];

/**
 * Threshold acima do qual `move_stage`, `change_owner`, `mark_won` e
 * `mark_lost` rodam async via worker-leads.
 * 1–2 deals ficam no path síncrono histórico (`{ affected }`, 200).
 * 15 cards "jogar para perdido" NÃO podem encadear update+fireTrigger no HTTP.
 * O FE já trata 202 + `operationId` (modal de progresso).
 */
const ASYNC_AUTO_THRESHOLD = 2;

/** Mesmo teto da edição em massa de campos — o worker processa em chunks de 50. */
const MAX_BULK_IDS = 5000;

type BulkMoveScope = {
  pipelineId: string;
  status?: string;
  stageId?: string;
  filters?: unknown;
};

function parseBulkMoveScope(raw: unknown): BulkMoveScope | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.pipelineId !== "string" || o.pipelineId.trim() === "") return null;
  return {
    pipelineId: o.pipelineId.trim(),
    status: typeof o.status === "string" ? o.status : undefined,
    stageId:
      typeof o.stageId === "string" && o.stageId.trim()
        ? o.stageId.trim()
        : undefined,
    filters: "filters" in o ? o.filters : undefined,
  };
}

/**
 * Resolve IDs para `move_stage`: `scope` (filtro do board, até 5000) tem
 * prioridade sobre `dealIds` explícitos — mesmo contrato de
 * POST /api/deals/bulk/custom-fields.
 */
async function resolveMoveDealIds(args: {
  user: {
    id: string;
    organizationId: string | null;
    role?: string | null;
    isSuperAdmin?: boolean;
  };
  dealIds: string[];
  scope: BulkMoveScope | null;
}): Promise<{ dealIds: string[]; capped: boolean } | { error: NextResponse }> {
  if (args.scope) {
    const scopeDenied = await requirePipelineScope(
      args.user,
      "view",
      args.scope.pipelineId,
    );
    if (scopeDenied) return { error: scopeDenied };

    const visibility = await getVisibilityFilter(
      args.user as { id: string; role: AppUserRole },
    );
    const statusFilter =
      args.scope.status === "ALL"
        ? ("ALL" as const)
        : args.scope.status && isValidDealStatus(args.scope.status)
          ? args.scope.status
          : undefined;

    const authz = await loadAuthzContext({
      userId: args.user.id,
      organizationId: args.user.organizationId,
      isSuperAdmin: Boolean(args.user.isSuperAdmin),
    });
    if (args.scope.stageId) {
      const stageDenied = await requireStageScope(args.user, "view", args.scope.stageId);
      if (stageDenied) return { error: stageDenied };
    }
    const resolved = await resolveBoardDealIds(args.scope.pipelineId, {
      visibilityOwnerId: visibility.canSeeAll ? null : args.user.id,
      statusFilter,
      filters: parseAdvancedDealFilters(args.scope.filters),
      stageId: args.scope.stageId,
      cap: MAX_BULK_IDS,
      extraWhere: funnelDealWhere(authz),
    });
    return { dealIds: resolved.ids, capped: resolved.capped };
  }

  const authz = await loadAuthzContext({
    userId: args.user.id,
    organizationId: args.user.organizationId,
    isSuperAdmin: Boolean(args.user.isSuperAdmin),
  });
  const visibleIds = args.user.organizationId
    ? await filterDealIdsByFunnel(args.user.organizationId, args.dealIds, authz)
    : args.dealIds;
  const capped = visibleIds.length > MAX_BULK_IDS;
  return {
    dealIds: visibleIds.slice(0, MAX_BULK_IDS),
    capped,
  };
}

/**
 * Cria a `BulkOperation` e enfileira o job no worker-leads. 202 com
 * `operationId` (FE abre o modal de progresso) ou 503 se a fila caiu —
 * nesse caso a operação fica FAILED para aparecer no modal.
 */
async function enqueueDealBulkOperation(args: {
  type: "DEAL_BULK_MOVE_STAGE" | "DEAL_BULK_CHANGE_OWNER" | "DEAL_BULK_MARK_WON" | "DEAL_BULK_MARK_LOST";
  jobName: LeadsBulkJobName;
  organizationId: string;
  uid: string;
  dealIds: string[];
  /** Parâmetros da ação — gravados no `payload` da operação e no job. */
  params: Record<string, string | null>;
  action: BulkAction;
  capped?: boolean;
}): Promise<NextResponse> {
  const { dealIds, params } = args;
  const operation = await prisma.bulkOperation.create({
    data: {
      type: args.type,
      status: "PENDING",
      total: dealIds.length,
      payload: { dealIds, ...params },
      createdById: args.uid,
    },
    select: { id: true },
  });
  const job = await enqueueLeadsBulk(args.jobName, {
    operationId: operation.id,
    organizationId: args.organizationId,
    initiatedByUserId: args.uid,
    dealIds,
    ...params,
  } as LeadsBulkPayload);
  if (!job) {
    await prisma.bulkOperation.update({
      where: { id: operation.id },
      data: {
        status: "FAILED",
        finishedAt: new Date(),
        errors: [
          {
            itemId: "__operation__",
            message: "Fila de jobs indisponível (Redis offline)",
            attempt: 0,
            at: new Date().toISOString(),
          },
        ],
      },
    });
    return NextResponse.json(
      {
        message: "Fila de jobs indisponível.",
        operationId: operation.id,
      },
      { status: 503 },
    );
  }
  return NextResponse.json(
    {
      message: "Operação enfileirada.",
      operationId: operation.id,
      total: dealIds.length,
      action: args.action,
      ...(args.capped !== undefined ? { capped: args.capped } : {}),
    },
    { status: 202 },
  );
}

/**
 * Bug 23/mai/26: usavamos `auth()` direto. As chamadas a `createDealEvent`
 * dentro do for loop (no path sync de move_stage / mark_won / mark_lost)
 * invocam `withOrgFromCtx({...})` SINCRONICAMENTE no payload de
 * prisma.dealEvent.create — que avalia ANTES da Prisma extension rodar
 * (e portanto antes do fallback de cookie popular ctx). Resultado: o
 * `withOrgFromCtx` jogava sync, escapava do `.catch(() => {})` registrado
 * pelo caller (Promise nem chegava a ser criada) e batia no try/catch
 * global → 500 "Erro na ação em massa." mesmo com bulk action válida.
 *
 * Migrado para `withOrgContext`, que popula o ALS via `runWithContext`
 * (storage.run, não enterWith). Isso garante que `getRequestContext()`
 * retorne ctx populado em TODO o escopo do handler — incluindo nas
 * chamadas síncronas internas de `withOrgFromCtx`. Mesmo padrão usado em
 * `/api/deals/[id]/products/route.ts` (corrigido em abr/26 pelo mesmo
 * sintoma).
 */
export async function POST(request: Request) {
  return withOrgContext(async (session) => {
    try {
      const userLike = session.user;

      const body = (await request.json()) as Record<string, unknown>;
      let dealIds = Array.isArray(body.dealIds) ? (body.dealIds as string[]).filter((id) => typeof id === "string") : [];
      const action = body.action as BulkAction;
      const moveScope =
        action === "move_stage" ? parseBulkMoveScope(body.scope) : null;

      if (dealIds.length === 0 && !moveScope) {
        return NextResponse.json({ message: "Nenhum deal selecionado." }, { status: 400 });
      }
      if (!VALID_ACTIONS.includes(action)) return NextResponse.json({ message: "Ação inválida." }, { status: 400 });
      const actionPermission: Record<BulkAction, string> = {
        move_stage: "deal:change_stage",
        change_owner: "deal:transfer_owner",
        mark_won: "deal:set_won",
        mark_lost: "deal:set_lost",
        delete: "deal:delete",
      };
      const denied = await requirePermissionForUser(userLike, actionPermission[action]);
      if (denied) return denied;

      // `move_stage` corta no teto e devolve `capped`; as outras ações recusam,
      // antes de qualquer consulta por esses ids.
      if (action !== "move_stage" && dealIds.length > MAX_BULK_IDS) {
        return NextResponse.json(
          { message: `Máximo de ${MAX_BULK_IDS} negócios por operação. Selecione menos e tente de novo.` },
          { status: 400 },
        );
      }

      if (dealIds.length > 0 && userLike.organizationId) {
        const authz = await loadAuthzContext({
          userId: userLike.id,
          organizationId: userLike.organizationId,
          isSuperAdmin: Boolean(userLike.isSuperAdmin),
        });
        dealIds = await filterDealIdsByFunnel(userLike.organizationId, dealIds, authz);
      }
      if (dealIds.length === 0 && !moveScope) {
        return NextResponse.json({ message: "Acesso negado à etapa." }, { status: 403 });
      }

      const uid = userLike.id;
      let affected = 0;
      // Mesmo gate do move_stage: acima do threshold a ação vai pro
      // worker-leads — cada deal é uma transação + propagação + gatilhos,
      // e em série isso segurava a requisição por vários segundos.
      const runAsync =
        (body.async === true || dealIds.length > ASYNC_AUTO_THRESHOLD) &&
        Boolean(userLike.organizationId);

      if (action === "move_stage") {
        const stageId = typeof body.stageId === "string" ? body.stageId : "";
        if (!stageId) return NextResponse.json({ message: "stageId é obrigatório." }, { status: 400 });
        const destDenied = await requireStageScope(userLike, "move", stageId);
        if (destDenied) return destDenied;
        // Motivo da perda — usado quando o destino é o estágio Perdido.
        const moveLostReason =
          typeof body.lostReason === "string" ? body.lostReason.trim() || null : null;

        // Valida o motivo livre contra a setting "Permitir outro" — antes
        // de criar BulkOperation ou de iniciar o for loop síncrono.
        if (moveLostReason) {
          try {
            await assertLostReasonAllowed(moveLostReason);
          } catch (err) {
            if (err instanceof Error && err.message === "INVALID_LOST_REASON") {
              return NextResponse.json(
                {
                  message:
                    "Motivo da perda inválido. Selecione um dos motivos cadastrados em Configurações → Motivos de perda.",
                },
                { status: 400 },
              );
            }
            throw err;
          }
        }

        const stage = await prisma.stage.findUnique({
          where: { id: stageId },
          select: {
            id: true,
            name: true,
            pipelineId: true,
            pipeline: { select: { id: true, name: true } },
          },
        });
        if (!stage) return NextResponse.json({ message: "Etapa não encontrada." }, { status: 404 });

        const resolved = await resolveMoveDealIds({
          user: userLike,
          dealIds,
          scope: moveScope,
        });
        if ("error" in resolved) return resolved.error;
        dealIds = resolved.dealIds;
        if (dealIds.length === 0) {
          return NextResponse.json(
            { message: "Nenhum negócio no recorte (filtro/visibilidade)." },
            { status: 400 },
          );
        }

        // Modo async: explícito, >2 deals, ou `scope` (recorte do board).
        // FE já trata 202 + operationId.
        const wantAsync =
          body.async === true ||
          dealIds.length > ASYNC_AUTO_THRESHOLD ||
          moveScope !== null;

        if (wantAsync) {
          if (!userLike.organizationId) {
            return NextResponse.json(
              { message: "Operação requer contexto de organização." },
              { status: 403 },
            );
          }
          return enqueueDealBulkOperation({
            type: "DEAL_BULK_MOVE_STAGE",
            jobName: LEADS_BULK_JOB_NAMES.bulkMoveStage,
            organizationId: userLike.organizationId,
            uid,
            dealIds,
            params: { targetStageId: stageId, lostReason: moveLostReason },
            action,
            capped: resolved.capped,
          });
        }

        const targetFlags = await prisma.stage.findUnique({
          where: { id: stageId },
          select: { isWon: true, isLost: true },
        });

        const deals = await prisma.deal.findMany({
          where: { id: { in: dealIds } },
          select: {
            id: true,
            stageId: true,
            status: true,
            closedAt: true,
            contactId: true,
            stage: {
              select: {
                name: true,
                pipelineId: true,
                pipeline: { select: { id: true, name: true } },
              },
            },
          },
        });

        try {
          for (const deal of deals) {
            if (deal.stageId !== stageId) {
              await assertStageEntryFields(deal.id, stageId);
            }
          }
        } catch (err) {
          if (err instanceof StageFieldsRequiredError) {
            return NextResponse.json(
              {
                message: err.message,
                code: "STAGE_FIELDS_REQUIRED",
                fields: err.fields,
              },
              { status: 400 },
            );
          }
          throw err;
        }

        // Lote síncrono: grava no banco e devolve `{ affected }`. Depois do
        // loop o board é avisado (cache + deal_moved por card, até o teto).
        const boardChanges: DealBoardChange[] = [];
        const boardRows = new Map<string, ActiveDealMovedRow>();
        const reopened: Array<{ dealId: string; closedAt: Date | null }> = [];
        for (const deal of deals) {
          if (deal.stageId !== stageId) {
            const pipelineChanged =
              deal.stage.pipelineId !== stage.pipelineId;
            // Estágios terminais (Ganho/Perdido) sincronizam Deal.status
            // — mesma regra do moveDeal single.
            const statusPatch = targetFlags?.isWon
              ? deal.status === "WON"
                ? {}
                : { status: "WON" as const, closedAt: new Date(), lostReason: null }
              : targetFlags?.isLost
                ? deal.status === "LOST"
                  ? {}
                  : { status: "LOST" as const, closedAt: new Date(), lostReason: moveLostReason }
                : deal.status === "OPEN"
                  ? {}
                  : { status: "OPEN" as const, closedAt: null, lostReason: null };

            const saved = await prisma.deal.update({
              where: { id: deal.id },
              data: { stageId, ...statusPatch },
              select: activeDealMovedSelect,
            });
            if ("status" in statusPatch && statusPatch.status === "OPEN") {
              reopened.push({ dealId: deal.id, closedAt: deal.closedAt });
            }
            boardChanges.push({
              dealId: deal.id,
              fromStageId: deal.stageId,
              fromPipelineId: deal.stage.pipelineId,
            });
            boardRows.set(deal.id, saved as ActiveDealMovedRow);
            createDealEvent(deal.id, uid, "STAGE_CHANGED", {
              from: {
                id: deal.stageId,
                name: deal.stage.name,
                pipelineId: deal.stage.pipelineId,
                pipelineName: deal.stage.pipeline?.name ?? null,
              },
              to: {
                id: stage.id,
                name: stage.name,
                pipelineId: stage.pipelineId,
                pipelineName: stage.pipeline?.name ?? null,
              },
              ...(pipelineChanged ? { pipelineChanged: true } : {}),
            }).catch(() => {});
            fireTrigger("stage_changed", {
              dealId: deal.id,
              data: {
                fromStageId: deal.stageId,
                toStageId: stageId,
                fromPipelineId: deal.stage.pipelineId,
                toPipelineId: stage.pipelineId,
              },
            }).catch(() => {});
            if ("status" in statusPatch && statusPatch.status && statusPatch.status !== deal.status) {
              createDealEvent(deal.id, uid, "STATUS_CHANGED", { from: deal.status, to: statusPatch.status }, undefined, "bulk").catch(() => {});
              if (statusPatch.status === "WON") {
                fireTrigger("deal_won", { dealId: deal.id, data: { fromStatus: deal.status } }).catch(() => {});
              } else if (statusPatch.status === "LOST") {
                fireTrigger("deal_lost", { dealId: deal.id, data: { fromStatus: deal.status } }).catch(() => {});
              }
            }
            affected++;
          }
        }
        repriceOnReopen(reopened);
        // Mesmo purge do `moveDeal` (origem e destino) + um `deal_moved` por
        // card quando o lote é pequeno.
        if (affected > 0) {
          await syncBoardsAfterDealChanges({
            changes: boardChanges,
            rows: boardRows,
            extraPipelineIds: [stage.pipelineId],
          });
        }
      }

      if (action === "change_owner") {
        const ownerId = body.ownerId === null ? null : typeof body.ownerId === "string" ? body.ownerId : undefined;
        if (ownerId === undefined) return NextResponse.json({ message: "ownerId é obrigatório." }, { status: 400 });

        if (runAsync) {
          return enqueueDealBulkOperation({
            type: "DEAL_BULK_CHANGE_OWNER",
            jobName: LEADS_BULK_JOB_NAMES.bulkChangeOwner,
            organizationId: userLike.organizationId!,
            uid,
            dealIds,
            params: { ownerId },
            action,
          });
        }

        const ownerName = ownerId
          ? (await prisma.user.findUnique({ where: { id: ownerId }, select: { name: true } }))?.name ?? ownerId
          : null;

        const deals = await prisma.deal.findMany({
          where: { id: { in: dealIds } },
          select: { id: true, ownerId: true, owner: { select: { name: true } } },
        });

        for (const deal of deals) {
          if (deal.ownerId !== ownerId) {
            // Usa helper centralizado — propaga assignee para o
            // contato e conversas (regra de responsável único).
            await assignDealOwner(deal.id, ownerId);
            createDealEvent(deal.id, uid, "OWNER_CHANGED", {
              from: deal.ownerId ? { id: deal.ownerId, name: deal.owner?.name ?? "" } : null,
              to: ownerId ? { id: ownerId, name: ownerName } : null,
            }).catch(() => {});
            affected++;
          }
        }
      }

      if (action === "mark_won") {
        if (runAsync) {
          return enqueueDealBulkOperation({
            type: "DEAL_BULK_MARK_WON",
            jobName: LEADS_BULK_JOB_NAMES.bulkMarkStatus,
            organizationId: userLike.organizationId!,
            uid,
            dealIds,
            params: { status: "WON" },
            action,
          });
        }
        // markDealWon move o deal pro estágio terminal Ganho do pipeline
        // e sincroniza status/closedAt — mesma semântica do single.
        const deals = await prisma.deal.findMany({
          where: { id: { in: dealIds }, status: { not: "WON" } },
          select: { id: true, status: true, stageId: true },
        });
        for (const deal of deals) {
          const updated = await markDealWon(deal.id);
          createDealEvent(deal.id, uid, "STATUS_CHANGED", { from: deal.status, to: "WON" }, undefined, "bulk").catch(() => {});
          fireTrigger("deal_won", { dealId: deal.id, data: { fromStatus: deal.status } }).catch(() => {});
          // markDealWon move pro estágio terminal Ganho — dispara também
          // "mudança de fase" pra automações "quando entra na fase X".
          notifyDealStageChanged(deal.id, deal.stageId, updated.stageId).catch(() => {});
          affected++;
        }
      }

      if (action === "mark_lost") {
        const lostReason = typeof body.lostReason === "string" ? body.lostReason.trim() : "";

        const deals = await prisma.deal.findMany({
          where: { id: { in: dealIds }, status: { not: "LOST" } },
          select: {
            id: true,
            status: true,
            stageId: true,
            stage: { select: { pipelineId: true } },
          },
        });

        // Obrigatoriedade por funil — se qualquer deal estiver em funil
        // com lossReasonRequired, exige motivo.
        if (!lostReason && deals.length > 0) {
          const pipeIds = [...new Set(deals.map((d) => d.stage.pipelineId))];
          const requiredPipes = await prisma.pipeline.findMany({
            where: { id: { in: pipeIds }, lossReasonRequired: true },
            select: { id: true },
          });
          if (requiredPipes.length > 0) {
            return NextResponse.json(
              { message: "Motivo da perda é obrigatório neste funil." },
              { status: 400 },
            );
          }
        }

        // Gate "Permitir outro" — valida contra o catálogo/vínculo do funil
        // de cada deal (falha o bulk inteiro antes do loop).
        if (lostReason) {
          try {
            for (const pipelineId of new Set(deals.map((d) => d.stage.pipelineId))) {
              await assertLostReasonAllowed(lostReason, pipelineId);
            }
          } catch (err) {
            if (err instanceof Error && err.message === "INVALID_LOST_REASON") {
              return NextResponse.json(
                {
                  message:
                    "Motivo da perda inválido. Selecione um dos motivos cadastrados em Configurações → Motivos de perda.",
                },
                { status: 400 },
              );
            }
            throw err;
          }
        }
        if (runAsync && deals.length > 0) {
          return enqueueDealBulkOperation({
            type: "DEAL_BULK_MARK_LOST",
            jobName: LEADS_BULK_JOB_NAMES.bulkMarkStatus,
            organizationId: userLike.organizationId!,
            uid,
            dealIds: deals.map((d) => d.id),
            params: { status: "LOST", lostReason: lostReason || null },
            action,
          });
        }
        for (const deal of deals) {
          const updated = await markDealLost(deal.id, lostReason);
          createDealEvent(deal.id, uid, "STATUS_CHANGED", { from: deal.status, to: "LOST", lostReason }, undefined, "bulk").catch(() => {});
          fireTrigger("deal_lost", { dealId: deal.id, data: { fromStatus: deal.status, lostReason } }).catch(() => {});
          // markDealLost move pro estágio terminal Perdido — dispara também
          // "mudança de fase" pra automações "quando entra na fase X".
          notifyDealStageChanged(deal.id, deal.stageId, updated.stageId).catch(() => {});
          affected++;
        }
      }

      if (action === "delete") {
        // Pipelines lidos antes do DELETE — depois não há mais o stage.
        const doomed = await prisma.deal.findMany({
          where: { id: { in: dealIds } },
          select: { stage: { select: { pipelineId: true } } },
        });
        const result = await prisma.deal.deleteMany({ where: { id: { in: dealIds } } });
        affected = result.count;
        if (affected > 0) {
          await invalidateBoardsForPipelines(
            doomed.map((d) => d.stage?.pipelineId),
          );
        }
      }

      return NextResponse.json({ affected, action });
    } catch (e) {
      log.error({ err: e }, "POST falhou");
      return NextResponse.json({ message: "Erro na ação em massa." }, { status: 500 });
    }
  });
}
