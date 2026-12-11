/**
 * Graph sendText / sendTemplate do inbox.
 *
 * Roda no `worker-whatsapp` (withSystemContext no campaign-worker).
 * A API só persiste a mensagem `pending` e enfileira; fallback síncrono
 * quando Redis está down (rota de messages / sendTemplateToConversation).
 */
import { recordNoOrgChannel } from "@/lib/outbound-no-channel";
import { logEvent } from "@/services/activity-log";
import { fireTrigger, buildMessageTriggerData } from "@/services/automation-triggers";
import { getContactWhatsAppTargets } from "@/lib/contact-whatsapp-target";
import {
  formatMetaSendError,
  metaClientFromConfig,
} from "@/lib/meta-whatsapp/client";
import { enrichTemplateComponentsForFlowSend } from "@/lib/meta-whatsapp/enrich-template-flow";
import { prisma } from "@/lib/prisma";
import { isMetaOutboundTemplate, type MetaOutboundPayload } from "@/lib/queue";
import { sendWhatsAppText } from "@/lib/send-whatsapp";
import { publishOutboundStatus } from "@/lib/outbound-status-signal";
import { publishMessageStatus } from "@/lib/realtime-events";
import { maskPhone } from "@/lib/pii-mask";
import { getLogger } from "@/lib/logger";
import { noteMessageChange } from "@/lib/cache/message-versions";
import { isOutboundGuardBlockedError, type OutboundGuardBlocked } from "@/lib/outbound-guard-scope";
import { isProactiveSendHeldError } from "@/lib/proactive-send-guard";

const log = getLogger("jobs.whatsapp.meta-outbound");

export type MetaOutboundResult = {
  sendStatus: "sent" | "failed";
  externalId: string | null;
  metaError: string | null;
};

function publishStatus(
  organizationId: string,
  conversationId: string,
  messageId: string,
  status: "sent" | "failed",
  error?: string | null,
) {
  // RT-7: acorda a API que espera em `waitUntilSent` (POST /messages e
  // /attachments) sem ela ter que fazer polling no banco. Chamado sempre
  // DEPOIS do update de `sendStatus`.
  void publishOutboundStatus(messageId, status);
  try {
    publishMessageStatus({
      organizationId,
      conversationId,
      messageId,
      internalId: messageId,
      status,
      ...(error ? { error } : {}),
    });
  } catch {
    // best-effort
  }
}

async function markConversationError(
  conversationId: string,
  hasError: boolean,
): Promise<void> {
  await prisma.conversation
    .update({
      where: { id: conversationId },
      data: { hasError },
    })
    .catch(() => {});
}

async function afterSuccessfulSend(
  payload: MetaOutboundPayload,
  externalId: string | null,
): Promise<MetaOutboundResult> {
  await markConversationError(payload.conversationId, false);
  publishStatus(
    payload.organizationId,
    payload.conversationId,
    payload.messageId,
    "sent",
  );

  void logEvent({
    type: "MESSAGE_SENT",
    entityType: "MESSAGE",
    entityId: payload.messageId,
    entityLabel: payload.senderName ?? "Mensagem enviada",
    conversationId: payload.conversationId,
    contactId: payload.contactId,
    meta: {
      preview: payload.content.slice(0, 200),
      channel: "WhatsApp",
      via: payload.kind === "template" ? "meta-template" : "meta",
      externalId,
    },
  });

  fireTrigger("message_sent", {
    contactId: payload.contactId,
    data: buildMessageTriggerData({
      channel: "WhatsApp",
      channelId: payload.channelId ?? undefined,
      conversationId: payload.conversationId,
      content: payload.content,
    }),
  }).catch((err) => log.warn({ err }, "[automation trigger] message_sent"));

  return {
    sendStatus: "sent",
    externalId,
    metaError: null,
  };
}

async function failOutbound(
  payload: MetaOutboundPayload,
  error: string,
  /** Trava de última milha: retenção registrada; sem erro na conversa e sem retry. */
  blocked?: OutboundGuardBlocked,
): Promise<never> {
  await prisma.message
    .updateMany({
      where: { id: payload.messageId, sendStatus: "pending" },
      data: { sendStatus: "failed", sendError: error },
    })
    .catch(() => {});
  void noteMessageChange(payload.organizationId, payload.conversationId, "upd", payload.messageId);
  if (!blocked) await markConversationError(payload.conversationId, true);
  publishStatus(
    payload.organizationId,
    payload.conversationId,
    payload.messageId,
    "failed",
    error,
  );
  throw blocked ?? new Error(error);
}

