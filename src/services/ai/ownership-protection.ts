/**
 * Responsabilidade da conversa: agente de IA que conduz o atendimento não é
 * tirado dele por origem automática.
 *
 * Causa tratada (sistêmica, não de uma automação): a distribuição trata o
 * agente de IA como "não é dono" (`shouldKeepAssigneeInAttendance` devolve
 * `false` se `isAi`; `isAssigneeCurrentlyEligible` devolve
 * `AI_NOT_HUMAN_DISTRIBUTION`; o modo por leads redistribui por cima). Qualquer
 * caminho automático que chame a distribuição ou troque o responsável tirava a
 * conversa do agente no meio do atendimento.
 *
 * Aqui há UM predicado e UM guarda, aplicados nos gargalos onde a posse é
 * trocada (motores de distribuição, aplicação de posse, passos de automação
 * que entregam a conversa), nunca em cada automação.
 *
 * Chave por organização `ai.ownershipProtection` (mesmo padrão de leitura e
 * cache de `ai.automationPrecedence`):
 *  - `off` : padrão. Nada muda (nenhuma consulta além da leitura da chave).
 *  - `on`  : origem automática (automação, sistema/drenagem) não tira a
 *            conversa de um agente que a conduz.
 *
 * "Conversa sob responsabilidade legítima da IA" (todas as condições):
 *  1. conversa aberta, cujo responsável é usuário do tipo IA com agente ativo;
 *  2. o atendimento por IA da organização está ligado (`ai.newAttendanceEnabled`);
 *  3. o estado da conversa (`ai_simple_conversation_states`) não está com
 *     pessoa e nenhuma pessoa respondeu por último;
 *  4. o agente não pediu transferência (pendência `AI_AGENT`/`MANUAL` na fila);
 *  5. o agente está de fato conduzindo: respondeu nesta conversa
 *     (mensagem `authorType = bot`) ou há turno em curso;
 *  6. o agente não está em falha nem em silêncio: o último turno não falhou
 *     sem resposta depois, e a última mensagem do cliente não ficou sem
 *     nenhuma saída além do limite da varredura de segurança (mesmo critério
 *     do `stuck-inbound`). Cliente nunca fica preso com agente morto.
 *
 * Origens que passam sempre (sem consultar nada): agente de IA (handoff e
 * ferramenta de distribuição, inclusive a varredura que o solta por silêncio),
 * pessoa na tela (atribuir, transferir, assumir, em massa) e encerramento.
 * Passo de automação com `ifAiAttending: "take"` também passa.
 *
 * Erro de leitura = não protege (volta ao comportamento de antes). Nada aqui
 * grava texto do cliente: só códigos, ids e contagens.
 */
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import { exitMarkActive, readGatewayState } from "@/services/ai-gateway/conv-state";

const log = getLogger("ai.ownership-protection");

export const OWNERSHIP_PROTECTION_KEY = "ai.ownershipProtection";
/** Mesma chave do kill switch de atendimento (`attendance-gate.ts`), lida por organização explícita. */
const AI_ATTENDANCE_SETTING_KEY = "ai.newAttendanceEnabled";

export type OwnershipProtection = "off" | "on";
export const OWNERSHIP_PROTECTIONS: readonly OwnershipProtection[] = ["off", "on"];

/** Código devolvido pelos motores e passos quando a proteção barra. */
export const AI_ATTENDING_PROTECTED = "AI_ATTENDING_PROTECTED" as const;

/** Motivo legível gravado no log do passo, na distribuição e no registro estruturado. */
export const AI_ATTENDING_PROTECTED_MESSAGE =
  "Conversa em atendimento por agente de IA: o responsável não foi trocado (proteção da organização ligada; para tirar do agente, escolha “Tirar do agente de IA” no passo)";

/**
 * Quem pediu a troca de responsável.
 *  - `automation` / `system`: automático, sujeito à proteção.
 *  - `person` / `ai_agent` / `close`: autorizados.
 */
export type OwnershipOrigin = "automation" | "system" | "person" | "ai_agent" | "close";

const AUTHORIZED_ORIGINS: ReadonlySet<OwnershipOrigin> = new Set(["person", "ai_agent", "close"]);

