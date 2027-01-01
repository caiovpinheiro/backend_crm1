/**
 * Motor da Distribuição por Leads (modo "leads").
 *
 * Síncrono, SEM fila de espera: acionado pelo bloco `execute_distribution`
 * com mode="leads" (worker-automation). Considera SOMENTE a configuração
 * própria (DistributionLeadsParticipant: status administrativo + peso 0..5) —
 * nunca presença, pausa, expediente, queueLimit, departamento ou tipo do
 * smart. A seleção é sorteio: cada slot ativo (`slotIndex < weight`) é um
 * bilhete. Peso 5 vs 1 = 5 nomes na urna vs 1; a fila e o `lastAssignedAt`
 * não escolhem o ganhador. Transaction por org (advisory lock) só serializa
 * o claim — o CAS do alvo protege a corrida no item.
 *
 * Idempotência: `DistributionLeadsExecution` registra TODO outcome por
 * (automationContextId, stepId, occurrence); a occurrence só avança junto ao
 * avanço do fluxo (variables do AutomationContext). Retry antes do avanço
 * durável reencontra o resultado gravado — sem consumir slot nem duplicar
 * histórico.
 *
 * Regras de horário por departamento (`department-rules.ts`): com a setting
 * `distribution.leads.departmentRules.enabled` ligada, o sorteio fica restrito
 * aos membros de departamento com regra ativa no instante da seleção (dentro
 * da mesma transação). `onlyUserIds` continua valendo junto (interseção).
 * Desligada, nada muda. O smart não lê essas regras.
 *
 * Se o deal/conversa passa no bloco, redistribui — inclusive quando já tem
 * dono humano. `DONO_PRESERVADO` fica só para corrida (CAS perdeu). Sem
 * elegível: NO_ELIGIBLE_PARTICIPANT — o alvo fica marcado (routeMode="leads")
 * e sem responsável. Não entra em fila. A fila de espera é só da
 * distribuição inteligente.
 */

import { Prisma } from "@prisma/client";

import { withDistributionBoardWrites } from "@/lib/board-write-grouping";
import { getConversationSession } from "@/lib/channel-session";
import { prisma, type ScopedTx } from "@/lib/prisma";
import { getOrgIdOrThrow } from "@/lib/request-context";
import { logEvent } from "@/services/activity-log";
import {
  assignOwnerToContactClusterTx,
  invalidateBoardsForPipelines,
  logConversationAssigneeChanges,
} from "@/services/deals";
import { resolveKeepDealOwner } from "../deal-owner-scope";
import { assignScopedUnlessHumanTx } from "../ownership-apply";
import { resolveOwnershipPlan, type OwnershipMode, type OwnershipPlan } from "../ownership-mode";
import { hasOrganizationWidget } from "@/services/organization-widgets";

import {
  claimConversationAssignmentTx,
  claimDealAssignmentTx,
} from "../claim";
import {
  activeEligibilityOverridesTx,
  applyEligibilityOverrides,
} from "./eligibility-overrides";
import {
  eligibleUserIdsByDepartmentRulesTx,
  isLeadsDepartmentRulesEnabled,
} from "./department-rules";
import { isLeadsDistributionEnabled } from "./enabled";
import { orgSwitchAppliesTo } from "../mode";
import { getLogger } from "@/lib/logger";
import {
  AI_ATTENDING_PROTECTED,
  guardAutomaticOwnershipChange,
  originFromTriggerSource,
  type IfAiAttending,
  type OwnershipOrigin,
} from "@/services/ai/ownership-protection";

const log = getLogger("distribution.leads.engine");

export type LeadsDistributionReason =
  | "ASSIGNED"
  | "NO_ELIGIBLE_PARTICIPANT"
  | "DONO_PRESERVADO"
  | "NO_TARGET"
  | "SMART_DISTRIBUTION_NOT_ENABLED"
  | "DISTRIBUTION_DISABLED"
  /** Proteção `ai.ownershipProtection`: um agente de IA conduz a conversa e a origem é automática. */
  | typeof AI_ATTENDING_PROTECTED;

