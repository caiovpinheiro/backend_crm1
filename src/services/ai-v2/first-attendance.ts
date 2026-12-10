/**
 * 1º atendimento por agente de IA (motor v2).
 *
 * Conversa que chega sem responsável vai para o agente v2 do canal (ou o
 * primeiro que atende qualquer canal), salvo quando ela é de pessoa:
 *  - transferida por um agente para pessoa e ainda aberta (estado "pessoa");
 *  - pendente na fila de distribuição (em qualquer horário);
 *  - com responsável humano que já falou nela ou foi atribuído nela.
 * Herança de responsável antigo que nunca falou nesta conversa não segura:
 * a IA assume. Regras genéricas; nada de funil, campanha ou intenção de
 * produto — isso é configuração de cada agente.
 *
 * Assumir a conversa não tira o dono humano de nada: o contato só passa ao
 * agente quando está sem dono ou com dono IA, e só o negócio em escopo (o
 * mesmo que o motor carrega no contexto) pode mudar, nas mesmas condições
 * e sem outro negócio aberto disputando. Troca real de dono grava o evento
 * na mesma transação. Com `entry.firstAttendanceOwnership = "conversation_only"`
 * o agente leva só a conversa.
 */

import { recordAiInboundSkip } from "@/services/ai-v2/inbound-skip";
import { prismaBase } from "@/lib/prisma-base";
import { isRetiredWhatsAppChannel } from "@/lib/channels/retired-whatsapp";
import { getLogger } from "@/lib/logger";
import { getOrgSetting } from "@/lib/org-settings";
import { prisma, type ScopedTx } from "@/lib/prisma";
import { withOrg } from "@/lib/prisma-helpers";
import { runLogEvent } from "@/services/activity-log";
import { isAiAttendanceEnabled, releaseAiAssigneeIfDisabled } from "@/services/ai/attendance-gate";
import { isContactAllowedForAi } from "@/services/ai/phone-allowlist";
import { conversationHandedOffToHuman, pickAgentForConversation } from "@/services/ai-v2/agent-resolver";
import { humanWasAssignedInThisConversation } from "@/services/distribution/human-assignment-history";
import { keepHumanAfterAutomationClose } from "@/services/distribution/return-after-close";

const log = getLogger("ai-v2.first-attendance");

function logAi(event: string, payload: Record<string, unknown>) {
  log.info({ event, ...payload }, `[ai-attend] ${event}`);
}

/**
 * Saídas que "engolem" a mensagem sem turno de IA e merecem registro em
 * `ai_inbound_skips`. Ficam de fora os desvios esperados de conversa com
 * pessoa (human_replied, human_assigned_here, handed_off, pending_human,
 * keep_human_after_automation_close): ruído sem ação possível.
 */
const RECORDABLE_SKIPS = new Set([
  "first_attendance_skip_idle_inbound",
  "first_attendance_skip_allowlist",
  "first_attendance_skip_retired_channel",
  "first_attendance_skip_channel_off",
]);

// `first_attendance_skip_automation_waiting` é provisório: roda ANTES do
// salesbot e, se a espera for consumida, o handler grava `automation_replied`
// (ou `automation_consumed_silent`); se for solta e a IA fizer o turno, não há
// skip nenhum. Por isso só vai para o log (logAi), nunca para `ai_inbound_skips`.

/**
 * Grava o motivo só quando a chamada vem do caminho de mensagem recebida
 * (`messageId` presente) e a conversa ainda não é da IA. Fire-and-forget.
 */
async function recordFirstAttendanceSkip(
  event: string,
  args: { conversationId: string; contactId: string; messageId: string },
  detail?: Record<string, number | undefined>,
): Promise<void> {
  try {
    const conv = await prismaBase.conversation.findUnique({
      where: { id: args.conversationId },
      select: { organizationId: true, assignedTo: { select: { type: true } } },
    });
    if (!conv || conv.assignedTo?.type === "AI" || conv.assignedTo?.type === "HUMAN") return;
    recordAiInboundSkip({
      organizationId: conv.organizationId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      messageId: args.messageId,
      reason: event,
      detail,
    });
  } catch {
    /* best-effort */
  }
}

