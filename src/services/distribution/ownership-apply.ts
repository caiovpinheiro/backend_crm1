/**
 * Aplica um modo de propriedade explícito na entrega da conversa a alguém.
 *
 * Só roda com modo explícito (ver `ownership-mode.ts`); o caminho legado
 * (modo ausente) continua nas funções antigas, sem passar por aqui.
 *
 *  - A conversa só muda se está sem dono, com dono IA ou já é do escolhido
 *    (compare-and-set na própria escrita). Pessoa que assumiu enquanto a
 *    conversa esperava não é sobrescrita: devolve `kept_human` e nada mais
 *    muda (contato e negócio também não).
 *  - `conversation_only`: só a conversa.
 *  - `take_over`: o responsável único de sempre (negócios abertos, contato e
 *    conversas do contato).
 *  - `unless_human`: a conversa e, se estiverem sem dono ou com dono IA, o
 *    contato e o negócio em escopo. A checagem do dono é parte do próprio
 *    UPDATE (um só comando; o Postgres reavalia a condição na linha que outra
 *    transação acabou de mudar, comprovado em teste de integração), então dono
 *    humano nunca é trocado, nem numa corrida.
 *  - Cada troca real grava o evento na mesma transação, com a origem.
 */

import { prisma, type ScopedTx } from "@/lib/prisma";
import { withOrg } from "@/lib/prisma-helpers";
import { getOrgIdOrThrow } from "@/lib/request-context";
import { runLogEvent } from "@/services/activity-log";
import { isReplaySandboxActive, recordBlockedEffect } from "@/services/ai/replay-sandbox";
import { assignOwnerToContactClusterTx, invalidateBoardsForPipelines } from "@/services/deals";
import { guardAutomaticOwnershipChange, type IfAiAttending, type OwnershipOrigin } from "@/services/ai/ownership-protection";
import type { OwnershipMode, OwnershipPlan } from "./ownership-mode";

type OwnerRef = { id: string; name: string | null; type: string } | null;
const ownerJson = (o: { id: string; name: string | null } | null) => (o ? { id: o.id, name: o.name ?? o.id } : null);

/** Sem dono ou com dono IA: o único caso em que o modo `unless_human` troca contato e negócio. */
const replaceableOwner = { OR: [{ assignedToId: null }, { assignedTo: { type: "AI" as const } }] };
const replaceableDealOwner = { OR: [{ ownerId: null }, { owner: { type: "AI" as const } }] };

export type OwnershipAssignResult =
  | { status: "assigned"; conversationChanged: boolean }
  | { status: "kept_human"; humanUserId: string | null }
  /** Proteção `ai.ownershipProtection`: um agente de IA conduz a conversa e a origem é automática. */
  | { status: "kept_ai"; agentUserId: string | null }
  | { status: "skipped" };

export type OwnershipEventMeta = { origin: string; ownership: OwnershipMode; plan: OwnershipPlan; conversationId: string };

