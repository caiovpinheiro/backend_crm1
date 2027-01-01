/**
 * Motor único da Distribuição Inteligente.
 *
 * Compartilhado por: distribuição real (`auto-deals.ts`, na Fase 6), ação de
 * automação (`execute_distribution`, Fase 5), execução manual e a tela
 * ("Testar distribuição"). A elegibilidade vem de `eligibility.ts` e a fila
 * de `queue.ts`, garantindo que tela, simulação e execução decidam igual.
 *
 * Seleção: entre os elegíveis, sorteio ponderado pelo peso do consultor no
 * departamento do lead (ou o `volume` geral) — peso = nº de bilhetes na urna. Fila não pesa na escolha — só tira quem estourou o teto
 * (`QUEUE_LIMIT_REACHED` em `eligibility.ts`).
 */

import { Prisma } from "@prisma/client";

import { withDistributionBoardWrites } from "@/lib/board-write-grouping";
import { getConversationSession } from "@/lib/channel-session";
import { isDistributionEnabled } from "./enabled";
import { ASSIGN_OWNER_VIA, orgSwitchAppliesTo } from "./mode";
import { prisma } from "@/lib/prisma";
import { getOrgIdOrThrow } from "@/lib/request-context";
import { logEvent } from "@/services/activity-log";
import {
  assignDealOwner,
  assignOwnerToContactClusterTx,
  invalidateBoardsForPipelines,
  propagateOwnerToContactAndChat,
  syncOwnershipForContact,
} from "@/services/deals";
import { hasOrganizationWidget } from "@/services/organization-widgets";
import {
  isReplaySandboxActive,
  recordBlockedEffect,
} from "@/services/ai/replay-sandbox";
import { isRetiredWhatsAppChannel } from "@/lib/channels/retired-whatsapp";

import { getHumanAttendanceForConversation } from "@/services/attendance-guards";

import {
  clearOwnershipForRedistribution,
  isAssigneeCurrentlyEligible,
  shouldClearOwnershipOnIneligible,
  shouldKeepAssigneeInAttendance,
} from "./assignee-eligibility";
import { assignConversationOnly, resolveKeepDealOwner } from "./deal-owner-scope";
import { assignWithOwnership } from "./ownership-apply";
import { resolveOwnershipPlan, type OwnershipMode, type OwnershipPlan } from "./ownership-mode";
import type { DistributionBlockReason } from "./eligibility";
import {
  getDistributionResponsibles,
  type DistributionResponsibleView,
} from "./responsibles";
import { getLogger } from "@/lib/logger";
import {
  AI_ATTENDING_PROTECTED,
  guardAutomaticOwnershipChange,
  originFromTriggerSource,
  type IfAiAttending,
  type OwnershipOrigin,
} from "@/services/ai/ownership-protection";

const log = getLogger("distribution.engine");

export type DistributionTriggerSource =
  | "SYSTEM"
  | "AUTOMATION"
  | "MANUAL"
  | "SIMULATION"
  /** Handoff / execute_distribution solicitado pelo agente de IA. */
  | "AI_AGENT";

export type DistributionReason =
  | "ASSIGNED"
  | "SMART_DISTRIBUTION_NOT_ENABLED"
  | "DISTRIBUTION_DISABLED"
  | "NO_ELIGIBLE_RESPONSIBLE"
  | "NO_DEPARTMENT"
  | "RETIRED_WHATSAPP_CHANNEL"
  /** Modo Por Leads (manual por departamento): ninguém elegível no rodízio agora. */
  | "NO_ELIGIBLE_PARTICIPANT"
  /**
   * Proteção `ai.ownershipProtection` ligada: um agente de IA conduz a conversa e a
   * origem é automática. Nada foi distribuído (ver `ownership-protection.ts`).
   */
  | typeof AI_ATTENDING_PROTECTED;

/**
 * Só para o `DistributionLog` (coluna livre): registra que a redistribuição
 * foi pulada porque a conversa estava em atendimento humano. O resultado do
 * motor continua `ASSIGNED` — o contrato público não muda.
 */
type DistributionLogReason = DistributionReason | "KEPT_HUMAN_ATTENDING";

export interface ExecuteDistributionInput {
  dealId?: string | null;
  contactId?: string | null;
  conversationId?: string | null;
  triggerSource: DistributionTriggerSource;
  /** Tipo/segmento solicitado (avalia `TYPE_INCOMPATIBLE`). */
  distributionType?: string | null;
  /**
   * Departamento-alvo explícito (opcional). Quando não vier, o motor resolve
   * pelo departamento da conversa (`Conversation.departmentId`, definido por
   * automações de transferência).
   */
  departmentId?: string | null;
  /**
   * Pool explícito de departamentos (automação `execute_distribution`).
   * Quando preenchido, ignora o toggle org `respectDepartment` e distribui
   * apenas entre membros de qualquer um desses departamentos.
   */
  departmentIds?: string[] | null;
  /**
   * Quando true, redistribui mesmo se a conversa já tiver responsável
   * (uso manual no inbox / handoff entre departamentos).
   */
  reassign?: boolean;
  /**
   * Quando true e o escopo de departamento (explícito ou da conversa) não
   * tiver NENHUM responsável elegível, cai para o escopo org-wide (todos os
   * elegíveis) em vez de deixar o lead preso na fila.
   *
   * DEFAULT/ATUAL: `false` em todos os fluxos (fronteira de departamento
   * ESTRITA — decisão de produto). Um lead roteado a um departamento só é
   * distribuído a quem estiver disponível NAQUELE departamento; se ninguém,
   * espera na fila do departamento e é drenado quando alguém do depto ficar
   * elegível. Leads SEM departamento já são org-wide (departmentScoped=false),
   * então este flag não os afeta. Mantido como opção para usos futuros.
   */
  allowOrgWideFallback?: boolean;
  /**
   * "Manter dono do negócio" nesta ação (checkbox do modal do inbox).
   * true/false vence `Department.keepDealOwner`; ausente = vale o
   * departamento. Ver `deal-owner-scope.ts`.
   */
  keepDealOwner?: boolean | null;
  /**
   * Modo de propriedade explícito do destino (repasse da IA e fila de espera).
   * Ausente = o caminho de sempre, byte a byte. Presente, vale mais que
   * `keepDealOwner` e pede o compare-and-set: conversa que já é de uma pessoa
   * não é sobrescrita. Ver `ownership-mode.ts`.
   */
  ownershipMode?: OwnershipMode | null;
  /**
   * O passo da automação escolheu o modo Inteligente explicitamente.
   * Com a org usando outro modo (ex.: Por Leads), o passo fica independente
   * da aba Distribuição: ignora o interruptor e o modo dos departamentos.
   */
  explicitStepMode?: boolean;
  /**
   * Com `reassign`: só solta o responsável atual se houver alguém elegível
   * no departamento do passo (`departmentIds`). Sem ninguém, não mexe.
   */
  reassignOnlyIfEligible?: boolean;
  /** Momento de referência (testes). Default: agora. */
  now?: Date;
  /**
   * Quem pediu a troca (ver `ownership-protection.ts`). Ausente = derivada de
   * `triggerSource`. Só `automation` e `system` são barrados pela proteção.
   */
  ownershipOrigin?: OwnershipOrigin;
  /**
   * Passo da automação: `take` tira a conversa do agente de IA que a conduz
   * (opção explícita do passo). Ausente = mantém com o agente quando a
   * proteção da organização está ligada.
   */
  ifAiAttending?: IfAiAttending;
}

