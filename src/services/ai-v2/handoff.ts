/**
 * Handoff único da v2.
 * Nenhum domínio de cliente.
 */

import { prisma } from "@/lib/prisma";
import { distributionSkipNote } from "@/lib/automation-workflow";
import { getOrgIdOrThrow } from "@/lib/request-context";
import { executeDistribution } from "@/services/distribution";
import { assignWithOwnership } from "@/services/distribution/ownership-apply";
import { resolveOwnershipPlan } from "@/services/distribution/ownership-mode";
import { isAgentAvailable } from "@/services/lead-distribution";
import type { V2AgentConfig, V2Destination, V2DepartmentDistribution } from "@/lib/ai-v2/types";
import type { OwnershipMode } from "@/lib/ownership-modes";
import { traceStep, noteV2Fact } from "./trace";
import { noteTurnError } from "./turn-error";
import { HANDOFF_FAILED, type HandoffOutcome } from "./handoff-outcome";
import { getLogger } from "@/lib/logger";

const log = getLogger("ai-v2.handoff");

/** Mesma checagem de presença e expediente que a regra de distribuição usa ao escolher o membro. */
export const isRuleMemberAvailable = isAgentAvailable;

/** Origem gravada nos eventos de troca de dono feitos pelo repasse da IA com modo explícito. */
const HANDOFF_ORIGIN = "ai_handoff";

export type HandoffArgs = {
  conversationId: string;
  contactId?: string | null;
  dealId?: string | null;
  destination: V2Destination;
  /** Turno em andamento: com destino agente de IA, ele responde as mesmas mensagens. */
  turnId?: string;
  /**
   * Só deste agente, quando a config pede modo por leads. Ausente = distribuição
   * inteligente, como os outros agentes.
   */
  leads?: { enabled: true; roleIds: string[]; userIds: string[] };
  /** Etapa escolhida em Chamar a equipe. Vazio = não move o negócio. */
  moveToStageId?: string;
  /** Destino departamento: como distribuir. Ausente = "org" (a distribuição da organização, como sempre). */
  departmentDistribution?: V2DepartmentDistribution;
  /**
   * "O que transferir". true = troca só o responsável da conversa (negócio e
   * contato ficam com o dono humano). Ausente/null = segue o departamento.
   */
  keepDealOwner?: boolean | null;
  /**
   * Modo de propriedade do destino efetivo (só da configuração). Ausente =
   * caminho de sempre, byte a byte. Presente, vale mais que `keepDealOwner`.
   */
  ownership?: OwnershipMode;
};

export { HANDOFF_FAILED, handoffTurnRecord, handoffSlaMinutes, type HandoffOutcome } from "./handoff-outcome";

/** Opção da config. Desligada ou ausente = este agente não muda o repasse. */
export function leadsHandoffOption(
  config: Pick<V2AgentConfig, "handoff">,
): HandoffArgs["leads"] {
  const leads = config.handoff?.leads;
  if (!leads?.enabled) return undefined;
  const ids = (list: string[] | undefined) => (list ?? []).map((id) => id.trim()).filter(Boolean);
  return { enabled: true, roleIds: ids(leads.roleIds), userIds: ids(leads.userIds) };
}

/** Move o negócio antes de distribuir. Falha aqui não cancela a transferência. */
async function moveDealOnTeamHandoff(dealId: string, stageId: string, contactId?: string | null): Promise<void> {
  const before = await prisma.deal.findUnique({
    where: { id: dealId },
    select: { stageId: true, contactId: true },
  });
  if (!before || before.stageId === stageId) return;
  const { updateDeal } = await import("@/services/deals");
  await updateDeal(dealId, { stageId });
  const { notifyDealStageChanged } = await import("@/services/automation-triggers");
  void notifyDealStageChanged(dealId, before.stageId, stageId, {
    contactId: contactId ?? before.contactId,
    depth: 0,
  });
  traceStep("transferência", `Negócio movido para a etapa ${stageId} antes de chamar a equipe`);
}

/**
 * Rota padrão quando a transferência falha: fila de espera humana, sem responsável.
 * Só solta a conversa da IA se entrou na fila. Sem contato ou sem a fila (erro),
 * não há rota humana: a conversa fica com a IA (soltar deixaria órfã).
 */
