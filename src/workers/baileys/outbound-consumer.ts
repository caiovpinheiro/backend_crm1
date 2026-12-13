import { Worker, type Job } from "bullmq";
import IORedis from "ioredis";
import fs from "fs/promises";

import { guessInputExt, prepareWhatsAppAudio } from "@/lib/audio-convert";
import { prisma } from "@/lib/prisma";
import { prismaBase } from "@/lib/prisma-base";
import {
  BAILEYS_OUTBOUND_QUEUE_NAME,
  type BaileysOutboundPayload,
} from "@/lib/queue";
import { parseStoragePath, readStoredFile } from "@/lib/storage/local";
import { resolveLegacyUploadPath } from "@/lib/meta-whatsapp/template-example-media";
import { MEDIA_PROCESS_MAX_BYTES } from "@/lib/media-byte-limits";
import { safeFetchBytes, SafeFetchError } from "@/lib/safe-fetch";
import { logMessageFailed } from "@/services/activity-log";
import { publishMessageStatus } from "@/lib/realtime-events";
import { withSystemContext } from "@/lib/webhook-context";
import { isOutboundGuardBlockedError, withOutboundGuardScope } from "@/lib/outbound-guard-scope";
import { PROACTIVE_HOLD_EXPIRED_MESSAGE, runProactiveAwareJob } from "@/lib/proactive-send-queue";
import type { BaileysManager } from "./baileys-manager";
import { noteContactActivity } from "./contact-typing";
import type { AnyMessageContent, WAMessage } from "@whiskeysockets/baileys";
import { maskPhone } from "@/lib/pii-mask";
import { getLogger } from "@/lib/logger";
import { noteMessageChange, noteMessageRowChange } from "@/lib/cache/message-versions";

const log = getLogger("worker.baileys.outbound-consumer");

export function startOutboundConsumer(
  manager: BaileysManager,
  redisUrl: string,
): Worker<BaileysOutboundPayload> {
  const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });

  const worker = new Worker<BaileysOutboundPayload>(
    BAILEYS_OUTBOUND_QUEUE_NAME,
    baileysOutboundProcessor(manager),
    { connection },
  );

  worker.on("failed", (job, err) => {
    log.error({ jobId: job?.id, err: err.message }, "[baileys-outbound] job falhou");
  });

  worker.on("completed", (job) => {
    log.info({ jobId: job.id }, "[baileys-outbound] job concluído");
  });

  log.info({ queue: BAILEYS_OUTBOUND_QUEUE_NAME }, "[baileys-outbound] ouvindo fila");
  return worker;
}

async function markFailed(messageId: string, error: string) {
  // Activity Log (feed /logs + estatisticas). O worker roda fora de um
  // request — resolve org via prismaBase e envolve updates em contexto.
  void (async () => {
    const msg = await prismaBase.message.findUnique({
      where: { id: messageId },
      select: {
        organizationId: true,
        conversationId: true,
        conversation: {
          select: {
            contactId: true,
            contact: { select: { name: true, phone: true } },
          },
        },
      },
    });
    if (!msg?.organizationId) return;
    await withSystemContext(msg.organizationId, async () => {
      await prisma.message.update({
        where: { id: messageId },
        data: { sendStatus: "failed", sendError: error },
      });
      void noteMessageChange(msg.organizationId, msg.conversationId, "upd", messageId);
      publishMessageStatus({
        organizationId: msg.organizationId,
        conversationId: msg.conversationId,
        messageId,
        status: "failed",
        error,
      });
      await logMessageFailed({
        messageId,
        conversationId: msg.conversationId,
        contactId: msg.conversation?.contactId ?? null,
        contactLabel: msg.conversation?.contact?.name ?? null,
        contactSublabel: msg.conversation?.contact?.phone ?? null,
        error,
        source: "baileys",
        channel: "WhatsApp",
      });
    });
  })();
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), ms);
    }),
  ]);
}

