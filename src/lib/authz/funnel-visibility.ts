import type { Prisma } from "@prisma/client";

import type { AuthzContext } from "@/lib/authz";
import { canViewPipeline, canViewStage } from "@/lib/authz";
import { prismaBase } from "@/lib/prisma-base";

export type FunnelScope = {
  denyPipelineIds: string[];
  denyStageIds: string[];
  /** Allow-list legado. `null` = sem allow-list. */
  allowStageIds: string[] | null;
};

/** `null` = o usuário não tem restrição de funil/etapa (ou é admin). */
export function funnelScopeOf(ctx: AuthzContext): FunnelScope | null {
  if (ctx.isSuperAdmin || ctx.isAdmin) return null;
  const denyPipelineIds = [...(ctx.pipelineDeny ?? [])];
  const denyStageIds = [...(ctx.stageDeny ?? [])];
  const allowStageIds = ctx.stageView ? [...ctx.stageView] : null;
  if (denyPipelineIds.length === 0 && denyStageIds.length === 0 && allowStageIds === null) {
    return null;
  }
  return { denyPipelineIds, denyStageIds, allowStageIds };
}

export function funnelDealWhere(ctx: AuthzContext): Prisma.DealWhereInput | null {
  const scope = funnelScopeOf(ctx);
  if (!scope) return null;
  const parts: Prisma.DealWhereInput[] = [];
  if (scope.denyPipelineIds.length > 0) {
    parts.push({ stage: { is: { pipelineId: { notIn: scope.denyPipelineIds } } } });
  }
  if (scope.denyStageIds.length > 0) {
    parts.push({ stageId: { notIn: scope.denyStageIds } });
  }
  if (scope.allowStageIds) {
    parts.push({ stageId: { in: scope.allowStageIds } });
  }
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0]! : { AND: parts };
}

/**
 * Conversa some quando o contato só tem negócios em funil/etapa bloqueados.
 * Contato sem negócio continua visível (não está preso a uma etapa).
 * Conversa ATRIBUÍDA ao próprio usuário ignora o bloqueio de ETAPA: quem
 * recebeu a conversa (distribuição, transferência, automação) precisa
 * atendê-la, seja qual for a etapa do negócio. Funil bloqueado inteiro
 * continua escondendo — inclusive do responsável. O negócio em si segue sob
 * o bloqueio de etapa.
 */
export function conversationFunnelWhere(
  ctx: AuthzContext,
): Prisma.ConversationWhereInput | null {
  const scope = funnelScopeOf(ctx);
  const dealWhere = funnelDealWhere(ctx);
  if (!scope || !dealWhere) return null;
  const noDeals: Prisma.ConversationWhereInput = { contact: { deals: { none: {} } } };
  const assignedToMe: Prisma.ConversationWhereInput =
    scope.denyPipelineIds.length > 0
      ? {
          AND: [
            { assignedToId: ctx.userId },
            {
              OR: [
                noDeals,
                {
                  contact: {
                    deals: {
                      some: { stage: { is: { pipelineId: { notIn: scope.denyPipelineIds } } } },
                    },
                  },
                },
              ],
            },
          ],
        }
      : { assignedToId: ctx.userId };
  return {
    OR: [assignedToMe, noDeals, { contact: { deals: { some: dealWhere } } }],
  };
}

export function andDealWhere(
  base: Prisma.DealWhereInput | null | undefined,
  extra: Prisma.DealWhereInput | null,
): Prisma.DealWhereInput | undefined {
  if (!extra) return base && Object.keys(base).length > 0 ? base : undefined;
  if (!base || Object.keys(base).length === 0) return extra;
  return { AND: [base, extra] };
}

export function andConversationWhere(
  base: Prisma.ConversationWhereInput | null | undefined,
  extra: Prisma.ConversationWhereInput | null,
): Prisma.ConversationWhereInput | undefined {
  if (!extra) return base && Object.keys(base).length > 0 ? base : undefined;
  if (!base || Object.keys(base).length === 0) return extra;
  return { AND: [base, extra] };
}

/** Ids de etapa pedidos pelo cliente, já sem as bloqueadas. */
export function visibleStageIds(ctx: AuthzContext, ids: string[]): string[] {
  return ids.filter((id) => canViewStage(ctx, id));
}