export interface LeadsDistributionResult {
  success: boolean;
  reason: LeadsDistributionReason;
  selectedUserId: string | null;
  selectedUserName: string | null;
}

export interface ExecuteLeadsDistributionInput {
  dealId?: string | null;
  contactId?: string | null;
  conversationId?: string | null;
  triggerSource: "AUTOMATION" | "MANUAL" | "SYSTEM";
  /** Aceito por compatibilidade; o modo leads sempre redistribui. */
  reassign?: boolean;
  /** Identidade da ocorrência do passo (idempotência). */
  automationContextId?: string | null;
  stepId?: string | null;
  occurrence?: number | null;
  /**
   * Recorte opcional (repasse da IA). Ausente = rodízio da org, com o
   * filtro de papel MEMBER de sempre. Lista (mesmo vazia) = só esses
   * usuários, sem o filtro MEMBER — o chamador já escolheu papel e
   * departamento. Vazia = ninguém neste momento.
   */
  onlyUserIds?: string[];
  /**
   * Aceito por compatibilidade com quem ainda manda o recorte. O modo por
   * leads não grava fila: sem peso, o card fica sem responsável.
   */
  pendingScope?: { departmentId: string; roleIds: string[]; userIds: string[] } | null;
  /**
   * "Manter dono do negócio" nesta execução (passo da automação).
   * true/false vence `Department.keepDealOwner`; ausente = vale o departamento.
   */
  keepDealOwner?: boolean | null;
  /**
   * Modo de propriedade explícito do destino (repasse da IA). Ausente = o
   * caminho de sempre. Presente, vale mais que `keepDealOwner` e a conversa
   * que uma pessoa já assumiu não é redistribuída (`DONO_PRESERVADO`).
   */
  ownershipMode?: OwnershipMode | null;
  /**
   * O passo da automação escolheu Por Leads explicitamente. Com a org usando
   * outro modo, ignora o interruptor do Por Leads da aba Distribuição.
   */
  explicitStepMode?: boolean;
  /**
   * Quem pediu a troca (ver `ownership-protection.ts`). Ausente = derivada:
   * `pendingScope` presente é o repasse do agente de IA (mesmo com origem SYSTEM);
   * o resto vem de `triggerSource`.
   */
  ownershipOrigin?: OwnershipOrigin;
  /** Passo da automação: `take` tira do agente de IA que conduz a conversa. */
  ifAiAttending?: IfAiAttending;
}

interface LeadsTarget {
  targetKey: string;
  contactId: string | null;
  dealId: string | null;
  conversationId: string | null;
  /** Dono humano vigente (conversa → deal → contato). */
  currentHumanOwnerId: string | null;
  currentHumanOwnerName: string | null;
  /** Há dono IA em alguma das projeções (CAS handoff IA→humano cobre). */
  currentOwnerIsAi: boolean;
}