/**
 * Escopo resolvido para uma distribuição:
 *  - `org-wide`: o lead não tem departamento → qualquer elegível.
 *    Quem recebe é que classifica o assunto.
 *  - `department`: o lead está num departamento com distribuição ligada
 *    → só os membros desse departamento, qualquer que seja o nome.
 *  - `blocked`: departamento em modo leads, ou com distribuição desligada.
 */
type DepartmentScope =
  | { mode: "org-wide"; departmentId: null }
  | { mode: "department"; departmentId: string }
  | { mode: "blocked"; departmentId: string | null };

/**
 * Resolve o escopo de departamento. O departamento do lead (explícito ou
 * já gravado na conversa) manda: a distribuição sai só entre os membros
 * daquele departamento, seja ele qual for — inclusive um criado depois.
 * Sem departamento no lead, o pool é qualquer elegível — não há
 * departamento de destino fixo. `distributionEnabled = false` é
 * opt-out daquele departamento.
 */
async function resolveDepartmentScope(
  input: Pick<ExecuteDistributionInput, "conversationId" | "departmentId">,
): Promise<DepartmentScope> {
  // Departamento do lead: explícito > conversa. Não depende de lista
  // de nomes nem do interruptor global `respectDepartment`.
  let departmentId = input.departmentId ?? null;
  if (!departmentId && input.conversationId) {
    const conv = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: { departmentId: true },
    });
    departmentId = conv?.departmentId ?? null;
  }
  if (!departmentId) {
    // Sem departamento: qualquer pessoa elegível, de qualquer
    // departamento. Quem recebe classifica o assunto.
    return { mode: "org-wide", departmentId: null };
  }

  const dept = await prisma.department.findUnique({
    where: { id: departmentId },
    select: { distributionEnabled: true, distributionMode: true },
  });
  // Departamento no modo leads: o smart se abstém (não atribui, não enfileira).
  if (
    dept?.distributionEnabled &&
    (dept as { distributionMode?: string }).distributionMode === "leads"
  ) {
    return { mode: "blocked", departmentId };
  }
  if (dept?.distributionEnabled) return { mode: "department", departmentId };
  // Departamento identificado mas que optou por NÃO distribuir automaticamente
  // → respeita o opt-out: fica na fila (manual).
  return { mode: "blocked", departmentId };
}

/** Diagnóstico compacto de um responsável (vai para o log e a resposta). */
export interface EvaluatedResponsibleSummary {
  userId: string;
  name: string | null;
  eligible: boolean;
  blockedReasons: DistributionBlockReason[];
  queueCount: number;
}

export interface DistributionResult {
  success: boolean;
  reason: DistributionReason;
  selectedUserId: string | null;
  selectedUserName: string | null;
  evaluated: EvaluatedResponsibleSummary[];
  /**
   * Escolha resolvida sem atribuir (replay em sandbox). Quem lê o resultado
   * precisa distinguir "o consultor recebeu" de "o consultor receberia" —
   * sem isso o relatório do replay mente nas duas direções.
   */
  simulated?: boolean;
}

function toSummary(
  responsibles: DistributionResponsibleView[],
): EvaluatedResponsibleSummary[] {
  return responsibles.map((r) => ({
    userId: r.userId,
    name: r.name,
    eligible: r.eligible,
    blockedReasons: r.blockedReasons,
    queueCount: r.queueCount,
  }));
}

function ticketCount(volume: number): number {
  const n = Math.floor(Number(volume));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Sorteio ponderado: peso 5 = 5 bilhetes, peso 1 = 1. O peso é o do
 * consultor no departamento do lead (`effectiveWeight`), ou o geral
 * (`volume`) quando o departamento não tem peso próprio. Cada execução sorteia
 * de novo; `queueCount` e `lastExecutionAt` não entram. Peso 0 = sem bilhete.
 * Se ninguém tiver peso, cai para sorteio uniforme. `random` é injetável
 * (testes). Assume lista já filtrada por elegíveis e não vazia.
 */
export function selectResponsible(
  eligible: DistributionResponsibleView[],
  random: () => number = Math.random,
): DistributionResponsibleView {
  const weights = eligible.map((r) =>
    ticketCount(r.effectiveWeight ?? r.volume),
  );
  const total = weights.reduce((sum, w) => sum + w, 0);
  const tickets = total > 0 ? weights : eligible.map(() => 1);
  const pot = total > 0 ? total : eligible.length;

  let cursor = random() * pot;
  for (let i = 0; i < eligible.length; i++) {
    cursor -= tickets[i]!;
    if (cursor < 0) return eligible[i]!;
  }
  return eligible[eligible.length - 1]!;
}

/**
 * Enfileira um lead na fila de espera (DistributionPending) quando nenhum
 * responsável estava elegível. Idempotente: se já existe um PENDING para o
 * mesmo deal/contato, apenas incrementa `attempts`/`lastAttemptAt`.
 */
/**
 * Garante contactId/dealId a partir da conversa — o handoff manual do inbox
 * às vezes manda só conversationId; sem isso o enqueue era no-op e o lead
 * sumia da fila de espera.
 */
async function hydrateDistributionIds(
  input: ExecuteDistributionInput,
): Promise<ExecuteDistributionInput> {
  if ((input.dealId && input.contactId) || !input.conversationId) return input;
  const conv = await prisma.conversation.findUnique({
    where: { id: input.conversationId },
    select: { contactId: true },
  });
  const contactId = input.contactId ?? conv?.contactId ?? null;
  let dealId = input.dealId ?? null;
  if (!dealId && contactId) {
    const openDeals = await prisma.deal.findMany({
      where: { contactId, status: "OPEN" },
      select: { id: true },
      take: 2,
    });
    if (openDeals.length === 1) dealId = openDeals[0]!.id;
  }
  return { ...input, contactId, dealId };
}

async function enqueuePending(input: ExecuteDistributionInput): Promise<void> {
  const hydrated = await hydrateDistributionIds(input);
  if (!hydrated.dealId && !hydrated.contactId) return;
  try {
    // Sem inbound do cliente (ex.: só template BV/Bem-vindo) não entra na fila —
    // exceto redistribuição MANUAL (operador mandou p/ departamento com fila
    // cheia): aí o lead precisa aparecer na espera mesmo sem novo inbound.
    const isManual = hydrated.triggerSource === "MANUAL";
    if (hydrated.conversationId && !isManual) {
      const conv = await prisma.conversation.findUnique({
        where: { id: hydrated.conversationId },
        select: { lastInboundAt: true },
      });
      if (!conv?.lastInboundAt) {
        log.info(
          { conversationId: hydrated.conversationId },
          "[distribution] enqueuePending skip — sem inbound do cliente",
        );
        return;
      }
    }
    const existing = await prisma.distributionPending.findFirst({
      where: {
        status: "PENDING",
        ...(hydrated.dealId
          ? { dealId: hydrated.dealId }
          : { contactId: hydrated.contactId }),
      },
      select: { id: true, attempts: true, triggerSource: true, conversationId: true, ownershipMode: true },
    });
    if (existing) {
      // Modo guardado por um repasse antigo não decide sobre a escolha de agora:
      // decisão explícita de pessoa (manual ou "só a conversa"/"levar tudo" escolhido)
      // ou pendência que passa a apontar para OUTRA conversa limpa o modo. Nova
      // tentativa da drenagem da mesma conversa preserva.
      const personDecision =
        hydrated.triggerSource === "MANUAL" || typeof hydrated.keepDealOwner === "boolean";
      const otherConversation =
        !!hydrated.conversationId &&
        !!existing.conversationId &&
        existing.conversationId !== hydrated.conversationId;
      const clearOldMode =
        !hydrated.ownershipMode && !!existing.ownershipMode && (personDecision || otherConversation);
      await prisma.distributionPending.update({
        where: { id: existing.id },
        data: {
          attempts: existing.attempts + 1,
          lastAttemptAt: new Date(),
          // Preserva origem IA se a tentativa atual (ou anterior) veio do agente.
          triggerSource: mergeTriggerSources(
            existing.triggerSource ?? hydrated.triggerSource,
            hydrated.triggerSource,
          ),
          ...(hydrated.conversationId
            ? { conversationId: hydrated.conversationId }
            : {}),
          // O modo explícito vai junto para a fila; ausente não apaga o que já está.
          ...(hydrated.ownershipMode
            ? { ownershipMode: hydrated.ownershipMode }
            : clearOldMode
              ? { ownershipMode: null }
              : {}),
        },
      });
    } else {
      await prisma.distributionPending.create({
        data: {
          organizationId: getOrgIdOrThrow(),
          dealId: hydrated.dealId ?? null,
          contactId: hydrated.contactId ?? null,
          conversationId: hydrated.conversationId ?? null,
          distributionType: hydrated.distributionType ?? null,
          triggerSource: hydrated.triggerSource,
          status: "PENDING",
          attempts: 1,
          lastAttemptAt: new Date(),
          ...(hydrated.ownershipMode
            ? { ownershipMode: hydrated.ownershipMode }
            : {}),
        },
      });
    }
    // NÃO agenda retry automático aqui. Com fila cheia / ninguém ONLINE,
    // reprocessar a cada falha vira loop (CPU alto). A drenagem só roda
    // quando alguém fica elegível (online/capacidade), no cron periódico
    // ou no botão manual.
  } catch (e) {
    log.error({ err: e }, "[distribution] falha ao enfileirar pendência");
  }
}

/** Marca como RESOLVED qualquer pendência aberta do mesmo lead. */
async function resolvePendingFor(
  dealId: string | null | undefined,
  contactId: string | null | undefined,
  userId: string,
): Promise<void> {
  if (!dealId && !contactId) return;
  try {
    // Safety: never close a human-queue pending onto an AI user.
    const resolverUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { type: true },
    });
    if (resolverUser?.type === "AI") {
      log.warn({ userId }, "[distribution] resolvePendingFor skipped — userId is AI");
      return;
    }
    await prisma.distributionPending.updateMany({
      where: {
        status: "PENDING",
        ...(dealId ? { dealId } : { contactId }),
      },
      data: { status: "RESOLVED", resolvedUserId: userId, resolvedAt: new Date() },
    });
  } catch (e) {
    log.error({ err: e }, "[distribution] falha ao resolver pendência");
  }
}

