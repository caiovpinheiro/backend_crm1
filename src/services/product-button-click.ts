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
import { CARD_BUTTON_SENDER, cardButtonFailureText } from "@/services/ai-v2/card-button-reply";
import { isMetaTransientServiceCode } from "@/lib/meta-whatsapp/error-catalog";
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

/** Motivo curto para o evento do negócio: código ou mensagem sem endereço, caminho, e-mail nem número longo. */
function reasonOf(e: unknown): string {
  const x = (e ?? {}) as { name?: string; code?: unknown; httpStatus?: unknown };
  if (x.name === "MetaGraphError") return `meta_${String(x.code ?? "?")}_http_${String(x.httpStatus ?? "?")}`;
  // Erro do banco traz a consulta (com valores) na mensagem: só o tipo e o código.
  if (x.name?.startsWith("PrismaClient")) return `${x.name} ${typeof x.code === "string" ? x.code : ""}`.trim();
  return errMsg(e)
    .split("\n")[0]
    .replace(/\([^)]*\)/g, "")
    .replace(/\S*[/@]\S*/g, "…")
    .replace(/\+?\d[\d\s().-]{4,}\d/g, "#")
    .trim()
    .slice(0, 100);
}

/** Falha de transporte em que a requisição nem saiu. */
const NOT_SENT_NETWORK_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
/** Limite de taxa da Meta: recusou sem enviar e passa sozinho. */
const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131056]);
const RETRY_DELAY_MS = 1_000;

function isNetworkBeforeSend(e: unknown): boolean {
  const x = (e ?? {}) as { name?: string; causeCode?: string };
  return x.name === "MetaGraphNetworkError" && NOT_SENT_NETWORK_CODES.has(x.causeCode ?? "");
}

/** Reenviar a mensagem só quando é certo que ela não saiu E o erro passa sozinho (senão arrisca cópia). */
function isSafeResend(e: unknown): boolean {
  const x = (e ?? {}) as { name?: string; code?: unknown };
  return isNetworkBeforeSend(e) || (x.name === "MetaGraphError" && RATE_LIMIT_CODES.has(x.code as number));
}

/** O provedor (ou a trava de envio) garante que nada foi entregue? */
function isSurelyNotSent(e: unknown): boolean {
  const x = (e ?? {}) as { name?: string; code?: unknown; httpStatus?: number };
  if (isNetworkBeforeSend(e) || x.code === "OUTBOUND_GUARD_BLOCKED") return true;
  const status = x.httpStatus ?? 0;
  return x.name === "MetaGraphError" && status >= 400 && status < 500 && status !== 408 && !isMetaTransientServiceCode(x.code as number);
}

async function retryOnce<T>(fn: () => Promise<T>, shouldRetry: (e: unknown) => boolean = () => true): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!shouldRetry(e)) throw e;
    log.warn({ err: e }, "product-button-click: falha no envio do documento, tentando de novo");
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    return fn();
  }
}

/** Onde o envio do documento parou, para o motivo gravado e para saber se algo pode ter chegado. */
type SendProgress = { stage: "file" | "upload" | "send" | "record"; sent: boolean };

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
  progress: SendProgress;
}): Promise<void> {
  const { conv, gradeUrl, progress } = args;
  const { client, target } = await metaTarget(conv);

  let fileName = args.fileName?.trim() || "grade-curricular.pdf";
  let send: () => ReturnType<typeof client.sendDocument>;
  if (isOrgOwnedStorageUrl(gradeUrl)) {
    // Ler o arquivo e subir para a Meta não manda nada à pessoa: qualquer falha pode repetir.
    const mediaId = await retryOnce(async () => {
      progress.stage = "file";
      const stored = await readStoredMediaForSend(gradeUrl);
      if (!stored) throw new Error(`arquivo da grade não encontrado no storage (${gradeUrl})`);
      if (!args.fileName?.trim()) fileName = stored.fileName;
      progress.stage = "upload";
      return client.uploadMedia(stored.buffer, stored.mimeType, fileName);
    });
    send = () => client.sendMediaById(target.to, mediaId, "document", undefined, fileName, undefined, target.recipient);
  } else {
    send = () => client.sendDocument(target.to, gradeUrl, fileName, undefined, target.recipient);
  }
  progress.stage = "send";
  const res = await retryOnce(send, isSafeResend);
  progress.sent = true;
  progress.stage = "record";
  const externalId = res.messages?.[0]?.id ?? null;
  await persistBotOutbound({ conv, content: fileName, messageType: "document", externalId, mediaUrl: gradeUrl });
}