async function hydrateLeadsTarget(
  input: ExecuteLeadsDistributionInput,
): Promise<LeadsTarget | null> {
  let conversationId = input.conversationId ?? null;
  let contactId = input.contactId ?? null;
  let dealId = input.dealId ?? null;

  let conv: {
    id: string;
    contactId: string;
    assignedToId: string | null;
    assignedTo: { type: string; name: string | null } | null;
  } | null = null;
  if (conversationId) {
    conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        id: true,
        contactId: true,
        assignedToId: true,
        assignedTo: { select: { type: true, name: true } },
      },
    });
    if (!conv) return null;
    contactId = contactId ?? conv.contactId ?? null;
  }

  let deal: {
    id: string;
    contactId: string | null;
    ownerId: string | null;
    owner: { type: string; name: string | null } | null;
  } | null = null;
  if (dealId) {
    deal = await prisma.deal.findUnique({
      where: { id: dealId },
      select: {
        id: true,
        contactId: true,
        ownerId: true,
        owner: { select: { type: true, name: true } },
      },
    });
    contactId = contactId ?? deal?.contactId ?? null;
  } else if (contactId) {
    deal = await prisma.deal.findFirst({
      where: { contactId, status: "OPEN" },
      orderBy: { updatedAt: "desc" },
      select: {
        id: true,
        contactId: true,
        ownerId: true,
        owner: { select: { type: true, name: true } },
      },
    });
    dealId = deal?.id ?? null;
  }

  let contact: {
    id: string;
    assignedToId: string | null;
    assignedTo: { type: string; name: string | null } | null;
  } | null = null;
  if (contactId) {
    contact = await prisma.contact.findUnique({
      where: { id: contactId },
      select: {
        id: true,
        assignedToId: true,
        assignedTo: { select: { type: true, name: true } },
      },
    });
  }

  if (!conversationId && !dealId && !contactId) return null;

  const humanFrom =
    conv?.assignedTo?.type === "HUMAN" && conv.assignedToId
      ? { id: conv.assignedToId, name: conv.assignedTo?.name ?? null }
      : deal?.owner?.type === "HUMAN" && deal.ownerId
        ? { id: deal.ownerId, name: deal.owner?.name ?? null }
        : contact?.assignedTo?.type === "HUMAN" && contact.assignedToId
          ? { id: contact.assignedToId, name: contact.assignedTo?.name ?? null }
          : null;

  const targetKey = contactId
    ? `contact:${contactId}`
    : dealId
      ? `deal:${dealId}`
      : `conversation:${conversationId}`;

  return {
    targetKey,
    contactId,
    dealId,
    conversationId,
    currentHumanOwnerId: humanFrom?.id ?? null,
    currentHumanOwnerName: humanFrom?.name ?? null,
    currentOwnerIsAi:
      conv?.assignedTo?.type === "AI" ||
      deal?.owner?.type === "AI" ||
      contact?.assignedTo?.type === "AI",
  };
}

interface ExecutionIdentity {
  automationContextId: string;
  stepId: string;
  occurrence: number;
}

function executionKeyString(id: ExecutionIdentity): string {
  return `${id.automationContextId}:${id.stepId}:${id.occurrence}`;
}

async function findExecutionResult(
  id: ExecutionIdentity,
): Promise<LeadsDistributionResult | null> {
  const row = await prisma.distributionLeadsExecution.findUnique({
    where: {
      automationContextId_stepId_occurrence: {
        automationContextId: id.automationContextId,
        stepId: id.stepId,
        occurrence: id.occurrence,
      },
    },
    select: { result: true },
  });
  return row ? (row.result as unknown as LeadsDistributionResult) : null;
}

/** Grava o outcome do step (fora de tx — outcomes sem atribuição). */
async function recordExecution(
  orgId: string,
  id: ExecutionIdentity | null,
  result: LeadsDistributionResult,
  assignmentId?: string | null,
  tx?: ScopedTx,
): Promise<void> {
  if (!id) return;
  const data = {
    organizationId: orgId,
    automationContextId: id.automationContextId,
    stepId: id.stepId,
    occurrence: id.occurrence,
    result: result as unknown as Prisma.InputJsonValue,
    assignmentId: assignmentId ?? null,
  };
  try {
    if (tx) {
      await tx.distributionLeadsExecution.upsert({
        where: {
          automationContextId_stepId_occurrence: {
            automationContextId: id.automationContextId,
            stepId: id.stepId,
            occurrence: id.occurrence,
          },
        },
        create: data,
        update: {},
      });
    } else {
      await prisma.distributionLeadsExecution.upsert({
        where: {
          automationContextId_stepId_occurrence: {
            automationContextId: id.automationContextId,
            stepId: id.stepId,
            occurrence: id.occurrence,
          },
        },
        create: data,
        update: {},
      });
    }
  } catch (e) {
    // Idempotência é rede de segurança; nunca derruba a distribuição.
    log.error({ err: e }, "[leads] falha ao gravar execution");
  }
}

interface SelectedSlot {
  id: string;
  participantId: string;
  slotIndex: number;
  userId: string;
  userName: string | null;
}

/**
 * Sorteio: cada slot ativo (slotIndex < weight) é um bilhete.
 *
 * `onlyUserIds` = recorte explícito do chamador (troca o filtro MEMBER pelo
 * recorte). `departmentUserIds` = regras de horário por departamento: só
 * restringe (AND), nunca tira o filtro MEMBER do rodízio da org.
 */