async function fallbackToHumanQueue(args: HandoffArgs): Promise<boolean> {
  if (!args.contactId) return false;
  try {
    const { ensureConversationInWaitingQueue } = await import("@/services/distribution/pending-shared");
    await ensureConversationInWaitingQueue({
      conversationId: args.conversationId,
      contactId: args.contactId,
      triggerSource: "AI_AGENT",
    });
    await releaseFromAi(args.conversationId);
    return true;
  } catch (err) {
    log.error({ err: err instanceof Error ? err.message : String(err) }, "[ai-v2] sem rota humana: conversa segue com a IA");
    return false;
  }
}

async function recordHandoffFailed(args: HandoffArgs, msg: string, queued: boolean): Promise<void> {
  try {
    noteTurnError(HANDOFF_FAILED);
    noteV2Fact("handoffFailed", { destination: args.destination.type, queued }, { keepFirst: true });
  } catch {
    /* anotação do turno é best-effort */
  }
  try {
    const { logEvent } = await import("@/services/activity-log");
    await logEvent({
      type: "AI_AGENT_HANDOFF_FAILED",
      entityType: "CONVERSATION",
      entityId: args.conversationId,
      conversationId: args.conversationId,
      contactId: args.contactId ?? null,
      dealId: args.dealId ?? null,
      field: "handoff",
      newValue: HANDOFF_FAILED,
      meta: {
        code: HANDOFF_FAILED,
        destinationType: args.destination.type,
        destinationId: args.destination.id ?? null,
        queued,
        keptWithAi: !queued,
        error: msg.slice(0, 200),
      },
    });
  } catch {
    /* best-effort: o evento nunca derruba a transferência */
  }
}

export async function simpleHandoff(args: HandoffArgs): Promise<HandoffOutcome> {
  const stageId = args.moveToStageId?.trim();
  if (stageId && args.dealId && args.destination.type !== "ai_agent") {
    try {
      await moveDealOnTeamHandoff(args.dealId, stageId, args.contactId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn({ err: msg, dealId: args.dealId }, "[ai-v2] não moveu o negócio ao chamar a equipe");
      traceStep("transferência", `Não moveu o negócio para ${stageId} (${msg}) → segue a transferência`);
    }
  }
  try {
    await routeHandoff(args);
  } catch (err) {
    // Destino inválido (id ausente, agente apagado) ou distribuição fora do
    // ar: o aviso ao cliente já saiu. A conversa vai para a fila humana pela
    // rota padrão; sem rota humana, a IA segue com ela. Em ambos os casos o
    // registro mostra a falha (nunca "ok").
    const msg = err instanceof Error ? err.message : String(err);
    log.error({ err: msg }, "[ai-v2] transferência falhou");
    const queued = await fallbackToHumanQueue(args);
    traceStep(
      "transferência",
      `Transferência para ${args.destination.type}${args.destination.id ? ` (${args.destination.id})` : ""} falhou (${msg}) → ${queued ? "conversa devolvida à fila da equipe" : "sem rota humana: a conversa segue com a IA"}`,
    );
    await recordHandoffFailed(args, msg, queued);
    return { ok: false, error: HANDOFF_FAILED, queued, keptWithAi: !queued };
  }
  if (args.destination.type !== "ai_agent") {
    await releaseFromAi(args.conversationId);
    return { ok: true };
  }
  // Outro agente de IA assumiu: antes ele só respondia quando o cliente
  // escrevia de novo ("???"), sem ter respondido a pergunta que motivou a
  // transferência.
  if (args.turnId) {
    try {
      const { requeueTurnForAssignee } = await import("@/services/ai/turn-manager");
      await requeueTurnForAssignee(args.turnId);
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : err },
        "[ai-v2] turno para o agente de destino não foi criado",
      );
    }
  }
  return { ok: true };
}

/**
 * Handoff para humano/fila nunca pode deixar a conversa com um usuário IA.
 * A distribuição não mexe no responsável quando está desligada
 * (SMART_DISTRIBUTION_NOT_ENABLED / DISTRIBUTION_DISABLED): o agente dizia
 * "vou transferir", continuava dono e voltava a responder no turno seguinte.
 * Sem responsável, a conversa aparece na Entrada para a equipe.
 */