/** Chave genérica `ai.firstAttendanceEnabled` (padrão ligado). */
async function isFirstAttendanceEnabled(): Promise<boolean> {
  try {
    const raw = await getOrgSetting("ai.firstAttendanceEnabled");
    if (raw == null || raw === "") return true;
    return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
  } catch {
    return true;
  }
}

/** Origem gravada nos eventos de troca de dono feitos aqui. */
const VIA = "first_attendance";

type OwnerRef = { id: string; name: string | null; type: string } | null;

/** Sem dono ou com dono IA: o 1º atendimento pode passar ao agente. */
const ownerReplaceable = (owner: OwnerRef) => owner == null || owner.type === "AI";

const ownerJson = (o: { id: string; name: string | null } | null) => (o ? { id: o.id, name: o.name ?? o.id } : null);

/**
 * Negócio em escopo: o mesmo critério de `loadV2Context` — negócios do
 * contato fora de perdido, mais recente por `updatedAt`; com
 * `dealSelection: "ask"` e mais de um, o motor pergunta ao cliente, então
 * não há negócio em escopo. Só negócio aberto troca de dono.
 */
async function scopeDealForOwnership(tx: ScopedTx, contactId: string, dealSelection: unknown) {
  const rows = await tx.deal.findMany({
    where: { contactId, status: { not: "LOST" } },
    orderBy: { updatedAt: "desc" },
    take: 5,
    select: { id: true, status: true, ownerId: true, owner: { select: { id: true, name: true, type: true } } },
  });
  if (rows.length === 0) return { deal: null, reason: "no_deal" as const };
  if (dealSelection === "ask" && rows.length > 1) return { deal: null, reason: "ask_mode" as const };
  const deal = rows[0];
  if (deal.status !== "OPEN") return { deal: null, reason: "scope_deal_not_open" as const };
  return { deal, reason: null };
}

/**
 * Lê `entry.firstAttendanceOwnership` do JSON salvo do agente. Só
 * "conversation_only" muda o comportamento; ausente ou qualquer outro valor
 * é `take_unowned` (o de sempre).
 */
function firstAttendanceConversationOnly(simpleConfig: unknown): boolean {
  const entry = (simpleConfig as { entry?: { firstAttendanceOwnership?: unknown } } | null | undefined)?.entry;
  return entry?.firstAttendanceOwnership === "conversation_only";
}

/**
 * Atribui a conversa ao agente v2 quando ela não é de pessoa.
 * @returns id do usuário IA que ficou com a conversa; null quando não se aplica.
 */
