import { getContactWhatsAppTargets } from "@/lib/contact-whatsapp-target";
import { recordNoOrgChannel } from "@/lib/outbound-no-channel";
import { touchChatLastMessageAt } from "@/lib/conversation-last-message";
import { metaClientFromConfig } from "@/lib/meta-whatsapp/client";
import { enrichTemplateComponentsForFlowSend } from "@/lib/meta-whatsapp/enrich-template-flow";
import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { getOrgIdOrNull } from "@/lib/request-context";
import { publishNewMessage } from "@/lib/realtime-events";
import { buildOutboundTemplateMessageContent } from "@/lib/whatsapp-outbound-template-label";
import { fireTrigger, buildMessageTriggerData } from "@/services/automation-triggers";
import { getLogger } from "@/lib/logger";
import { noteMessageChange } from "@/lib/cache/message-versions";
import { checkProactiveSend, resolveConversationOrganizationId, withProactiveSendScope } from "@/lib/proactive-send-guard";

const log = getLogger("missed-call-schedule-offer");

function templateName(): string | null {
  const n = process.env.META_WHATSAPP_CALL_SCHEDULE_TEMPLATE_NAME?.trim();
  return n || null;
}

function templateLang(): string {
  return process.env.META_WHATSAPP_CALL_SCHEDULE_TEMPLATE_LANG?.trim() || "pt_BR";
}

function templateComponents(): unknown[] | undefined {
  const raw = process.env.META_WHATSAPP_CALL_SCHEDULE_TEMPLATE_COMPONENTS_JSON?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Após chamada de entrada perdida (sem `connect`), envia template Meta para o contacto
 * agendar / combinar retorno — se `META_WHATSAPP_CALL_SCHEDULE_TEMPLATE_NAME` estiver definido.
 */
type MissedCallOfferParams = {
  conversationId: string;
  contactId: string;
  callId: string;
};

export async function maybeSendMissedCallScheduleTemplate(params: MissedCallOfferParams): Promise<void> {
  if (!templateName()) return;
  // Oferta após chamada perdida é proativa (matriz E0.1, D2). Retida, não sai
  // e não é reenviada depois: a ligação perdida não fica na fila.
  // Org da conversa (NOT NULL) quando o webhook não trouxe contexto.
  const organizationId = getOrgIdOrNull() ?? (await resolveConversationOrganizationId(params.conversationId));
  const gate = await checkProactiveSend({ organizationId, origin: "missed_call_offer" });
  if (!gate.allowed) {
    log.info({ conv: params.conversationId, reason: gate.reason }, "[missed-call-schedule] retido pelo kill switch de envio proativo");
    return;
  }
  await withProactiveSendScope("missed_call_offer", () => sendMissedCallScheduleTemplate(params), organizationId);
}

async function sendMissedCallScheduleTemplate(params: MissedCallOfferParams): Promise<void> {
  const name = templateName();
  if (!name) return;

  // Resolve cliente Meta pelo canal da conversa (per-tenant). Sem isso,
  // o template "agendar retorno" saia pelo numero da primeira org configurada
  // no env -> cross-tenant leak.
  const conv = await prisma.conversation.findUnique({
    where: { id: params.conversationId },
    select: { channelRef: { select: { id: true, config: true } } },
  });
  const channelConfig = conv?.channelRef?.config as
    | Record<string, unknown>
    | null
    | undefined;
  const metaClient = metaClientFromConfig(channelConfig);

  if (!metaClient.configured) {
    log.warn("[missed-call-schedule] Canal sem credenciais Meta — template não enviado.");
    await recordNoOrgChannel({ source: "missed_call_offer", entityId: params.conversationId });
    return;
  }

  const extId = `call_schedule_tpl:${params.callId}`;
  const dup = await prisma.message.findFirst({
    where: { conversationId: params.conversationId, externalId: extId },
    select: { id: true },
  });
  if (dup) return;

  const waTarget = await getContactWhatsAppTargets(params.contactId);
  if (!waTarget?.to && !waTarget?.recipient) {
    log.warn("[missed-call-schedule] Contacto sem telefone/BSUID — template não enviado.");
    return;
  }

  const lang = templateLang();
  const components = templateComponents();

  let templateGraphId: string | null = null;
  try {
    const cfg = await prisma.whatsAppTemplateConfig.findFirst({
      where: { metaTemplateName: name },
      select: { metaTemplateId: true },
    });
    templateGraphId = cfg?.metaTemplateId?.trim() || null;
  } catch {
    /* ignore */
  }
  if (!templateGraphId) {
    log.warn({ templateName: name }, "[meta-flow-enrich] template config não encontrada");
  }

  let resolvedFlowToken: string | null = null;
  try {
    const enrichResult = await enrichTemplateComponentsForFlowSend(metaClient, {
      templateName: name,
      languageCode: lang,
      components,
      templateGraphId,
    });
    resolvedFlowToken = enrichResult.flowToken;
    await metaClient.sendTemplate(
      waTarget.to,
      name,
      lang,
      enrichResult.components,
      waTarget.recipient
    );
  } catch (e) {
    log.error({ err: e }, "[missed-call-schedule] Falha ao enviar template");
    return;
  }

  const content = buildOutboundTemplateMessageContent(name, "generic");
  const saved = await prisma.message.create({
    data: withOrgFromCtx({
      conversationId: params.conversationId,
      content,
      direction: "out",
      messageType: "template",
      senderName: "Sistema",
      externalId: extId,
      ...(typeof resolvedFlowToken === "string" && resolvedFlowToken.trim()
        ? { flowToken: resolvedFlowToken.trim() }
        : {}),
    }),
  });
  void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);

  await prisma.conversation
    .update({
      where: { id: params.conversationId },
      data: {
        lastMessageDirection: "out",
        updatedAt: new Date(),
      },
    })
    .catch(() => {});
  await touchChatLastMessageAt({
    conversationId: params.conversationId,
    message: saved,
  }).catch(() => {});

  fireTrigger("message_sent", {
    contactId: params.contactId,
    data: buildMessageTriggerData({
      channel: "WhatsApp",
      conversationId: params.conversationId,
      extra: { templateScheduleOffer: true },
    }),
  }).catch(() => {});

  publishNewMessage({
    organizationId: getOrgIdOrNull(),
    conversationId: params.conversationId,
    contactId: params.contactId,
    direction: "out",
    content,
    timestamp: new Date(),
  });
}