/** Contato e negócio em escopo do `unless_human`. Roda dentro da transação do chamador. */
export async function assignScopedUnlessHumanTx(
  tx: ScopedTx,
  args: {
    userId: string;
    userName: string | null;
    contactId: string | null | undefined;
    dealId: string | null | undefined;
    organizationId: string;
    meta: OwnershipEventMeta;
  },
): Promise<{ contactChanged: boolean; dealChanged: { dealId: string; contactId: string | null; fromOwnerId: string | null } | null }> {
  const to = { id: args.userId, name: args.userName };
  let contactChanged = false;
  let dealChanged: { dealId: string; contactId: string | null; fromOwnerId: string | null } | null = null;

  if (args.contactId) {
    const contact = await tx.contact.findUnique({
      where: { id: args.contactId },
      select: { name: true, assignedToId: true, assignedTo: { select: { id: true, name: true, type: true } } },
    });
    if (contact && contact.assignedToId !== args.userId) {
      const res = await tx.contact.updateMany({
        where: { id: args.contactId, ...replaceableOwner },
        data: { assignedToId: args.userId },
      });
      if (res.count === 1) {
        contactChanged = true;
        await runLogEvent(tx, {
          type: "CONTACT_OWNER_CHANGED",
          entityType: "CONTACT",
          entityId: args.contactId,
          entityLabel: contact.name ?? null,
          contactId: args.contactId,
          field: "assignedToId",
          oldValue: contact.assignedTo?.name ?? contact.assignedToId ?? null,
          newValue: args.userName ?? args.userId,
          meta: { from: ownerJson(contact.assignedTo ?? null), to: ownerJson(to), via: args.meta.origin, ownership: args.meta.ownership, conversationId: args.meta.conversationId },
          organizationId: args.organizationId,
        });
      }
    }
  }

  if (args.dealId) {
    const deal = await tx.deal.findUnique({
      where: { id: args.dealId },
      select: { id: true, ownerId: true, contactId: true, owner: { select: { id: true, name: true, type: true } } },
    });
    if (deal && deal.ownerId !== args.userId) {
      const res = await tx.deal.updateMany({
        where: { id: args.dealId, ...replaceableDealOwner },
        data: { ownerId: args.userId, assignedVia: null },
      });
      if (res.count === 1) {
        dealChanged = { dealId: args.dealId, contactId: deal.contactId, fromOwnerId: deal.ownerId };
        await logDealOwnerChange(tx, {
          dealId: args.dealId,
          contactId: deal.contactId,
          from: deal.owner ?? null,
          to,
          organizationId: args.organizationId,
          meta: args.meta,
        });
      }
    }
  }
  return { contactChanged, dealChanged };
}

async function logDealOwnerChange(
  tx: ScopedTx,
  a: { dealId: string; contactId: string | null; from: OwnerRef; to: { id: string; name: string | null }; organizationId: string; meta: OwnershipEventMeta },
): Promise<void> {
  const meta = { from: ownerJson(a.from), to: ownerJson(a.to), via: a.meta.origin, ownership: a.meta.ownership, conversationId: a.meta.conversationId };
  await tx.dealEvent.create({ data: withOrg({ dealId: a.dealId, userId: null, type: "OWNER_CHANGED", meta }, a.organizationId) });
  await runLogEvent(tx, {
    type: "OWNER_CHANGED",
    entityType: "DEAL",
    entityId: a.dealId,
    dealId: a.dealId,
    contactId: a.contactId,
    field: "ownerId",
    oldValue: a.from?.name ?? a.from?.id ?? null,
    newValue: a.to.name ?? a.to.id,
    meta,
    organizationId: a.organizationId,
  });
}

async function logConversationOwnerChange(
  tx: ScopedTx,
  a: {
    conversation: { id: string; contactId: string | null; externalId: string | null; assignedToId: string | null; assignedTo: { name: string | null } | null };
    to: { id: string; name: string | null };
    organizationId: string;
    meta: OwnershipEventMeta;
  },
): Promise<void> {
  await runLogEvent(tx, {
    type: "ASSIGNEE_CHANGED",
    entityType: "CONVERSATION",
    entityId: a.conversation.id,
    entityLabel: a.conversation.externalId ?? null,
    conversationId: a.conversation.id,
    contactId: a.conversation.contactId,
    field: "assignedTo",
    oldValue: a.conversation.assignedTo?.name ?? null,
    newValue: a.to.name,
    meta: {
      fromUserId: a.conversation.assignedToId,
      toUserId: a.to.id,
      origin: a.meta.origin,
      ownership: a.meta.ownership,
      plan: a.meta.plan,
    },
    organizationId: a.organizationId,
  });
}