async function releaseFromAi(conversationId: string): Promise<void> {
  await (prisma as any).conversation.updateMany({
    where: { id: conversationId, assignedTo: { type: "AI" } },
    data: { assignedToId: null },
  });
}

/**
 * Com modo explícito, o destino tem de existir na organização e estar ativo.
 * Falha cai no caminho de falha (fila humana ou IA segue): ninguém muda de dono.
 */
async function assertExplicitDestinationUsable(destination: V2Destination): Promise<void> {
  const organizationId = getOrgIdOrThrow();
  const p = prisma as any;
  const activeUser = async (userId: string) =>
    Boolean(await p.user.findFirst({ where: { id: userId, organizationId, isErased: false }, select: { id: true } }));
  if (destination.type === "department") {
    // Sem id é "departamento da conversa", como sempre; com id, só o da própria organização.
    if (destination.id && !(await p.department.findFirst({ where: { id: destination.id, organizationId }, select: { id: true } }))) {
      throw new Error("Departamento de destino não existe nesta organização");
    }
    return;
  }
  if (destination.type === "user") {
    if (!destination.id || !(await activeUser(destination.id))) throw new Error("Usuário de destino não existe, é de outra organização ou foi removido");
    return;
  }
  if (destination.type === "ai_agent") {
    const agent = destination.id
      ? await p.aIAgentConfig.findFirst({ where: { id: destination.id, organizationId }, select: { userId: true, active: true } })
      : null;
    if (!agent?.userId || agent.active === false || !(await activeUser(agent.userId))) {
      throw new Error("Agente de IA de destino não existe, é de outra organização ou está desligado");
    }
    return;
  }
  if (destination.type === "distribution_rule") {
    const rule = destination.id
      ? await p.distributionRule.findFirst({ where: { id: destination.id, organizationId, isActive: true }, select: { id: true } })
      : null;
    if (!rule) throw new Error("Regra de distribuição de destino não existe, é de outra organização ou está desligada");
  }
}

/** Entrega a conversa a alguém pelo modo explícito do destino (conversa, contato e negócio conforme o modo). */
async function assignWithMode(args: HandoffArgs, userId: string): Promise<void> {
  const mode = args.ownership!;
  const plan = await resolveOwnershipPlan({
    mode,
    conversationId: args.conversationId,
    contactId: args.contactId ?? null,
    dealId: args.dealId ?? null,
    departmentId: undefined,
  });
  const res = await assignWithOwnership({
    plan,
    mode,
    conversationId: args.conversationId,
    userId,
    contactId: args.contactId ?? null,
    dealId: args.dealId ?? null,
    origin: HANDOFF_ORIGIN,
    ownershipOrigin: "ai_agent",
  });
  if (res.status === "kept_human") {
    traceStep("transferência", "Uma pessoa já assumiu a conversa → nada foi sobrescrito");
  }
}

