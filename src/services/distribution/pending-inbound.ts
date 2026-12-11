/**
 * Inbound / cleanup da fila de espera (pending).
 */
import { debugInfo, debugWarn } from "@/lib/debug-log";
import { activeInboxQueueGuardWhere } from "@/lib/inbox-queue-membership";
import { prisma } from "@/lib/prisma";
import { getOrgIdOrNull } from "@/lib/request-context";
import { hasOrganizationWidget } from "@/services/organization-widgets";
import { isAiAttendanceEnabled } from "@/services/ai/attendance-gate";
import { tryAssignFirstAttendanceAi } from "@/services/ai-v2/first-attendance";
import { isHumanWindowOpenForConversation } from "@/services/distribution/human-window";
import { isRetiredWhatsAppChannel } from "@/lib/channels/retired-whatsapp";
import {
  clearOwnershipForRedistribution,
  isAssigneeCurrentlyEligible,
  shouldClearOwnershipOnIneligible,
  shouldKeepAssigneeInAttendance,
} from "@/services/distribution/assignee-eligibility";
import { humanWasAssignedInThisConversation } from "@/services/distribution/human-assignment-history";
import { keepHumanAfterAutomationClose } from "@/services/distribution/return-after-close";
import { recordPostCloseReturnUnrouted } from "@/services/distribution/return-route";
import { isReturnToHumanTicket } from "@/services/post-close-return";

import { getLogger } from "@/lib/logger";

import { executeDistribution } from "./engine";
import { isDistributionEnabled } from "./enabled";
import { ASSIGN_OWNER_VIA, getOrgDistributionModeFresh } from "./mode";
import {
  ensureConversationInWaitingQueue,
  isDistributionAutoOnInbound,
} from "./pending-shared";

const log = getLogger("distribution.pending-inbound");

/** Pendência criada pelo passo, pela IA ou por redistribuição manual. */
function pendingWasRequested(triggerSource: string | null | undefined): boolean {
  const src = triggerSource ?? "";
  return (
    src.includes("AUTOMATION") ||
    src.includes("MANUAL") ||
    src.includes("AI_AGENT")
  );
}

/**
 * `distribution.autoOnInbound=false`: o webhook não distribui sozinho.
 * Quem já está na fila porque a automação / IA / operador pediu, segue.
 */
async function systemInboundMayDistribute(
  conversationId: string,
  contactId: string,
): Promise<boolean> {
  if (await isDistributionAutoOnInbound()) return true;
  const queued = await prisma.distributionPending.findFirst({
    where: {
      status: "PENDING",
      OR: [{ conversationId }, { contactId }],
    },
    select: { triggerSource: true },
  });
  return pendingWasRequested(queued?.triggerSource);
}

/**
 * Marca como RESOLVED as pendências cuja conversa NÃO precisa mais ser
 * distribuída. Continua ativa quando:
 *
 *   - OPEN sem responsável (`ABERTA_SEM_RESPONSAVEL` / assignedToId null), OU
 *   - OPEN ainda com **IA** (handoff noturno: `NO_ELIGIBLE_RESPONSIBLE` →
 *     enfileira + IA reassumiu para continuar falando; a fila deve drenar
 *     quando um humano ficar elegível — ver `pendingOwnedByAi` abaixo).
 *
 * Resolve (cleanup) quando:
 *
 *   - Conversa encerrada (status != OPEN)
 *   - Conversa OPEN já com **humano** (distribuída por outro caminho)
 *   - Conversa deletada
 *
 * Bug histórico (ago/2026): tratar qualquer assignee ≠ null como órfã
 * cancelava a fila no mesmo segundo em que a IA reassumia → centenas de
 * clientes ficavam na aba Automação “para sempre” após expediente.
 *
 * `resolvedUserId=null` marca que foi cleanup, não distribuição real.
 */