export async function tryAssignFirstAttendanceAi(args: {
  conversationId: string;
  contactId: string;
  assignedToId?: string | null;
  userMessage?: string | null;
  /**
   * Origem: só `ensureInboundAiAttendance` (mensagem recebida) informa. Sem
   * ele nenhum motivo é gravado (distribuição/engine chamam sem isto).
   */
  inboundMessageId?: string | null;
}): Promise<string | null> {
  const skip = (event: string, payload: Record<string, unknown>, detail?: Record<string, number | undefined>) => {
    logAi(event, payload);
    if (args.inboundMessageId && RECORDABLE_SKIPS.has(event)) {
      void recordFirstAttendanceSkip(
        event,
        { conversationId: args.conversationId, contactId: args.contactId, messageId: args.inboundMessageId },
        detail,
      );
    }
  };
  if (!(await isAiAttendanceEnabled())) {
    const released = await releaseAiAssigneeIfDisabled({ conversationId: args.conversationId, contactId: args.contactId });
    logAi("first_attendance_kill_switch", { conversationId: args.conversationId, released });
    return null;
  }
  if (!(await isFirstAttendanceEnabled())) {
    logAi("first_attendance_disabled", { conversationId: args.conversationId });
    return null;
  }

  // Ticket que voltou de atendimento de pessoa fica com a equipe: a atribuição
  // automática do 1º atendimento não conta como "agente de IA assumiu". Cobre a
  // 2ª mensagem em diante, a fila compartilhada e o motor, seja quem for o chamador.
  try {
    const { isReturnToHumanTicket } = await import("@/services/post-close-return");
    if (await isReturnToHumanTicket(args.conversationId)) {
      logAi("first_attendance_skip_return_to_human", { conversationId: args.conversationId });
      return null;
    }
  } catch (e) {
    log.error({ err: e }, "[ai-v2] return-to-human check failed");
  }

  // "Ok", "obrigado" soltos não abrem atendimento de IA.
  if (args.userMessage != null && args.userMessage.trim() !== "") {
    try {
      const { shouldSkipIdleInboundAutomation } = await import("@/services/ai/idle-inbound");
      if (await shouldSkipIdleInboundAutomation({ content: args.userMessage })) {
        skip("first_attendance_skip_idle_inbound", { conversationId: args.conversationId, contactId: args.contactId });
        return null;
      }
    } catch (e) {
      log.error({ err: e }, "[ai-v2] idle inbound check failed");
    }
  }

  try {
    if (!(await isContactAllowedForAi(args.contactId))) {
      skip("first_attendance_skip_allowlist", { conversationId: args.conversationId, contactId: args.contactId });
      return null;
    }
  } catch (e) {
    log.error({ err: e }, "[ai-v2] first_attendance allowlist failed — skipping");
    return null;
  }

  try {
    const keptHumanId = await keepHumanAfterAutomationClose({ conversationId: args.conversationId, contactId: args.contactId });
    if (keptHumanId) {
      logAi("first_attendance_keep_human_after_automation_close", { conversationId: args.conversationId, contactId: args.contactId, humanUserId: keptHumanId });
      return null;
    }
  } catch (e) {
    log.error({ err: e }, "[ai-v2] keepHumanAfterAutomationClose failed");
  }

  const conv = await prisma.conversation.findUnique({
    where: { id: args.conversationId },
    select: {
      id: true,
      organizationId: true,
      assignedToId: true,
      contactId: true,
      hasHumanReply: true,
      closedAt: true,
      channelId: true,
      contact: { select: { phone: true } },
      channelRef: { select: { status: true, name: true, phoneNumber: true, config: true } },
      assignedTo: { select: { type: true } },
    },
  });
  if (!conv) return null;
  const contactId = conv.contactId ?? args.contactId;
  if (!contactId) return null;

  if (isRetiredWhatsAppChannel(conv.channelRef)) {
    skip("first_attendance_skip_retired_channel", { conversationId: conv.id, channel: conv.channelRef?.name });
    return null;
  }
  if (conv.channelRef && conv.channelRef.status !== "CONNECTED") {
    skip("first_attendance_skip_channel_off", { conversationId: conv.id, channel: conv.channelRef.name, status: conv.channelRef.status });
    return null;
  }

  // Já está na IA: não mexe.
  if (conv.assignedToId && conv.assignedTo?.type === "AI") return conv.assignedToId;

  // Fluxo de automação pausado aguardando resposta do contato: a IA não
  // assume por cima.
  try {
    const { getContactActiveContexts } = await import("@/services/automation-context");
    const activeCtxs = await getContactActiveContexts(contactId);
    if (activeCtxs.length > 0) {
      skip("first_attendance_skip_automation_waiting", { conversationId: conv.id, contactId, contexts: activeCtxs.length }, { contexts: activeCtxs.length });
      return null;
    }
  } catch (e) {
    log.error({ err: e }, "[ai-v2] first_attendance automation-context check failed — skipping");
    return null;
  }

  // Transferida por um agente para pessoa e ainda aberta: fica de pessoa,
  // dentro ou fora do horário.
  if (await conversationHandedOffToHuman({ id: conv.id, closedAt: conv.closedAt })) {
    logAi("first_attendance_skip_handed_off", { conversationId: conv.id, contactId });
    return null;
  }

  // Pendente na fila de pessoas: sem exceções.
  const waitingHuman = await prisma.distributionPending.findFirst({
    where: { status: "PENDING", OR: [{ conversationId: conv.id }, { contactId }] },
    select: { id: true, triggerSource: true },
  });
  if (waitingHuman) {
    logAi("first_attendance_skip_pending_human", { conversationId: conv.id, contactId, pendingId: waitingHuman.id, triggerSource: waitingHuman.triggerSource });
    return null;
  }

  if (conv.assignedToId && conv.assignedTo?.type === "HUMAN") {
    if (conv.hasHumanReply) {
      logAi("first_attendance_skip_human_replied", { conversationId: conv.id, humanUserId: conv.assignedToId });
      return null;
    }
    if (await humanWasAssignedInThisConversation(conv.id, conv.assignedToId)) {
      logAi("first_attendance_skip_human_assigned_here", { conversationId: conv.id, humanUserId: conv.assignedToId });
      return null;
    }
    // Herança de responsável antigo que nunca falou aqui: a IA assume.
  }

  const agents = await prisma.user.findMany({
    where: { organizationId: conv.organizationId, type: "AI", aiAgentConfig: { is: { active: true, engine: "simple" } } },
    select: { id: true, name: true, aiAgentConfig: { select: { id: true, simpleConfig: true } } },
    orderBy: { createdAt: "asc" },
  });
  const agent = pickAgentForConversation(agents, conv.channelId ?? null, conv.contact?.phone ?? null);
  if (!agent) {
    logAi("first_attendance_no_agent", { conversationId: conv.id });
    return null;
  }

  const orgId = conv.organizationId;
  const agentRef = { id: agent.id, name: agent.name ?? null };
  const actor = { type: "AI", label: agent.name ?? "Agente de IA", ref: agent.id } as const;
  const dealSelection = (agent.aiAgentConfig?.simpleConfig as { dealSelection?: unknown } | null | undefined)?.dealSelection;
  const conversationOnly = firstAttendanceConversationOnly(agent.aiAgentConfig?.simpleConfig);

  const outcome = await prisma.$transaction(async (tx) => {
    // A conversa sempre vai para o agente.
    await tx.conversation.update({ where: { id: conv.id }, data: { assignedToId: agent.id }, select: { id: true } });
    // Escolha do agente: só a conversa. Contato e negócio ficam como estão.
    if (conversationOnly) return { contactChanged: false, dealChanged: null as string | null, dealSkip: "conversation_only" as string | null, dealId: null as string | null };

    // Contato: só sem dono ou com dono IA. Dono humano fica.
    const contact = await tx.contact.findUnique({
      where: { id: contactId },
      select: { name: true, assignedToId: true, assignedTo: { select: { id: true, name: true, type: true } } },
    });
    let contactChanged = false;
    if (contact && contact.assignedToId !== agent.id && ownerReplaceable(contact.assignedTo ?? null)) {
      await tx.contact.update({ where: { id: contactId }, data: { assignedToId: agent.id }, select: { id: true } });
      await runLogEvent(tx, {
        type: "CONTACT_OWNER_CHANGED",
        entityType: "CONTACT",
        entityId: contactId,
        entityLabel: contact.name ?? null,
        contactId,
        field: "assignedToId",
        oldValue: contact.assignedTo?.name ?? contact.assignedToId ?? null,
        newValue: agentRef.name ?? agent.id,
        meta: { from: ownerJson(contact.assignedTo ?? null), to: ownerJson(agentRef), via: VIA, conversationId: conv.id },
        actor,
        organizationId: orgId,
      });
      contactChanged = true;
    }

    // Negócio: só o em escopo, sem dono ou com dono IA, e sem outro aberto
    // do contato também sem dono ou com dono IA (ambíguo: nenhum muda).
    const scope = await scopeDealForOwnership(tx, contactId, dealSelection);
    let dealChanged: string | null = null;
    let dealSkip: string | null = scope.reason;
    const deal = scope.deal;
    if (deal) {
      const owner = deal.owner ?? null;
      if (deal.ownerId === agent.id) {
        dealSkip = "already_agent";
      } else if (!ownerReplaceable(owner)) {
        dealSkip = "human_owner";
      } else {
        const rival = await tx.deal.findFirst({
          where: { contactId, status: "OPEN", id: { not: deal.id }, OR: [{ ownerId: null }, { owner: { type: "AI" } }] },
          select: { id: true },
        });
        if (rival) {
          dealSkip = "ambiguous";
        } else {
          await tx.deal.update({ where: { id: deal.id }, data: { ownerId: agent.id }, select: { id: true } });
          const meta = { from: ownerJson(owner), to: ownerJson(agentRef), via: VIA, conversationId: conv.id };
          await tx.dealEvent.create({ data: withOrg({ dealId: deal.id, userId: null, type: "OWNER_CHANGED", meta }, orgId) });
          await runLogEvent(tx, {
            type: "OWNER_CHANGED",
            entityType: "DEAL",
            entityId: deal.id,
            dealId: deal.id,
            contactId,
            field: "ownerId",
            oldValue: owner?.name ?? owner?.id ?? null,
            newValue: agentRef.name ?? agent.id,
            meta,
            actor,
            organizationId: orgId,
          });
          dealChanged = deal.id;
          dealSkip = null;
        }
      }
    }
    return { contactChanged, dealChanged, dealSkip, dealId: deal?.id ?? null };
  });

  if (outcome.dealSkip === "ambiguous") {
    logAi("first_attendance_deal_owner_skip_ambiguous", { conversationId: conv.id, contactId, dealId: outcome.dealId, aiUserId: agent.id });
  }
  logAi("first_attendance_assigned", {
    conversationId: conv.id,
    contactId,
    aiUserId: agent.id,
    contactOwnerChanged: outcome.contactChanged,
    dealOwnerChanged: outcome.dealChanged,
    dealOwnerSkip: outcome.dealSkip,
  });
  return agent.id;
}