async function selectNextSlotTx(
  tx: ScopedTx,
  orgId: string,
  onlyUserIds?: string[],
  departmentUserIds?: string[],
  excludeUserIds?: string[],
): Promise<SelectedSlot | null> {
  if (onlyUserIds && onlyUserIds.length === 0) return null;
  if (departmentUserIds && departmentUserIds.length === 0) return null;
  const departmentFilter = departmentUserIds
    ? Prisma.sql`AND p."userId" IN (${Prisma.join(departmentUserIds)})`
    : excludeUserIds && excludeUserIds.length > 0
      ? Prisma.sql`AND p."userId" NOT IN (${Prisma.join(excludeUserIds)})`
      : Prisma.empty;
  const rows = onlyUserIds
    ? await tx.$queryRaw<
        {
          id: string;
          participantId: string;
          slotIndex: number;
          userId: string;
          userName: string | null;
        }[]
      >`
        SELECT s.id, s."participantId", s."slotIndex", p."userId", u.name AS "userName"
        FROM "distribution_leads_slots" s
        JOIN "distribution_leads_participants" p ON p.id = s."participantId"
        JOIN "users" u ON u.id = p."userId"
        WHERE s."organizationId" = ${orgId}
          AND p.status = 'ACTIVE'
          AND p.weight > 0
          AND s."slotIndex" < p.weight
          AND u.type = 'HUMAN'
          AND u."isErased" = false
          AND p."userId" IN (${Prisma.join(onlyUserIds)})
          ${departmentFilter}
        ORDER BY random()
        LIMIT 1
      `
    : await tx.$queryRaw<
        {
          id: string;
          participantId: string;
          slotIndex: number;
          userId: string;
          userName: string | null;
        }[]
      >`
        SELECT s.id, s."participantId", s."slotIndex", p."userId", u.name AS "userName"
        FROM "distribution_leads_slots" s
        JOIN "distribution_leads_participants" p ON p.id = s."participantId"
        JOIN "users" u ON u.id = p."userId"
        WHERE s."organizationId" = ${orgId}
          AND p.status = 'ACTIVE'
          AND p.weight > 0
          AND s."slotIndex" < p.weight
          AND u.type = 'HUMAN'
          AND u.role = 'MEMBER'
          AND u."isErased" = false
          ${departmentFilter}
        ORDER BY random()
        LIMIT 1
      `;
  return rows[0] ?? null;
}

