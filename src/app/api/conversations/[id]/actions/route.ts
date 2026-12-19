import type { ConversationStatus } from "@prisma/client";
import { NextResponse } from "next/server";

import { isAdmin, isSuperAdmin, withOrgContext } from "@/lib/auth-helpers";
import { checkPermission } from "@/lib/authz";
import { requireConversationAccess } from "@/lib/conversation-access";
import { getOrgSettingBool } from "@/lib/org-settings";
import { prisma } from "@/lib/prisma";
import {
  activeConversationOnAccountWhere,
  assignConversationAssignedTo,
  getConversationById,
  publishConversationAssignmentUpdate,
  resolveReopenDepartmentId,
  updateConversationStatusInDb,
  updateConversationStatusInTx,
  withConversationNumberRetry,
} from "@/services/conversations";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { fireTrigger } from "@/services/automation-triggers";
import { createDealEvent } from "@/services/deals";
import { logEvent, userIdForFk } from "@/services/activity-log";
import {
  insertActivityOutbox,
  type ActivityOutboxInput,
} from "@/services/activity-outbox";
import {
  publishConversationTimelineUpdated,
  publishConversationUpdated,
} from "@/lib/realtime-events";
import { metrics } from "@/lib/metrics";
import { runDistributionExecuteOrInline } from "@/lib/distribution-execute-queue";
import {
  departmentTransferDistributionInput,
  transferDistributionFromQueueOutcome,
} from "@/lib/transfer-distribution";
import { executeManualDistribution } from "@/services/distribution";
import {
  assertLeafInDepartments,
  assertLeafInOrg,
  getAncestors,
  listDepartmentsForUser,
  listOrgDepartments,
  tabulationLogMeta,
} from "@/services/tabulations";
import {
  cancelAiReplyDebounce,
  kickAiAfterInboxAssign,
} from "@/services/ai/inbound-debounce";
import { resetV2ConversationStateOwner } from "@/services/ai-v2/state";
import { getLogger } from "@/lib/logger";

const log = getLogger("api/conversations/[id]/actions");

async function resolveConversationAssignFlags(user: {
  id: string;
  organizationId: string | null;
  isSuperAdmin: boolean;
}): Promise<{ canReassignOthers: boolean; canTransfer: boolean }> {
  const authzInput = {
    userId: user.id,
    organizationId: user.organizationId,
    isSuperAdmin: user.isSuperAdmin,
  };
  const [canReassignOthers, canTransferRbac] = await Promise.all([
    checkPermission(authzInput, "conversation:reassign_others"),
    checkPermission(authzInput, "conversation:transfer"),
  ]);
  // Override legado por usuário (Settings → Agentes). Só conta como
  // liberação quando a row existe e o flag está true — sem row, vale o RBAC.
  let canTransferAgent = false;
  try {
    const perm = await prisma.agentPermission.findUnique({
      where: { userId: user.id },
      select: { canTransferConversation: true },
    });
    if (perm?.canTransferConversation) canTransferAgent = true;
  } catch {
    canTransferAgent = false;
  }
  return {
    canReassignOthers,
    canTransfer: canTransferRbac || canReassignOthers || canTransferAgent,
  };
}

async function logDealEventsForConversationContact(
  conversationId: string,
  userId: string,
  type: "CONVERSATION_STATUS_CHANGED" | "CONVERSATION_CLOSED" | "CONVERSATION_REOPENED" | "ASSIGNEE_CHANGED",
  meta: Record<string, unknown>,
) {
  try {
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { contactId: true, channel: true },
    });
    if (!conv?.contactId) return;
    const deals = await prisma.deal.findMany({
      where: { contactId: conv.contactId, status: "OPEN" },
      select: { id: true },
    });
    const fullMeta = { conversationId, channel: conv.channel, ...meta };
    await Promise.all(
      deals.map((d) => createDealEvent(d.id, userId, type, fullMeta)),
    );
  } catch {
    /* no-op */
  }
}

async function logConversationAssigneeChanged(args: {
  conversationId: string;
  userId: string;
  organizationId: string | null;
  contactId: string | null;
  entityLabel: string | null;
  fromUserId: string | null;
  toUserId: string | null;
  fromName: string | null;
  toName: string | null;
}) {
  if (args.fromUserId === args.toUserId) return;
  await logDealEventsForConversationContact(
    args.conversationId,
    args.userId,
    "ASSIGNEE_CHANGED",
    {
      from: args.fromUserId
        ? { id: args.fromUserId, name: args.fromName }
        : null,
      to: args.toUserId ? { id: args.toUserId, name: args.toName } : null,
    },
  );
  // AWAIT: o espelho no chat precisa existir antes da resposta, senão o
  // refetch imediato do inbox perde atribuição/transferência/remoção.
  await logEvent({
    type: "ASSIGNEE_CHANGED",
      actorType: "HUMAN",
    entityType: "CONVERSATION",
    entityId: args.conversationId,
    entityLabel: args.entityLabel,
    conversationId: args.conversationId,
    contactId: args.contactId,
    field: "assignedTo",
    oldValue: args.fromName,
    newValue: args.toName,
    meta: {
      fromUserId: args.fromUserId,
      toUserId: args.toUserId,
    },
  });
  try {
    publishConversationTimelineUpdated({
      organizationId: args.organizationId,
      conversationId: args.conversationId,
      type: "ASSIGNEE_CHANGED",
    });
  } catch {
    /* best-effort */
  }
}

