/**
 * Expediente humano para a decisão de fila (distribuição).
 *
 * Fonte de verdade: a configuração do agente que atende a conversa.
 * Precedência (a primeira que estiver ligada e com faixas vence):
 *   1. `inboxPolicy.humanAttendanceHours` (horário do atendente humano);
 *   2. `businessHours` do agente v2 (`simpleConfig`) — com feriados e pausas;
 *   3. `businessHours` da coluna do agente (Pilotagem v1).
 * Sem nada configurado (ou qualquer falha de leitura), cai no PADRÃO LEGADO
 * de `human-queue-policy` — o mesmo comportamento de antes desta mudança.
 *
 * Não há horário por departamento/organização no esquema atual
 * (`Department.businessHoursId` não aponta para nenhuma tabela e não há
 * chave de OrganizationSetting para isso): o agente é a única fonte.
 */

import { normalizeBusinessHours } from "@/lib/business-hours";
import { normalizeV2Config } from "@/lib/ai-v2/config";
import { prisma } from "@/lib/prisma";
import {
  humanQueueContextFromAgent,
  isHumanAttendanceWindowOpen,
  type InboxPolicy,
} from "@/services/ai/human-queue-policy";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { isWithinV2BusinessHours } from "@/services/ai-v2/rules";
import { pickAgentForConversation } from "@/services/ai-v2/agent-resolver";

type AgentRow = {
  aiAgentConfig?: {
    simpleConfig?: unknown;
    inboxPolicy?: unknown;
    businessHours?: unknown;
  } | null;
};

function hasSlots(v: unknown): boolean {
  const bh = normalizeBusinessHours(v);
  return !!bh && bh.enabled && bh.weekdays.length > 0;
}

/**
 * Decide se o expediente humano está aberto a partir da configuração de um
 * agente. `null` = nada configurado (usar o padrão legado).
 */
export function humanWindowFromAgentConfig(
  cfg: AgentRow["aiAgentConfig"],
  now: Date = new Date(),
): boolean | null {
  if (!cfg) return null;
  const policy = (cfg.inboxPolicy ?? null) as InboxPolicy | null;

  if (hasSlots(policy?.humanAttendanceHours)) {
    return isHumanAttendanceWindowOpen(
      now,
      humanQueueContextFromAgent({ inboxPolicy: policy }),
    );
  }

  const rawV2 = (cfg.simpleConfig as { businessHours?: unknown } | null)
    ?.businessHours;
  if (hasSlots(rawV2)) {
    try {
      const v2 = normalizeV2Config(cfg.simpleConfig) as V2AgentConfig;
      return isWithinV2BusinessHours(v2, now);
    } catch {
      // Configuração v2 ilegível: tenta o horário simples do mesmo bloco.
      return isHumanAttendanceWindowOpen(now, {
        businessHours: normalizeBusinessHours(rawV2),
      });
    }
  }

  if (hasSlots(cfg.businessHours)) {
    return isHumanAttendanceWindowOpen(
      now,
      humanQueueContextFromAgent({
        inboxPolicy: policy,
        businessHours: cfg.businessHours,
      }),
    );
  }
  return null;
}

/**
 * Expediente humano aberto para esta conversa? Usa a configuração do agente
 * que a atende; sem configuração (ou erro), o padrão legado.
 */
export async function isHumanWindowOpenForConversation(
  conversationId: string,
  now: Date = new Date(),
): Promise<boolean> {
  try {
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: {
        organizationId: true,
        channelId: true,
        contact: { select: { phone: true } },
        assignedTo: {
          select: {
            type: true,
            aiAgentConfig: {
              select: { simpleConfig: true, inboxPolicy: true, businessHours: true },
            },
          },
        },
      },
    });
    if (conv) {
      let cfg: AgentRow["aiAgentConfig"] =
        conv.assignedTo?.type === "AI" ? conv.assignedTo.aiAgentConfig : null;
      if (!cfg) {
        const agents = await prisma.user.findMany({
          where: {
            organizationId: conv.organizationId,
            type: "AI",
            aiAgentConfig: { is: { active: true, engine: "simple" } },
          },
          select: {
            aiAgentConfig: {
              select: { simpleConfig: true, inboxPolicy: true, businessHours: true },
            },
          },
          orderBy: { createdAt: "asc" },
        });
        cfg =
          pickAgentForConversation(
            agents,
            conv.channelId ?? null,
            conv.contact?.phone ?? null,
          )?.aiAgentConfig ?? null;
      }
      const configured = humanWindowFromAgentConfig(cfg, now);
      if (configured !== null) return configured;
    }
  } catch {
    // Leitura best-effort: falha = comportamento legado.
  }
  return isHumanAttendanceWindowOpen(now);
}