/** Sai da fila como resolvido: uma pessoa já responde pela conversa (modo explícito). */
async function resolvePendingForConversation(conversationId: string, userId: string): Promise<void> {
  try {
    await prisma.distributionPending.updateMany({
      where: { conversationId, status: "PENDING" },
      data: { status: "RESOLVED", resolvedUserId: userId, resolvedAt: new Date() },
    });
  } catch (e) {
    log.error({ err: e }, "[distribution] falha ao resolver pendência da conversa");
  }
}

/**
 * `take_over_unless_human` na espera: o dono IA (nunca o humano) sai do
 * contato e do negócio em escopo, como o motor já faz para a IA no
 * responsável único. Dono humano fica.
 */
export async function clearAiOwnersInScope(args: { contactId: string | null; dealId: string | null }): Promise<void> {
  if (args.contactId) {
    await prisma.contact.updateMany({
      where: { id: args.contactId, assignedTo: { type: "AI" } },
      data: { assignedToId: null },
    });
  }
  if (args.dealId) {
    await prisma.deal.updateMany({
      where: { id: args.dealId, owner: { type: "AI" } },
      data: { ownerId: null, assignedVia: null },
    });
  }
}

/**
 * Grava um evento no feed de atividades (/logs do CRM) para a distribuição.
 * Observabilidade — nunca derruba a distribuição se falhar.
 */
async function emitDistributionEvent(
  input: ExecuteDistributionInput,
  success: boolean,
  reason: DistributionReason,
  selectedUserId: string | null,
  selectedUserName: string | null,
  assignedDealId: string | null,
): Promise<void> {
  const entityId =
    assignedDealId ?? input.contactId ?? input.conversationId ?? null;
  if (!entityId) return;
  let conversationId = input.conversationId ?? null;
  if (!conversationId && input.contactId) {
    const openConv = await prisma.conversation.findFirst({
      where: { contactId: input.contactId, status: { not: "RESOLVED" } },
      orderBy: { updatedAt: "desc" },
      select: { id: true },
    });
    conversationId = openConv?.id ?? null;
  }
  let departmentName: string | null = null;
  if (conversationId) {
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { department: { select: { name: true } } },
    });
    departmentName = conv?.department?.name ?? null;
  } else if (input.departmentId) {
    const dept = await prisma.department.findUnique({
      where: { id: input.departmentId },
      select: { name: true },
    });
    departmentName = dept?.name ?? null;
  }
  try {
    // Mesmo ticket + mesmo motivo em janela curta: o inbound Meta chama
    // maybeDistribute 2× (findOrCreate + IA off) e o /logs duplicava
    // "Distribuição pendente" a cada mensagem.
    if (!success && conversationId) {
      const recentFail = await prisma.activityEvent.findFirst({
        where: {
          type: "LEAD_DISTRIBUTION_FAILED",
          conversationId,
          occurredAt: { gte: new Date(Date.now() - LOG_COALESCE_WINDOW_MS) },
        },
        select: { id: true },
      });
      if (recentFail) return;
    }
    await logEvent({
      type: success ? "LEAD_DISTRIBUTED" : "LEAD_DISTRIBUTION_FAILED",
      entityType: assignedDealId ? "DEAL" : conversationId ? "CONVERSATION" : "CONTACT",
      entityId: assignedDealId ?? conversationId ?? entityId,
      entityLabel: selectedUserName ?? null,
      dealId: assignedDealId,
      contactId: input.contactId ?? null,
      conversationId,
      field: "owner",
      newValue: selectedUserName ?? null,
      meta: {
        reason,
        triggerSource: input.triggerSource,
        selectedUserId,
        ...(departmentName ? { departmentName } : {}),
      },
      actor: {
        type:
          input.triggerSource === "AUTOMATION" ||
          input.triggerSource === "AI_AGENT"
            ? "AUTOMATION"
            : "SYSTEM",
        label:
          input.triggerSource === "AI_AGENT"
            ? "Agente IA · Distribuição"
            : "Distribuição Inteligente",
      },
    });
  } catch (e) {
    log.error({ err: e }, "[distribution] falha ao gravar evento no feed");
  }
}