/** Chave da mensagem a citar/reagir. Em grupo, mensagem de outro precisa do `participant`. */
export function waKeyFor(
  jid: string,
  ref: { id: string; fromMe: boolean; participant?: string | null },
): { remoteJid: string; id: string; fromMe: boolean; participant?: string } {
  const key: { remoteJid: string; id: string; fromMe: boolean; participant?: string } = {
    remoteJid: jid,
    id: ref.id,
    fromMe: ref.fromMe,
  };
  if (!ref.fromMe && ref.participant && jid.endsWith("@g.us")) key.participant = ref.participant;
  return key;
}

/**
 * Processador da fila `baileys-outbound` (exportado para os testes). Cada
 * tentativa do BullMQ (inclusive a retentativa) relê a chave e a validade da
 * org DONA DO CANAL antes do WhatsApp; `session.sendMessage` relê de novo
 * dentro do escopo. Retido → volta para a fila sem gastar tentativa.
 */
export function baileysOutboundProcessor(manager: BaileysManager) {
  return (job: Job<BaileysOutboundPayload>, token?: string) =>
    runProactiveAwareJob(
      job,
      token,
      {
        queue: "baileys-outbound",
        payload: job.data,
        resolveOrganizationId: () => channelOrganizationId(job.data.channelId),
        // Retido além da validade: a bolha fica como não enviada, com o motivo.
        onExpired: async () => {
          if (job.data.messageId) await markFailed(job.data.messageId, PROACTIVE_HOLD_EXPIRED_MESSAGE);
        },
        onOrgSuspended: async () => {
          if (job.data.messageId) await markFailed(job.data.messageId, "Empresa suspensa: mensagem não enviada.");
        },
      },
      () =>
        withOutboundGuardScope(
          { sender: job.data.outboundSender ?? "human", origin: job.data.outboundOrigin },
          () => processBaileysOutbound(manager, job),
        ),
    );
}

