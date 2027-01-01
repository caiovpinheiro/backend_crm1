/**
 * Clique em botão da mensagem do produto (reply button `pm:<buttonId>:<productId>:<dealId>`).
 *
 * Chamado pelo webhook Meta dentro do contexto da organização. Cada ação roda
 * em seu próprio try/catch: falha de uma não impede as seguintes.
 */

import { recordNoOrgChannel } from "@/lib/outbound-no-channel";
import { getOrgIdOrNull, getRequestContext } from "@/lib/request-context";
import { botOutboundReplyMark } from "@/lib/conversation-reply-marking";
import { userIdForFk } from "@/services/activity-log";
import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { getLogger } from "@/lib/logger";
import { metaClientFromConfig } from "@/lib/meta-whatsapp/client";
import { getContactWhatsAppTargets } from "@/lib/contact-whatsapp-target";
import { isOrgOwnedStorageUrl, isStorageUrlOfOrg, readStoredMediaForSend } from "@/lib/storage/read-for-send";
import { touchChatLastMessageAt } from "@/lib/conversation-last-message";
import { noteMessageChange } from "@/lib/cache/message-versions";
import { publishOutboundNewMessage } from "@/lib/realtime-events";
import {
  createInternalNoteOnConversation,
  type OutboundActor,
} from "@/services/outbound-messaging";
import { getConversationLite } from "@/services/conversations";
import { logConversationDepartmentChange } from "@/services/conversation-department-event";
import { enqueueAutomation } from "@/services/automations";
import { runDistributionExecuteOrInline } from "@/lib/distribution-execute-queue";
import { departmentTransferDistributionInput } from "@/lib/transfer-distribution";
import { executeManualDistribution } from "@/services/distribution";
import { createDealEvent } from "@/services/deals";
import { CARD_BUTTON_SENDER } from "@/services/ai-v2/card-button-reply";
import {
  parseButtonReplyId,
  parseStoredButtons,
  type ProductButtonAction,
  type ProductMessageButton,
} from "@/services/product-message-buttons";

const log = getLogger("product-button-click");

export const GRADE_UNAVAILABLE_TEXT = "No momento a grade deste curso não está disponível.";