/**
 * Garante o 1º atendimento em toda mensagem recebida (não só na criação
 * do ticket). Com o atendimento por IA desligado na org, solta o
 * responsável IA e manda o ticket para a distribuição de pessoas.
 */
export async function ensureInboundAiAttendance(args: {
  conversationId: string;
  contactId: string;
  userMessage?: string | null;
  /** Mensagem recebida que originou a chamada (motivo de skip gravado com ela). */
  messageId?: string | null;
  /** Chamado quando este caminho já rodou a distribuição (IA desligada). */
  onDistributed?: () => void;
}): Promise<string | null> {
  try {
    if (!(await isAiAttendanceEnabled())) {
      await releaseAiAssigneeIfDisabled({ conversationId: args.conversationId, contactId: args.contactId });
      const { maybeDistributeNewInboundTicket } = await import("@/services/distribution");
      await maybeDistributeNewInboundTicket({ conversationId: args.conversationId, contactId: args.contactId, assignedToId: null });
      args.onDistributed?.();
      return null;
    }
    return await tryAssignFirstAttendanceAi({
      conversationId: args.conversationId,
      contactId: args.contactId,
      assignedToId: null,
      userMessage: args.userMessage,
      inboundMessageId: args.messageId ?? null,
    });
  } catch (e) {
    log.error({ err: e }, "[ai-v2] ensureInboundAiAttendance failed");
    return null;
  }
}