/** Origem de uma chamada ao motor de distribuição pelo `triggerSource` dela. */
export function originFromTriggerSource(source: string | null | undefined): OwnershipOrigin {
  switch (source) {
    case "AI_AGENT":
      return "ai_agent";
    case "MANUAL":
    case "SIMULATION":
      return "person";
    case "AUTOMATION":
      return "automation";
    default:
      return "system";
  }
}

/** Opção do passo da automação: `take` tira do agente de propósito; ausente = mantém. */
export type IfAiAttending = "keep" | "take";

export function parseIfAiAttending(raw: unknown): IfAiAttending {
  return raw === "take" ? "take" : "keep";
}

export function parseOwnershipProtection(raw: string | null | undefined): OwnershipProtection {
  const v = (raw ?? "").trim().toLowerCase();
  return (OWNERSHIP_PROTECTIONS as readonly string[]).includes(v) ? (v as OwnershipProtection) : "off";
}

const MODE_CACHE_TTL_MS = 15_000;
const modeCache = new Map<string, { at: number; mode: OwnershipProtection }>();

/** Só para testes. */
export function resetOwnershipProtectionCache(): void {
  modeCache.clear();
}

/** Lê a política da organização. Qualquer erro ou valor inválido = `off`. */
export async function readOwnershipProtection(organizationId: string | null | undefined): Promise<OwnershipProtection> {
  if (!organizationId) return "off";
  const hit = modeCache.get(organizationId);
  const now = Date.now();
  if (hit && now - hit.at < MODE_CACHE_TTL_MS) return hit.mode;
  try {
    const row = await prismaBase.organizationSetting.findFirst({
      where: { organizationId, key: OWNERSHIP_PROTECTION_KEY },
      select: { value: true },
    });
    const mode = parseOwnershipProtection(row?.value ?? null);
    modeCache.set(organizationId, { at: now, mode });
    return mode;
  } catch {
    return "off";
  }
}

/**
 * Sem nenhuma saída depois da mensagem do cliente por este tempo, o agente conta
 * como em silêncio. Mesmo valor de `STUCK_INBOUND_MS` (`stuck-inbound-distribution.ts`),
 * a varredura que solta o cliente preso; um teste confere a igualdade.
 */
export const AI_SILENCE_THRESHOLD_MS = 15 * 60 * 1000;
/** Turno acumulando ou em processamento há mais que isto está morto (o varredor o reclama ou expira). */
export const AI_TURN_ALIVE_MS = 10 * 60 * 1000;

/** Código que o turno grava quando a transferência pedida falhou (`ai-v2/handoff-outcome.ts`, `HANDOFF_FAILED`). */
const HANDOFF_FAILED_CODE = "handoff_failed";

const ACTIVE_TURN_STATUSES = ["RECEIVING", "STABILIZING", "READY", "PROCESSING"] as const;

export type AiResponsibilityReason =
  | "conducting_replied"
  | "conducting_turn"
  | "conversation_not_found"
  | "conversation_closed"
  | "not_ai_owner"
  | "agent_inactive"
  | "attendance_disabled"
  | "state_with_person"
  | "person_replied"
  | "transfer_requested"
  | "not_started"
  | "agent_failed"
  | "agent_silent"
  | "client_departed"
  | "handoff_failed";

export type AiResponsibility = {
  underAi: boolean;
  reason: AiResponsibilityReason;
  agentUserId: string | null;
};

type ConversationRow = {
  id: string;
  organizationId: string;
  status: string;
  assignedToId: string | null;
  lastInboundAt: Date | null;
  assignedTo: { type: string; aiAgentConfig: { active: boolean } | null } | null;
};

const no = (reason: AiResponsibilityReason, agentUserId: string | null = null): AiResponsibility => ({
  underAi: false,
  reason,
  agentUserId,
});

/**
 * O PREDICADO. Conversa sob responsabilidade legítima da IA? Só leitura.
 * Lança em erro de banco: quem decide o que fazer é o guarda (que não protege).
 */