export async function cancelStalePendingOrphans(orgId: string): Promise<number> {
  const stale = await prisma.distributionPending.findMany({
    where: {
      organizationId: orgId,
      status: "PENDING",
      conversationId: { not: null },
    },
    select: { id: true, conversationId: true, triggerSource: true },
  });
  if (stale.length === 0) return 0;

  const convIds = stale
    .map((p) => p.conversationId)
    .filter((id): id is string => Boolean(id));

  const stillActive = await prisma.conversation.findMany({
    where: {
      id: { in: convIds },
      ...activeInboxQueueGuardWhere(),
      OR: [
        { assignedToId: null },
        // Handoff fora do expediente: IA segura o chat até haver elegível.
        { assignedTo: { type: "AI" } },
      ],
    },
    select: { id: true },
  });
  const activeSet = new Set(stillActive.map((c) => c.id));

  const toResolve = stale
    .filter((p) => {
      if (!p.conversationId || !activeSet.has(p.conversationId)) return true;
      return false;
    })
    .map((p) => p.id);
  if (toResolve.length === 0) return 0;

  const res = await prisma.distributionPending.updateMany({
    where: { id: { in: toResolve } },
    data: {
      status: "RESOLVED",
      resolvedAt: new Date(),
    },
  });
  return res.count;
}

/**
 * Remove da fila de espera (lista + DistributionPending) conversas OPEN sem
 * responsável em que o cliente nunca respondeu — tipicamente leads novos que só
 * receberam template de bem-vindo. Chamada no GET da fila para limpar o
 * dashboard imediatamente, sem depender do cron de drenagem.
 */
export async function purgeUnansweredFromPendingQueue(): Promise<number> {
  const orgId = getOrgIdOrNull();
  if (!orgId) return 0;

  const unanswered = await prisma.conversation.findMany({
    where: {
      ...activeInboxQueueGuardWhere(),
      assignedToId: null,
      lastInboundAt: null,
    },
    select: { id: true, contactId: true },
    take: 2000,
  });
  if (unanswered.length === 0) return 0;

  const convIds = unanswered.map((c) => c.id);
  const contactIds = unanswered
    .map((c) => c.contactId)
    .filter((id): id is string => Boolean(id));

  // Não purga redistribuição MANUAL — operador mandou p/ fila de propósito.
  const res = await prisma.distributionPending.updateMany({
    where: {
      organizationId: orgId,
      status: "PENDING",
      NOT: { triggerSource: "MANUAL" },
      OR: [
        { conversationId: { in: convIds } },
        ...(contactIds.length > 0
          ? [{ contactId: { in: contactIds }, conversationId: null }]
          : []),
      ],
    },
    data: {
      status: "RESOLVED",
      resolvedAt: new Date(),
    },
  });

  if (res.count > 0) {
    debugInfo(
      "[distribution] purgeUnansweredFromPendingQueue",
      () => JSON.stringify({ orgId, conversations: unanswered.length, resolved: res.count }),
    );
  }
  return res.count;
}

/**
 * Ticket de retorno após atendimento de pessoa sem dono: a IA está fora, então
 * entra na fila humana com origem AUTOMATION (a fila mostra e a drenagem atende;
 * SYSTEM não). Idempotente: promove uma pendência SYSTEM existente.
 */
async function queueReturnToHumanIfNeeded(
  input: { conversationId: string; contactId: string; returnToHuman?: boolean },
  cause: "no_eligible_responsible",
): Promise<void> {
  try {
    const orgId = getOrgIdOrNull();
    if (!orgId) return;
    const isReturn =
      input.returnToHuman || (await isReturnToHumanTicket(input.conversationId));
    if (!isReturn) return;
    const conv = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: { assignedToId: true },
    });
    if (conv?.assignedToId) return;
    await ensureConversationInWaitingQueue({
      conversationId: input.conversationId,
      contactId: input.contactId,
      triggerSource: "AUTOMATION",
    });
    recordPostCloseReturnUnrouted({
      organizationId: orgId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      outcome: "queued",
      cause,
    });
  } catch (e) {
    log.error({ err: e }, "[distribution] fila do retorno ao humano falhou");
  }
}

