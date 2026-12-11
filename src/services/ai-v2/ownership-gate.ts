/**
 * Posse da conversa, conferida na hora (D2).
 *
 * Antes desta conferência a última checagem antes das ações do turno era a
 * posse do TURNO na fila (`ownsTurn`), que não diz nada sobre quem é o
 * responsável pela CONVERSA. Uma pessoa que assumia durante a chamada ao
 * modelo (p99 de 20 s) via a IA mover etapa, gravar campo, agendar e encerrar.
 *
 * Aqui a posse é lida do banco, sem cache, imediatamente antes de CADA efeito
 * (envio, ação, transferência, encerramento, gravação de campo, agendamento).
 * Perdeu a posse: o efeito não acontece e o motivo vai para o registro.
 *
 * Falha de leitura NÃO libera: sem confirmar a posse, o efeito não acontece.
 */

import { prisma } from "@/lib/prisma";
import { isAiAttendanceEnabledFresh } from "@/services/ai/attendance-gate";

export type OwnershipLoss =
  /** Sem responsável (a conversa foi para a fila ou foi liberada). */
  | "unassigned"
  /** Outro responsável (pessoa, departamento ou outro agente). */
  | "assignee_changed"
  /** Uma pessoa respondeu ao cliente depois que o turno começou. */
  | "human_replied_during_run"
  /** O interruptor de atendimento da IA foi desligado. */
  | "ai_disabled"
  /** O turno foi retomado por outro processo. */
  | "turn_reclaimed"
  /** Não deu para confirmar a posse (falha de leitura). */
  | "unverified";

export type OwnershipCheck = { ok: true } | { ok: false; reason: OwnershipLoss };

type ConversationRow = { assignedToId?: string | null } | null;

/**
 * Lê a posse da conversa sem cache: responsável, resposta humana depois do
 * início do turno e interruptor. `since` é o início do turno.
 */
export async function readConversationOwnership(args: {
  conversationId: string;
  agentUserId: string;
  /** Início do turno. Sem ele não se confere a resposta humana (só responsável e interruptor). */
  since?: Date;
}): Promise<OwnershipCheck> {
  try {
    const db = prisma as unknown as {
      conversation: { findUnique: (a: unknown) => Promise<ConversationRow> };
      message: { findFirst: (a: unknown) => Promise<{ id: string } | null> };
    };
    const conv = await db.conversation.findUnique({ where: { id: args.conversationId }, select: { assignedToId: true } });
    if (!conv) return { ok: false, reason: "unverified" };
    if (!conv.assignedToId) return { ok: false, reason: "unassigned" };
    if (conv.assignedToId !== args.agentUserId) return { ok: false, reason: "assignee_changed" };
    if (args.since) {
      const humanOut = await db.message.findFirst({
        where: {
          conversationId: args.conversationId,
          direction: "out",
          authorType: "human",
          // Mensagem de agente de IA gravada como "human" (padrão do schema) não é pessoa.
          // Mensagem de agente de IA gravada como "human" (padrão do schema) não é pessoa.
          aiAgentUserId: null,
          isPrivate: false,
          createdAt: { gte: args.since },
        },
        select: { id: true },
      });
      if (humanOut) return { ok: false, reason: "human_replied_during_run" };
    }
    if (!(await isAiAttendanceEnabledFresh())) return { ok: false, reason: "ai_disabled" };
    return { ok: true };
  } catch {
    return { ok: false, reason: "unverified" };
  }
}

/**
 * Conversa na fila (sem responsável): confere que continua sem responsável (ou
 * com o próprio agente) antes de um efeito da IA, como resolver. Falha de leitura
 * não libera.
 */
export async function readConversationStillUnclaimed(args: { conversationId: string; agentUserId: string }): Promise<OwnershipCheck> {
  try {
    const db = prisma as unknown as { conversation: { findUnique: (a: unknown) => Promise<ConversationRow> } };
    const conv = await db.conversation.findUnique({ where: { id: args.conversationId }, select: { assignedToId: true } });
    if (!conv) return { ok: false, reason: "unverified" };
    if (conv.assignedToId && conv.assignedToId !== args.agentUserId) return { ok: false, reason: "assignee_changed" };
    return { ok: true };
  } catch {
    return { ok: false, reason: "unverified" };
  }
}

/** Motivo de perda de posse → texto curto do rastro (sem dado do cliente). */
export function ownershipLossText(reason: OwnershipLoss): string {
  switch (reason) {
    case "unassigned": return "a conversa ficou sem responsável";
    case "assignee_changed": return "outro responsável assumiu a conversa";
    case "human_replied_during_run": return "uma pessoa respondeu ao cliente durante o turno";
    case "ai_disabled": return "o atendimento da IA foi desligado";
    case "turn_reclaimed": return "o turno foi retomado por outro processo";
    case "unverified": return "não foi possível confirmar a posse da conversa";
  }
}