/** Entrega a conversa a `userId` pelo plano já resolvido. */
export async function assignWithOwnership(args: {
  plan: OwnershipPlan;
  mode: OwnershipMode;
  conversationId: string;
  userId: string;
  contactId?: string | null;
  dealId?: string | null;
  /** Origem gravada nos eventos (ex.: "ai_handoff"). */
  origin: string;
  /** Quem pediu a troca para a proteção do agente de IA. Ausente: `ai_handoff` = agente; o resto = sistema. */
  ownershipOrigin?: OwnershipOrigin;
  /** Passo da automação com `take`: tira do agente de propósito. */
  ifAiAttending?: IfAiAttending;
}): Promise<OwnershipAssignResult> {
  const organizationId = getOrgIdOrThrow();

  // Segunda checagem, no ponto em que a posse é trocada: o turno do agente pode
  // ter começado depois da checagem de entrada do motor. Chave desligada ou
  // origem autorizada = nenhuma consulta.
  const aiGuard = await guardAutomaticOwnershipChange({
    organizationId,
    origin: args.ownershipOrigin ?? (args.origin === "ai_handoff" ? "ai_agent" : "system"),
    ifAiAttending: args.ifAiAttending,
    conversationId: args.conversationId,
  });
  if (aiGuard.blocked) return { status: "kept_ai", agentUserId: aiGuard.agentUserId };

  const meta: OwnershipEventMeta = { origin: args.origin, ownership: args.mode, plan: args.plan, conversationId: args.conversationId };

  const out = await prisma.$transaction(async (tx) => {
    const target = await tx.user.findUnique({ where: { id: args.userId }, select: { id: true, name: true, type: true } });
    if (!target) return { status: "skipped" as const };

    // Replay com handoff real: dono humano nunca é escrito (mesma regra do cluster).
    if (isReplaySandboxActive() && target.type !== "AI") {
      recordBlockedEffect("human_assignment", `userId=${args.userId}`);
      return { status: "skipped" as const };
    }

    const conv = await tx.conversation.findUnique({
      where: { id: args.conversationId },
      select: { id: true, contactId: true, externalId: true, assignedToId: true, assignedTo: { select: { id: true, name: true, type: true } } },
    });
    if (!conv) return { status: "skipped" as const };
    const contactId = args.contactId ?? conv.contactId ?? null;
    const conversationChanged = conv.assignedToId !== args.userId;

    // Compare-and-set: só vence sem dono, com dono IA ou já com o escolhido.
    // Pessoa que assumiu no meio do caminho não é sobrescrita.
    const claim = await tx.conversation.updateMany({
      where: {
        id: args.conversationId,
        OR: [{ assignedToId: null }, { assignedTo: { type: "AI" } }, { assignedToId: args.userId }],
      },
      data: {
        assignedToId: args.userId,
        // A origem antiga (ex.: "leads") faria o motor manter o responsável: a troca zera.
        assignedVia: null,
        routeMode: null,
        ...(conversationChanged && target.type === "AI" ? { aiGreetedAt: null } : {}),
      },
    });
    if (claim.count !== 1) {
      const now = await tx.conversation.findUnique({ where: { id: args.conversationId }, select: { assignedToId: true } });
      return { status: "kept_human" as const, humanUserId: now?.assignedToId ?? null };
    }
    if (conversationChanged) {
      await logConversationOwnerChange(tx, { conversation: conv, to: { id: target.id, name: target.name }, organizationId, meta });
    }

    const pipelineIds: Array<string | null> = [];
    const changedDeals: Array<{ dealId: string; contactId: string | null; fromOwnerId: string | null }> = [];

    if (args.plan === "unless_human") {
      const scoped = await assignScopedUnlessHumanTx(tx, {
        userId: target.id,
        userName: target.name,
        contactId,
        dealId: args.dealId ?? null,
        organizationId,
        meta,
      });
      if (scoped.dealChanged) {
        const d = await tx.deal.findUnique({ where: { id: scoped.dealChanged.dealId }, select: { contactId: true, stage: { select: { pipelineId: true } } } });
        pipelineIds.push(d?.stage?.pipelineId ?? null);
        // Mesmo gatilho do take_over: a propriedade do negócio mudou de fato.
        changedDeals.push(scoped.dealChanged);
      }
    } else if (args.plan === "take_over") {
      const before = await readTakeOverBefore(tx, { contactId, dealId: args.dealId ?? null, conversationId: args.conversationId, userId: args.userId });
      const cluster = await assignOwnerToContactClusterTx(tx, {
        userId: args.userId,
        contactId,
        dealId: args.dealId ?? null,
        conversationId: args.conversationId,
      });
      pipelineIds.push(...cluster.pipelineIds);
      for (const d of cluster.agentChangedDeals) {
        changedDeals.push(d);
        await logDealOwnerChange(tx, {
          dealId: d.dealId,
          contactId: d.contactId,
          from: before.dealOwners.get(d.dealId) ?? null,
          to: { id: target.id, name: target.name },
          organizationId,
          meta,
        });
      }
      if (contactId && before.contact && before.contact.assignedToId !== args.userId) {
        await runLogEvent(tx, {
          type: "CONTACT_OWNER_CHANGED",
          entityType: "CONTACT",
          entityId: contactId,
          entityLabel: before.contact.name ?? null,
          contactId,
          field: "assignedToId",
          oldValue: before.contact.assignedTo?.name ?? before.contact.assignedToId ?? null,
          newValue: target.name ?? target.id,
          meta: { from: ownerJson(before.contact.assignedTo ?? null), to: ownerJson(target), via: args.origin, ownership: args.mode, conversationId: args.conversationId },
          organizationId,
        });
      }
      for (const other of before.otherConversations) {
        await logConversationOwnerChange(tx, { conversation: other, to: { id: target.id, name: target.name }, organizationId, meta });
      }
    }
    return { status: "assigned" as const, conversationChanged, pipelineIds, changedDeals };
  });

  if (out.status !== "assigned") return out;
  try {
    // Import tardio: o barramento de SSE sobe com o módulo e não precisa estar de pé para quem só importa o motor.
    const { publishConversationTimelineUpdated } = await import("@/lib/realtime-events");
    publishConversationTimelineUpdated({ organizationId, conversationId: args.conversationId, type: "ASSIGNEE_CHANGED" });
  } catch {
    /* melhor esforço */
  }
  if (out.pipelineIds.length > 0) await invalidateBoardsForPipelines(out.pipelineIds).catch(() => undefined);
  if (out.changedDeals.length > 0) {
    try {
      const { fireTrigger } = await import("@/services/automation-triggers");
      for (const d of out.changedDeals) {
        // Fire-and-forget como o responsável único de sempre (`assignDealOwner`).
        void Promise.resolve(
          fireTrigger("agent_changed", { dealId: d.dealId, contactId: d.contactId ?? undefined, data: { fromOwnerId: d.fromOwnerId, toOwnerId: args.userId } }),
        ).catch(() => undefined);
      }
    } catch {
      /* melhor esforço */
    }
  }
  return { status: "assigned", conversationChanged: out.conversationChanged };
}