export async function filterDealIdsByFunnel(
  organizationId: string,
  dealIds: string[],
  ctx: AuthzContext,
): Promise<string[]> {
  const where = funnelDealWhere(ctx);
  if (!where || dealIds.length === 0) return dealIds;
  const rows = await prismaBase.deal.findMany({
    where: { organizationId, id: { in: dealIds }, AND: [where] },
    select: { id: true },
  });
  const ok = new Set(rows.map((r) => r.id));
  return dealIds.filter((id) => ok.has(id));
}

/** O que a regra de funil precisa saber da conversa (igual para todo usuário). */
type ConversationFunnelFacts = {
  assignedToId: string | null;
  deals: Array<{ stageId: string; pipelineId: string }>;
};

/**
 * Cache do processo, compartilhado por todas as conexões SSE: um evento
 * sobre a conversa consulta o banco uma vez, não uma vez por conexão
 * restrita. Antes o cache era por conexão; numa ação em massa (cada
 * conversa nova) eram ~2 eventos × conversas × conexões restritas consultas
 * no pool da API, e o CRM inteiro parava (04, 16 e 18/12/2026). Mesmo prazo
 * de antes (15 s); pedidos simultâneos da mesma conversa esperam a mesma
 * consulta. A decisão continua por usuário, em memória.
 */
const FACTS_TTL_MS = 15_000;
const FACTS_MAX_ENTRIES = 5_000;
const factsCache = new Map<string, { at: number; facts: ConversationFunnelFacts }>();
const factsInFlight = new Map<string, Promise<ConversationFunnelFacts>>();

export function resetConversationFunnelFactsCacheForTest(): void {
  factsCache.clear();
  factsInFlight.clear();
}

async function queryConversationFunnelFacts(
  organizationId: string,
  conversationId: string,
): Promise<ConversationFunnelFacts> {
  const conv = await prismaBase.conversation.findFirst({
    where: { id: conversationId, organizationId },
    select: {
      assignedToId: true,
      contact: {
        select: {
          deals: {
            select: { stageId: true, stage: { select: { pipelineId: true } } },
          },
        },
      },
    },
  });
  return {
    assignedToId: conv?.assignedToId ?? null,
    deals: (conv?.contact?.deals ?? []).map((d) => ({
      stageId: d.stageId,
      pipelineId: d.stage.pipelineId,
    })),
  };
}

function loadConversationFunnelFacts(
  organizationId: string,
  conversationId: string,
): Promise<ConversationFunnelFacts> {
  const key = `${organizationId}:${conversationId}`;
  const hit = factsCache.get(key);
  if (hit && Date.now() - hit.at < FACTS_TTL_MS) return Promise.resolve(hit.facts);
  const pending = factsInFlight.get(key);
  if (pending) return pending;
  // Erro não entra no cache: quem espera recebe o erro (o SSE descarta o
  // evento) e o próximo evento consulta de novo.
  const p = queryConversationFunnelFacts(organizationId, conversationId)
    .then((facts) => {
      factsCache.delete(key);
      if (factsCache.size >= FACTS_MAX_ENTRIES) {
        const oldest = factsCache.keys().next().value;
        if (oldest !== undefined) factsCache.delete(oldest);
      }
      factsCache.set(key, { at: Date.now(), facts });
      return facts;
    })
    .finally(() => {
      factsInFlight.delete(key);
    });
  factsInFlight.set(key, p);
  return p;
}

/**
 * true quando a conversa está presa só a negócios de funil/etapa bloqueados.
 * Conversa atribuída ao próprio usuário só fica bloqueada por funil inteiro,
 * não por etapa (mesma regra de `conversationFunnelWhere`).
 * Usa prismaBase: o stream SSE não abre RequestContext.
 */
export async function conversationBlockedByFunnel(
  organizationId: string,
  conversationId: string,
  ctx: AuthzContext,
): Promise<boolean> {
  if (!funnelScopeOf(ctx)) return false;
  const conv = await loadConversationFunnelFacts(organizationId, conversationId);
  const deals = conv.deals;
  if (deals.length === 0) return false;
  if (conv.assignedToId && conv.assignedToId === ctx.userId) {
    return !deals.some((d) => canViewPipeline(ctx, d.pipelineId));
  }
  return !deals.some(
    (d) => canViewStage(ctx, d.stageId) && canViewPipeline(ctx, d.pipelineId),
  );
}
