import {
  metaClientFromConfig,
  formatMetaSendError,
} from "@/lib/meta-whatsapp/client";
import { logAudit } from "@/lib/audit/log";
import { getContactWhatsAppTargets } from "@/lib/contact-whatsapp-target";
import {
  BaileysOutboundAlreadyQueuedError,
  enqueueBaileysOutbound,
} from "@/lib/queue";
import { prisma } from "@/lib/prisma";
import { logMessageFailed } from "@/services/activity-log";
import { noteMessageRowChange } from "@/lib/cache/message-versions";
import { isOutboundGuardBlockedError, type OutboundGuardBlocked } from "@/lib/outbound-guard-scope";
import { isProactiveSendHeldError } from "@/lib/proactive-send-guard";
import {
  isWebchatChannelRef,
  WEBCHAT_UNSUPPORTED_SEND_MESSAGE,
} from "@/lib/webchat/outbound-guard";

type ChannelInfo = {
  id: string;
  provider: string;
} | null | undefined;

type SendTextOpts = {
  conversationId: string;
  contactId: string;
  channelRef: ChannelInfo;
  content: string;
  messageId: string;
  replyContextWamid?: string | null;
  waJid?: string | null;
  /**
   * Só o worker de mensagem agendada preenche. Vira `jobId` do BullMQ
   * para não haver dois jobs do mesmo agendamento.
   */
  baileysJobId?: string;
};

type SendTextResult = {
  externalId: string | null;
  failed: boolean;
  error: string | null;
  /** Retido pela trava de última milha: retenção, não falha de envio. Não repetir. */
  guardBlocked?: OutboundGuardBlocked;
};

/**
 * Marca a mensagem como falha (sendStatus/sendError) e registra o evento
 * `MESSAGE_FAILED` no Activity Log (feed `/logs` + estatisticas). Ponto
 * unico para todas as falhas imediatas de envio de texto (Meta e Baileys).
 * O log busca o nome do contato (Origem) de forma fire-and-forget.
 */
async function markFailed(
  opts: SendTextOpts,
  error: string,
  source: "api" | "baileys",
): Promise<SendTextResult> {
  const failedRow = await prisma.message
    .update({
      where: { id: opts.messageId },
      data: { sendStatus: "failed", sendError: error },
    })
    .catch(() => null);
  void noteMessageRowChange(failedRow, "upd");
  void (async () => {
    const contact = await prisma.contact
      .findUnique({
        where: { id: opts.contactId },
        select: { name: true, phone: true },
      })
      .catch(() => null);
    await logMessageFailed({
      messageId: opts.messageId,
      conversationId: opts.conversationId,
      contactId: opts.contactId,
      contactLabel: contact?.name ?? null,
      contactSublabel: contact?.phone ?? null,
      error,
      source,
      channel: "WhatsApp",
    });
  })();
  return { externalId: null, failed: true, error };
}

/**
 * Sends a WhatsApp text message via the appropriate provider
 * (Meta Cloud API or Baileys), determined by the conversation's channel.
 */
export async function sendWhatsAppText(opts: SendTextOpts): Promise<SendTextResult> {
  const provider = opts.channelRef?.provider;

  // Conversa webchat não sai por WhatsApp (nem pelo cliente global do .env).
  if (isWebchatChannelRef(opts.channelRef)) {
    return markFailed(opts, WEBCHAT_UNSUPPORTED_SEND_MESSAGE, "api");
  }

  if (provider === "BAILEYS_MD" && opts.channelRef) {
    return sendViaBaileys(opts);
  }

  return sendViaMeta(opts);
}

/**
 * Cliente Meta da conversa. Sem canal com credencial, devolve cliente NÃO
 * configurado (nunca o singleton do .env): a mensagem de uma org não pode sair
 * pelo número de outra. Exceção por org: `META_ENV_FALLBACK_ORG_IDS`.
 */
async function getMetaClient(channelRef: ChannelInfo) {
  let organizationId: string | null = null;
  if (channelRef?.id) {
    const ch = await prisma.channel.findUnique({
      where: { id: channelRef.id },
      select: { config: true, organizationId: true },
    });
    organizationId = ch?.organizationId ?? null;
    const cfg = ch?.config as Record<string, unknown> | null | undefined;
    const client = metaClientFromConfig(cfg, { organizationId });
    if (client.configured) return { client, organizationId };
  }
  return {
    client: metaClientFromConfig(null, { organizationId }),
    organizationId,
  };
}