/**
 * Inbound do cliente (ticket novo OU conversa OPEN reusada): tenta
 * atribuir um consultor elegível; sem elegíveis, entra na fila de espera.
 *
 * Com o kill-switch de IA, o 1º atendimento não assume — o card não
 * fica em Agente IA. Remapeia `distribution_pending` órfãs para o
 * conversationId atual.
 *
 * Nunca propaga erro ao webhook — falha só loga.
 */
export async function maybeDistributeNewInboundTicket(input: {
  conversationId: string;
  contactId: string;
  assignedToId?: string | null;
  /**
   * Voltou de um atendimento de pessoa há pouco (Regra 0): a equipe atende,
   * não a IA — este caminho não pode entregar o ticket ao 1º atendimento IA.
   */
  skipAiFirstAttendance?: boolean;
  /**
   * Sinal próprio de retorno após atendimento de pessoa (só `return_to_human`).
   * `skipAiFirstAttendance` tem outros usos (clique em produto, fluxo roteado)
   * e não indica retorno.
   */
  returnToHuman?: boolean;
}): Promise<void> {
  // Modo da org é Por Leads: o inbound do motor inteligente não roda.
  // Não reavalia fila, status nem expediente e não tira responsável.
  // Quem atribui é o motor por leads (agente) ou o bloco "Atribuir
  // responsável" — esse bloco não é "Executar distribuição".
  if ((await getOrgDistributionModeFresh()) === "leads") {
    return;
  }

  // Toggle desligado: o inbound não entra. O widget instalado não basta —
  // a reavaliação de expediente zerava o responsável da automação
  // (caso real) antes do gate que ficava no fim desta função.
  if (!(await isDistributionEnabled())) {
    return;
  }

  // Widget desinstalado: este caminho não atribui, não tira responsável
  // e não enfileira. O gate de executeDistribution fica tarde demais —
  // a reavaliação de elegibilidade e o 1º atendimento rodavam antes dele
  // e zeravam o dono (n8n/API) em org sem Distribuição Inteligente.
  if (!(await hasOrganizationWidget("smart_distribution"))) {
    return;
  }

  const retiredConv = await prisma.conversation.findUnique({
    where: { id: input.conversationId },
    select: {
      channelRef: { select: { name: true, phoneNumber: true, config: true } },
    },
  });
  if (isRetiredWhatsAppChannel(retiredConv?.channelRef)) {
    await prisma.distributionPending.updateMany({
      where: { conversationId: input.conversationId, status: "PENDING" },
      data: { status: "CANCELLED" },
    });
    return;
  }

  // ── Guardas do modo leads (antes de qualquer reavaliação) ──
  // 1) Atribuição feita pelo modo leads, ou pelo bloco "Atribuir
  //    responsável" (assignedVia="assign_owner"), não passa pelo motor
  //    inteligente: o dono humano permanece, mesmo offline / fora do
  //    expediente / com fila cheia.
  // 2) Conversa em departamento com distributionMode="leads" fica fora da
  //    distribuição automática smart — a distribuição é do bloco mode="leads".
  // Envolto em try/catch: coluna ausente (drift de migration) NUNCA
  // deve abortar o inbound inteligente.
  try {
    const convRoute = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: {
        assignedVia: true,
        routeMode: true,
        departmentId: true,
        assignedTo: { select: { type: true } },
      },
    });
    const assignedVia = (convRoute as { assignedVia?: string | null } | null)?.assignedVia;
    if (
      (assignedVia === "leads" || assignedVia === ASSIGN_OWNER_VIA) &&
      input.assignedToId &&
      convRoute?.assignedTo?.type === "HUMAN"
    ) {
      return;
    }
    if ((convRoute as { routeMode?: string | null } | null)?.routeMode === "leads" && !input.assignedToId) {
      return;
    }
    if (convRoute?.departmentId && !input.assignedToId) {
      const dept = await prisma.department.findUnique({
        where: { id: convRoute.departmentId },
        select: { distributionMode: true },
      });
      if ((dept as { distributionMode?: string } | null)?.distributionMode === "leads") return;
    }
  } catch (e) {
    log.warn({ err: e }, "[distribution] leads inbound guard skipped (migration drift?)");
  }

  // #region agent log
  debugWarn(
    "[DBG-e46688 maybeDist] entry",
    () => JSON.stringify({
      convId: input.conversationId,
      contactId: input.contactId,
      alreadyAssigned: !!input.assignedToId,
    }),
  );
  // #endregion

  // Automação encerrou e o cliente voltou: o consultor anterior continua.
  // Sem isso o 1º atendimento da IA tira o humano e ninguém responde.
  try {
    const keptHumanId = await keepHumanAfterAutomationClose({
      conversationId: input.conversationId,
      contactId: input.contactId,
    });
    if (keptHumanId) {
      debugWarn(
        "[DBG-e46688 maybeDist] keep_human_after_automation_close",
        () => JSON.stringify({
          convId: input.conversationId,
          humanUserId: keptHumanId,
        }),
      );
      return;
    }
  } catch (e) {
    log.error({ err: e }, "[distribution] keepHumanAfterAutomationClose failed");
  }

  // Herança de contato/deal NÃO pode burlar elegibilidade: offline /
  // indisponível / fora do expediente devem cair na redistribuição (ou IA).
  let assignee = input.assignedToId ?? null;
  if (assignee) {
    const check = await isAssigneeCurrentlyEligible(assignee);
    // AI owner: keep only while the attendance kill-switch allows it.
    if (check.isAi) {
      if (!(await isAiAttendanceEnabled())) {
        debugWarn(
          "[DBG-e46688 maybeDist] drop_ai_assignee_kill_switch",
          () => JSON.stringify({ convId: input.conversationId, assignee }),
        );
        try {
          await clearOwnershipForRedistribution({
            conversationId: input.conversationId,
            contactId: input.contactId,
          });
        } catch (e) {
          log.error({ err: e }, "[distribution] clearOwnershipForRedistribution failed");
          return;
        }
        assignee = null;
      } else {
        debugWarn(
          "[DBG-e46688 maybeDist] keep_ai_assignee",
          () => JSON.stringify({ convId: input.conversationId, assignee }),
        );
        // Fora do expediente a IA pode falar, mas o lead entra na espera
        // para distribuir quando o primeiro consultor ficar elegível.
        if (
          !(await isHumanWindowOpenForConversation(assignee)) &&
          (await systemInboundMayDistribute(
            input.conversationId,
            input.contactId,
          ))
        ) {
          await ensureConversationInWaitingQueue({
            conversationId: input.conversationId,
            contactId: input.contactId,
            triggerSource: "SYSTEM",
          }).catch(() => null);
        }
        return;
      }
    }
    // Kill-switch soltou a IA: assignee=null → 1º atendimento (no-op) + fila humana.
    if (assignee) {
    const conv = !check.isAi
      ? await prisma.conversation.findUnique({
          where: { id: input.conversationId },
          select: { hasHumanReply: true },
        })
      : null;
    // Almoço / offline / pausa não roubam conversa já respondida
    // (09/set/26 #359447 — "Ótimo" redistribuía no inbound).
    if (
      shouldKeepAssigneeInAttendance({
        departmentScoped: false,
        eligibleInDepartment: check.eligible,
        eligibleOutsideDepartment: check.eligible,
        hasHumanReply: Boolean(conv?.hasHumanReply),
        isAi: check.isAi,
      })
    ) {
      debugWarn(
        "[DBG-e46688 maybeDist] keep_human_in_attendance",
        () => JSON.stringify({
          convId: input.conversationId,
          assignee,
          reason: check.reason ?? null,
        }),
      );
      return;
    }
    // Fila cheia não solta o responsável: o teto barra lead NOVO, e este
    // contato já é dele. Sem reply, offline / fora do expediente liberam.
    const keepHumanAssignee =
      check.eligible ||
      !shouldClearOwnershipOnIneligible(check.reason, check.blockedReasons);
    if (keepHumanAssignee) {
      // IA herdada: mantém. Humano elegível sem reply nesta conversa:
      // libera p/ 1º atendimento IA (substitui INICIO-PIPE).
      if (!check.isAi) {
        // Herança de ticket antigo pode ir para a IA; quem foi atribuído
        // NESTA conversa fica (a saudação da distribuição sai como bot e
        // não marca `hasHumanReply` — não é sinal de "humano não atendeu").
        if (
          !conv?.hasHumanReply &&
          (await humanWasAssignedInThisConversation(
            input.conversationId,
            assignee,
          ))
        ) {
          debugWarn(
            "[DBG-e46688 maybeDist] keep_assigned_human",
            () => JSON.stringify({ convId: input.conversationId, assignee }),
          );
          return;
        }
        const releaseForAi =
          !conv?.hasHumanReply && (await isAiAttendanceEnabled());
        if (releaseForAi) {
          debugWarn(
            "[DBG-e46688 maybeDist] release_human_for_first_attendance",
            () => JSON.stringify({
              convId: input.conversationId,
              assignee,
            }),
          );
          try {
            await clearOwnershipForRedistribution({
              conversationId: input.conversationId,
              contactId: input.contactId,
            });
          } catch (e) {
            log.error({ err: e }, "[distribution] clearOwnershipForRedistribution failed");
            return;
          }
          assignee = null;
        } else {
          debugWarn(
            "[DBG-e46688 maybeDist] keep_eligible_assignee",
            () => JSON.stringify({
              convId: input.conversationId,
              assignee,
              isAi: check.isAi,
            }),
          );
          return;
        }
      } else {
        debugWarn(
          "[DBG-e46688 maybeDist] keep_eligible_assignee",
          () => JSON.stringify({
            convId: input.conversationId,
            assignee,
            isAi: check.isAi,
          }),
        );
        return;
      }
    } else {
      debugWarn(
        "[DBG-e46688 maybeDist] clear_ineligible_assignee",
        () => JSON.stringify({
          convId: input.conversationId,
          assignee,
          reason: check.reason,
        }),
      );
      try {
        await clearOwnershipForRedistribution({
          conversationId: input.conversationId,
          contactId: input.contactId,
        });
      } catch (e) {
        log.error({ err: e }, "[distribution] clearOwnershipForRedistribution failed");
        return;
      }
        assignee = null;
    }
    }
  }

  // 1º atendimento: Agente IA (se houver ativo) assume antes da fila humana.
  // Ticket que voltou de um atendimento de pessoa (Regra 0) pula a IA e vai
  // direto para a fila humana — antes o handler pulava, mas este caminho
  // entregava à IA do mesmo jeito.
  try {
    const aiUserId = input.skipAiFirstAttendance
      ? null
      : await tryAssignFirstAttendanceAi({
          conversationId: input.conversationId,
          contactId: input.contactId,
          assignedToId: assignee,
        });
    if (aiUserId) {
      debugWarn(
        "[DBG-e46688 maybeDist] first_attendance_ai",
        () => JSON.stringify({
          convId: input.conversationId,
          aiUserId,
        }),
      );
      if (
        !(await isHumanWindowOpenForConversation(aiUserId)) &&
        (await systemInboundMayDistribute(
          input.conversationId,
          input.contactId,
        ))
      ) {
        await ensureConversationInWaitingQueue({
          conversationId: input.conversationId,
          contactId: input.contactId,
          triggerSource: "SYSTEM",
        }).catch(() => null);
      }
      return;
    }
  } catch (e) {
    log.error({ err: e }, "[ai] tryAssignFirstAttendanceAi failed");
  }

  try {
    const widgetActive = await hasOrganizationWidget("smart_distribution");
    // #region agent log
    debugWarn(
      "[DBG-e46688 maybeDist] widget check",
      () => JSON.stringify({ widgetActive, convId: input.conversationId }),
    );
    // #endregion
    if (!widgetActive) {
      // IA off e sem widget: ainda assim o cliente não pode ficar sem fila,
      // salvo com o toggle de inbound desligado.
      if (
        !(await isAiAttendanceEnabled()) &&
        (await systemInboundMayDistribute(
          input.conversationId,
          input.contactId,
        ))
      ) {
        await ensureConversationInWaitingQueue({
          conversationId: input.conversationId,
          contactId: input.contactId,
          triggerSource: "SYSTEM",
        });
      }
      return;
    }

    // Toggle desligado: só distribui quem a automação, a IA ou o operador
    // já enfileirou. Inbound sem esse pedido fica na Entrada.
    if (
      !(await systemInboundMayDistribute(
        input.conversationId,
        input.contactId,
      ))
    ) {
      debugWarn(
        "[DBG-e46688 maybeDist] skip autoOnInbound=false",
        () => JSON.stringify({ convId: input.conversationId }),
      );
      // Voltou de atendimento de pessoa: sem dono e sem fila ninguém atende
      // (a IA está fora). Vai para a fila humana com origem que a fila aceita.
      const returnOrgId = getOrgIdOrNull();
      if (input.returnToHuman && !assignee && returnOrgId) {
        await ensureConversationInWaitingQueue({
          conversationId: input.conversationId,
          contactId: input.contactId,
          triggerSource: "AUTOMATION",
        });
        recordPostCloseReturnUnrouted({
          organizationId: returnOrgId,
          conversationId: input.conversationId,
          contactId: input.contactId,
          outcome: "queued",
          cause: "auto_on_inbound_off",
        });
      }
      return;
    }

    // Já na fila (domingo / fora do expediente): não reexecuta. O webhook
    // + IA off chamam isto 2× por mensagem e o /logs virava rajada de
    // "Distribuição pendente". Drena quando alguém ficar elegível.

    const alreadyQueued = await prisma.distributionPending.findFirst({
      where: {
        status: "PENDING",
        OR: [
          { conversationId: input.conversationId },
          { contactId: input.contactId },
        ],
      },
      select: { id: true },
    });
    if (alreadyQueued) {
      // Mensagens seguintes do ticket de retorno: a pendência SYSTEM não aparece
      // na fila nem na drenagem; promove para AUTOMATION.
      await queueReturnToHumanIfNeeded(input, "no_eligible_responsible");
      await prisma.distributionPending.update({
        where: { id: alreadyQueued.id },
        data: {
          conversationId: input.conversationId,
          lastAttemptAt: new Date(),
        },
      });
      debugWarn(
        "[DBG-e46688 maybeDist] skip_already_queued",
        () => JSON.stringify({
          convId: input.conversationId,
          pendingId: alreadyQueued.id,
        }),
      );
      return;
    }

    const convDept = await prisma.conversation.findUnique({
      where: { id: input.conversationId },
      select: { departmentId: true },
    });

    const result = await executeDistribution({
      dealId: null,
      contactId: input.contactId,
      conversationId: input.conversationId,
      distributionType: null,
      triggerSource: "SYSTEM",
      departmentId: convDept?.departmentId ?? null,
      // Fronteira de departamento ESTRITA: quando o lead foi roteado a um
      // departamento (ex.: handoff acadêmico), ele só é distribuído a quem
      // estiver disponível NAQUELE depto — se ninguém, espera na fila do depto
      // (nunca vai para outro). Leads SEM departamento já nascem org-wide
      // (departmentScoped=false), então não ficam presos.
      allowOrgWideFallback: false,
    });
    if (!result.success) {
      await queueReturnToHumanIfNeeded(input, "no_eligible_responsible");
    }
    // #region agent log
    debugWarn(
      "[DBG-e46688 maybeDist] result",
      () => JSON.stringify({
        convId: input.conversationId,
        success: result.success,
        reason: result.reason,
        selectedUserId: result.selectedUserId,
      }),
    );
    // #endregion
  } catch (e) {
    log.error({ err: e }, "[distribution] maybeDistributeNewInboundTicket failed");
    // #region agent log
    debugWarn(
      "[DBG-e46688 maybeDist] threw",
      () => JSON.stringify({
        convId: input.conversationId,
        err: e instanceof Error ? e.message : String(e),
      }),
    );
    // #endregion
  }
}
