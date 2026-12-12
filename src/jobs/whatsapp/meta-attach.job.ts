/**
 * Upload Graph + sendMediaById de anexo do inbox (áudio/imagem/vídeo/doc).
 * Áudio: remux WebM/Opus → Ogg/Opus antes do POST.
 *
 * Roda no `worker-whatsapp` (campaign-worker). A API só persiste o
 * arquivo original e cria a mensagem `pending`.
 *
 * Também é o fallback síncrono quando Redis está indisponível — o
 * caller (rota de attachments) já está em RequestContext.
 */
import { looksLikeWebchatChannelConfig } from "@/lib/webchat/outbound-guard";
import { recordNoOrgChannel } from "@/lib/outbound-no-channel";
import {
  guessInputExt,
  metaCloudAudioUploadBlocked,
  prepareWhatsAppAudio,
  WHATSAPP_VIDEO_MAX_BYTES,
  WHATSAPP_VIDEO_TOO_LARGE_MESSAGE,
} from "@/lib/audio-convert";
import { getDecryptedChannelConfig } from "@/lib/channels/config";
import { getCacheClient } from "@/lib/cache/redis-client";
import { formatMetaSendError, isDefinitiveMetaRejection, metaClientFromConfig } from "@/lib/meta-whatsapp/client";
import { prisma } from "@/lib/prisma";
import type { MetaAttachKind, MetaAttachPayload } from "@/lib/queue";
import { publishMessageStatus } from "@/lib/realtime-events";
import {
  mimeFromFilename,
  parseStoragePath,
  readLegacyUploadsFile,
  readStoredFile,
  resolveOutboundAttachmentMime,
} from "@/lib/storage/local";
import { logMessageFailed } from "@/services/activity-log";
import { fireTrigger } from "@/services/automation-triggers";
import { maskPhone } from "@/lib/pii-mask";
import { getLogger } from "@/lib/logger";
import { noteMessageChange } from "@/lib/cache/message-versions";
import { isOutboundGuardBlockedError } from "@/lib/outbound-guard-scope";
import { isProactiveSendHeldError } from "@/lib/proactive-send-guard";

const log = getLogger("jobs.whatsapp.meta-attach");

export type MetaAttachResult = {
  sendStatus: "sent" | "failed";
  audioDelivery: "voice" | "audio" | "document" | null;
  metaError: string | null;
  messageType: string;
  externalId: string | null;
};

/**
 * Media id da Meta gravado por mensagem. Se o envio der timeout, a retentativa
 * da fila reaproveita o mesmo id em vez de subir o arquivo de novo: a trava de
 * duplicata usa o id na impressão digital, e um id novo esconderia a cópia.
 * Melhor esforço: sem Redis, volta a subir de novo (comportamento anterior).
 */
const MEDIA_ID_TTL_SEC = 3600;
const mediaIdKey = (messageId: string) => `meta-attach:media-id:${messageId}`;

async function recallUploadedMediaId(messageId: string): Promise<string | null> {
  try {
    return (await getCacheClient()?.get(mediaIdKey(messageId))) ?? null;
  } catch {
    return null;
  }
}

async function rememberUploadedMediaId(messageId: string, mediaId: string): Promise<void> {
  try {
    await getCacheClient()?.set(mediaIdKey(messageId), mediaId, "EX", MEDIA_ID_TTL_SEC);
  } catch {
    /* melhor esforço */
  }
}

async function forgetUploadedMediaId(messageId: string): Promise<void> {
  try {
    await getCacheClient()?.del(mediaIdKey(messageId));
  } catch {
    /* melhor esforço */
  }
}

const TERMINAL_OK = new Set(["sent", "delivered", "read"]);

function resolveKind(payload: MetaAttachPayload): MetaAttachKind {
  if (payload.kind) return payload.kind;
  const mime = payload.mime ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime) return "document";
  return "audio";
}