async function sendViaMeta(opts: SendTextOpts): Promise<SendTextResult> {
  const { client, organizationId } = await getMetaClient(opts.channelRef);

  if (!client.configured) {
    await logAudit({
      entity: "outbound",
      action: "no_org_channel",
      // null explícito gravaria sem org; undefined => org do contexto.
      organizationId: organizationId ?? undefined,
      entityId: opts.messageId,
      metadata: { source: "send_whatsapp_text", conversationId: opts.conversationId },
    });
    return markFailed(
      opts,
      "no_org_channel: a organização não tem canal Meta com credenciais; envio bloqueado.",
      "api",
    );
  }

  const waTarget = await getContactWhatsAppTargets(opts.contactId);
  if (!waTarget) {
    return markFailed(opts, "Contato sem telefone nem BSUID WhatsApp.", "api");
  }

  try {
    const result = await client.sendText(
      waTarget.to,
      opts.content,
      waTarget.recipient,
      opts.replyContextWamid,
    );
    const externalId = result.messages?.[0]?.id ?? null;
    if (externalId) {
      // Grava wamid + sent juntos: o webhook de status (sent/delivered/read)
      // procura por externalId. Sem isso o ACK não encontra a mensagem.
      const sentRow = await prisma.message.update({
        where: { id: opts.messageId },
        data: { externalId, sendStatus: "sent" },
      });
      void noteMessageRowChange(sentRow, "upd");
    }
    return { externalId, failed: false, error: null };
  } catch (err) {
    // Kill switch (E0.1): quem abriu o escopo proativo decide a retenção.
    if (isProactiveSendHeldError(err)) throw err;
    const error = formatMetaSendError(err);
    const failed = await markFailed(opts, error, "api");
    return isOutboundGuardBlockedError(err) ? { ...failed, guardBlocked: err } : failed;
  }
}

async function sendViaBaileys(opts: SendTextOpts): Promise<SendTextResult> {
  let targetJid = opts.waJid ?? null;

  if (!targetJid) {
    const contact = await prisma.contact.findUnique({
      where: { id: opts.contactId },
      select: { phone: true },
    });

    if (!contact?.phone) {
      return markFailed(opts, "Contato sem telefone para envio via Baileys.", "baileys");
    }
    targetJid = contact.phone;
  }

  try {
    await enqueueBaileysOutbound(
      {
        channelId: opts.channelRef!.id,
        to: targetJid,
        content: opts.content,
        messageType: "text",
        conversationId: opts.conversationId,
        messageId: opts.messageId,
        replyTo: opts.replyContextWamid ?? undefined,
      },
      opts.baileysJobId ? { jobId: opts.baileysJobId } : undefined,
    );
    return { externalId: null, failed: false, error: null };
  } catch (err) {
    if (err instanceof BaileysOutboundAlreadyQueuedError) {
      // O job que já está na fila faz o envio. Esta bolha não pode seguir
      // pendente, e o agendamento não é falha: a outra tentativa entrega.
      await markFailed(
        opts,
        "Envio já reservado por outra tentativa deste agendamento.",
        "baileys",
      );
      return { externalId: null, failed: false, error: null };
    }
    const error = formatMetaSendError(err);
    return markFailed(opts, error, "baileys");
  }
}

type SendMediaOpts = {
  conversationId: string;
  contactId: string;
  channelRef: ChannelInfo;
  messageId: string;
  mediaUrl: string;
  messageType: string;
  caption?: string;
  waJid?: string | null;
  mime?: string;
  originalName?: string;
};

/**
 * Sends a media message via the appropriate provider.
 * For Baileys, enqueues a job; for Meta, calls the Graph API directly.
 */
export async function sendWhatsAppMedia(opts: SendMediaOpts): Promise<SendTextResult> {
  const provider = opts.channelRef?.provider;

  if (isWebchatChannelRef(opts.channelRef)) {
    return { externalId: null, failed: true, error: WEBCHAT_UNSUPPORTED_SEND_MESSAGE };
  }

  if (provider === "BAILEYS_MD" && opts.channelRef) {
    let targetJid = opts.waJid ?? null;

    if (!targetJid) {
      const contact = await prisma.contact.findUnique({
        where: { id: opts.contactId },
        select: { phone: true },
      });

      if (!contact?.phone) {
        return { externalId: null, failed: true, error: "Contato sem telefone para Baileys." };
      }
      targetJid = contact.phone;
    }

    try {
      const job = await enqueueBaileysOutbound({
        channelId: opts.channelRef.id,
        to: targetJid,
        content: opts.caption ?? "",
        mediaUrl: opts.mediaUrl,
        messageType: opts.messageType,
        conversationId: opts.conversationId,
        messageId: opts.messageId,
        mime: opts.mime,
        originalName: opts.originalName,
      });
      if (!job) {
        return {
          externalId: null,
          failed: true,
          error: "Redis indisponível — não foi possível enfileirar envio Baileys.",
        };
      }
      return { externalId: null, failed: false, error: null };
    } catch (err) {
      const error = formatMetaSendError(err);
      return { externalId: null, failed: true, error };
    }
  }

  // Meta path handled by existing code in the route
  return { externalId: null, failed: false, error: null };
}

export function isBaileysChannel(channelRef: ChannelInfo): boolean {
  return channelRef?.provider === "BAILEYS_MD";
}