/** Estado anterior do que o `take_over` vai mexer, para os eventos dizerem de quem para quem. */
async function readTakeOverBefore(
  tx: ScopedTx,
  a: { contactId: string | null; dealId: string | null; conversationId: string; userId: string },
) {
  const deals =
    a.contactId || a.dealId
      ? await tx.deal.findMany({
          where: a.contactId ? { OR: [{ contactId: a.contactId, status: "OPEN" }, ...(a.dealId ? [{ id: a.dealId }] : [])] } : { id: a.dealId! },
          select: { id: true, owner: { select: { id: true, name: true, type: true } } },
        })
      : [];
  const contact = a.contactId
    ? await tx.contact.findUnique({
        where: { id: a.contactId },
        select: { name: true, assignedToId: true, assignedTo: { select: { id: true, name: true, type: true } } },
      })
    : null;
  const otherConversations = a.contactId
    ? await tx.conversation.findMany({
        where: { contactId: a.contactId, id: { not: a.conversationId }, OR: [{ assignedToId: null }, { assignedToId: { not: a.userId } }] },
        select: { id: true, contactId: true, externalId: true, assignedToId: true, assignedTo: { select: { name: true } } },
      })
    : [];
  return { dealOwners: new Map(deals.map((d) => [d.id, d.owner ?? null] as const)), contact, otherConversations };
}