/** Ator "Sistema" com id de usuário real (Note.userId é FK), como as automações. */
async function systemActor(organizationId: string): Promise<OutboundActor> {
  const userId =
    userIdForFk(getRequestContext()?.userId) ??
    (
      await prisma.user.findFirst({
        where: { organizationId },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      })
    )?.id;
  if (!userId) throw new Error("nenhum usuário disponível na organização");
  return { id: userId, name: "Sistema", organizationId };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

type ConvLite = NonNullable<Awaited<ReturnType<typeof getConversationLite>>>;

/** Persiste saída do sistema (bot): sem marca de resposta humana. */
async function persistBotOutbound(args: {
  conv: ConvLite;
  content: string;
  messageType: "text" | "document";
  externalId: string | null;
  mediaUrl?: string;
}): Promise<void> {
  const { conv } = args;
  const saved = await prisma.message.create({
    data: withOrgFromCtx({
      conversationId: conv.id,
      content: args.content,
      direction: "out",
      messageType: args.messageType,
      senderName: CARD_BUTTON_SENDER,
      authorType: "bot",
      externalId: args.externalId,
      ...(args.mediaUrl ? { mediaUrl: args.mediaUrl } : {}),
      ...(conv.channelId ? { channelId: conv.channelId } : {}),
    }),
  });
  void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
  await prisma.conversation
    .update({
      where: { id: conv.id },
      data: { updatedAt: new Date(), ...(await botOutboundReplyMark()) },
    })
    .catch(() => {});
  await touchChatLastMessageAt({ conversationId: conv.id, message: saved }).catch(() => {});
  publishOutboundNewMessage(conv, args.content, saved.createdAt);
}

async function metaTarget(conv: ConvLite) {
  const client = metaClientFromConfig(conv.channelRef?.config as Record<string, unknown> | null | undefined);
  if (!client.configured) {
    await recordNoOrgChannel({ organizationId: conv.organizationId, source: "product_button_click", entityId: conv.id });
    throw new Error("no_org_channel: canal Meta não configurado");
  }
  const target = await getContactWhatsAppTargets(conv.contactId ?? "");
  if (!target) throw new Error("contato sem telefone nem BSUID WhatsApp");
  return { client, target };
}

async function sendBotText(conv: ConvLite, text: string): Promise<void> {
  const { client, target } = await metaTarget(conv);
  const res = await client.sendText(target.to, text, target.recipient);
  await persistBotOutbound({
    conv,
    content: text,
    messageType: "text",
    externalId: res.messages?.[0]?.id ?? null,
  });
}

async function sendGradeDocument(args: {
  conv: ConvLite;
  gradeUrl: string;
  fileName: string | null;
}): Promise<void> {
  const { conv, gradeUrl } = args;
  const { client, target } = await metaTarget(conv);

  let externalId: string | null;
  let fileName = args.fileName?.trim() || "grade-curricular.pdf";
  if (isOrgOwnedStorageUrl(gradeUrl)) {
    const stored = await readStoredMediaForSend(gradeUrl);
    if (!stored) throw new Error(`arquivo da grade não encontrado no storage (${gradeUrl})`);
    if (!args.fileName?.trim()) fileName = stored.fileName;
    const mediaId = await client.uploadMedia(stored.buffer, stored.mimeType, fileName);
    const res = await client.sendMediaById(target.to, mediaId, "document", undefined, fileName, undefined, target.recipient);
    externalId = res.messages?.[0]?.id ?? null;
  } else {
    const res = await client.sendDocument(target.to, gradeUrl, fileName, undefined, target.recipient);
    externalId = res.messages?.[0]?.id ?? null;
  }
  await persistBotOutbound({ conv, content: fileName, messageType: "document", externalId, mediaUrl: gradeUrl });
}

export async function handleProductButtonClick(args: {
  organizationId: string;
  conversationId: string;
  contactId: string;
  replyId: string;
  buttonTitle: string | null;
}): Promise<{
  handled: boolean;
  actionsRun: string[];
  errors: string[];
  /** O documento do produto foi enviado (não o aviso de indisponível). Ausente = não foi. */
  documentSent?: true;
}> {
  const parsed = parseButtonReplyId(args.replyId);
  if (!parsed) return { handled: false, actionsRun: [], errors: [] };

  const actionsRun: string[] = [];
  const errors: string[] = [];
  let documentSent = false;
  const { organizationId, conversationId, contactId } = args;

  // Template que contém o botão.
  let button: ProductMessageButton | null = null;
  try {
    const templates = await prisma.productMessageTemplate.findMany({ select: { id: true, buttons: true } });
    for (const t of templates) {
      const found = parseStoredButtons(t.buttons).find((b) => b.id === parsed.buttonId);
      if (found) {
        button = found;
        break;
      }
    }
  } catch (e) {
    log.error({ err: e }, "product-button-click: falha ao buscar template");
    errors.push(`template: ${errMsg(e)}`);
  }
  // Negócio: o do id; senão o aberto mais recente do contato; senão nenhum.
  let dealId: string | null = null;
  try {
    const byId = await prisma.deal.findFirst({ where: { id: parsed.dealId, contactId }, select: { id: true } });
    if (byId) {
      dealId = byId.id;
    } else {
      const open = await prisma.deal.findFirst({
        where: { contactId, status: "OPEN" },
        orderBy: { updatedAt: "desc" },
        select: { id: true },
      });
      dealId = open?.id ?? null;
    }
  } catch (e) {
    log.error({ err: e }, "product-button-click: falha ao resolver negócio");
    errors.push(`deal: ${errMsg(e)}`);
  }

  let product: {
    name: string;
    courseConfig?: { gradeUrl: string | null; gradeFileName: string | null } | null;
  } | null = null;
  try {
    product = await prisma.product.findFirst({
      where: { id: parsed.productId },
      select: { name: true, courseConfig: { select: { gradeUrl: true, gradeFileName: true } } },
    });
  } catch (e) {
    log.error({ err: e }, "product-button-click: falha ao buscar produto");
  }
  const productName = product?.name ?? "";

  const runAction = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
      actionsRun.push(label);
    } catch (e) {
      log.error({ err: e, action: label }, "product-button-click: ação falhou");
      errors.push(`${label}: ${errMsg(e)}`);
    }
  };

  if (!button) {
    // botão removido depois do envio: só registra o clique
  } else if (button.kind === "grade") {
    await runAction("grade", async () => {
      const gradeUrl = product?.courseConfig?.gradeUrl?.trim() || null;
      const usable =
        gradeUrl && (!isOrgOwnedStorageUrl(gradeUrl) || isStorageUrlOfOrg(gradeUrl, organizationId));
      const conv = await getConversationLite(conversationId);
      if (!conv) throw new Error("conversa não encontrada");
      if (!gradeUrl || !usable) {
        await sendBotText(conv, GRADE_UNAVAILABLE_TEXT);
        return;
      }
      await sendGradeDocument({
        conv,
        gradeUrl,
        fileName: product?.courseConfig?.gradeFileName ?? null,
      });
      documentSent = true;
    });
  } else {
    for (const action of button.actions) {
      await runAction(action.type, () => runCustomAction(action, { organizationId, conversationId, contactId, dealId }));
    }
  }

  if (dealId) {
    try {
      await createDealEvent(
        dealId,
        null,
        "PRODUCT_BUTTON_CLICKED",
        { buttonLabel: button?.label ?? args.buttonTitle ?? "", productName, actions: actionsRun },
        { type: "SYSTEM", label: "Sistema" },
      );
    } catch (e) {
      log.error({ err: e }, "product-button-click: falha ao gravar evento do negócio");
      errors.push(`deal_event: ${errMsg(e)}`);
    }
  }

  return { handled: true, actionsRun, errors, ...(documentSent ? { documentSent: true as const } : {}) };
}