/** Janela para juntar retries do mesmo lead (automação + drenagem SYSTEM). */
const LOG_COALESCE_WINDOW_MS = 45_000;

const TRIGGER_MERGE_ORDER: DistributionTriggerSource[] = [
  "AI_AGENT",
  "AUTOMATION",
  "MANUAL",
  "SYSTEM",
  "SIMULATION",
];

function mergeTriggerSources(
  existing: string,
  next: DistributionTriggerSource,
): string {
  const parts = new Set(
    existing
      .split("+")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  parts.add(next);
  const ordered = TRIGGER_MERGE_ORDER.filter((t) => parts.has(t));
  for (const t of parts) {
    if (!ordered.includes(t as DistributionTriggerSource)) ordered.push(t);
  }
  return ordered.join("+");
}

async function resolveLogDepartmentId(
  input: ExecuteDistributionInput,
): Promise<string | null> {
  const fromInput =
    input.departmentId ??
    input.departmentIds?.find((id) => typeof id === "string" && id.length > 0) ??
    null;
  if (fromInput) return fromInput;
  if (!input.conversationId) return null;
  const conv = await prisma.conversation.findUnique({
    where: { id: input.conversationId },
    select: { departmentId: true },
  });
  return conv?.departmentId ?? null;
}

async function writeLog(
  input: ExecuteDistributionInput,
  success: boolean,
  reason: DistributionLogReason,
  selectedUserId: string | null,
  evaluated: EvaluatedResponsibleSummary[],
): Promise<void> {
  try {
    const orgId = getOrgIdOrThrow();
    const since = new Date(Date.now() - LOG_COALESCE_WINDOW_MS);
    const departmentId = await resolveLogDepartmentId(input);

    // Mesmo atendimento/contato/deal + mesmo resultado em janela curta →
    // atualiza o log existente (junta AUTOMATION+SYSTEM) em vez de duplicar.
    const identity: Prisma.DistributionLogWhereInput | null =
      input.conversationId
        ? { conversationId: input.conversationId }
        : input.contactId
          ? { contactId: input.contactId }
          : input.dealId
            ? { dealId: input.dealId }
            : null;

    if (identity) {
      const recent = await prisma.distributionLog.findFirst({
        where: {
          ...identity,
          success,
          reason,
          createdAt: { gte: since },
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, triggerSource: true },
      });
      if (recent) {
        await prisma.distributionLog.update({
          where: { id: recent.id },
          data: {
            triggerSource: mergeTriggerSources(
              recent.triggerSource,
              input.triggerSource,
            ),
            selectedUserId,
            dealId: input.dealId ?? undefined,
            contactId: input.contactId ?? undefined,
            conversationId: input.conversationId ?? undefined,
            ...(departmentId ? { departmentId } : {}),
            evaluated: evaluated as unknown as Prisma.InputJsonValue,
          },
        });
        return;
      }
    }

    await prisma.distributionLog.create({
      data: {
        organizationId: orgId,
        triggerSource: input.triggerSource,
        dealId: input.dealId ?? null,
        contactId: input.contactId ?? null,
        conversationId: input.conversationId ?? null,
        departmentId,
        selectedUserId,
        success,
        reason,
        evaluated: evaluated as unknown as Prisma.InputJsonValue,
      },
    });
  } catch (e) {
    // Log é observabilidade — nunca deve derrubar a distribuição.
    log.error({ err: e }, "[distribution] falha ao gravar DistributionLog");
  }
}

/**
 * Distribuição barrada pela proteção do agente de IA: grava UM registro por conversa
 * enquanto o estado não muda (o dreno repassa o mesmo item a cada passagem). O estado
 * muda quando outro registro de distribuição da conversa aparece depois deste.
 */
async function writeProtectedLogOnce(input: ExecuteDistributionInput): Promise<void> {
  try {
    if (input.conversationId) {
      const last = await prisma.distributionLog.findFirst({
        where: { conversationId: input.conversationId },
        orderBy: { createdAt: "desc" },
        select: { reason: true },
      });
      if (last?.reason === AI_ATTENDING_PROTECTED) return;
    }
  } catch {
    /* observabilidade: na dúvida, grava */
  }
  await writeLog(input, false, AI_ATTENDING_PROTECTED, null, []);
}

/**
 * Distribuição REAL: avalia, seleciona, ATRIBUI o owner (propagando para
 * contato/conversa), atualiza `lastExecutionAt` e grava `DistributionLog`.
 * Deve rodar dentro de `withOrgContext` / contexto org-scoped.
 */
export async function executeDistribution(
  rawInput: ExecuteDistributionInput,
): Promise<DistributionResult> {
  // Pedido de uma pessoa (`MANUAL`) atualiza o board na hora; os demais agrupam.
  return withDistributionBoardWrites(rawInput.triggerSource, () => runDistribution(rawInput));
}

async function runDistribution(rawInput: ExecuteDistributionInput): Promise<DistributionResult> {
  // Replay com handoff real: resolve quem SERIA escolhido, sem atribuir.
  // Um replay não pode colocar conversa de teste na fila de um consultor.
  if (isReplaySandboxActive()) {
    recordBlockedEffect(
      "distribution_assign",
      `conversationId=${rawInput.conversationId ?? "-"} dealId=${rawInput.dealId ?? "-"}`,
    );
    const { triggerSource: _ignored, ...simInput } = rawInput;
    const simulated = await simulateDistribution(simInput);
    return { ...simulated, simulated: true };
  }

  if (!(await hasOrganizationWidget("smart_distribution"))) {
    return {
      success: false,
      reason: "SMART_DISTRIBUTION_NOT_ENABLED",
      selectedUserId: null,
      selectedUserName: null,
      evaluated: [],
    };
  }

  // O sistema não sorteia sozinho. Ligar a distribuição libera o bloco
  // Executar distribuição da automação, a ferramenta do agente de IA
  // (só entra no agente se estiver em enabledTools) e a redistribuição
  // manual. Inbound e varredura da Entrada usam origem SYSTEM e param aqui.
  if (
    rawInput.triggerSource === "SYSTEM" ||
    (!(await isDistributionEnabled()) &&
      (await orgSwitchAppliesTo("smart", rawInput.explicitStepMode === true)))
  ) {
    return {
      success: false,
      reason: "DISTRIBUTION_DISABLED",
      selectedUserId: null,
      selectedUserName: null,
      evaluated: [],
    };
  }

  if (rawInput.conversationId) {
    const retiredConv = await prisma.conversation.findUnique({
      where: { id: rawInput.conversationId },
      select: {
        channelRef: {
          select: { name: true, phoneNumber: true, config: true },
        },
      },
    });
    if (isRetiredWhatsAppChannel(retiredConv?.channelRef)) {
      await prisma.distributionPending.updateMany({
        where: {
          conversationId: rawInput.conversationId,
          status: "PENDING",
        },
        data: { status: "CANCELLED" },
      });
      return {
        success: false,
        reason: "RETIRED_WHATSAPP_CHANNEL",
        selectedUserId: null,
        selectedUserName: null,
        evaluated: [],
      };
    }
  }

  // Proteção da conversa conduzida por agente de IA: antes de qualquer efeito
  // (departamento gravado, dono limpo, fila). Origem de pessoa e do próprio
  // agente passam; chave desligada = nenhuma outra consulta.
  const aiGuard = await guardAutomaticOwnershipChange({
    origin: rawInput.ownershipOrigin ?? originFromTriggerSource(rawInput.triggerSource),
    ifAiAttending: rawInput.ifAiAttending,
    conversationId: rawInput.conversationId,
    contactId: rawInput.contactId,
    dealId: rawInput.dealId,
  });
  if (aiGuard.blocked) {
    await writeProtectedLogOnce(rawInput);
    return {
      success: false,
      reason: AI_ATTENDING_PROTECTED,
      selectedUserId: null,
      selectedUserName: null,
      evaluated: [],
    };
  }

  const input = await hydrateDistributionIds(rawInput);

  // Pool explícito (departmentIds) ou departmentId da conversa — força
  // o escopo mesmo com respectDepartment=false. Sem isso a drenagem
  // SYSTEM entregava lead de Retenção para Atendimento. Sem departmentId
  // o lead continua org-wide.
  //
  // Resolvido ANTES do atalho "já tem responsável": aquele caminho também
  // precisa saber qual departamento foi pedido, senão mantém um dono de
  // fora dele (ver `isAssigneeCurrentlyEligible` abaixo).
  const requestedDeptIds = Array.from(
    new Set(
      [
        ...(input.departmentIds ?? []),
        ...(input.departmentId ? [input.departmentId] : []),
      ].filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  );
  // Nunca aceita departmentId de outra organização (cross-tenant).
  const orgIdForDept = getOrgIdOrThrow();
  const requestedDeptRows =
    requestedDeptIds.length > 0
      ? await prisma.department.findMany({
          where: {
            organizationId: orgIdForDept,
            id: { in: requestedDeptIds },
          },
          select: { id: true, distributionMode: true },
        })
      : [];
  // Departamentos no modo leads ficam FORA do smart: o pool explícito os
  // perde; se só sobraram deptos leads, o smart se abstém (sem atribuir e
  // sem enfileirar) — a distribuição é do bloco com mode="leads".
  // Passo com modo Inteligente explícito: o departamento escolhido nele vale,
  // qualquer que seja o modo de entrada do departamento.
  const explicitDeptIds = requestedDeptRows
    .filter(
      (d) =>
        input.explicitStepMode === true ||
        (d as { distributionMode?: string }).distributionMode !== "leads",
    )
    .map((d) => d.id);
  // Se o pool explícito só tinha deptos leads, o smart se abstém.
  if (requestedDeptRows.length > 0 && explicitDeptIds.length === 0) {
    await writeLog(input, false, "NO_DEPARTMENT", null, []);
    return {
      success: false,
      reason: "NO_DEPARTMENT",
      selectedUserId: null,
      selectedUserName: null,
      evaluated: [],
    };
  }

  // Snapshot ANTES do reassign limpar o assignee — usado para disparar
  // `lead_distributed` quando um HUMAN assume vindo de IA/sem dono
  // (mesmo se a conversa já teve resposta humana antes).
  let preAssignSnap: {
    assignedToId: string | null;
    assigneeType: string | null;
    departmentId: string | null;
    contactId: string | null;
  } | null = null;
  if (input.conversationId) {
    const snap = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: {
        assignedToId: true,
        departmentId: true,
        contactId: true,
        assignedTo: { select: { type: true } },
      },
    });
    if (snap) {
      preAssignSnap = {
        assignedToId: snap.assignedToId,
        assigneeType: snap.assignedTo?.type ?? null,
        departmentId: snap.departmentId,
        contactId: snap.contactId,
      };
    }
  }

  // Modo explícito: a conversa que uma pessoa assumiu enquanto esperava (ou
  // durante o repasse) não é sobrescrita. O item sai da fila como resolvido.
  if (
    input.ownershipMode &&
    input.conversationId &&
    preAssignSnap?.assignedToId &&
    preAssignSnap.assigneeType === "HUMAN"
  ) {
    await resolvePendingForConversation(input.conversationId, preAssignSnap.assignedToId);
    await writeLog(input, true, "KEPT_HUMAN_ATTENDING", preAssignSnap.assignedToId, []);
    return {
      success: true,
      reason: "ASSIGNED",
      selectedUserId: preAssignSnap.assignedToId,
      selectedUserName: null,
      evaluated: [],
    };
  }

  // "Manter dono do negócio" (departamento ou modal do inbox): decidido
  // ANTES de qualquer limpeza — o reassign abaixo apagaria o dono. Com ele,
  // o motor troca só o responsável da conversa (ver `deal-owner-scope.ts`).
  // Com modo explícito, o plano vem do modo: só a conversa (conversation_only,
  // unless_human) ou o responsável único (take_over).
  let ownershipPlan: OwnershipPlan | null = null;
  let keepDealOwner: boolean;
  if (input.ownershipMode) {
    ownershipPlan = await resolveOwnershipPlan({
      mode: input.ownershipMode,
      conversationId: input.conversationId,
      contactId: input.contactId ?? preAssignSnap?.contactId ?? null,
      dealId: input.dealId ?? null,
      departmentId: explicitDeptIds[0] ?? preAssignSnap?.departmentId ?? null,
    });
    keepDealOwner = ownershipPlan !== "take_over";
  } else {
    keepDealOwner = await resolveKeepDealOwner({
      conversationId: input.conversationId,
      contactId: input.contactId ?? preAssignSnap?.contactId ?? null,
      dealId: input.dealId ?? null,
      departmentId: explicitDeptIds[0] ?? preAssignSnap?.departmentId ?? null,
      override: input.keepDealOwner,
    });
  }
  const clearForRedistribution = async (args: {
    conversationId: string;
    contactId: string;
  }) => {
    if (keepDealOwner) {
      await assignConversationOnly({ conversationId: args.conversationId, userId: null });
      if (ownershipPlan === "unless_human") {
        await clearAiOwnersInScope({ contactId: args.contactId, dealId: input.dealId ?? null });
      }
      return;
    }
    await clearOwnershipForRedistribution(args);
  };

  // Passo "Tirar e redistribuir": só solta o responsável atual (ex.: o
  // consultor que vendeu) se houver alguém elegível no departamento do passo.
  // Sem ninguém, a conversa fica com quem está — não vira órfã nem vai para
  // uma fila que talvez não drene — e o passo segue pelo ramo "Não".
  if (
    input.reassign &&
    input.reassignOnlyIfEligible &&
    input.conversationId &&
    explicitDeptIds.length > 0
  ) {
    const pool = await getDistributionResponsibles({
      distributionType: input.distributionType ?? null,
      now: input.now,
      departmentIds: explicitDeptIds,
    });
    if (!pool.some((r) => r.eligible)) {
      const evaluatedPool = toSummary(pool);
      await writeLog(input, false, "NO_ELIGIBLE_RESPONSIBLE", null, evaluatedPool);
      return {
        success: false,
        reason: "NO_ELIGIBLE_RESPONSIBLE",
        selectedUserId: null,
        selectedUserName: null,
        evaluated: evaluatedPool,
      };
    }
  }

  // Idempotente: se a conversa já tem responsável (ex.: inbound acabou de
  // distribuir e a automação dispara execute_distribution de novo), não
  // reatribui — salvo `reassign` (handoff manual para departamento).
  // Antes de sair, cura deal/contato sem owner (pipeline "Sem responsável").
  if (input.conversationId && !input.reassign) {
    const already = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: { assignedToId: true, contactId: true, assignedVia: true },
    });
    if (already?.assignedToId) {
      // Por leads e o bloco "Atribuir responsável" não passam pela
      // reavaliação do motor inteligente (offline / expediente / fila).
      // Sem `reassign` explícito, o dono permanece.
      const assignedVia = (already as { assignedVia?: string | null }).assignedVia;
      if (assignedVia === "leads" || assignedVia === ASSIGN_OWNER_VIA) {
        const contactId = input.contactId ?? already.contactId ?? null;
        await resolvePendingFor(input.dealId, contactId, already.assignedToId);
        return {
          success: true,
          reason: "ASSIGNED",
          selectedUserId: already.assignedToId,
          selectedUserName: null,
          evaluated: [],
        };
      }
      const contactId = input.contactId ?? already.contactId ?? null;
      const check = await isAssigneeCurrentlyEligible(
        already.assignedToId,
        explicitDeptIds,
      );
      // Atendimento em curso não é redistribuído: almoço / offline / outro
      // departamento (08/set e 09/set/26). Sem reply, só o mismatch de
      // departamento é protegido quando o dono continua elegível org-wide.
      let keptInAttendance = false;
      if (!check.isAi) {
        const attendance = await getHumanAttendanceForConversation(
          input.conversationId,
        );
        let eligibleOutsideDepartment = check.eligible;
        if (
          !check.eligible &&
          !attendance?.hasHumanReply &&
          explicitDeptIds.length > 0
        ) {
          const orgWide = await isAssigneeCurrentlyEligible(
            already.assignedToId,
          );
          eligibleOutsideDepartment = orgWide.eligible;
        }
        keptInAttendance = shouldKeepAssigneeInAttendance({
          departmentScoped: explicitDeptIds.length > 0,
          eligibleInDepartment: check.eligible,
          eligibleOutsideDepartment,
          hasHumanReply: Boolean(attendance?.hasHumanReply),
          isAi: check.isAi,
        });
        if (keptInAttendance) {
          log.warn(
            {
              conversationId: input.conversationId,
              assignedToId: already.assignedToId,
              departamentoEsperado: explicitDeptIds,
              triggerSource: input.triggerSource,
            },
            "[distribution] redistribuição pulada — conversa em atendimento",
          );
          await writeLog(
            input,
            true,
            "KEPT_HUMAN_ATTENDING",
            already.assignedToId,
            [],
          );
        }
      }
      // O teto de fila barra lead NOVO; não tira de quem já é responsável.
      // Soltar o dono por fila cheia jogaria o ticket na fila de espera sem
      // ninguém elegível. Offline / fora do expediente seguem liberando.
      const keepHumanAssignee =
        !check.isAi &&
        (check.eligible ||
          keptInAttendance ||
          !shouldClearOwnershipOnIneligible(
            check.reason,
            check.blockedReasons,
          ));
      // IA nunca conta como distribuição humana bem-sucedida — limpa e segue.
      if (check.isAi && contactId) {
        await clearForRedistribution({
          conversationId: input.conversationId,
          contactId,
        });
      } else if (!keepHumanAssignee && contactId) {
        // Offline/indisponível herdado: limpa e segue redistribuição.
        await clearForRedistribution({
          conversationId: input.conversationId,
          contactId,
        });
      } else if (keepHumanAssignee) {
        if (keepDealOwner) {
          // Dono do negócio é outro de propósito: não "cura" para o atendente.
        } else if (contactId) {
          await syncOwnershipForContact(contactId);
        } else if (input.dealId) {
          const deal = await prisma.deal.findUnique({
            where: { id: input.dealId },
            select: { ownerId: true, contactId: true },
          });
          if (deal && !deal.ownerId) {
            await assignDealOwner(input.dealId, already.assignedToId);
          } else if (deal?.contactId) {
            await syncOwnershipForContact(deal.contactId);
          }
        }
        await resolvePendingFor(
          input.dealId,
          contactId,
          already.assignedToId,
        );
        return {
          success: true,
          reason: "ASSIGNED",
          selectedUserId: already.assignedToId,
          selectedUserName: null,
          evaluated: [],
        };
      }
    }
  }

  // Conversa sem assignee mas deal/contato já tem dono → espelha pro chat
  // antes de tentar redistribuir (evita "já tem owner no pipeline" + inbox vazio).
  // Com "manter dono do negócio" a conversa vai para o departamento, não
  // para o dono do negócio.
  if (!input.reassign && !keepDealOwner) {
    const contactId =
      input.contactId ??
      (input.conversationId
        ? (
            await prisma.conversation.findUnique({
              where: { id: input.conversationId },
              select: { contactId: true },
            })
          )?.contactId
        : null) ??
      (input.dealId
        ? (
            await prisma.deal.findUnique({
              where: { id: input.dealId },
              select: { contactId: true },
            })
          )?.contactId
        : null);
    if (contactId) {
      const healed = await syncOwnershipForContact(contactId);
      if (healed && input.conversationId) {
        const healCheck = await isAssigneeCurrentlyEligible(
          healed,
          explicitDeptIds,
        );
        const healKeep =
          !healCheck.isAi &&
          (healCheck.eligible ||
            !shouldClearOwnershipOnIneligible(
              healCheck.reason,
              healCheck.blockedReasons,
            ));
        if (!healKeep) {
          await clearForRedistribution({
            conversationId: input.conversationId,
            contactId,
          });
        } else {
          const again = await prisma.conversation.findUnique({
            where: { id: input.conversationId },
            select: { assignedToId: true },
          });
          if (again?.assignedToId) {
            await resolvePendingFor(
              input.dealId,
              contactId,
              again.assignedToId,
            );
            return {
              success: true,
              reason: "ASSIGNED",
              selectedUserId: again.assignedToId,
              selectedUserName: null,
              evaluated: [],
            };
          }
        }
      }
    }
  }

  // Handoff: libera o responsável atual antes de redistribuir — se ninguém
  // estiver elegível, o lead fica na fila de espera (sem dono antigo).
  if (input.reassign && input.conversationId) {
    const conv = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: { assignedToId: true, contactId: true },
    });
    const contactId = conv?.contactId ?? input.contactId ?? null;
    if (conv?.assignedToId) {
      await prisma.$transaction(async (tx) => {
        await tx.conversation.update({
          where: { id: input.conversationId! },
          data: { assignedToId: null },
          select: { id: true },
        });
        // "Manter dono do negócio": solta só a conversa.
        if (contactId && !keepDealOwner) {
          await tx.contact.update({
            where: { id: contactId },
            data: { assignedToId: null },
          });
          await tx.deal.updateMany({
            where: { contactId, status: "OPEN" },
            data: { ownerId: null },
          });
        }
      });
      if (ownershipPlan === "unless_human") {
        await clearAiOwnersInScope({ contactId, dealId: input.dealId ?? null });
      }
    } else if (contactId && keepDealOwner && ownershipPlan === "unless_human") {
      await clearAiOwnersInScope({ contactId, dealId: input.dealId ?? null });
    } else if (contactId && !keepDealOwner) {
      // A conversa já chegou sem responsável — o handoff acadêmico limpa
      // `assignedToId` antes de chamar o motor. Nesse caminho contato/deal
      // ainda apontavam para o usuário IA: com fila cheia o lead ia para a
      // espera com a IA como dono no pipeline e o `syncOwnership` seguinte
      // devolvia o card para a aba Agente IA. Só limpa quando o dono é IA;
      // dono humano continua preservado para o motor decidir.
      const contact = await prisma.contact.findUnique({
        where: { id: contactId },
        select: { assignedTo: { select: { type: true } } },
      });
      if (contact?.assignedTo?.type === "AI") {
        await prisma.$transaction(async (tx) => {
          await tx.contact.update({
            where: { id: contactId },
            data: { assignedToId: null },
          });
          await tx.deal.updateMany({
            where: { contactId, status: "OPEN" },
            data: { ownerId: null },
          });
        });
      }
    }
  }

  let responsibles;
  let departmentScoped = false;
  if (explicitDeptIds.length > 0) {
    // Marca a conversa com o 1º departamento (contexto/inbox); o pool
    // de elegíveis usa TODOS os IDs selecionados.
    // Só grava se o departamento muda: o handoff já fixa o mesmo
    // departamento antes de chamar o motor, e todo `update` renova
    // `updatedAt` (ordem do Inbox/Kanban) mesmo sem mudança.
    if (
      input.conversationId &&
      preAssignSnap?.departmentId !== explicitDeptIds[0]
    ) {
      await prisma.conversation.update({
        where: { id: input.conversationId },
        data: { departmentId: explicitDeptIds[0]! },
        select: { id: true },
      });
      const { logConversationDepartmentChange } = await import(
        "@/services/conversation-department-event"
      );
      await logConversationDepartmentChange({
        conversationId: input.conversationId,
        contactId: preAssignSnap?.contactId ?? input.contactId ?? null,
        fromDepartmentId: preAssignSnap?.departmentId ?? null,
        toDepartmentId: explicitDeptIds[0]!,
        fromAssigneeId: preAssignSnap?.assignedToId ?? null,
      });
    }
    responsibles = await getDistributionResponsibles({
      distributionType: input.distributionType ?? null,
      now: input.now,
      departmentIds: explicitDeptIds,
    });
    departmentScoped = true;
  } else {
    // Distribuição por departamento (flag por depto). A org usa o recurso mas
    // este lead não está num departamento habilitado (ou sem departamento) →
    // não distribui (fallback = fila), respeitando a fronteira do departamento.
    const deptScope = await resolveDepartmentScope(input);
    if (deptScope.mode === "blocked") {
      await writeLog(input, false, "NO_DEPARTMENT", null, []);
      await enqueuePending(input);
      await emitDistributionEvent(input, false, "NO_DEPARTMENT", null, null, null);
      return {
        success: false,
        reason: "NO_DEPARTMENT",
        selectedUserId: null,
        selectedUserName: null,
        evaluated: [],
      };
    }

    departmentScoped = deptScope.mode === "department";
    responsibles = await getDistributionResponsibles({
      distributionType: input.distributionType ?? null,
      now: input.now,
      departmentId: deptScope.mode === "department" ? deptScope.departmentId : null,
      strictUntypedPool: deptScope.mode === "org-wide",
    });
  }
  let evaluated = toSummary(responsibles);
  let eligible = responsibles.filter((r) => r.eligible);

  // Fallback org-wide: um departamento sem NINGUÉM elegível (offline / fila
  // cheia / sem membros) prendia o lead na fila para sempre — mesmo havendo
  // consultores elegíveis em outros departamentos. Nos gatilhos de SISTEMA
  // (drenagem/reprocess/inbound) o departamento é preferência, não prisão:
  // se vazio, tenta todos os elegíveis antes de enfileirar.
  if (eligible.length === 0 && input.allowOrgWideFallback && departmentScoped) {
    const orgWide = await getDistributionResponsibles({
      distributionType: input.distributionType ?? null,
      now: input.now,
      strictUntypedPool: true,
    });
    const orgEligible = orgWide.filter((r) => r.eligible);
    if (orgEligible.length > 0) {
      responsibles = orgWide;
      evaluated = toSummary(orgWide);
      eligible = orgEligible;
    }
  }

  if (eligible.length === 0) {
    // Ninguém elegível: não força atribuição. Registra no log E enfileira o
    // lead na fila de espera, para redistribuir quando alguém ficar ONLINE.
    await writeLog(input, false, "NO_ELIGIBLE_RESPONSIBLE", null, evaluated);
    await enqueuePending(input);
    await emitDistributionEvent(
      input,
      false,
      "NO_ELIGIBLE_RESPONSIBLE",
      null,
      null,
      null,
    );
    return {
      success: false,
      reason: "NO_ELIGIBLE_RESPONSIBLE",
      selectedUserId: null,
      selectedUserName: null,
      evaluated,
    };
  }

  const selected = selectResponsible(eligible);

  // Atribui o owner. Quando veio um dealId explícito, usa-o. Quando veio só
  // contactId (ex.: automação manual disparada pela conversa), resolvemos o
  // negócio ABERTO do contato e atribuímos TAMBÉM o deal — senão o lead
  // aparece "Sem responsável" no pipeline. assignDealOwner já propaga para
  // contato e conversas; sem deal aberto, propagamos direto.
  let assignedDealId: string | null = input.dealId ?? null;
  if (ownershipPlan && input.conversationId) {
    // Modo explícito: um caminho só, com compare-and-set na conversa e o
    // evento de cada troca na mesma transação.
    const applied = await assignWithOwnership({
      plan: ownershipPlan,
      mode: input.ownershipMode!,
      conversationId: input.conversationId,
      userId: selected.userId,
      contactId: input.contactId ?? preAssignSnap?.contactId ?? null,
      dealId: input.dealId ?? null,
      origin: input.triggerSource === "AI_AGENT" ? "ai_handoff" : "distribution",
      ownershipOrigin: input.ownershipOrigin ?? originFromTriggerSource(input.triggerSource),
      ifAiAttending: input.ifAiAttending,
    });
    if (applied.status === "kept_ai") {
      await writeProtectedLogOnce(input);
      return {
        success: false,
        reason: AI_ATTENDING_PROTECTED,
        selectedUserId: null,
        selectedUserName: null,
        evaluated,
      };
    }
    if (applied.status === "kept_human" && applied.humanUserId) {
      await resolvePendingForConversation(input.conversationId, applied.humanUserId);
      await writeLog(input, true, "KEPT_HUMAN_ATTENDING", applied.humanUserId, evaluated);
      return {
        success: true,
        reason: "ASSIGNED",
        selectedUserId: applied.humanUserId,
        selectedUserName: null,
        evaluated,
      };
    }
  } else if (keepDealOwner && input.conversationId) {
    // "Manter dono do negócio": o escolhido atende só a conversa; negócio
    // e contato continuam com o dono humano de antes.
    await assignConversationOnly({
      conversationId: input.conversationId,
      userId: selected.userId,
    });
  } else if (input.dealId) {
    await assignDealOwner(input.dealId, selected.userId);
  } else if (input.contactId) {
    const contactId = input.contactId;
    const openDeals = await prisma.deal.findMany({
      where: { contactId, status: "OPEN" },
      select: { id: true },
      take: 2,
    });
    if (openDeals.length === 1) {
      assignedDealId = openDeals[0]!.id;
      await assignDealOwner(openDeals[0]!.id, selected.userId);
    } else if (openDeals.length > 1) {
      const synced = await prisma.$transaction((tx) =>
        assignOwnerToContactClusterTx(tx, {
          userId: selected.userId,
          contactId,
        }),
      );
      assignedDealId = synced.dealIds[0] ?? null;
      await invalidateBoardsForPipelines(synced.pipelineIds);
    } else {
      await prisma.$transaction((tx) =>
        propagateOwnerToContactAndChat(tx, contactId, selected.userId),
      );
    }
  } else if (input.conversationId) {
    // Fallback: só conversationId — atribui o chat direto (e o deal aberto
    // do contato, se houver) para não "sucesso" sem dono após reassign.
    await prisma.conversation.update({
      where: { id: input.conversationId },
      data: { assignedToId: selected.userId },
    });
    const conv = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: { contactId: true },
    });
    if (conv?.contactId) {
      const openDeals = await prisma.deal.findMany({
        where: { contactId: conv.contactId, status: "OPEN" },
        select: { id: true },
        take: 2,
      });
      if (openDeals.length === 1) {
        assignedDealId = openDeals[0]!.id;
        await assignDealOwner(openDeals[0]!.id, selected.userId);
      } else if (openDeals.length > 1) {
        const synced = await prisma.$transaction((tx) =>
          assignOwnerToContactClusterTx(tx, {
            userId: selected.userId,
            contactId: conv.contactId,
          }),
        );
        assignedDealId = synced.dealIds[0] ?? null;
        await invalidateBoardsForPipelines(synced.pipelineIds);
      } else {
        await prisma.$transaction((tx) =>
          propagateOwnerToContactAndChat(tx, conv.contactId!, selected.userId),
        );
      }
    }
  }

  const orgId = getOrgIdOrThrow();
  await prisma.distributionResponsible.upsert({
    where: {
      organizationId_userId: { organizationId: orgId, userId: selected.userId },
    },
    update: { lastExecutionAt: new Date() },
    create: {
      organizationId: orgId,
      userId: selected.userId,
      lastExecutionAt: new Date(),
    },
  });

  await resolvePendingFor(input.dealId, input.contactId, selected.userId);
  await writeLog(input, true, "ASSIGNED", selected.userId, evaluated);
  await emitDistributionEvent(
    input,
    true,
    "ASSIGNED",
    selected.userId,
    selected.name,
    assignedDealId,
  );

  // Handoff acadêmico / drenagem da fila → estágio "Em Atendimento".
  // Await: o card precisa estar no funil operacional assim que o consultor
  // humano for responsável (fire-and-forget perdia corridas com o inbox).
  let selectedIsHuman = false;
  try {
    const assigneeType = await prisma.user.findUnique({
      where: { id: selected.userId },
      select: { type: true },
    });
    selectedIsHuman = assigneeType?.type === "HUMAN";
  } catch {
    selectedIsHuman = false;
  }

  // Saudação pós-distribuição (`lead_distributed`): HUMAN assumindo vindo
  // de IA/null. Não re-dispara em handoff humano→humano.
  //
  // Fora da janela Meta 24h a saudação em texto livre falha (131047) e marca
  // hasError — típico após disparo HSM em ticket antigo. Sem inbound recente
  // NÃO dispara a automação; o cliente reabre a janela ao responder o template.
  const priorWasHuman = preAssignSnap?.assigneeType === "HUMAN";
  let sessionOpenForFreeText = true;
  if (input.conversationId) {
    const conv = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: {
        id: true,
        contactId: true,
        channel: true,
        channelId: true,
        lastInboundAt: true,
      },
    });
    sessionOpenForFreeText = conv
      ? (await getConversationSession(conv)).active
      : false;
  }
  const shouldFireLeadDistributed =
    selectedIsHuman && !priorWasHuman && sessionOpenForFreeText;

  if (shouldFireLeadDistributed) {
    const contactId =
      input.contactId ?? preAssignSnap?.contactId ?? null;
    const departmentId =
      input.departmentId ??
      explicitDeptIds[0] ??
      preAssignSnap?.departmentId ??
      null;
    if (contactId) {
      const { fireTrigger } = await import("@/services/automation-triggers");
      fireTrigger("lead_distributed", {
        contactId,
        dealId: assignedDealId ?? input.dealId ?? undefined,
        data: {
          conversationId: input.conversationId ?? undefined,
          departmentId: departmentId ?? undefined,
          assignedToId: selected.userId,
          assignedToName: selected.name,
          triggerSource: input.triggerSource,
        },
      }).catch((err) =>
        log.warn(
          { err: err instanceof Error ? err.message : err },
          "[distribution] fireTrigger lead_distributed",
        ),
      );
    }
  } else if (selectedIsHuman && !priorWasHuman && !sessionOpenForFreeText) {
    log.info(
      {
        conversationId: input.conversationId ?? null,
        triggerSource: input.triggerSource,
        selectedUserId: selected.userId,
      },
      "[distribution] skip lead_distributed — sessão 24h fechada",
    );
  }

  return {
    success: true,
    reason: "ASSIGNED",
    selectedUserId: selected.userId,
    selectedUserName: selected.name,
    evaluated,
  };
}