/** Um job de envio Baileys (corpo do consumidor). */
async function processBaileysOutbound(
  manager: BaileysManager,
  job: Job<BaileysOutboundPayload>,
): Promise<void> {
  const {
    channelId,
    to,
    content,
    mediaUrl,
    replyTo,
    messageType,
    messageId,
    mime: payloadMime,
    originalName,
    groupMessageId,
    quoted,
    reaction,
  } = job.data;

  const session = manager.getSession(channelId);
  if (!session?.socket) {
    if (messageId) await markFailed(messageId, "Sessão Baileys não está conectada");
    throw new Error(`Sessão ${channelId} não conectada`);
  }

  const jid = to.includes("@") ? to : to.replace(/\D/g, "") + "@s.whatsapp.net";

  // Reação em grupo: não é mensagem nova, só o emoji na mensagem citada.
  if (messageType === "reaction" && reaction) {
    await withTimeout(
      session.sendMessage(jid, {
        react: { text: reaction.emoji, key: waKeyFor(jid, reaction.key) },
      }),
      15_000,
      "WhatsApp não confirmou a reação",
    );
    log.info({ jid: maskPhone(jid) }, "[baileys-outbound] reação enviada");
    return;
  }

  let waContent: AnyMessageContent;

  if (mediaUrl && messageType !== "text") {
    // PR 1.3: storage tenant-scoped passou a usar `/api/storage/...`.
    // Mantemos compatibilidade com `/uploads/...` legacy enquanto
    // mídias antigas existirem no FS.
    let buffer: Buffer | undefined;

    // Etapa 1 / B7: storage só da org dona do canal; legado confinado a
    // `public/uploads` (sem `..`). Fora disso não lê o arquivo.
    const parsed = parseStoragePath(mediaUrl);
    if (parsed) {
      const ownerOrgId = await channelOrganizationId(channelId);
      if (ownerOrgId && parsed.orgId === ownerOrgId) {
        const stored = await readStoredFile(parsed.orgId, parsed.bucket, parsed.fileName);
        if (stored) buffer = stored.buffer;
      } else {
        log.warn({ channelId }, "[baileys-outbound] mídia de storage de outra org ignorada");
      }
    } else if (mediaUrl.startsWith("/uploads/")) {
      const localPath = resolveLegacyUploadPath(mediaUrl);
      if (localPath) {
        try {
          buffer = await fs.readFile(localPath);
        } catch {
          /* file not found — fallback to URL */
        }
      }
    }

    // Etapa 1.1: URL externa é baixada aqui pelo safeFetch (só IP público,
    // redirects revalidados, teto de bytes e de tempo). Antes ia como
    // `{ url }` para o Baileys, que baixa qualquer host (rede interna) e,
    // sem `http`, ABRE O CAMINHO COMO ARQUIVO LOCAL do servidor.
    if (!buffer && /^https?:\/\//i.test(mediaUrl)) {
      buffer = await downloadOutboundMedia(mediaUrl);
    }
    if (!buffer) {
      const reason = "Mídia não encontrada ou endereço não permitido.";
      if (messageId) await markFailed(messageId, reason);
      throw new Error(reason);
    }
    const mediaPayload = buffer;

    const ext = mediaUrl.split(".").pop()?.toLowerCase() ?? "";
    const mimeFromExt: Record<string, string> = {
      jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
      mp4: "video/mp4", mov: "video/quicktime", "3gp": "video/3gpp",
      ogg: "audio/ogg; codecs=opus", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav",
      pdf: "application/pdf", doc: "application/msword",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      xls: "application/vnd.ms-excel",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
    const detectedMime = mimeFromExt[ext] ?? "application/octet-stream";

    switch (messageType) {
      case "image":
        waContent = { image: mediaPayload, caption: content || undefined };
        break;
      case "video":
        waContent = { video: mediaPayload, caption: content || undefined };
        break;
      case "audio":
      case "ptt": {
        let audioBuffer = buffer;
        let audioMime = detectedMime.startsWith("audio/")
          ? detectedMime
          : "audio/mpeg";
        let isPtt = messageType === "ptt";
        let sendAsDocument = false;
        let documentMime = detectedMime;

        if (buffer?.length) {
          const inputMime = payloadMime || detectedMime;
          const prepared = await prepareWhatsAppAudio(
            buffer,
            guessInputExt(inputMime),
            originalName || mediaUrl.split("/").pop() || "audio.webm",
          );
          if (!prepared.ok) {
            if (messageId) await markFailed(messageId, prepared.reason);
            throw new Error(prepared.reason);
          }
          audioBuffer = prepared.payload.buffer;
          audioMime = prepared.payload.mime;
          isPtt = prepared.payload.voice;
          sendAsDocument = prepared.payload.delivery === "document";
          documentMime = prepared.payload.mime;
          const nextType = sendAsDocument
            ? "document"
            : isPtt
              ? "ptt"
              : "audio";
          if (nextType !== messageType && messageId) {
            const retyped = await prismaBase.message
              .update({
                where: { id: messageId },
                data: { messageType: nextType },
              })
              .catch(() => null);
            void noteMessageRowChange(retyped, "upd");
          }
          log.info(
            {
              delivery: prepared.payload.delivery,
              inputBytes: buffer.length,
              outputBytes: audioBuffer.length,
            },
            "[baileys-outbound] áudio preparado",
          );
        }

        if (sendAsDocument && audioBuffer) {
          waContent = {
            document: audioBuffer,
            mimetype: documentMime,
            fileName: originalName || mediaUrl.split("/").pop() || "audio.bin",
          };
        } else {
          waContent = {
            audio: audioBuffer ?? mediaPayload,
            mimetype: isPtt ? "audio/ogg; codecs=opus" : audioMime,
            ptt: isPtt,
          };
        }
        break;
      }
      case "sticker":
        waContent = { sticker: mediaPayload };
        break;
      case "document":
        waContent = {
          document: mediaPayload,
          mimetype: detectedMime,
          fileName: content || mediaUrl.split("/").pop() || "file",
        };
        break;
      default:
        waContent = { text: content || "[media]" };
    }
  } else {
    waContent = { text: content };
  }

  if (replyTo) {
    (waContent as Record<string, unknown>).quoted = {
      key: { remoteJid: jid, id: replyTo },
    };
  }

  // Grupo: o `quoted` vai como 3º argumento com a mensagem original
  // (sem `message` o WhatsApp não desenha o quadro da citação).
  const sendOpts = quoted
    ? {
        quoted: {
          key: waKeyFor(jid, quoted),
          message: { conversation: quoted.text || " " },
        } as WAMessage,
      }
    : undefined;

  let sent: Awaited<ReturnType<typeof session.sendMessage>>;
  try {
    sent = await withTimeout(
      session.sendMessage(jid, waContent, sendOpts),
      15_000,
      "WhatsApp não confirmou o envio",
    );
  } catch (err) {
    // Trava de última milha: retenção registrada na bolha, sem nova tentativa
    // (o erro é `UnrecoverableError`: o BullMQ não repete).
    if (isOutboundGuardBlockedError(err) && messageId) await markFailed(messageId, err.message);
    throw err;
  }
  // Mensagem de grupo do CRM: guarda o id do WhatsApp para reagir/responder depois.
  if (groupMessageId && sent?.key?.id) {
    await prismaBase.whatsAppGroupMessage
      .update({ where: { id: groupMessageId }, data: { waMessageId: sent.key.id }, select: { id: true } })
      .catch((err) => log.warn({ groupMessageId, err }, "[baileys-outbound] id do WhatsApp não gravado no grupo"));
  }
  if (sent?.key?.id) {
    log.info({ messageId: sent.key.id, jid: maskPhone(jid) }, "[baileys-outbound] enviado");
  } else {
    log.warn({ jid: maskPhone(jid) }, "[baileys-outbound] send sem id de mensagem");
  }

  if (!messageId) return;

  // Prisma scoped exige RequestContext. Sem withSystemContext o
  // externalId nunca era gravado (.catch engolia) → ACKs de
  // delivered/read do Baileys não achavam a mensagem por wamid.
  const meta = await prismaBase.message.findUnique({
    where: { id: messageId },
    select: {
      organizationId: true,
      conversationId: true,
      conversation: {
        select: { contactId: true, status: true, lastInboundAt: true },
      },
    },
  });
  // "digitando…" do contato: resposta do CRM numa conversa aberta em
  // que o contato JÁ escreveu renova/assina a presença do JID. Envio
  // frio (sem inbound neste ticket) não assina — ver `contact-typing.ts`.
  if (meta?.organizationId && meta.conversation?.contactId) {
    noteContactActivity(channelId, {
      jid,
      organizationId: meta.organizationId,
      conversationId: meta.conversationId,
      contactId: meta.conversation.contactId,
      conversationStatus: meta.conversation.status,
      contactHasWritten: meta.conversation.lastInboundAt != null,
    });
  }
  if (meta?.organizationId && sent?.key?.id) {
    await withSystemContext(meta.organizationId, async () => {
      const sentRow = await prisma.message.update({
        where: { id: messageId },
        data: { externalId: sent.key!.id!, sendStatus: "sent" },
      });
      void noteMessageRowChange(sentRow, "upd");
      publishMessageStatus({
        organizationId: meta.organizationId,
        conversationId: meta.conversationId,
        messageId,
        status: "sent",
      });
    });
  }
}

/** Baixa mídia de URL externa com as travas de SSRF; `undefined` se não der. */
async function downloadOutboundMedia(url: string): Promise<Buffer | undefined> {
  try {
    const { response, buffer } = await safeFetchBytes(
      url,
      { cache: "no-store" },
      { maxBytes: MEDIA_PROCESS_MAX_BYTES, timeoutMs: 20_000, maxRedirects: 3 },
    );
    if (!response.ok) {
      log.warn({ status: response.status }, "[baileys-outbound] download de mídia falhou");
      return undefined;
    }
    return buffer;
  } catch (err) {
    log.warn(
      { code: err instanceof SafeFetchError ? err.code : undefined },
      "[baileys-outbound] mídia recusada pelo safe-fetch",
    );
    return undefined;
  }
}

/** Org dona do canal (registro persistido), para a guarda do kill switch. */
async function channelOrganizationId(channelId: string): Promise<string | null> {
  const ch = await prismaBase.channel.findUnique({
    where: { id: channelId },
    select: { organizationId: true },
  });
  return ch?.organizationId ?? null;
}