type RouteContext = { params: Promise<{ id: string }> };

const VALID_ACTIONS = new Set(["resolve", "reopen", "toggle_status", "assign", "transfer"]);
const VALID_STATUSES = new Set(["OPEN", "RESOLVED", "PENDING", "SNOOZED"]);

function actionToDbStatus(action: string, rawStatus?: string): ConversationStatus | null {
  if (action === "resolve") return "RESOLVED";
  if (action === "reopen") return "OPEN";
  if (action === "toggle_status" && rawStatus) {
    const upper = rawStatus.toUpperCase();
    if (VALID_STATUSES.has(upper)) return upper as ConversationStatus;
  }
  return null;
}

export async function POST(request: Request, context: RouteContext) {
  return withOrgContext(async (session) => {
    try {

      const { id } = await context.params;

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
      }

      const b = body as Record<string, unknown>;
      const action = typeof b.action === "string" ? b.action : "";
      // Checkbox "Manter dono do negócio" do modal. Ausente = vale o
      // `keepDealOwner` do departamento (ver `deal-owner-scope.ts`).
      const keepDealOwner =
        typeof b.keepDealOwner === "boolean" ? b.keepDealOwner : undefined;

      if (!VALID_ACTIONS.has(action)) {
        return NextResponse.json(
          { message: "action inválida (resolve, reopen, toggle_status, assign, transfer)." },
          { status: 400 }
        );
      }

      if (action === "assign") {
        const gate = await requireConversationAccess(session, id);
        if (gate) return gate;
        if (!("assignedToId" in b)) {
          return NextResponse.json(
            { message: "Informe assignedToId (id do usuário ou null para desatribuir)." },
            { status: 400 }
          );
        }
        const raw = b.assignedToId;
        let newAssigneeId: string | null;
        if (raw === null) {
          newAssigneeId = null;
        } else if (typeof raw === "string" && raw.trim() !== "") {
          newAssigneeId = raw.trim();
        } else {
          return NextResponse.json({ message: "assignedToId inválido." }, { status: 400 });
        }
        const sessionUser = session.user as {
          id: string;
          role: "ADMIN" | "MANAGER" | "MEMBER";
          organizationId: string | null;
          isSuperAdmin: boolean;
        };
        const flags = await resolveConversationAssignFlags(sessionUser);
        const user = {
          id: sessionUser.id,
          role: sessionUser.role,
          canReassignOthers: flags.canReassignOthers,
          canTransfer: flags.canTransfer,
        };
        const prev = await prisma.conversation.findUnique({
          where: { id },
          select: { assignedToId: true, assignedTo: { select: { id: true, name: true } } },
        });
        const result = await assignConversationAssignedTo(id, newAssigneeId, user, {
          keepDealOwner,
        });
        if (!result.ok) {
          const status =
            result.code === "NOT_FOUND" ? 404 : result.code === "USER_NOT_FOUND" ? 400 : 403;
          const msg =
            result.code === "USER_NOT_FOUND"
              ? "Usuário não encontrado."
              : result.code === "NOT_FOUND"
                ? "Conversa não encontrada."
                : "Sem permissão para esta atribuição.";
          return NextResponse.json({ message: msg }, { status });
        }
        if ((prev?.assignedToId ?? null) !== (result.conversation.assignedToId ?? null)) {
          await logConversationAssigneeChanged({
            conversationId: id,
            userId: user.id,
            organizationId: sessionUser.organizationId,
            contactId: result.conversation.contactId ?? null,
            entityLabel: result.conversation.externalId ?? null,
            fromUserId: prev?.assignedToId ?? null,
            toUserId: result.conversation.assignedToId ?? null,
            fromName: prev?.assignedTo?.name ?? null,
            toName: result.conversation.assignedTo?.name ?? null,
          });
          // Lista do Inbox: responsável/aba novos sem F5 (além do chatter).
          await publishConversationAssignmentUpdate({
            organizationId: sessionUser.organizationId,
            conversationId: id,
            previousAssignedToId: prev?.assignedToId ?? null,
          });
          // Assumir / reassign: cancela debounce IA pendente.
          cancelAiReplyDebounce(id, "assignee_changed");
          if (
            result.conversation.assignedTo?.type === "AI" &&
            result.conversation.contactId
          ) {
            // Se for agente v2 (motor simples), reseta o estado para o agente
            // poder responder — evita owner="pessoa" herdado de atendimento humano.
            if (result.conversation.assignedTo?.aiAgentConfig?.engine === "simple") {
              void resetV2ConversationStateOwner(id);
            }
            kickAiAfterInboxAssign({
              conversationId: id,
              contactId: result.conversation.contactId,
            });
          }
        }

        return NextResponse.json(
          {
            conversation: {
              id: result.conversation.id,
              status: result.conversation.status,
              externalId: result.conversation.externalId,
              assignedToId: result.conversation.assignedToId,
              assignedTo: result.conversation.assignedTo,
            },
          }
        );
      }

      // Transferência: encaminha a conversa para um AGENTE (assignedToId) e/ou
      // um DEPARTAMENTO (departmentId). Ao definir departamento, aciona a
      // Distribuição Inteligente escopada a esse departamento — um agente
      // elegível do departamento recebe a conversa automaticamente.
      if (action === "transfer") {
        const gate = await requireConversationAccess(session, id);
        if (gate) return gate;

        const sessionUser = session.user as {
          id: string;
          role: "ADMIN" | "MANAGER" | "MEMBER";
          organizationId: string | null;
          isSuperAdmin: boolean;
        };
        const flags = await resolveConversationAssignFlags(sessionUser);
        if (!flags.canTransfer && !flags.canReassignOthers) {
          return NextResponse.json(
            { message: "Sem permissão para transferir conversa." },
            { status: 403 },
          );
        }

        const hasAgent = "assignedToId" in b;
        const hasDept = "departmentId" in b;
        // Agente + departamento na mesma ação: a regra de "manter dono" é a
        // do departamento de DESTINO, não a do atual.
        const ruleDepartmentId =
          hasDept && typeof b.departmentId === "string" && b.departmentId.trim() !== ""
            ? b.departmentId.trim()
            : undefined;
        if (!hasAgent && !hasDept) {
          return NextResponse.json(
            { message: "Informe assignedToId e/ou departmentId." },
            { status: 400 },
          );
        }

        const user = {
          id: sessionUser.id,
          role: sessionUser.role,
          canReassignOthers: flags.canReassignOthers,
          canTransfer: flags.canTransfer,
        };

        // Estado ANTES da transferência, para decidir (no fim) se há o que
        // avisar ao Inbox em tempo real. `undefined` = ainda não lido.
        let fromAssigneeId: string | null | undefined;
        let fromDepartmentId: string | null | undefined;

        // --- Transferência para AGENTE (reusa o fluxo de assign) ---
        if (hasAgent) {
          const raw = b.assignedToId;
          let newAssigneeId: string | null;
          if (raw === null) {
            newAssigneeId = null;
          } else if (typeof raw === "string" && raw.trim() !== "") {
            newAssigneeId = raw.trim();
          } else {
            return NextResponse.json(
              { message: "assignedToId inválido." },
              { status: 400 },
            );
          }
          const prev = await prisma.conversation.findUnique({
            where: { id },
            select: {
              assignedToId: true,
              assignedTo: { select: { id: true, name: true } },
            },
          });
          fromAssigneeId = prev?.assignedToId ?? null;
          const result = await assignConversationAssignedTo(id, newAssigneeId, user, {
            keepDealOwner,
            ...(ruleDepartmentId ? { departmentId: ruleDepartmentId } : {}),
          });
          if (!result.ok) {
            const status =
              result.code === "NOT_FOUND"
                ? 404
                : result.code === "USER_NOT_FOUND"
                  ? 400
                  : 403;
            const msg =
              result.code === "USER_NOT_FOUND"
                ? "Usuário não encontrado."
                : result.code === "NOT_FOUND"
                  ? "Conversa não encontrada."
                  : "Sem permissão para esta atribuição.";
            return NextResponse.json({ message: msg }, { status });
          }
          if (
            (prev?.assignedToId ?? null) !==
            (result.conversation.assignedToId ?? null)
          ) {
            await logConversationAssigneeChanged({
              conversationId: id,
              userId: user.id,
              organizationId: sessionUser.organizationId,
              contactId: result.conversation.contactId ?? null,
              entityLabel: result.conversation.externalId ?? null,
              fromUserId: prev?.assignedToId ?? null,
              toUserId: result.conversation.assignedToId ?? null,
              fromName: prev?.assignedTo?.name ?? null,
              toName: result.conversation.assignedTo?.name ?? null,
            });
            cancelAiReplyDebounce(id, "assignee_changed");
            if (
              result.conversation.assignedTo?.type === "AI" &&
              result.conversation.contactId
            ) {
              // Se for agente v2 (motor simples), reseta o estado para o agente
              // poder responder — evita owner="pessoa" herdado de atendimento humano.
              if (result.conversation.assignedTo?.aiAgentConfig?.engine === "simple") {
                void resetV2ConversationStateOwner(id);
              }
              kickAiAfterInboxAssign({
                conversationId: id,
                contactId: result.conversation.contactId,
              });
            }
          }
        }

        // --- Transferência para DEPARTAMENTO (define departmentId + aciona a
        // Distribuição Inteligente escopada ao departamento) ---
        let distribution: {
          success: boolean;
          reason: string;
          selectedUserId: string | null;
          selectedUserName: string | null;
        } | null = null;
        if (hasDept) {
          const rawDept = b.departmentId;
          let newDeptId: string | null;
          if (rawDept === null) {
            newDeptId = null;
          } else if (typeof rawDept === "string" && rawDept.trim() !== "") {
            newDeptId = rawDept.trim();
          } else {
            return NextResponse.json(
              { message: "departmentId inválido." },
              { status: 400 },
            );
          }

          const prevConv = await prisma.conversation.findUnique({
            where: { id },
            select: {
              contactId: true,
              externalId: true,
              assignedToId: true,
              departmentId: true,
              department: { select: { id: true, name: true } },
            },
          });
          if (!prevConv) {
            return NextResponse.json(
              { message: "Conversa não encontrada." },
              { status: 404 },
            );
          }
          fromDepartmentId = prevConv.departmentId ?? null;
          if (fromAssigneeId === undefined) {
            fromAssigneeId = prevConv.assignedToId ?? null;
          }

          // Só `conversation:transfer` (sem reassign_others): não mexe em
          // conversa que já tem outro responsável.
          if (
            !flags.canReassignOthers &&
            prevConv.assignedToId &&
            prevConv.assignedToId !== user.id
          ) {
            return NextResponse.json(
              { message: "Sem permissão para transferir conversa de outro agente." },
              { status: 403 },
            );
          }

          let newDept: { id: string; name: string } | null = null;
          if (newDeptId) {
            // findUnique é auto-escopado por organização (extension do prisma).
            newDept = await prisma.department.findUnique({
              where: { id: newDeptId },
              select: { id: true, name: true },
            });
            if (!newDept) {
              return NextResponse.json(
                { message: "Departamento não encontrado." },
                { status: 400 },
              );
            }
          }

          if ((prevConv.departmentId ?? null) !== newDeptId) {
            await prisma.conversation.update({
              where: { id },
              data: { departmentId: newDeptId },
            });
            // AWAIT (nao fire-and-forget): garante a linha antes da resposta
            // para o refetch imediato do chatter enxergar o evento.
            await logEvent({
              type: "CONVERSATION_DEPARTMENT_CHANGED",
      actorType: "HUMAN",
              entityType: "CONVERSATION",
              entityId: id,
              entityLabel: prevConv.externalId ?? null,
              conversationId: id,
              contactId: prevConv.contactId ?? null,
              field: "department",
              oldValue: prevConv.department?.name ?? null,
              newValue: newDept?.name ?? null,
              meta: {
                fromDepartmentId: prevConv.departmentId ?? null,
                toDepartmentId: newDeptId,
                fromDepartmentName: prevConv.department?.name ?? null,
                toDepartmentName: newDept?.name ?? null,
                // Quem atendia ANTES da transferência (agente + depto no
                // mesmo pedido: o de antes da troca de agente). Lido pelo
                // passo "Devolver atendimento" da automação.
                fromAssigneeId: fromAssigneeId ?? null,
              },
            });
            // Empurra o evento pro chatter em tempo real.
            try {
              publishConversationTimelineUpdated({
                organizationId: (session.user as { organizationId: string | null })
                  .organizationId,
                conversationId: id,
                type: "CONVERSATION_DEPARTMENT_CHANGED",
              });
            } catch {
              /* best-effort */
            }
          }

          // Aciona a Distribuição Inteligente escopada ao departamento-alvo:
          // um agente elegível do departamento recebe a conversa. Só quando há
          // departamento (transferir p/ "sem departamento" apenas desvincula).
          if (newDeptId) {
            try {
              const orgId = sessionUser.organizationId;
              if (!orgId) {
                throw new Error("organizationId ausente");
              }
              const distInput = departmentTransferDistributionInput({
                conversationId: id,
                contactId: prevConv.contactId ?? null,
                departmentId: newDeptId,
                explicitAgent: hasAgent,
                keepDealOwner,
              });
              const outcome = await runDistributionExecuteOrInline(
                {
                  organizationId: orgId,
                  triggerSource: "MANUAL",
                  conversationId: id,
                  contactId: prevConv.contactId ?? null,
                  departmentId: newDeptId,
                  departmentIds: [newDeptId],
                  reassign: distInput.reassign,
                  keepDealOwner: distInput.keepDealOwner,
                  requestedByUserId: sessionUser.id,
                },
                () => executeManualDistribution(distInput),
              );
              distribution = transferDistributionFromQueueOutcome(outcome);
              if (!distribution && outcome.kind === "unavailable") {
                metrics.errors.inc({
                  scope: "distribution.transfer",
                  kind: "queue_unavailable",
                });
                log.warn("[transfer] fila indisponível — departamento já persistido");
              }
            } catch (e) {
              log.error({ err: e }, "[transfer] falha ao acionar distribuição");
            }
          }
        }

        const updated = await prisma.conversation.findUnique({
          where: { id },
          select: {
            id: true,
            status: true,
            externalId: true,
            assignedToId: true,
            assignedTo: {
              select: { id: true, name: true, email: true, avatarUrl: true },
            },
            departmentId: true,
            department: {
              select: { id: true, name: true, requireTabulationOnClose: true },
            },
          },
        });

        // Lista do Inbox em tempo real: responsável/departamento/aba novos sem
        // F5. Só quando algo mudou de fato (a distribuição pode ter trocado o
        // responsável depois da gravação — `updated` é o estado final).
        const assigneeChanged =
          fromAssigneeId !== undefined &&
          (fromAssigneeId ?? null) !== (updated?.assignedToId ?? null);
        const departmentChanged =
          fromDepartmentId !== undefined &&
          (fromDepartmentId ?? null) !== (updated?.departmentId ?? null);
        if (assigneeChanged || departmentChanged) {
          await publishConversationAssignmentUpdate({
            organizationId: sessionUser.organizationId,
            conversationId: id,
            previousAssignedToId: fromAssigneeId ?? null,
          });
        }

        return NextResponse.json({ conversation: updated, distribution });
      }

      const gate = await requireConversationAccess(session, id);
      if (gate) return gate;

      const conv = await getConversationById(id);
      if (!conv) {
        return NextResponse.json({ message: "Conversa não encontrada." }, { status: 404 });
      }

      // Modelo de ticket: action="reopen" NAO promove a conversa antiga de
      // RESOLVED->OPEN. Cria uma NOVA conversa vinculada ao mesmo
      // contato/canal, com #N+1, e retorna o novo id para o frontend
      // redirecionar. Assim cada ciclo vira um "ticket" independente com
      // timeline propria. Ver AGENT.md "ID de conversa + ticket".
      //
      // A conversa antiga JA esta RESOLVED, entao criar a nova nao colide
      // com o indice unico parcial (que so cobre status != RESOLVED).
      if (action === "reopen") {
        if (conv.status !== "RESOLVED") {
          return NextResponse.json(
            { message: "Só é possível reabrir conversas encerradas." },
            { status: 400 },
          );
        }
        if (!conv.contact?.id) {
          return NextResponse.json(
            { message: "Conversa sem contato vinculado — não é possível abrir novo ticket." },
            { status: 400 },
          );
        }

        const src = await prisma.conversation.findUnique({
          where: { id },
          select: {
            channel: true,
            channelId: true,
            inboxName: true,
            assignedToId: true,
            departmentId: true,
            contactId: true,
          },
        });
        if (!src?.contactId) {
          return NextResponse.json(
            { message: "Conversa origem inconsistente." },
            { status: 500 },
          );
        }

        const reopenDepartmentId = await resolveReopenDepartmentId({
          contactId: src.contactId,
          channel: src.channel,
          preferred: src.departmentId,
        });

        // Guard extra contra corrida: se ja existe um ticket ATIVO nesta
        // conta (ex.: inbound reabriu enquanto o operador clicava),
        // reusa em vez de tentar criar e violar o indice unico parcial.
        const alreadyActive = await prisma.conversation.findFirst({
          where: activeConversationOnAccountWhere({
            contactId: src.contactId,
            channel: src.channel,
            channelId: src.channelId ?? null,
          }),
          select: {
            id: true,
            number: true,
            status: true,
            externalId: true,
            channel: true,
            channelId: true,
            inboxName: true,
            createdAt: true,
            updatedAt: true,
          },
        });

        const created =
          alreadyActive ??
          (await withConversationNumberRetry((number) =>
            prisma.conversation.create({
              data: withOrgFromCtx({
                number,
                channel: src.channel,
                status: "OPEN" as const,
                inboxName: src.inboxName ?? null,
                contactId: src.contactId!,
                ...(src.channelId ? { channelId: src.channelId } : {}),
                ...(src.assignedToId ? { assignedToId: src.assignedToId } : {}),
                ...(reopenDepartmentId ? { departmentId: reopenDepartmentId } : {}),
              }),
              select: {
                id: true,
                number: true,
                status: true,
                externalId: true,
                channel: true,
                channelId: true,
                inboxName: true,
                createdAt: true,
                updatedAt: true,
              },
            }),
          ));

        const uid = (session.user as { id: string }).id;

        // AWAIT: o chatter da conversa antiga so ve o CONVERSATION_REOPENED
        // no refetch imediato se a linha ja existir (mesma corrida do close).
        await logEvent({
          type: "CONVERSATION_REOPENED",
      actorType: "HUMAN",
          entityType: "CONVERSATION",
          entityId: id,
          entityLabel: conv.externalId ?? null,
          conversationId: id,
          contactId: conv.contact.id,
          field: "status",
          oldValue: "RESOLVED",
          newValue: "OPEN",
          meta: { action, newConversationId: created.id, newNumber: created.number },
        });
        try {
          publishConversationTimelineUpdated({
            organizationId: conv.organizationId,
            conversationId: id,
            type: "CONVERSATION_REOPENED",
          });
        } catch {
          /* best-effort */
        }
        if (!alreadyActive) {
          void logEvent({
            type: "CONVERSATION_CREATED",
      actorType: "HUMAN",
            entityType: "CONVERSATION",
            entityId: created.id,
            entityLabel: null,
            conversationId: created.id,
            contactId: conv.contact.id,
            meta: {
              channel: created.channel,
              inboxName: created.inboxName,
              source: "reopen",
              previousConversationId: id,
              openedWithoutMessage: true,
            },
          });
        }
        await logDealEventsForConversationContact(id, uid, "CONVERSATION_REOPENED", {
          action,
          newConversationId: created.id,
          newNumber: created.number,
        });

        if (!alreadyActive) {
          fireTrigger("conversation_created", {
            contactId: conv.contact.id,
            data: {
              channel: created.channel,
              inboxName: created.inboxName,
              source: "reopen",
              previousConversationId: id,
              openedWithoutMessage: true,
            },
          }).catch(() => {
            /* fire-and-forget */
          });
          try {
            publishConversationTimelineUpdated({
              organizationId: conv.organizationId,
              conversationId: created.id,
              type: "CONVERSATION_CREATED",
            });
          } catch {
            /* best-effort */
          }
        }

        const full = (await getConversationById(created.id)) ?? created;
        return NextResponse.json({
          conversation: full,
          previousConversationId: id,
        });
      }

      const rawStatus = typeof b.status === "string" ? b.status : undefined;
      const wantsFollowUp = action === "resolve" && b.followUp === true;
      // Acompanhar: permanece OPEN. Encerrar de verdade é resolve sem followUp.
      let dbStatus = actionToDbStatus(action, rawStatus);
      if (wantsFollowUp && dbStatus === "RESOLVED") {
        dbStatus = "OPEN";
      }

      // Encerrar sem automações: só ADMIN (ou super-admin da plataforma).
      // Outros roles: o flag é ignorado — a conversa encerra e os triggers
      // de `conversation_tabulated` continuam disparando normalmente.
      const skipAutomationsRequested = b.skipAutomations === true;
      const skipAutomations =
        skipAutomationsRequested &&
        (isAdmin(session) || isSuperAdmin(session));

      if (!dbStatus) {
        return NextResponse.json(
          { message: "status inválido (OPEN, RESOLVED, PENDING, SNOOZED)." },
          { status: 400 }
        );
      }

      // Modelo de ticket: RESOLVED e' terminal. Nao permite `toggle_status`
      // promover para OPEN/PENDING/SNOOZED — o unico caminho pos-encerramento
      // e' via `action=reopen` (que cria ticket novo). Ver bloco acima.
      if (conv.status === "RESOLVED" && dbStatus !== "RESOLVED") {
        return NextResponse.json(
          { message: "Conversa encerrada — use `reopen` para abrir novo ticket." },
          { status: 400 },
        );
      }

      // Tabulacao ao encerrar OU acompanhar. Se o departamento exigir e o
      // body nao trouxer id valido (folha na arvore do dept) -> 400
      // (defesa; UI ja bloqueia o botao). Acompanhar grava a folha sem
      // encerrar e sem disparar automação.
      let tabulationId: string | null = null;
      let tabulationAncestors: string[] = [];
      let tabulationName: string | null = null;
      let tabulationNumber: number | null = null;
      /** Departamento no momento do encerramento (antes do clearDepartment). */
      let resolvedDepartmentId: string | null = null;
      /** Tabulação gravada ANTES deste encerramento (detecta re-tabulação). */
      let previousTabulationId: string | null = null;
      if (dbStatus === "RESOLVED" || wantsFollowUp) {
        const dept = await prisma.conversation.findUnique({
          where: { id },
          select: {
            departmentId: true,
            assignedToId: true,
            tabulationId: true,
            department: { select: { id: true, requireTabulationOnClose: true } },
          },
        });
        resolvedDepartmentId = dept?.departmentId ?? null;
        previousTabulationId = dept?.tabulationId ?? null;
        const rawTab = typeof b.tabulationId === "string" ? b.tabulationId.trim() : "";
        const agentUserId = dept?.assignedToId ?? session.user.id;
        let allowedDepartmentIds: string[] = dept?.departmentId
          ? [dept.departmentId]
          : [];
        let requires = !!dept?.department?.requireTabulationOnClose;
        if (!dept?.departmentId) {
          // Sem departamento: só exige motivo se um departamento do PRÓPRIO
          // agente exige. Admin pode escolher folha de qualquer departamento,
          // mas a exigência de outro departamento não vale para esta conversa.
          const agentDepts = agentUserId ? await listDepartmentsForUser(agentUserId) : [];
          const depts =
            isAdmin(session) || isSuperAdmin(session)
              ? await listOrgDepartments()
              : agentDepts;
          allowedDepartmentIds = depts.map((d) => d.id);
          requires = agentDepts.some((d) => d.requireTabulationOnClose);
        }
        if (requires && !rawTab) {
          // Encerramento MANUAL (esta rota). Bots/automações usam
          // updateConversationStatusInDb direto e NÃO passam por aqui —
          // logo não há obrigatoriedade de tabulação em "Aguardando resposta"
          // nem em finish_conversation.
          return NextResponse.json(
            {
              message: dept?.departmentId
                ? "Este departamento exige uma tabulacao ao encerrar."
                : "Selecione uma tabulacao ao encerrar.",
              code: "TABULATION_REQUIRED",
              departmentId: dept?.departmentId ?? null,
              userId: dept?.departmentId ? null : agentUserId,
            },
            { status: 400 },
          );
        }
        if (rawTab) {
          try {
            let leaf: Awaited<ReturnType<typeof assertLeafInOrg>>;
            if (allowedDepartmentIds.length > 0) {
              try {
                leaf = await assertLeafInDepartments(
                  rawTab,
                  allowedDepartmentIds,
                );
              } catch (first) {
                const code = (first as { code?: string }).code;
                if (code === "TABULATION_NOT_LEAF") throw first;
                leaf = await assertLeafInOrg(rawTab);
              }
            } else {
              leaf = await assertLeafInOrg(rawTab);
            }
            tabulationId = leaf.id;
            tabulationName = leaf.name;
            tabulationNumber = leaf.number;
          } catch (e) {
            const code = (e as { code?: string }).code ?? "TABULATION_INVALID";
            return NextResponse.json(
              { message: (e as Error).message, code },
              { status: 400 },
            );
          }
          tabulationAncestors = await getAncestors(rawTab);
        }
      }

      // Configs "Manter atendente/departamento ao finalizar" (default: NÃO
      // manter → desvincula ao encerrar). Só relevante quando vai pra RESOLVED.
      let clearAssignedTo = false;
      let clearDepartment = false;
      if (dbStatus === "RESOLVED") {
        const [keepAgent, keepDepartment] = await Promise.all([
          getOrgSettingBool("conversation.keepAgentOnEnd", false),
          getOrgSettingBool("conversation.keepDepartmentOnEnd", false),
        ]);
        clearAssignedTo = !keepAgent;
        clearDepartment = !keepDepartment;
      }

      const followUp = wantsFollowUp;

      const closedNow = dbStatus === "RESOLVED" && conv.status !== "RESOLVED";
      const retabulated =
        Boolean(tabulationId) &&
        conv.status === "RESOLVED" &&
        tabulationId !== previousTabulationId;

      const tabulatedByUserId = userIdForFk(
        (session.user as { id?: string }).id,
      );

      const { row: updated } = await prisma.$transaction(async (tx) => {
        const result = await updateConversationStatusInTx(tx, id, dbStatus, {
          tabulationId,
          clearAssignedTo,
          clearDepartment,
          followUp,
          closedBy: "human",
        });

        const closedAtIso = result.row.closedAt?.toISOString() ?? new Date().toISOString();

        if (closedNow) {
          await insertActivityOutbox(tx, {
            type: "CONVERSATION_CLOSED",
            actorType: "HUMAN",
            entityType: "CONVERSATION",
            entityId: id,
            entityLabel: result.row.externalId ?? null,
            conversationId: id,
            contactId: result.row.contact?.id ?? null,
            field: "status",
            oldValue: conv.status,
            newValue: "RESOLVED",
            organizationId: result.row.organizationId,
            // O consumidor da outbox roda fora da sessão: quem encerrou vai
            // no payload (igual ao CONVERSATION_TABULATED abaixo).
            actorUserId: tabulatedByUserId,
            meta: {
              action,
              ...(tabulationId ? { tabulationId } : {}),
              ...(skipAutomations ? { skipAutomations: true } : {}),
            },
            idempotencyKey: `conversation:${id}:closed:${closedAtIso}`,
          });
        }

        if ((closedNow || retabulated) && tabulationId) {
          await insertActivityOutbox(tx, {
            type: "CONVERSATION_TABULATED",
            actorType: "HUMAN",
            entityType: "CONVERSATION",
            entityId: id,
            entityLabel: result.row.externalId ?? null,
            conversationId: id,
            contactId: result.row.contact?.id ?? null,
            departmentId: resolvedDepartmentId,
            organizationId: result.row.organizationId,
            actorUserId: tabulatedByUserId,
            meta:
              tabulationName != null && tabulationNumber != null
                ? tabulationLogMeta(
                    {
                      tabulationId,
                      ancestorIds: tabulationAncestors,
                      departmentId: resolvedDepartmentId,
                      name: tabulationName,
                      number: tabulationNumber,
                    },
                    retabulated ? { retabulated: true } : undefined,
                  )
                : {
                    tabulationId,
                    ancestorIds: tabulationAncestors,
                    departmentId: resolvedDepartmentId,
                    ...(retabulated ? { retabulated: true } : {}),
                  },
            idempotencyKey: `conversation:${id}:tabulated:${tabulationId}:${closedAtIso}`,
          });
        }

        return result;
      });

      if (conv.status !== updated.status) {
        const uid = (session.user as { id: string }).id;

        // Tipo específico: CONVERSATION_CLOSED / CONVERSATION_REOPENED /
        // CONVERSATION_STATUS_CHANGED — usado em ambos os logs (deal + conversa)
        // para facilitar filtros e exibição no feed/timeline.
        const convEventType =
          updated.status === "RESOLVED"
            ? "CONVERSATION_CLOSED"
            : conv.status === "RESOLVED" && updated.status === "OPEN"
              ? "CONVERSATION_REOPENED"
              : "CONVERSATION_STATUS_CHANGED";

        const statusMeta = {
          from: conv.status,
          to: updated.status,
          action,
          ...(skipAutomations ? { skipAutomations: true } : {}),
        };

        // Grava no log de cada deal aberto do contato com o tipo correto.
        await logDealEventsForConversationContact(id, uid, convEventType, statusMeta);

        // Conversa: CONVERSATION_CLOSED agora passa pelo outbox transacional.
        // REOPENED / STATUS_CHANGED continuam fire-and-forget no feed.
        if (convEventType !== "CONVERSATION_CLOSED") {
          await logEvent({
            type: convEventType,
            entityType: "CONVERSATION",
            entityId: id,
            entityLabel: updated.externalId ?? null,
            conversationId: id,
            contactId: conv.contact?.id ?? null,
            actorType: "HUMAN",
            field: "status",
            oldValue: conv.status,
            newValue: updated.status,
            meta: {
              action,
              ...(tabulationId ? { tabulationId } : {}),
              ...(skipAutomations ? { skipAutomations: true } : {}),
            },
          });
        }

        // Empurra o evento pro chatter em tempo real (mesma via do
        // new_message). Cobre tambem encerramentos por outro agente/automacao,
        // quando nao ha mutation local pra invalidar a query.
        try {
          publishConversationTimelineUpdated({
            organizationId: conv.organizationId,
            conversationId: id,
            type: convEventType,
          });
        } catch {
          /* best-effort */
        }
      }

      // Acompanhar (followUp): status permanece OPEN, então o bloco acima
      // não dispara. Cria log + SSE para que a timeline/feed mostre quem
      // colocou o ticket em resolvendo.
      if (followUp && updated.followUpAt && !conv.followUpAt) {
        await logEvent({
          type: "CONVERSATION_FOLLOWUP_SET",
          actorType: "HUMAN",
          entityType: "CONVERSATION",
          entityId: id,
          entityLabel: updated.externalId ?? null,
          conversationId: id,
          contactId: conv.contact?.id ?? null,
          field: "followUpAt",
          oldValue: null,
          newValue: updated.followUpAt.toISOString(),
          meta: {
            action,
            status: updated.status,
            ...(tabulationId ? { tabulationId } : {}),
          },
        });
        try {
          publishConversationUpdated({
            organizationId: conv.organizationId,
            conversationId: id,
            status: updated.status,
            closedAt: updated.closedAt?.toISOString() ?? null,
            followUpAt: updated.followUpAt.toISOString(),
          });
        } catch {
          /* best-effort */
        }
      }

      // Trigger conversation_tabulated: dispara em TODO encerramento (RESOLVED).
      // Acompanhar (followUp) permanece OPEN e NÃO entra aqui.
      // Antes só rodava com tabulationId — conversas sem departamento / sem
      // diálogo de tabulação (requireTabulationOnClose=false) nunca acionavam
      // automações configuradas como "Qualquer tabulação". Automações que
      // filtram tabulação específica continuam sem match quando tabulationId
      // é null (ver matchesTriggerConfig). Só no primeiro encerramento.
      // Admin pode pular via `skipAutomations: true` (outros eventos intactos).
      if (
        dbStatus === "RESOLVED" &&
        conv.status !== "RESOLVED" &&
        !skipAutomations
      ) {
        // Resolve dealId (primeiro deal aberto do contato) para automacoes
        // que dependem de contexto de negocio (mover card, mudar funil).
        let dealId: string | undefined;
        if (conv.contact?.id) {
          const deal = await prisma.deal.findFirst({
            where: { contactId: conv.contact.id, status: "OPEN" },
            orderBy: { createdAt: "desc" },
            select: { id: true },
          });
          dealId = deal?.id;
        }
        fireTrigger("conversation_tabulated", {
          contactId: conv.contact?.id ?? undefined,
          dealId,
          data: {
            tabulationId,
            ancestorIds: tabulationAncestors,
            departmentId: resolvedDepartmentId,
            conversationId: id,
          },
        }).catch(() => {
          /* fire-and-forget */
        });
      }

      return NextResponse.json({
        conversation: {
          id: updated.id,
          status: updated.status,
          externalId: updated.externalId,
          tabulationId: updated.tabulationId,
          followUpAt: updated.followUpAt,
          closedAt: updated.closedAt,
        },
      });
    } catch (e: unknown) {
      log.error({ err: e }, "POST falhou");
      const msg = e instanceof Error ? e.message : "Erro ao atualizar conversa.";
      return NextResponse.json({ message: msg }, { status: 500 });
    }
  });
}