export async function evaluateAiResponsibility(
  conversationId: string,
  opts?: { now?: Date },
): Promise<AiResponsibility> {
  const now = opts?.now ?? new Date();
  const conv = (await prismaBase.conversation.findUnique({
    where: { id: conversationId },
    select: {
      id: true,
      organizationId: true,
      status: true,
      assignedToId: true,
      lastInboundAt: true,
      assignedTo: { select: { type: true, aiAgentConfig: { select: { active: true } } } },
    },
  })) as ConversationRow | null;
  if (!conv) return no("conversation_not_found");
  if (conv.status === "RESOLVED") return no("conversation_closed");
  const agentUserId = conv.assignedToId;
  if (!agentUserId || conv.assignedTo?.type !== "AI") return no("not_ai_owner");
  if (conv.assignedTo.aiAgentConfig?.active !== true) return no("agent_inactive", agentUserId);

  const org = conv.organizationId;
  const gate = await prismaBase.organizationSetting.findFirst({
    where: { organizationId: org, key: AI_ATTENDANCE_SETTING_KEY },
    select: { value: true },
  });
  if (String(gate?.value ?? "").trim().toLowerCase() !== "true") return no("attendance_disabled", agentUserId);

  // Estado da conversa: com pessoa (ou encerrado) não é do agente.
  const state = (await prismaBase.aISimpleConversationState.findUnique({
    where: { conversationId },
    select: { owner: true, stage: true, humanActive: true, collectedVariables: true },
  })) as { owner: string; stage: string; humanActive: boolean; collectedVariables?: unknown } | null;
  if (state && (state.humanActive || state.owner === "pessoa" || state.owner === "ninguem" || state.stage === "closed")) {
    return no("state_with_person", agentUserId);
  }
  // Cliente se despediu (marca do gateway) e não escreveu depois: o agente não está conduzindo.
  // Volta a valer sozinha quando o cliente escreve de novo (`exitMarkActive` olha `lastInboundAt`).
  // A marca de espaço (`space`) não entra aqui: a pessoa não saiu e o agente segue conduzindo.
  const exit = state ? readGatewayState(state.collectedVariables).exit : null;
  if (exit?.kind === "farewell" && exitMarkActive(exit, conv.lastInboundAt)) {
    return no("client_departed", agentUserId);
  }

  // O agente pediu transferência (ou uma pessoa mandou para a fila): a conversa está saindo dele.
  const requested = await prismaBase.distributionPending.findFirst({
    where: {
      organizationId: org,
      status: "PENDING",
      triggerSource: { in: ["AI_AGENT", "MANUAL"] },
      conversationId,
    },
    select: { id: true },
  });
  if (requested) return no("transfer_requested", agentUserId);

  const lastOut = (await prismaBase.message.findFirst({
    where: { conversationId, direction: "out", isPrivate: false, messageType: { not: "note" } },
    orderBy: { createdAt: "desc" },
    select: { authorType: true, createdAt: true },
  })) as { authorType: string; createdAt: Date } | null;
  if (lastOut?.authorType === "human") return no("person_replied", agentUserId);

  // Transferência pedida pelo agente que falhou: o último registro de turno traz o código
  // `handoff_failed` e o cliente não escreveu depois. O agente pediu para sair: não protege.
  const lastLog = (await prismaBase.aISimpleTurnLog.findFirst({
    where: { conversationId },
    orderBy: { createdAt: "desc" },
    select: { error: true, createdAt: true },
  })) as { error: string | null; createdAt: Date } | null;
  if (
    lastLog?.error?.startsWith(HANDOFF_FAILED_CODE) &&
    (!conv.lastInboundAt || conv.lastInboundAt.getTime() <= lastLog.createdAt.getTime())
  ) {
    return no("handoff_failed", agentUserId);
  }

  const aliveSince = new Date(now.getTime() - AI_TURN_ALIVE_MS);
  const activeTurn = await prismaBase.conversationTurn.findFirst({
    where: { conversationId, status: { in: [...ACTIVE_TURN_STATUSES] }, updatedAt: { gt: aliveSince } },
    select: { id: true },
  });

  if (!activeTurn) {
    // Falha: o último turno terminou em erro e o agente não falou depois.
    const lastTurn = (await prismaBase.conversationTurn.findFirst({
      where: { conversationId },
      orderBy: { createdAt: "desc" },
      select: { status: true, updatedAt: true },
    })) as { status: string; updatedAt: Date } | null;
    if (lastTurn?.status === "FAILED" && !(lastOut && lastOut.createdAt > lastTurn.updatedAt)) {
      return no("agent_failed", agentUserId);
    }
    // Silêncio: mensagem do cliente sem nenhuma saída além do limite.
    if (
      conv.lastInboundAt &&
      now.getTime() - conv.lastInboundAt.getTime() > AI_SILENCE_THRESHOLD_MS &&
      !(lastOut && lastOut.createdAt >= conv.lastInboundAt)
    ) {
      return no("agent_silent", agentUserId);
    }
  }

  if (activeTurn) return { underAi: true, reason: "conducting_turn", agentUserId };

  const replied = await prismaBase.message.findFirst({
    where: { conversationId, direction: "out", authorType: "bot", isPrivate: false },
    select: { id: true },
  });
  if (replied) return { underAi: true, reason: "conducting_replied", agentUserId };
  return no("not_started", agentUserId);
}

