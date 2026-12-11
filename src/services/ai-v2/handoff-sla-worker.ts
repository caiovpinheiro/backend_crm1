/**
 * Alerta de prazo da transferência (opcional, DESLIGADO por padrão).
 *
 * Com `handoff.slaAlert { minutes, notify }` na config do agente, uma conversa
 * transferida que passa de N minutos sem resposta de pessoa gera UMA
 * notificação interna do CRM (push do inbox) para os administradores ou para a
 * equipe do departamento. Nunca escreve ao cliente nem muda a conversa.
 *
 * Sem nenhuma conversa armada (colunas `handoffSlaDueAt` nulas, o caso de
 * qualquer org que não ligou a opção) a passada faz UMA leitura indexada e sai.
 *
 * Reserva atômica no mesmo padrão do sweeper do #399: antes de avisar, a
 * passada reserva a linha com `updateMany` (`handoffSlaAlertedAt` nulo → agora).
 * Só uma chamada vence, mesmo com duas passadas ou duas réplicas. A passada
 * em si não se sobrepõe: o tick seguinte é pulado enquanto a anterior roda.
 * Só ids e horários; nenhum texto de cliente é lido ou gravado.
 */

import { getLogger } from "@/lib/logger";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { withSystemContext } from "@/lib/webhook-context";

const log = getLogger("ai-v2.handoff-sla");

/** Teto de linhas vencidas lidas por passada; o resto fica para a próxima. */
export const HANDOFF_SLA_BATCH = 100;
/** Falha ao notificar: tenta de novo depois deste prazo (a reserva é devolvida). */
export const HANDOFF_SLA_RETRY_MS = 5 * 60_000;

export type SlaRow = {
  id: string;
  organizationId: string;
  conversationId: string;
  agentId: string;
  handoffAt: Date;
  dueAt: Date;
};

export type SlaConversationFacts = {
  status: string;
  number: number | null;
  departmentId: string | null;
  /** Há mensagem de pessoa (não privada) depois da transferência. */
  humanReplied: boolean;
  /** Conversa voltou a ser da IA (dono atual é usuário de IA). */
  assignedToAi: boolean;
};

export type SlaPush = { title: string; body: string; url: string; tag: string; data: Record<string, unknown> };

/** Acesso a dados e envio; trocável nos testes. Toda leitura/escrita de linha leva a org da linha. */
export type SlaDeps = {
  listDue: (now: Date, limit: number) => Promise<SlaRow[]>;
  /** `slaAlert` do agente da linha; null = opção desligada (ou agente removido). */
  loadSla: (row: SlaRow) => Promise<NonNullable<V2AgentConfig["handoff"]["slaAlert"]> | null>;
  conversation: (row: SlaRow) => Promise<SlaConversationFacts | null>;
  /** Tira a linha da fila (nada a avisar). Só mexe em linha ainda não reservada. */
  disarm: (row: SlaRow) => Promise<void>;
  /** Reserva atômica. true só para quem venceu. */
  claim: (row: SlaRow, now: Date) => Promise<boolean>;
  /** Devolve a reserva depois de falha ao notificar, com novo vencimento. */
  release: (row: SlaRow, retryAt: Date) => Promise<void>;
  recipients: (row: SlaRow, notify: "admins" | "department", departmentId: string | null) => Promise<string[]>;
  push: (organizationId: string, userIds: string[], payload: SlaPush) => Promise<void>;
};

export type SlaPassResult = { scanned: number; alerted: number; skipped: number; failed: number };

/** Conversa já encerrada, de volta com a IA ou já respondida por pessoa: nada a avisar. */
export function slaStillPending(facts: SlaConversationFacts | null): boolean {
  if (!facts) return false;
  if (facts.status === "RESOLVED") return false;
  if (facts.assignedToAi) return false;
  if (facts.humanReplied) return false;
  return true;
}

export function slaPushPayload(row: SlaRow, facts: SlaConversationFacts, minutes: number): SlaPush {
  const ref = facts.number != null ? `#${facts.number}` : "sem número";
  return {
    title: "Transferência sem resposta",
    body: `Conversa ${ref} transferida há mais de ${minutes} min sem resposta de uma pessoa.`,
    url: facts.number != null ? `/inbox?c=${facts.number}` : `/inbox?c=${row.conversationId}`,
    tag: `handoff-sla:${row.conversationId}`,
    data: { kind: "handoff_sla_alert", conversationId: row.conversationId },
  };
}

/** Uma passada. Cada linha é isolada: erro numa não impede as outras. */
export async function processHandoffSla(now: Date = new Date(), deps: SlaDeps = defaultSlaDeps): Promise<SlaPassResult> {
  const result: SlaPassResult = { scanned: 0, alerted: 0, skipped: 0, failed: 0 };
  const rows = await deps.listDue(now, HANDOFF_SLA_BATCH);
  result.scanned = rows.length;
  for (const row of rows) {
    try {
      const sla = await deps.loadSla(row);
      // Opção desligada depois de armar (ou agente removido): não avisa.
      if (!sla?.minutes) {
        await deps.disarm(row);
        result.skipped++;
        continue;
      }
      const facts = await deps.conversation(row);
      if (!facts || !slaStillPending(facts)) {
        await deps.disarm(row);
        result.skipped++;
        continue;
      }
      // Reserva ANTES de notificar: quem perde não faz nada.
      if (!(await deps.claim(row, now))) {
        result.skipped++;
        continue;
      }
      try {
        const userIds = await deps.recipients(row, sla.notify === "department" ? "department" : "admins", facts.departmentId);
        if (userIds.length === 0) {
          log.warn({ org: row.organizationId, conversationId: row.conversationId }, "[handoff-sla] sem destinatário para avisar");
        } else {
          await deps.push(row.organizationId, userIds, slaPushPayload(row, facts, sla.minutes));
        }
        result.alerted++;
      } catch (err) {
        await deps.release(row, new Date(now.getTime() + HANDOFF_SLA_RETRY_MS)).catch(() => undefined);
        throw err;
      }
    } catch (err) {
      result.failed++;
      log.warn({ org: row.organizationId, conversationId: row.conversationId, err: err instanceof Error ? err.message : String(err) }, "[handoff-sla] falhou");
    }
  }
  return result;
}