async function routeHandoff(args: HandoffArgs): Promise<void> {
  const destination = args.destination;
  if (args.ownership) await assertExplicitDestinationUsable(destination);

  if (destination.type === "department") {
    if (args.leads?.enabled) {
      await routeLeadsDepartment(args, destination.id ?? null);
      return;
    }
    const mode = args.departmentDistribution ?? "org";
    // O departamento fica gravado em qualquer caso. Com a distribuição
    // desligada o motor devolve antes de marcar a conversa, e ela sumia da
    // fila do time: sem responsável e sem departamento, na Entrada geral.
    const stamped = await stampConversationDepartment(args, destination.id ?? null);
    if (mode === "tag_only") {
      traceStep("transferência", stamped
        ? "Só marcou o departamento (sem distribuição): a conversa espera a equipe dele, sem responsável"
        : "Só marcar o departamento, mas o destino não tem departamento válido → conversa fica sem responsável");
      return;
    }
    const result = await executeDistribution({
      conversationId: args.conversationId,
      contactId: args.contactId ?? null,
      dealId: args.dealId ?? null,
      triggerSource: "AI_AGENT",
      // Origem declarada (não inferida): a transferência pedida pelo próprio agente é autorizada.
      ownershipOrigin: "ai_agent",
      departmentId: destination.id ?? null,
      reassign: true,
      allowOrgWideFallback: false,
      // Mesma escolha do passo "Executar distribuição" da automação: o modo
      // vale por si, sem depender do interruptor de outro modo da org.
      ...(mode === "department" ? { explicitStepMode: true } : {}),
      ...(args.ownership
        ? { ownershipMode: args.ownership }
        : args.keepDealOwner != null ? { keepDealOwner: args.keepDealOwner } : {}),
    });
    if (mode === "department") {
      traceStep("transferência", result.success
        ? `Distribuição do departamento: ${result.selectedUserName ?? result.selectedUserId} assumiu`
        : `Distribuição do departamento sem responsável: ${distributionSkipNote("smart", result.reason) ?? result.reason ?? "motivo não informado"}${result.reason === "NO_ELIGIBLE_RESPONSIBLE" ? " → entra na fila do departamento" : ""}`);
    }
    return;
  }

  if (destination.type === "user") {
    if (!destination.id) throw new Error("Handoff para usuário sem id");
    if (args.ownership) await assignWithMode(args, destination.id);
    else await assignConversation(args.conversationId, destination.id);
    return;
  }

  if (destination.type === "ai_agent") {
    if (!destination.id) throw new Error("Handoff para agente de IA sem id");
    const agent = await (prisma as any).aIAgentConfig.findUnique({
      where: { id: destination.id },
      select: { userId: true, engine: true, active: true },
    });
    if (!agent?.userId) throw new Error("Agente de IA destino não encontrado");
    // Destino salvo antes pode apontar para um agente do motor antigo ou
    // desligado: quem responde depois não é o agente que se esperava.
    if (agent.engine !== "simple") traceStep("transferência", `Atenção: o agente de destino (${destination.id}) usa o motor antigo — é ele que vai responder`);
    if (agent.active === false) traceStep("transferência", `Atenção: o agente de destino (${destination.id}) está desligado — ninguém vai responder`);
    if (args.ownership) await assignWithMode(args, agent.userId);
    else await assignConversation(args.conversationId, agent.userId);
    return;
  }

  if (destination.type === "distribution_rule") {
    if (!destination.id) throw new Error("Handoff para regra de distribuição sem id");
    const userId = await assignByDistributionRule(destination.id);
    if (!userId) {
      // Sem membro disponível: cai na fila via distribuição sem departamento.
      await executeDistribution({
        conversationId: args.conversationId,
        contactId: args.contactId ?? null,
        dealId: args.dealId ?? null,
        triggerSource: "AI_AGENT",
        ownershipOrigin: "ai_agent",
        reassign: true,
        allowOrgWideFallback: false,
        ...(args.ownership ? { ownershipMode: args.ownership } : {}),
      });
      return;
    }
    if (args.ownership) await assignWithMode(args, userId);
    else await assignConversation(args.conversationId, userId);
    return;
  }

  // automation / fallback desconhecido: por segurança, fila humana.
  await executeDistribution({
    conversationId: args.conversationId,
    contactId: args.contactId ?? null,
    dealId: args.dealId ?? null,
    triggerSource: "AI_AGENT",
    ownershipOrigin: "ai_agent",
    reassign: true,
    allowOrgWideFallback: false,
    ...(args.ownership ? { ownershipMode: args.ownership } : {}),
  });
}

/**
 * Grava o departamento do destino na conversa e registra a troca. Idempotente:
 * departamento igual não mexe em nada (todo update renova `updatedAt`, que
 * define a ordem do Inbox). Devolve false quando não há departamento válido
 * da organização para gravar.
 */
async function stampConversationDepartment(args: HandoffArgs, departmentId: string | null): Promise<boolean> {
  try {
    return await stampConversationDepartmentOrThrow(args, departmentId);
  } catch (err) {
    // Marcar o departamento nunca derruba a transferência (nem muda o que o
    // modo da org faria sem esta marcação).
    const msg = err instanceof Error ? err.message : String(err);
    log.warn({ err: msg, conversationId: args.conversationId }, "[ai-v2] não gravou o departamento na transferência");
    traceStep("transferência", `Não gravou o departamento na conversa (${msg}) → segue a transferência`);
    return false;
  }
}