function publishStatus(
  organizationId: string,
  conversationId: string,
  messageId: string,
  status: string,
  error?: string | null,
) {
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

async function markFailed(
  payload: MetaAttachPayload,
  error: string,
  extras?: { messageType?: string; audioDelivery?: MetaAttachResult["audioDelivery"] },
): Promise<MetaAttachResult> {
  await prisma.message
    .updateMany({
      where: { id: payload.messageId, sendStatus: "pending" },
      data: {
        sendStatus: "failed",
        sendError: error,
        ...(extras?.messageType ? { messageType: extras.messageType } : {}),
      },
    })
    .catch(() => {});
  void noteMessageChange(payload.organizationId, payload.conversationId, "upd", payload.messageId);

  await prisma.conversation
    .update({
      where: { id: payload.conversationId },
      data: { hasError: true },
    })
    .catch(() => {});

  publishStatus(
    payload.organizationId,
    payload.conversationId,
    payload.messageId,
    "failed",
    error,
  );

  const msg = await prisma.message
    .findUnique({
      where: { id: payload.messageId },
      select: {
        conversation: {
          select: { contactId: true, contact: { select: { name: true, phone: true } } },
        },
      },
    })
    .catch(() => null);

  void logMessageFailed({
    messageId: payload.messageId,
    conversationId: payload.conversationId,
    contactId: msg?.conversation?.contactId ?? null,
    contactLabel: msg?.conversation?.contact?.name ?? null,
    contactSublabel: msg?.conversation?.contact?.phone ?? null,
    error,
    source: "api",
    channel: "WhatsApp",
  });

  return {
    sendStatus: "failed",
    audioDelivery: extras?.audioDelivery ?? null,
    metaError: error,
    messageType: extras?.messageType ?? "audio",
    externalId: null,
  };
}

/**
 * Cancelamento antes de sair (resposta de voz superada por mensagem nova do
 * cliente, ou pedido do reconciliador): a Meta não é chamada. Não marca erro
 * na conversa — não é falha de envio.
 */
async function markCancelled(payload: MetaAttachPayload, reason: string): Promise<MetaAttachResult> {
  await prisma.message
    .updateMany({ where: { id: payload.messageId, sendStatus: "pending" }, data: { sendStatus: "failed", sendError: reason } })
    .catch(() => {});
  void noteMessageChange(payload.organizationId, payload.conversationId, "upd", payload.messageId);
  publishStatus(payload.organizationId, payload.conversationId, payload.messageId, "failed", reason);
  return { sendStatus: "failed", audioDelivery: null, metaError: reason, messageType: "audio", externalId: null };
}

export async function processMetaAttach(
  payload: MetaAttachPayload,
): Promise<MetaAttachResult> {
  const msg = await prisma.message.findUnique({
    where: { id: payload.messageId },
    select: {
      id: true,
      sendStatus: true,
      sendError: true,
      externalId: true,
      mediaUrl: true,
      messageType: true,
      channelId: true,
      conversationId: true,
      conversation: {
        select: {
          id: true,
          contactId: true,
          channelId: true,
          organizationId: true,
          contact: { select: { phone: true, whatsappBsuid: true } },
        },
      },
    },
  });

  let kind = resolveKind(payload);

  if (!msg) {
    return {
      sendStatus: "failed",
      audioDelivery: null,
      metaError: "Mensagem não encontrada.",
      messageType: kind,
      externalId: null,
    };
  }

  const current = (msg.sendStatus ?? "").toLowerCase();
  if (msg.externalId || TERMINAL_OK.has(current)) {
    return {
      sendStatus: "sent",
      audioDelivery: null,
      metaError: null,
      messageType: msg.messageType,
      externalId: msg.externalId,
    };
  }

  // Cancelado antes de sair: o reconciliador da entrega de voz pediu
  // (`cancelled:request`) e este job confirma (`cancelled:ack`) sem chamar a Meta.
  const cancelledBefore = (msg.sendError ?? "").startsWith("cancelled:");
  if (current === "failed" && cancelledBefore) {
    if (msg.sendError === "cancelled:request") {
      await prisma.message
        .updateMany({ where: { id: payload.messageId, sendStatus: "failed", sendError: "cancelled:request" }, data: { sendError: "cancelled:ack" } })
        .catch(() => {});
      void noteMessageChange(payload.organizationId, payload.conversationId, "upd", payload.messageId);
    }
    return { sendStatus: "failed", audioDelivery: null, metaError: "cancelled", messageType: msg.messageType, externalId: null };
  }
  // Resposta de voz superada: o cliente escreveu (além de cortesia) depois da
  // última mensagem que ela respondia. Cobre conversão e fila lentas.
  if (payload.supersedeAfter && kind === "audio") {
    const since = new Date(payload.supersedeAfter);
    if (!Number.isNaN(since.getTime())) {
      const newer = await prisma.message
        .findMany({
          where: { conversationId: payload.conversationId, direction: "in", createdAt: { gt: since } },
          select: { content: true, messageType: true },
          take: 5,
        })
        .catch(() => null);
      // Não deu para ler as mensagens novas: desconhecido = não envia (cancela como falha de conferência, sem chamar a Meta).
      if (newer === null) return markCancelled(payload, "cancelled:check_failed");
      if (newer.length > 0) {
        const { isCourtesyOnlyInbound } = await import("@/services/post-close-return");
        if (newer.some((m) => !isCourtesyOnlyInbound(m.content, m.messageType))) {
          return markCancelled(payload, "cancelled:superseded");
        }
      }
    }
  }

  // Quem enfileirou já subiu o arquivo para a Meta (a API, onde ele existe):
  // envia pelo id, sem precisar do arquivo neste processo. Áudio nunca vem
  // assim — a conversão é aqui.
  const preUploadedId = kind !== "audio" && payload.mediaId?.trim() ? payload.mediaId.trim() : null;

  const storedPath = msg.mediaUrl ? parseStoragePath(msg.mediaUrl) : null;
  let stored: { buffer: Buffer; mimeType: string } | null = null;
  let storedFileName = storedPath?.fileName ?? payload.originalName ?? "file";

  if (!preUploadedId) {
    if (storedPath && storedPath.orgId === payload.organizationId) {
      stored = await readStoredFile(
        storedPath.orgId,
        storedPath.bucket,
        storedPath.fileName,
      );
    } else if (msg.mediaUrl?.startsWith("/uploads/") || msg.mediaUrl?.startsWith("/api/uploads/")) {
      const relative = msg.mediaUrl.replace(/^\/api/, "").replace(/^\/uploads\//, "");
      stored = await readLegacyUploadsFile(relative);
      storedFileName = relative.split("/").pop() || storedFileName;
    }

    // Sem o arquivo neste processo: mesmo read do envio de mídia das
    // automações — variantes de nome (mp4↔MP4, jpg↔jpeg), /uploads legado e
    // GET no servidor da API (STORAGE_PEER_URL / NEXTAUTH_URL com
    // CRON_SECRET). Com storage em disco (sem S3), o arquivo gravado pela API
    // não existe no volume do worker de WhatsApp: o anexo de modelo falhava
    // enquanto o inbox mostrava o vídeo.
    if (!stored?.buffer.length && storedPath && storedPath.orgId === payload.organizationId && msg.mediaUrl) {
      const { readStoredMediaForSend } = await import("@/lib/storage/read-for-send");
      const found = await readStoredMediaForSend(msg.mediaUrl).catch(() => null);
      if (found?.buffer.length) {
        stored = { buffer: found.buffer, mimeType: found.mimeType };
        storedFileName = found.fileName;
      }
    }

    if (!stored?.buffer.length) {
      if (!storedPath || storedPath.orgId !== payload.organizationId) {
        return markFailed(payload, "Arquivo não encontrado no storage.", {
          messageType: kind,
        });
      }
      // Sem objeto nenhum ≠ objeto vazio: "vazio ou ilegível" escondia que o
      // arquivo não existe no storage (upload não concluído, trocado ou apagado).
      return markFailed(
        payload,
        stored ? "Arquivo vazio ou ilegível." : "Arquivo não encontrado no storage — envie o arquivo de novo.",
        { messageType: kind },
      );
    }
  }

  const classifiedMime = resolveOutboundAttachmentMime({
    rawType: payload.mime || stored?.mimeType || "",
    fileNames: [payload.originalName, storedFileName],
  });
  if (classifiedMime.startsWith("video/") && kind === "audio") {
    kind = "video";
  }

  let mediaType: "image" | "audio" | "video" | "document" = kind;
  let sendAsVoice = false;
  let audioDelivery: MetaAttachResult["audioDelivery"] = null;
  let uploadMime =
    classifiedMime !== "application/octet-stream"
      ? classifiedMime
      : payload.mime || stored?.mimeType || "application/octet-stream";
  let uploadName = payload.originalName || storedFileName;
  let storeBuffer = stored?.buffer ?? Buffer.alloc(0);
  const originalBytes = storeBuffer.length;

  if (kind === "video") {
    if (!uploadMime.startsWith("video/")) {
      const fromName = mimeFromFilename(uploadName);
      uploadMime = fromName.startsWith("video/") ? fromName : "video/mp4";
    }
    if (!preUploadedId && storeBuffer.length > WHATSAPP_VIDEO_MAX_BYTES) {
      return markFailed(payload, WHATSAPP_VIDEO_TOO_LARGE_MESSAGE, { messageType: "video" });
    }
  }

  if (kind === "audio") {
    const inputExt = guessInputExt(payload.mime);
    log.info(
      { mime: payload.mime, inputExt },
      "[meta-attach] Convertendo audio para formato aceito pela Meta",
    );
    const prepared = await prepareWhatsAppAudio(
      storeBuffer,
      inputExt,
      payload.originalName,
      { loudnorm: payload.normalizeLoudness === true },
    );
    if (!prepared.ok) {
      return markFailed(payload, prepared.reason);
    }
    const blocked = metaCloudAudioUploadBlocked(prepared.payload);
    if (blocked) {
      log.warn(
        { failReason: prepared.payload.failReason ?? prepared.payload.mime },
        "[meta-attach] Áudio não enviável à Meta",
      );
      return markFailed(payload, blocked, {
        messageType: "audio",
        audioDelivery: "document",
      });
    }
    // Só serve como voz: não cai para áudio comum nem para documento.
    if (payload.voiceOnly && !prepared.payload.voice) {
      return markFailed(payload, "O áudio não pôde ser convertido em mensagem de voz.", {
        messageType: "audio",
        audioDelivery: prepared.payload.delivery,
      });
    }
    mediaType = prepared.payload.delivery === "document" ? "document" : "audio";
    sendAsVoice = prepared.payload.voice;
    audioDelivery = prepared.payload.delivery;
    uploadMime = prepared.payload.mime;
    uploadName = prepared.payload.fileName;
    storeBuffer = prepared.payload.buffer;
    log.info(
      {
        audioDelivery,
        originalBytes,
        storedBytes: storeBuffer.length,
        mime: uploadMime,
        voice: sendAsVoice,
      },
      "[meta-attach] Preparo OK",
    );
  }

  const channelId = msg.channelId ?? msg.conversation.channelId;
  const channel = channelId
    ? await prisma.channel.findUnique({
        where: { id: channelId },
        select: { id: true, provider: true, config: true },
      })
    : null;

  const config = channel
    ? getDecryptedChannelConfig({
        provider: channel.provider,
        config: channel.config,
      })
    : null;
  const metaClient = metaClientFromConfig(config);

  const digits = msg.conversation.contact?.phone?.replace(/\D/g, "") ?? "";
  const to = digits.length >= 8 ? digits : undefined;
  const recipient = msg.conversation.contact?.whatsappBsuid?.trim() || undefined;

  if (!metaClient.configured) {
    if (!looksLikeWebchatChannelConfig(config)) {
      await recordNoOrgChannel({
        organizationId: payload.organizationId,
        source: "meta_attach_job",
        entityId: msg.id,
      });
    }
    return markFailed(
      payload,
      `no_org_channel: Meta API nao configurada para o canal (channel=${channel?.id ?? "sem canal"})`,
      { messageType: sendAsVoice ? "ptt" : mediaType, audioDelivery },
    );
  }
  if (!to && !recipient) {
    return markFailed(payload, "Contato sem telefone nem BSUID WhatsApp", {
      messageType: sendAsVoice ? "ptt" : mediaType,
      audioDelivery,
    });
  }

  let externalId: string | null = null;
  let metaSendError: string | null = null;

  try {
    let mediaId = preUploadedId ?? (await recallUploadedMediaId(payload.messageId));
    if (!mediaId) {
      mediaId = await metaClient.uploadMedia(storeBuffer, uploadMime, uploadName);
      await rememberUploadedMediaId(payload.messageId, mediaId);
    }
    const result = await metaClient.sendMediaById(
      to,
      mediaId,
      mediaType,
      mediaType !== "audio" ? payload.caption || undefined : undefined,
      mediaType === "document" ? payload.originalName : undefined,
      sendAsVoice,
      recipient,
    );
    externalId = result.messages?.[0]?.id ?? null;
    log.info(
      {
        mediaType,
        to: maskPhone(to),
        recipient: recipient ?? null,
        channel: channel?.id ?? "ENV",
        mime: uploadMime,
        mediaId,
        wamid: externalId,
        voice: sendAsVoice,
      },
      "[meta-attach] Enviado",
    );
  } catch (err) {
    // Kill switch (E0.1): retenção, não falha — o consumidor reagenda o job.
    if (isProactiveSendHeldError(err)) throw err;
    // Trava de última milha: retenção, sem nova tentativa (o worker marca a bolha).
    if (isOutboundGuardBlockedError(err)) throw err;
    // Recusa definitiva: o id pode ser a causa (inválido/expirado); a próxima tentativa sobe de novo.
    if (isDefinitiveMetaRejection(err)) await forgetUploadedMediaId(payload.messageId);
    const errMsg = formatMetaSendError(err);
    log.error({ err: errMsg }, "[meta-attach] Falha ao enviar para Meta");
    metaSendError = errMsg;
  }

  const storedType = sendAsVoice ? "ptt" : mediaType;

  if (metaSendError) {
    // Erro de rede/Graph: relança pra o BullMQ retryar (até 3x).
    // O handler `failed` do worker marca a mensagem se esgotar.
    throw new Error(metaSendError);
  }

  await prisma.message.update({
    where: { id: payload.messageId },
    data: {
      sendStatus: "sent",
      sendError: null,
      messageType: storedType,
      ...(externalId ? { externalId } : {}),
    },
  });
  void noteMessageChange(payload.organizationId, payload.conversationId, "upd", payload.messageId, externalId);

  await prisma.conversation
    .update({
      where: { id: payload.conversationId },
      data: { hasError: false },
    })
    .catch(() => {});

  publishStatus(
    payload.organizationId,
    payload.conversationId,
    payload.messageId,
    "sent",
  );

  fireTrigger("message_sent", {
    contactId: msg.conversation.contactId,
    data: { channel: "WhatsApp", content: payload.caption || "[Anexo]" },
  }).catch((err) => log.warn({ err }, "[automation trigger] message_sent"));

  return {
    sendStatus: "sent",
    audioDelivery,
    metaError: null,
    messageType: storedType,
    externalId,
  };
}