export type OwnershipGuardInput = {
  organizationId?: string | null;
  conversationId?: string | null;
  contactId?: string | null;
  dealId?: string | null;
  origin: OwnershipOrigin;
  ifAiAttending?: IfAiAttending | null;
};

export type OwnershipGuardResult =
  | { blocked: false }
  | {
      blocked: true;
      code: typeof AI_ATTENDING_PROTECTED;
      message: string;
      conversationId: string;
      agentUserId: string | null;
      reason: AiResponsibilityReason;
    };

const MAX_CONVERSATIONS_PER_TARGET = 5;

/** Conversas abertas do contato (ou do contato do negócio) que têm agente de IA como responsável. */
async function aiOwnedConversationIds(args: {
  organizationId: string;
  contactId?: string | null;
  dealId?: string | null;
}): Promise<string[]> {
  let contactId = args.contactId ?? null;
  if (!contactId && args.dealId) {
    const deal = await prismaBase.deal.findUnique({ where: { id: args.dealId }, select: { contactId: true } });
    contactId = deal?.contactId ?? null;
  }
  if (!contactId) return [];
  const rows = (await prismaBase.conversation.findMany({
    where: {
      organizationId: args.organizationId,
      contactId,
      status: { not: "RESOLVED" },
      assignedTo: { is: { type: "AI" } },
    },
    select: { id: true },
    take: MAX_CONVERSATIONS_PER_TARGET,
  })) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

async function resolveOrganizationId(input: OwnershipGuardInput): Promise<string | null> {
  if (input.organizationId) return input.organizationId;
  try {
    const { getOrgIdOrNull } = await import("@/lib/request-context");
    const fromCtx = getOrgIdOrNull();
    if (fromCtx) return fromCtx;
  } catch {
    /* sem contexto */
  }
  if (input.conversationId) {
    const c = await prismaBase.conversation.findUnique({ where: { id: input.conversationId }, select: { organizationId: true } });
    if (c?.organizationId) return c.organizationId;
  }
  return null;
}

/**
 * O GUARDA, único ponto de decisão. Chame no gargalo, antes de qualquer efeito.
 * Não barra: origem autorizada, passo com `take`, chave da organização desligada,
 * conversa que não está sob responsabilidade legítima da IA, qualquer erro.
 */
export async function guardAutomaticOwnershipChange(input: OwnershipGuardInput): Promise<OwnershipGuardResult> {
  if (AUTHORIZED_ORIGINS.has(input.origin)) return { blocked: false };
  if (input.ifAiAttending === "take") return { blocked: false };
  try {
    const organizationId = await resolveOrganizationId(input);
    if ((await readOwnershipProtection(organizationId)) !== "on" || !organizationId) return { blocked: false };

    const ids = input.conversationId
      ? [input.conversationId]
      : await aiOwnedConversationIds({ organizationId, contactId: input.contactId, dealId: input.dealId });
    for (const id of ids) {
      const verdict = await evaluateAiResponsibility(id);
      if (verdict.underAi) {
        log.info(
          {
            event: "ownership_protection_blocked",
            conversationId: id,
            agentUserId: verdict.agentUserId,
            origin: input.origin,
            reason: verdict.reason,
          },
          "[ownership-protection] troca de responsável barrada: agente de IA conduz a conversa",
        );
        return {
          blocked: true,
          code: AI_ATTENDING_PROTECTED,
          message: AI_ATTENDING_PROTECTED_MESSAGE,
          conversationId: id,
          agentUserId: verdict.agentUserId,
          reason: verdict.reason,
        };
      }
    }
    return { blocked: false };
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "[ownership-protection] falha ao avaliar; segue como se a proteção estivesse desligada",
    );
    return { blocked: false };
  }
}