export async function executeLeadsDistribution(
  input: ExecuteLeadsDistributionInput,
): Promise<LeadsDistributionResult> {
  const orgId = getOrgIdOrThrow();
  const execId: ExecutionIdentity | null =
    input.automationContextId && input.stepId && input.occurrence
      ? {
          automationContextId: input.automationContextId,
          stepId: input.stepId,
          occurrence: input.occurrence,
        }
      : null;

  const finish = async (
    result: LeadsDistributionResult,
    assignmentId?: string | null,
  ): Promise<LeadsDistributionResult> => {
    await recordExecution(orgId, execId, result, assignmentId);
    return result;
  };

  if (!(await hasOrganizationWidget("smart_distribution"))) {
    return finish({
      success: false,
      reason: "SMART_DISTRIBUTION_NOT_ENABLED",
      selectedUserId: null,
      selectedUserName: null,
    });
  }
  if (
    !(await isLeadsDistributionEnabled()) &&
    (await orgSwitchAppliesTo("leads", input.explicitStepMode === true))
  ) {
    return finish({
      success: false,
      reason: "DISTRIBUTION_DISABLED",
      selectedUserId: null,
      selectedUserName: null,
    });
  }

  // Retry antes do avanço durável do fluxo reencontra o outcome gravado.
  if (execId) {
    const existing = await findExecutionResult(execId);
    if (existing) return existing;
  }

  const target = await hydrateLeadsTarget(input);
  if (!target) {
    return finish({
      success: false,
      reason: "NO_TARGET",
      selectedUserId: null,
      selectedUserName: null,
    });
  }

  // Proteção da conversa conduzida por agente de IA: antes de qualquer efeito
  // (marca de rota, sorteio, claim). Pessoa e o próprio agente passam.
  const aiGuard = await guardAutomaticOwnershipChange({
    origin:
      input.ownershipOrigin ??
      (input.pendingScope ? "ai_agent" : originFromTriggerSource(input.triggerSource)),
    ifAiAttending: input.ifAiAttending,
    conversationId: target.conversationId,
    contactId: target.contactId,
    dealId: target.dealId,
  });
  if (aiGuard.blocked) {
    return finish({
      success: false,
      reason: AI_ATTENDING_PROTECTED,
      selectedUserId: null,
      selectedUserName: null,
    });
  }

  // Marca a rota ANTES da seleção: enquanto o step executa, o alvo fica fora
  // do alcance do smart (fila derivada e inbound). Persistente — sem TTL.
  if (target.conversationId) {
    await prisma.conversation
      .update({
        where: { id: target.conversationId },
        data: { routeMode: "leads" },
      })
      .catch(() => {});
  }

  const departmentRulesOn = await isLeadsDepartmentRulesEnabled();

  // "Manter dono do negócio" do departamento da conversa: o sorteado atende
  // só a conversa; negócio e contato ficam com o dono humano de antes.
  let ownershipPlan: OwnershipPlan | null = null;
  let keepDealOwner: boolean;
  if (input.ownershipMode) {
    ownershipPlan = await resolveOwnershipPlan({
      mode: input.ownershipMode,
      conversationId: target.conversationId,
      contactId: target.contactId,
      dealId: target.dealId,
      departmentId: undefined,
    });
    keepDealOwner = ownershipPlan !== "take_over";
  } else {
    keepDealOwner = await resolveKeepDealOwner({
      conversationId: target.conversationId,
      contactId: target.contactId,
      dealId: target.dealId,
      override: input.keepDealOwner,
    });
  }
  const convBefore =
    keepDealOwner && target.conversationId
      ? await prisma.conversation.findUnique({
          where: { id: target.conversationId },
          select: {
            assignedToId: true,
            externalId: true,
            assignedTo: { select: { name: true } },
          },
        })
      : null;

  // Negócio em escopo que o `take_over_unless_human` trocou de fato (gatilho depois do commit).
  let scopedDealChange: { dealId: string; contactId: string | null; fromOwnerId: string | null } | null = null;

  let txOutcome:
    | {
        kind: "ASSIGNED";
        slot: SelectedSlot;
        assignmentId: string;
        pipelineId: string | null;
        fromOwnerId: string | null;
      }
    | { kind: "NO_ELIGIBLE_PARTICIPANT" }
    | { kind: "DONO_PRESERVADO"; ownerId: string | null; ownerName: string | null };

  try {
    txOutcome = await withDistributionBoardWrites(input.triggerSource, () => prisma.$transaction(async (tx) => {
      // Serializa o claim por organização (duas atribuições no mesmo instante).
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${orgId + ":leads-rotation"}, 0))
      `;

      // Regras por departamento: recorte avaliado AGORA, na transação, para
      // a janela de horário valer no instante do sorteio. Só restringe — o
      // recorte explícito do chamador (`onlyUserIds`) e o filtro MEMBER do
      // rodízio da org continuam valendo (interseção).
      const departmentUserIds = departmentRulesOn
        ? await eligibleUserIdsByDepartmentRulesTx(tx, orgId)
        : undefined;
      // Liberação/pausa manual e temporária do consultor (tela de leads):
      // liberado entra mesmo fora do horário; pausado sai mesmo no horário.
      const overrides = await activeEligibilityOverridesTx(tx, orgId);
      const { allowUserIds, excludeUserIds } = applyEligibilityOverrides({
        departmentUserIds,
        overrides,
      });
      const slot = await selectNextSlotTx(
        tx,
        orgId,
        input.onlyUserIds,
        allowUserIds,
        excludeUserIds,
      );
      if (!slot) {
        const result: LeadsDistributionResult = {
          success: false,
          reason: "NO_ELIGIBLE_PARTICIPANT",
          selectedUserId: null,
          selectedUserName: null,
        };
        await recordExecution(orgId, execId, result, null, tx);
        return { kind: "NO_ELIGIBLE_PARTICIPANT" };
      }

      // Claim do alvo: o modo leads sempre redistribui (inclusive dono
      // humano vigente). `overwrite` evita o CAS "só sem dono / só o
      // esperado" — DONO_PRESERVADO fica só se a linha sumiu na corrida.
      let claimed = false;
      if (target.conversationId) {
        claimed = await claimConversationAssignmentTx(tx, {
          conversationId: target.conversationId,
          userId: slot.userId,
          via: "leads",
          // Modo explícito: compare-and-set, quem já é de uma pessoa não é redistribuído.
          overwrite: !input.ownershipMode,
        });
      } else if (target.dealId) {
        claimed = await claimDealAssignmentTx(tx, {
          dealId: target.dealId,
          userId: slot.userId,
          via: "leads",
          overwrite: true,
        });
      } else if (target.contactId) {
        const res = await tx.contact.updateMany({
          where: { id: target.contactId },
          data: { assignedToId: slot.userId },
        });
        claimed = res.count === 1;
      }

      if (!claimed) {
        // Outro fluxo venceu a corrida — relê o dono para o outcome.
        const owner = target.conversationId
          ? await tx.conversation.findUnique({
              where: { id: target.conversationId },
              select: { assignedToId: true, assignedTo: { select: { name: true } } },
            })
          : target.dealId
            ? await tx.deal.findUnique({
                where: { id: target.dealId },
                select: { ownerId: true, owner: { select: { name: true } } },
              })
            : await tx.contact.findUnique({
                where: { id: target.contactId! },
                select: { assignedToId: true, assignedTo: { select: { name: true } } },
              });
        const ownerId =
          owner && "assignedToId" in owner
            ? owner.assignedToId
            : ((owner as { ownerId?: string | null } | null)?.ownerId ?? null);
        const ownerName =
          owner && "assignedTo" in owner
            ? (owner.assignedTo?.name ?? null)
            : ((owner as { owner?: { name: string | null } | null } | null)
                ?.owner?.name ?? null);
        const result: LeadsDistributionResult = {
          success: true,
          reason: "DONO_PRESERVADO",
          selectedUserId: ownerId,
          selectedUserName: ownerName,
        };
        await recordExecution(orgId, execId, result, null, tx);
        return { kind: "DONO_PRESERVADO", ownerId, ownerName };
      }

      // `take_over_unless_human`: contato e negócio em escopo só se sem dono ou com dono IA.
      scopedDealChange = null;
      if (ownershipPlan === "unless_human" && input.ownershipMode) {
        const scoped = await assignScopedUnlessHumanTx(tx, {
          userId: slot.userId,
          userName: slot.userName ?? null,
          contactId: target.contactId,
          dealId: target.dealId,
          organizationId: orgId,
          meta: { origin: "ai_handoff", ownership: input.ownershipMode, plan: ownershipPlan, conversationId: target.conversationId ?? "" },
        });
        scopedDealChange = scoped.dealChanged;
      }

      // Cluster inteiro: deals OPEN (+ deal explícito), contato e conversas.
      // Com "manter dono do negócio" o claim acima (só a conversa) basta.
      const cluster = keepDealOwner
        ? null
        : await assignOwnerToContactClusterTx(tx, {
            userId: slot.userId,
            via: "leads",
            contactId: target.contactId,
            dealId: target.dealId,
            conversationId: target.conversationId,
          });
      const fromOwnerId = cluster?.fromOwnerId ?? null;
      const pipelineId = cluster?.pipelineIds.find((id) => id) ?? null;

      // Só o slot escolhido avança. O carimbo é monotônico POR ORG:
      // TIMESTAMP(3) tem resolução de ms e o advisory lock serializa a tx,
      // então duas atribuições podem cair no mesmo ms — o desempate por id
      // quebraria a proporcionalidade. Como a tx já é serializada pelo lock,
      // o MAX lido aqui é consistente: toda atribuição grava um instante
      // estritamente maior que o anterior da org (ordem total exata).
      const [maxRow] = await tx.$queryRaw<{ max: Date | null }[]>`
        SELECT MAX("lastAssignedAt") AS max
        FROM "distribution_leads_slots"
        WHERE "organizationId" = ${orgId}
      `;
      const now = new Date();
      const assignedAt =
        maxRow?.max && maxRow.max.getTime() >= now.getTime()
          ? new Date(maxRow.max.getTime() + 1)
          : now;
      await tx.distributionLeadsSlot.update({
        where: { id: slot.id },
        data: { lastAssignedAt: assignedAt },
      });

      const assignment = await tx.distributionLeadsAssignment.create({
        data: {
          organizationId: orgId,
          participantId: slot.participantId,
          userId: slot.userId,
          slotIndex: slot.slotIndex,
          targetKey: target.targetKey,
          contactId: target.contactId,
          dealId: target.dealId,
          conversationId: target.conversationId,
          triggerSource: input.triggerSource,
          executionKey: execId ? executionKeyString(execId) : null,
        },
        select: { id: true },
      });

      await recordExecution(
        orgId,
        execId,
        {
          success: true,
          reason: "ASSIGNED",
          selectedUserId: slot.userId,
          selectedUserName: slot.userName,
        },
        assignment.id,
        tx,
      );

      return {
        kind: "ASSIGNED",
        slot,
        assignmentId: assignment.id,
        pipelineId,
        fromOwnerId,
      };
    }));
  } catch (e) {
    // Corrida no MESMO step (dois workers): a unique da execution decide.
    if (
      execId &&
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === "P2002"
    ) {
      const existing = await findExecutionResult(execId);
      if (existing) return existing;
    }
    throw e;
  }

  if (txOutcome.kind === "NO_ELIGIBLE_PARTICIPANT") {
    // routeMode permanece: o alvo fica fora do smart. Sem fila — quem não
    // tem peso simplesmente não recebe. A fila de espera é só do modo
    // inteligente.
    logEvent({
      type: "LEAD_DISTRIBUTION_FAILED",
      entityType: target.dealId
        ? "DEAL"
        : target.conversationId
          ? "CONVERSATION"
          : "CONTACT",
      entityId: target.dealId ?? target.conversationId ?? target.contactId!,
      dealId: target.dealId,
      contactId: target.contactId,
      conversationId: target.conversationId,
      field: "owner",
      meta: {
        reason: "NO_ELIGIBLE_PARTICIPANT",
        mode: "leads",
        triggerSource: input.triggerSource,
        queued: false,
        departmentRules: departmentRulesOn,
      },
      actor: { type: "AUTOMATION", label: "Distribuição por Leads" },
    }).catch((e) => log.error({ err: e }, "[leads] logEvent sem elegível falhou"));
    return {
      success: false,
      reason: "NO_ELIGIBLE_PARTICIPANT",
      selectedUserId: null,
      selectedUserName: null,
    };
  }

  if (txOutcome.kind === "DONO_PRESERVADO") {
    if (target.conversationId) {
      await prisma.conversation
        .update({
          where: { id: target.conversationId },
          data: { routeMode: null },
        })
        .catch(() => {});
    }
    return {
      success: true,
      reason: "DONO_PRESERVADO",
      selectedUserId: txOutcome.ownerId,
      selectedUserName: txOutcome.ownerName,
    };
  }

  // ── Pós-commit (nunca falha a distribuição; triggers vão pela fila com
  // retry nativo do BullMQ — falha de ENQUEUE é log+métrica, paridade com o
  // comportamento atual de assignDealOwner). Atribuição concluída NUNCA é
  // refeita por causa de falha aqui.
  const { slot, pipelineId, fromOwnerId, assignmentId } = txOutcome;

  if (pipelineId) {
    await withDistributionBoardWrites(input.triggerSource, () =>
      invalidateBoardsForPipelines([pipelineId]),
    ).catch(() => {});
  }

  if (
    keepDealOwner &&
    target.conversationId &&
    (convBefore?.assignedToId ?? null) !== slot.userId
  ) {
    // Sem ASSIGNEE_CHANGED o próximo inbound trata o atendente como herança.
    await logConversationAssigneeChanges([
      {
        conversationId: target.conversationId,
        contactId: target.contactId,
        entityLabel: convBefore?.externalId ?? null,
        fromUserId: convBefore?.assignedToId ?? null,
        fromName: convBefore?.assignedTo?.name ?? null,
        toUserId: slot.userId,
        toName: slot.userName ?? null,
      },
    ]).catch((e) => log.warn({ err: e }, "[leads] ASSIGNEE_CHANGED falhou"));
  }

  // `take_over_unless_human`: o negócio em escopo mudou de dono de fato. Não duplica o gatilho abaixo (que só roda sem `keepDealOwner`).
  const scopedChange = scopedDealChange as { dealId: string; contactId: string | null; fromOwnerId: string | null } | null;
  if (scopedChange) {
    const { fireTrigger } = await import("@/services/automation-triggers");
    fireTrigger("agent_changed", {
      dealId: scopedChange.dealId,
      contactId: scopedChange.contactId ?? undefined,
      data: { fromOwnerId: scopedChange.fromOwnerId, toOwnerId: slot.userId },
    }).catch((err) =>
      log.warn({ err: err instanceof Error ? err.message : err }, "[leads] fireTrigger agent_changed"),
    );
  }

  if (!keepDealOwner && target.dealId && fromOwnerId !== slot.userId) {
    const { fireTrigger } = await import("@/services/automation-triggers");
    fireTrigger("agent_changed", {
      dealId: target.dealId,
      contactId: target.contactId ?? undefined,
      data: { fromOwnerId, toOwnerId: slot.userId },
    }).catch((err) =>
      log.warn(
        { err: err instanceof Error ? err.message : err },
        "[leads] fireTrigger agent_changed",
      ),
    );
  }

  // Saudação pós-distribuição (paridade smart): humano assumindo com a
  // janela Meta 24h aberta. Fora da janela, o cliente reabre ao responder.
  if (target.conversationId) {
    try {
      const conv = await prisma.conversation.findUnique({
        where: { id: target.conversationId },
        select: {
          id: true,
          contactId: true,
          channel: true,
          channelId: true,
          lastInboundAt: true,
          departmentId: true,
        },
      });
      if (conv && (await getConversationSession(conv)).active) {
        const { fireTrigger } = await import("@/services/automation-triggers");
        fireTrigger("lead_distributed", {
          contactId: target.contactId ?? undefined,
          dealId: target.dealId ?? undefined,
          data: {
            conversationId: target.conversationId,
            departmentId: conv.departmentId ?? undefined,
            assignedToId: slot.userId,
            assignedToName: slot.userName,
            triggerSource: input.triggerSource,
            mode: "leads",
          },
        }).catch((err) =>
          log.warn(
            { err: err instanceof Error ? err.message : err },
            "[leads] fireTrigger lead_distributed",
          ),
        );
      }
    } catch (e) {
      log.warn({ err: e }, "[leads] lead_distributed guard falhou");
    }
  }

  logEvent({
    type: "LEAD_DISTRIBUTED",
    entityType: target.dealId
      ? "DEAL"
      : target.conversationId
        ? "CONVERSATION"
        : "CONTACT",
    entityId: target.dealId ?? target.conversationId ?? target.contactId!,
    entityLabel: slot.userName ?? null,
    dealId: target.dealId,
    contactId: target.contactId,
    conversationId: target.conversationId,
    field: "owner",
    newValue: slot.userName ?? null,
    meta: {
      reason: "ASSIGNED",
      mode: "leads",
      triggerSource: input.triggerSource,
      selectedUserId: slot.userId,
      assignmentId,
      slotIndex: slot.slotIndex,
    },
    actor: {
      type: input.triggerSource === "AUTOMATION" ? "AUTOMATION" : "SYSTEM",
      label: "Distribuição por Leads",
    },
  }).catch((e) => log.error({ err: e }, "[leads] logEvent falhou"));

  return {
    success: true,
    reason: "ASSIGNED",
    selectedUserId: slot.userId,
    selectedUserName: slot.userName,
  };
}