async function processMetaOutboundTemplate(
  payload: MetaOutboundPayload,
): Promise<MetaOutboundResult> {
  const tpl = payload.template;
  if (!tpl?.templateName) {
    return failOutbound(payload, "Payload de template ausente");
  }

  const channel = payload.channelId
    ? await prisma.channel.findUnique({
        where: { id: payload.channelId },
        select: { id: true, config: true },
      })
    : null;
  const client = metaClientFromConfig(
    (channel?.config as Record<string, unknown> | null | undefined) ?? null,
  );
  if (!client.configured) {
    await recordNoOrgChannel({
      organizationId: payload.organizationId,
      source: "meta_outbound_template",
      entityId: payload.messageId,
    });
    return failOutbound(payload, "no_org_channel: Meta WhatsApp API não configurada para a organização.");
  }

  const waTarget = await getContactWhatsAppTargets(payload.contactId);
  if (!waTarget) {
    return failOutbound(payload, "Contato sem telefone nem BSUID WhatsApp.");
  }

  try {
    let sendComponents = Array.isArray(tpl.components) ? tpl.components : undefined;
    let resolvedFlowToken = tpl.flowToken?.trim() || null;
    if (tpl.knownHasFlowButton !== false) {
      const enrichResult = await enrichTemplateComponentsForFlowSend(client, {
        templateName: tpl.templateName,
        languageCode: tpl.languageCode,
        components: sendComponents,
        flowToken: resolvedFlowToken,
        flowActionData: tpl.flowActionData ?? null,
        templateGraphId: tpl.templateGraphId,
        strictFlowEnrich: false,
      });
      sendComponents = enrichResult.components;
      resolvedFlowToken = enrichResult.flowToken;
    }

    const result = await client.sendTemplate(
      waTarget.to,
      tpl.templateName,
      tpl.languageCode,
      sendComponents,
      waTarget.recipient,
    );
    const externalId = result.messages?.[0]?.id ?? null;
    log.info(
      {
        template: tpl.templateName,
        channel: payload.channelId ?? "ENV",
        to: maskPhone(waTarget.to),
        recipient: waTarget.recipient ?? null,
        wamid: externalId,
        flowEnrich: tpl.knownHasFlowButton !== false,
      },
      "[meta-send-template] enviado",
    );

    await prisma.message.update({
      where: { id: payload.messageId },
      data: {
        sendStatus: "sent",
        ...(externalId ? { externalId } : {}),
        ...(resolvedFlowToken?.trim() ? { flowToken: resolvedFlowToken.trim() } : {}),
        ...(tpl.templateConfigId ? { templateConfigId: tpl.templateConfigId } : {}),
      },
    });
    void noteMessageChange(payload.organizationId, payload.conversationId, "upd", payload.messageId, externalId);

    return afterSuccessfulSend(payload, externalId);
  } catch (err) {
    // Kill switch (E0.1): retenção, não falha — o consumidor reagenda o job.
    if (isProactiveSendHeldError(err)) throw err;
    if (isOutboundGuardBlockedError(err)) return failOutbound(payload, err.message, err);
    return failOutbound(payload, formatMetaSendError(err));
  }
}

export async function processMetaOutbound(
  payload: MetaOutboundPayload,
): Promise<MetaOutboundResult> {
  if (isMetaOutboundTemplate(payload)) {
    return processMetaOutboundTemplate(payload);
  }

  let channelRef: { id: string; provider: string } | null = null;
  if (payload.channelId) {
    const ch = await prisma.channel.findUnique({
      where: { id: payload.channelId },
      select: { id: true, provider: true },
    });
    channelRef = ch;
  }

  const result = await sendWhatsAppText({
    conversationId: payload.conversationId,
    contactId: payload.contactId,
    channelRef,
    content: payload.content,
    messageId: payload.messageId,
    replyContextWamid: payload.replyContextWamid,
    waJid: payload.waJid,
  });

  if (result.failed && result.guardBlocked) {
    // Trava de última milha: a bolha já ficou `failed` com o motivo; o erro
    // é `UnrecoverableError` (nada de nova tentativa) e não marca a conversa.
    publishStatus(payload.organizationId, payload.conversationId, payload.messageId, "failed", result.error);
    throw result.guardBlocked;
  }
  if (result.failed) {
    await markConversationError(payload.conversationId, true);
    publishStatus(
      payload.organizationId,
      payload.conversationId,
      payload.messageId,
      "failed",
      result.error,
    );
    throw new Error(result.error ?? "Falha no envio de texto Meta");
  }

  return afterSuccessfulSend(payload, result.externalId);
}