async function stampConversationDepartmentOrThrow(args: HandoffArgs, departmentId: string | null): Promise<boolean> {
  if (!departmentId) return false;
  const dept = await prisma.department.findFirst({
    where: { id: departmentId, organizationId: getOrgIdOrThrow() },
    select: { id: true },
  });
  if (!dept) return false;
  const before = await prisma.conversation.findUnique({
    where: { id: args.conversationId },
    select: { departmentId: true, assignedToId: true, contactId: true, externalId: true },
  });
  if (!before || before.departmentId === departmentId) return true;
  await prisma.conversation.update({
    where: { id: args.conversationId },
    data: { departmentId },
    select: { id: true },
  });
  const { logConversationDepartmentChange } = await import("@/services/conversation-department-event");
  await logConversationDepartmentChange({
    conversationId: args.conversationId,
    contactId: before.contactId,
    externalId: before.externalId,
    fromDepartmentId: before.departmentId,
    toDepartmentId: departmentId,
    fromAssigneeId: before.assignedToId,
  });
  return true;
}

/**
 * Destino departamento com a opção deste agente: modo por leads, só pessoas
 * daquele departamento (papel e lista da config), pelo peso. Sem ninguém com
 * peso, o card fica sem responsável. Não entra em fila e não chama a
 * distribuição inteligente.
 */
async function routeLeadsDepartment(args: HandoffArgs, departmentId: string | null): Promise<void> {
  if (!departmentId) {
    traceStep("transferência", "Por leads ligado, mas o destino não tem departamento → conversa fica sem responsável, fora da fila inteligente");
    return;
  }
  const scope = {
    departmentId,
    roleIds: args.leads?.roleIds ?? [],
    userIds: args.leads?.userIds ?? [],
  };
  const before = await prisma.conversation.findUnique({
    where: { id: args.conversationId },
    select: { departmentId: true, assignedToId: true, contactId: true, externalId: true },
  });
  await prisma.conversation.update({
    where: { id: args.conversationId },
    data: { departmentId },
  });
  if (before) {
    const { logConversationDepartmentChange } = await import("@/services/conversation-department-event");
    await logConversationDepartmentChange({
      conversationId: args.conversationId,
      contactId: before.contactId,
      externalId: before.externalId,
      fromDepartmentId: before.departmentId,
      toDepartmentId: departmentId,
      fromAssigneeId: before.assignedToId,
    });
  }
  const { eligibleUserIdsForScope } = await import("./leads-handoff");
  const { executeLeadsDistribution } = await import("@/services/distribution/leads/engine");
  const onlyUserIds = await eligibleUserIdsForScope(scope);
  const result = await executeLeadsDistribution({
    conversationId: args.conversationId,
    contactId: args.contactId ?? null,
    dealId: args.dealId ?? null,
    triggerSource: "SYSTEM",
    ownershipOrigin: "ai_agent",
    reassign: true,
    onlyUserIds,
    pendingScope: scope,
    ...(args.ownership ? { ownershipMode: args.ownership } : {}),
  });
  if (result.success) {
    traceStep("transferência", `Por leads: ${result.selectedUserName ?? result.selectedUserId} no departamento ${departmentId}`);
    return;
  }
  traceStep(
    "transferência",
    `Por leads: ninguém com peso no recorte (${result.reason}). O card fica sem responsável. Não entra em fila.`,
  );
}

async function assignConversation(conversationId: string, userId: string): Promise<void> {
  await (prisma as any).conversation.update({
    where: { id: conversationId },
    data: { assignedToId: userId },
  });
}

async function assignByDistributionRule(ruleId: string): Promise<string | null> {
  const rule = await (prisma as any).distributionRule.findUnique({
    where: { id: ruleId },
    include: { members: { include: { user: { select: { id: true } } } } },
  });
  if (!rule || rule.members.length === 0) return null;

  if (rule.mode === "ROUND_ROBIN") {
    const total = rule.members.length;
    for (let attempt = 0; attempt < total; attempt++) {
      const nextIndex = (rule.lastIndex + 1 + attempt) % total;
      const member = rule.members[nextIndex];
      if (await isAgentAvailable(member.userId)) {
        await (prisma as any).distributionRule.update({
          where: { id: rule.id },
          data: { lastIndex: nextIndex },
        });
        return member.userId;
      }
    }
    return null;
  }

  for (const member of rule.members) {
    if (await isAgentAvailable(member.userId)) return member.userId;
  }
  return null;
}