let running = false;

/**
 * Passada do tick: sem sobreposição no mesmo processo (a seguinte é pulada
 * enquanto a anterior roda). Entre réplicas quem decide é a reserva atômica.
 * Retorna null se pulou.
 */
export async function runHandoffSlaGuarded(now: Date = new Date(), deps?: SlaDeps): Promise<SlaPassResult | null> {
  if (running) {
    log.debug("[handoff-sla] passada anterior em andamento, tick pulado");
    return null;
  }
  running = true;
  try {
    return await processHandoffSla(now, deps);
  } finally {
    running = false;
  }
}

// ── Acesso real ────────────────────────────────────────────────────────

const defaultSlaDeps: SlaDeps = {
  async listDue(now, limit) {
    const { prismaBase } = await import("@/lib/prisma-base");
    // prismaBase: varredura entre orgs, sem contexto. Cada linha segue com a org dela.
    const rows = await prismaBase.aISimpleConversationState.findMany({
      where: { handoffSlaDueAt: { lte: now }, handoffSlaAlertedAt: null },
      orderBy: { handoffSlaDueAt: "asc" },
      take: limit,
      select: { id: true, organizationId: true, conversationId: true, agentId: true, handoffAt: true, handoffSlaDueAt: true },
    });
    return rows.map((r) => ({
      id: r.id,
      organizationId: r.organizationId,
      conversationId: r.conversationId,
      agentId: r.agentId,
      handoffAt: r.handoffAt ?? r.handoffSlaDueAt!,
      dueAt: r.handoffSlaDueAt!,
    }));
  },

  async loadSla(row) {
    const { prismaBase } = await import("@/lib/prisma-base");
    const { normalizeV2Config } = await import("@/lib/ai-v2/config");
    // Agente e org da própria linha: configuração de outra org nunca vale.
    const agent = await prismaBase.aIAgentConfig.findFirst({
      where: { id: row.agentId, organizationId: row.organizationId },
      select: { simpleConfig: true, active: true },
    });
    if (!agent?.simpleConfig) return null;
    try {
      const sla = normalizeV2Config(agent.simpleConfig).handoff?.slaAlert;
      return sla?.minutes ? sla : null;
    } catch {
      return null;
    }
  },

  async conversation(row) {
    return withSystemContext(row.organizationId, async () => {
      const { prisma } = await import("@/lib/prisma");
      const conv = await prisma.conversation.findFirst({
        where: { id: row.conversationId },
        select: { status: true, number: true, departmentId: true, assignedTo: { select: { type: true } } },
      });
      if (!conv) return null;
      const reply = await prisma.message.findFirst({
        where: {
          conversationId: row.conversationId,
          direction: "out",
          authorType: "human",
          isPrivate: false,
          createdAt: { gte: row.handoffAt },
        },
        select: { id: true },
      });
      return {
        status: conv.status,
        number: conv.number ?? null,
        departmentId: conv.departmentId ?? null,
        humanReplied: !!reply,
        assignedToAi: conv.assignedTo?.type === "AI",
      };
    });
  },

  async disarm(row) {
    await withSystemContext(row.organizationId, async () => {
      const { prisma } = await import("@/lib/prisma");
      await prisma.aISimpleConversationState.updateMany({
        where: { id: row.id, handoffSlaAlertedAt: null },
        data: { handoffSlaDueAt: null },
      });
    });
  },

  async claim(row, now) {
    return withSystemContext(row.organizationId, async () => {
      const { prisma } = await import("@/lib/prisma");
      const res = await prisma.aISimpleConversationState.updateMany({
        where: { id: row.id, handoffSlaAlertedAt: null, handoffSlaDueAt: { lte: now } },
        data: { handoffSlaAlertedAt: now },
      });
      return res.count === 1;
    });
  },

  async release(row, retryAt) {
    await withSystemContext(row.organizationId, async () => {
      const { prisma } = await import("@/lib/prisma");
      await prisma.aISimpleConversationState.updateMany({
        where: { id: row.id, handoffSlaAlertedAt: { not: null } },
        data: { handoffSlaAlertedAt: null, handoffSlaDueAt: retryAt },
      });
    });
  },

  async recipients(row, notify, departmentId) {
    const { prismaBase } = await import("@/lib/prisma-base");
    const orgId = row.organizationId;
    if (notify === "department" && departmentId) {
      const members = await prismaBase.departmentMember.findMany({
        where: { organizationId: orgId, departmentId, user: { organizationId: orgId, type: "HUMAN", isErased: false } },
        select: { userId: true },
      });
      if (members.length > 0) return [...new Set(members.map((m) => m.userId))];
      // Departamento sem ninguém (ou conversa sem departamento): o aviso não se perde, vai aos administradores.
    }
    const admins = await prismaBase.user.findMany({
      where: { organizationId: orgId, role: "ADMIN", type: "HUMAN", isErased: false },
      select: { id: true },
    });
    return admins.map((u) => u.id);
  },

  async push(organizationId, userIds, payload) {
    const { sendPushToUsers } = await import("@/lib/web-push");
    await withSystemContext(organizationId, () =>
      sendPushToUsers(userIds, { title: payload.title, body: payload.body, url: payload.url, tag: payload.tag, renotify: false, data: payload.data }),
    );
  },
};