async function runCustomAction(
  action: ProductButtonAction,
  ctx: { organizationId: string; conversationId: string; contactId: string; dealId: string | null },
): Promise<void> {
  const { organizationId, conversationId, contactId, dealId } = ctx;
  switch (action.type) {
    case "move_queue": {
      // Igual à transferência para departamento do inbox: grava o departamento,
      // registra a troca e aciona a Distribuição Inteligente escopada a ele.
      const before = await prisma.conversation.findUnique({
        where: { id: conversationId },
        select: {
          departmentId: true,
          assignedToId: true,
          assignedTo: { select: { type: true } },
          contactId: true,
          externalId: true,
        },
      });
      await prisma.conversation.update({
        where: { id: conversationId },
        data: { departmentId: action.departmentId },
        select: { id: true },
      });
      if (before) {
        await logConversationDepartmentChange({
          conversationId,
          contactId: before.contactId,
          externalId: before.externalId,
          fromDepartmentId: before.departmentId,
          toDepartmentId: action.departmentId,
          fromAssigneeId: before.assignedToId,
        });
      }
      // "Falar com atendente" não pode deixar o ticket com o agente de IA: a
      // distribuição não mexe no responsável quando está desligada.
      if (before?.assignedToId && before.assignedTo?.type === "AI") {
        await prisma.conversation.updateMany({
          where: { id: conversationId, assignedToId: before.assignedToId },
          data: { assignedToId: null },
        });
      }
      try {
        const distInput = departmentTransferDistributionInput({
          conversationId,
          contactId: before?.contactId ?? contactId,
          departmentId: action.departmentId,
          explicitAgent: false,
        });
        const outcome = await runDistributionExecuteOrInline(
          {
            organizationId,
            triggerSource: "MANUAL",
            conversationId,
            contactId: distInput.contactId,
            departmentId: action.departmentId,
            departmentIds: [action.departmentId],
            reassign: distInput.reassign,
            keepDealOwner: distInput.keepDealOwner,
            requestedByUserId: null,
          },
          () => executeManualDistribution(distInput),
        );
        if (outcome.kind === "unavailable") {
          log.warn({ conversationId }, "product-button-click: fila de distribuição indisponível — departamento já gravado");
        }
      } catch (e) {
        log.error({ err: e, conversationId }, "product-button-click: falha ao acionar distribuição");
      }
      return;
    }
    case "start_automation": {
      const auto = await prisma.automation.findFirst({
        where: { id: action.automationId },
        select: { id: true, active: true, triggerType: true, allowManualRun: true },
      });
      if (!auto) throw new Error("automação não encontrada");
      if (!auto.active) throw new Error("a automação está inativa");
      if (auto.triggerType !== "manual" && auto.allowManualRun !== true) {
        throw new Error("a automação não permite execução manual");
      }
      await enqueueAutomation(auto.id, {
        contactId,
        ...(dealId ? { dealId } : {}),
        event: "manual",
        data: { conversationId, dealId, manuallyTriggered: true, triggeredBy: "product_button" },
      });
      return;
    }
    case "add_tag": {
      const orgId = getOrgIdOrNull();
      const tag = await prisma.tag.findFirst({
        where: { id: action.tagId, ...(orgId ? { organizationId: orgId } : {}) },
        select: { id: true },
      });
      if (!tag) throw new Error("tag não encontrada");
      await prisma.tagOnContact.upsert({
        where: { contactId_tagId: { contactId, tagId: action.tagId } },
        create: { contactId, tagId: action.tagId },
        update: {},
      });
      if (dealId) {
        await prisma.tagOnDeal.upsert({
          where: { dealId_tagId: { dealId, tagId: action.tagId } },
          create: { dealId, tagId: action.tagId },
          update: {},
        });
      }
      return;
    }
    case "add_note": {
      const r = await createInternalNoteOnConversation({
        conversationId,
        actor: await systemActor(organizationId),
        content: action.text,
        dealId,
      });
      if (!r.ok) throw new Error(r.message);
      return;
    }
  }
}