/**
 * Simulação ("Testar distribuição"): faz a MESMA avaliação/seleção, mas NÃO
 * atribui, NÃO atualiza `lastExecutionAt` e NÃO grava log. Retorna o
 * diagnóstico completo + a escolha prevista.
 */
export async function simulateDistribution(
  input: Omit<ExecuteDistributionInput, "triggerSource">,
): Promise<DistributionResult> {
  if (!(await hasOrganizationWidget("smart_distribution"))) {
    return {
      success: false,
      reason: "SMART_DISTRIBUTION_NOT_ENABLED",
      selectedUserId: null,
      selectedUserName: null,
      evaluated: [],
    };
  }

  if (!(await isDistributionEnabled())) {
    return {
      success: false,
      reason: "DISTRIBUTION_DISABLED",
      selectedUserId: null,
      selectedUserName: null,
      evaluated: [],
    };
  }

  // Simulação: escopa ao departamento apenas quando resolvido para um depto
  // habilitado; caso contrário simula org-wide (o "testar" genérico não tem
  // lead atrelado, então não bloqueia).
  const deptScope = await resolveDepartmentScope(input);

  const responsibles = await getDistributionResponsibles({
    distributionType: input.distributionType ?? null,
    now: input.now,
    departmentId: deptScope.mode === "department" ? deptScope.departmentId : null,
  });
  const evaluated = toSummary(responsibles);
  const eligible = responsibles.filter((r) => r.eligible);

  if (eligible.length === 0) {
    return {
      success: false,
      reason: "NO_ELIGIBLE_RESPONSIBLE",
      selectedUserId: null,
      selectedUserName: null,
      evaluated,
    };
  }

  const selected = selectResponsible(eligible);
  return {
    success: true,
    reason: "ASSIGNED",
    selectedUserId: selected.userId,
    selectedUserName: selected.name,
    evaluated,
  };
}
