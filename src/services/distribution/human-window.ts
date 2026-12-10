/**
 * Expediente humano para a decisão de fila (distribuição).
 *
 * OPT-IN. Sem marcação explícita, a decisão é exatamente a de sempre:
 * `isHumanAttendanceWindowOpen(now)` (padrão legado). A fonte só muda quando
 * o agente IA da conversa tem `inboxPolicy.queueWindowSource` explícito:
 *
 *  - 'legacy' (padrão/ausente/inválido): horário fixo legado, com pausa de
 *    30 min antes do fim.
 *  - 'inbox_policy': `inboxPolicy.humanAttendanceHours`. Sem pausa pré-fim,
 *    salvo `humanAttendancePreEndMinutes`. Sem feriados.
 *  - 'agent_business_hours': `simpleConfig.businessHours` do agente v2 (com
 *    feriados fechados e pausas da equipe; sem pausa pré-fim); se ausente,
 *    a coluna `businessHours` do agente (sem feriados, sem pré-fim).
 *
 * Fonte escolhida mas sem faixas ativas, agente desconhecido ou qualquer
 * falha de leitura: legado. Nunca se escolhe "o primeiro agente ativo da
 * org": só o agente já conhecido no ponto de chamada (assignee/aiUserId).
 * Ativar para uma organização é decisão do dono, por configuração.
 */

import { normalizeBusinessHours } from "@/lib/business-hours";
import { normalizeV2Config } from "@/lib/ai-v2/config";
import { prisma } from "@/lib/prisma";
import {
  humanQueueContextFromAgent,
  isHumanAttendanceWindowOpen,
  normalizeQueueWindowSource,
  type InboxPolicy,
} from "@/services/ai/human-queue-policy";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { isWithinV2BusinessHours } from "@/services/ai-v2/rules";

type AgentRow = {
  simpleConfig?: unknown;
  inboxPolicy?: unknown;
  businessHours?: unknown;
} | null;

function hasSlots(v: unknown): boolean {
  const bh = normalizeBusinessHours(v);
  return !!bh && bh.enabled && bh.weekdays.length > 0;
}

/**
 * Expediente aberto segundo a configuração do agente. `null` = usar o legado
 * (sem opt-in, ou a fonte escolhida não tem faixas).
 */
export function humanWindowFromAgentConfig(
  cfg: AgentRow | undefined,
  now: Date = new Date(),
): boolean | null {
  if (!cfg) return null;
  const policy = (cfg.inboxPolicy ?? null) as InboxPolicy | null;
  const source = normalizeQueueWindowSource(policy?.queueWindowSource);

  if (source === "inbox_policy") {
    if (!hasSlots(policy?.humanAttendanceHours)) return null;
    return isHumanAttendanceWindowOpen(
      now,
      humanQueueContextFromAgent({ inboxPolicy: policy }),
    );
  }

  if (source === "agent_business_hours") {
    const rawV2 = (cfg.simpleConfig as { businessHours?: unknown } | null)
      ?.businessHours;
    if (hasSlots(rawV2)) {
      try {
        const v2 = normalizeV2Config(cfg.simpleConfig) as V2AgentConfig;
        return isWithinV2BusinessHours(v2, now);
      } catch {
        return isHumanAttendanceWindowOpen(now, {
          businessHours: normalizeBusinessHours(rawV2),
        });
      }
    }
    if (hasSlots(cfg.businessHours)) {
      return isHumanAttendanceWindowOpen(now, {
        businessHours: normalizeBusinessHours(cfg.businessHours),
      });
    }
  }
  return null;
}

/**
 * Expediente humano aberto? `aiAgentUserId` é o agente IA já conhecido no
 * ponto de chamada; sem ele (ou sem opt-in), é o legado — idêntico ao main.
 */
export async function isHumanWindowOpenForConversation(
  aiAgentUserId: string | null | undefined,
  now: Date = new Date(),
): Promise<boolean> {
  if (aiAgentUserId) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: aiAgentUserId },
        select: {
          type: true,
          aiAgentConfig: {
            select: { simpleConfig: true, inboxPolicy: true, businessHours: true },
          },
        },
      });
      if (user?.type === "AI") {
        const configured = humanWindowFromAgentConfig(user.aiAgentConfig, now);
        if (configured !== null) return configured;
      }
    } catch {
      // Leitura best-effort: falha = legado.
    }
  }
  return isHumanAttendanceWindowOpen(now);
}