/** O toque não gerou documento, aviso nem ação: o que o agente precisa saber para continuar. */
export type ButtonFailure = {
  buttonLabel: string;
  productName: string;
  /** O botão era o de documento. */
  document: boolean;
  /** O envio foi tentado e o provedor não confirmou nem recusou. */
  unconfirmed: boolean;
};

/** Grava o fato como nota interna da conversa: é de onde o turno do agente o lê. */
export async function noteCardButtonFailure(args: {
  organizationId: string;
  conversationId: string;
  failure: ButtonFailure;
}): Promise<void> {
  const r = await createInternalNoteOnConversation({
    conversationId: args.conversationId,
    actor: { ...(await systemActor(args.organizationId)), name: CARD_BUTTON_SENDER },
    content: cardButtonFailureText(args.failure),
  });
  if (!r.ok) throw new Error(r.message);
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
  /** Nada chegou à pessoa e nenhuma ação rodou. Ausente nos demais casos. */
  failure?: ButtonFailure;
}> {
  const parsed = parseButtonReplyId(args.replyId);
  if (!parsed) return { handled: false, actionsRun: [], errors: [] };

  const actionsRun: string[] = [];
  const errors: string[] = [];
  let documentSent = false;
  /** Motivos curtos (sem dado pessoal) para o evento do negócio. */
  const reasons: string[] = [];
  const progress: SendProgress = { stage: "file", sent: false };
  let lastSendSurelyFailed = false;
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
    reasons.push(`template: ${reasonOf(e)}`);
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
    reasons.push(`deal: ${reasonOf(e)}`);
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
      lastSendSurelyFailed = isSurelyNotSent(e);
      log.error({ err: e, action: label }, "product-button-click: ação falhou");
      errors.push(`${label}: ${errMsg(e)}`);
      const stage = label === "grade" && progress.stage !== "file" ? `:${progress.stage}` : "";
      reasons.push(`${label}${stage}: ${reasonOf(e)}`);
    }
  };

  if (!button) {
    // botão removido depois do envio: registra o clique e o motivo
    reasons.push("button_not_found");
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
        progress,
      });
      documentSent = true;
    });
  } else {
    if (button.actions.length === 0) reasons.push("button_without_actions");
    for (const action of button.actions) {
      await runAction(action.type, () => runCustomAction(action, { organizationId, conversationId, contactId, dealId }));
    }
  }

  const buttonLabel = button?.label ?? args.buttonTitle ?? "";
  if (dealId) {
    try {
      await createDealEvent(
        dealId,
        null,
        "PRODUCT_BUTTON_CLICKED",
        {
          buttonLabel,
          productName,
          actions: actionsRun,
          ...(reasons.length ? { reason: reasons.join("; ").slice(0, 200) } : {}),
        },
        { type: "SYSTEM", label: "Sistema" },
      );
    } catch (e) {
      log.error({ err: e }, "product-button-click: falha ao gravar evento do negócio");
      errors.push(`deal_event: ${errMsg(e)}`);
    }
  }

  const failure: ButtonFailure | undefined =
    actionsRun.length === 0 && !progress.sent
      ? {
          buttonLabel,
          productName,
          document: button?.kind === "grade",
          unconfirmed: progress.stage === "send" && !lastSendSurelyFailed,
        }
      : undefined;

  return {
    handled: true,
    actionsRun,
    errors,
    ...(documentSent ? { documentSent: true as const } : {}),
    ...(failure ? { failure } : {}),
  };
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
