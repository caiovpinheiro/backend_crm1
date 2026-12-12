import { recordNoOrgChannel } from "@/lib/outbound-no-channel";
import { NextResponse } from "next/server";

import { withOrgContext } from "@/lib/auth-helpers";
import { outboundPrecheckResponse } from "@/lib/outbound-precheck-response";
import { requireChannelScope } from "@/lib/authz/resource-policy";
import { getContactChannelSession, getConversationSession } from "@/lib/channel-session";
import { requireConversationAccessAndLoad } from "@/lib/conversation-access";
import { touchChatLastMessageAt } from "@/lib/conversation-last-message";
import { resolveOutboundChannel } from "@/lib/outbound-channel";
import {
  WHATSAPP_VIDEO_MAX_BYTES,
  WHATSAPP_VIDEO_TOO_LARGE_MESSAGE,
} from "@/lib/audio-convert";
import { ATTACHMENT_ALLOWED_PREFIXES, ATTACHMENT_MAX_BYTES } from "@/lib/attachment-allowlist";
import { sniffAttachment } from "@/lib/file-sniff";
import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { enqueueMetaAttach } from "@/lib/queue";
import { metaClientFromConfig } from "@/lib/meta-whatsapp/client";
import {
  isWebchatConversation,
  WEBCHAT_UNSUPPORTED_SEND_MESSAGE,
  WEBCHAT_UNSUPPORTED_STATUS,
} from "@/lib/webchat/outbound-guard";
import { sendWhatsAppMedia, isBaileysChannel } from "@/lib/send-whatsapp";
import { publishNewMessage } from "@/lib/realtime-events";
import {
  generateFileName,
  locateReusableStoredObject,
  resolveOrgOwnedReuseUrl,
  resolveOutboundAttachmentMime,
  reuseFileNameAliases,
  saveFile,
  statStoredFile,
  type OrgOwnedReuseUrl,
} from "@/lib/storage/local";
import { ingestProductCoverForReuse } from "@/lib/storage/ingest-product-cover";
import { readUpstreamFallbackBytes } from "@/lib/storage/upstream-fallback";
import { getConversationLite, reopenResolvedAsNewTicket } from "@/services/conversations";
import { fireTrigger } from "@/services/automation-triggers";
import { markMessageProductSent } from "@/services/product-sent-trigger";
import { cancelPendingForConversation } from "@/services/scheduled-messages";
import { waitForMessageSendStatus } from "@/lib/wait-message-send-status";
import { getLogger } from "@/lib/logger";
import { ServerTiming } from "@/lib/server-timing";
import { logEvent } from "@/services/activity-log";
import { noteMessageChange } from "@/lib/cache/message-versions";

const log = getLogger("api/conversations/[id]/attachments");

type RouteContext = { params: Promise<{ id: string }> };

/** Mesmos campos de `getConversationLite` (`services/conversations.ts`). */
const CONVERSATION_LITE_SELECT = {
  id: true, externalId: true, contactId: true, status: true,
  channel: true, channelId: true, waJid: true, organizationId: true,
  number: true,
  createdAt: true,
  lastInboundAt: true,
  assignedToId: true,
  assignedTo: { select: { id: true, name: true, type: true } },
  pinnedNoteId: true,
  channelRef: {
    select: {
      id: true, provider: true, config: true, name: true,
      phoneNumber: true, type: true, status: true,
    },
  },
} as const;

const MAX_FILE_SIZE = ATTACHMENT_MAX_BYTES;
const ALLOWED_PREFIXES = ATTACHMENT_ALLOWED_PREFIXES;

function isFileLike(v: unknown): v is Blob & { name?: string } {
  return (
    v instanceof Blob ||
    (typeof v === "object" && v !== null && typeof (v as Blob).arrayBuffer === "function" && typeof (v as Blob).size === "number")
  );
}

async function blobToBuffer(blob: Blob): Promise<Buffer> {
  try {
    return Buffer.from(await blob.arrayBuffer());
  } catch {
    const reader = blob.stream().getReader();
    const parts: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) parts.push(value);
    }
    return Buffer.concat(parts);
  }
}

function resolveMediaType(mime: string): "image" | "audio" | "video" | "document" {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return "document";
}

/**
 * Derive a reliable MIME from blob type + filename(s).
 * `.mp4` / "WhatsApp Video" are video — never audio/mp4 from audio-convert.
 */
function resolveMime(rawType: string, ...fileNames: string[]): string {
  return resolveOutboundAttachmentMime({ rawType, fileNames });
}

type AttachmentSource =
  | {
      mode: "upload";
      file: Blob & { name?: string };
      caption: string;
      requestedChannelId: string | null;
      waitUntilSent?: boolean;
      /** Nota interna: grava na conversa e não envia ao cliente. */
      asNote?: boolean;
      productId?: string;
      dealId?: string;
    }
  | {
      mode: "reuse";
      publicUrl: string;
      fileName: string;
      mimeBase: string;
      caption: string;
      requestedChannelId: string | null;
      waitUntilSent?: boolean;
      /** Produto: não avisa o chat até o worker Meta terminar. */
      deferChatUntilSent?: boolean;
      asNote?: boolean;
      productId?: string;
      dealId?: string;
    };

function readChannelId(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function urlsFromTemplateAttachments(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const url = (item as { url?: unknown }).url;
    if (typeof url === "string" && url.trim()) out.push(url.trim());
  }
  return out;
}

/** Outra URL gravada no modelo (path legado / bucket diferente). */
async function locateFromTemplateRow(
  orgId: string,
  parsedReuse: OrgOwnedReuseUrl,
): Promise<OrgOwnedReuseUrl | null> {
  const fileName = parsedReuse.fileName;
  const rows = await prisma.messageTemplate.findMany({
    where: {
      organizationId: orgId,
      OR: [
        { mediaUrl: parsedReuse.url },
        { mediaUrl: { contains: fileName } },
      ],
    },
    select: { mediaUrl: true, attachments: true },
    take: 8,
  });
  const seen = new Set<string>([parsedReuse.url]);
  for (const row of rows) {
    const candidates = [
      ...(typeof row.mediaUrl === "string" ? [row.mediaUrl] : []),
      ...urlsFromTemplateAttachments(row.attachments),
    ];
    for (const raw of candidates) {
      if (seen.has(raw)) continue;
      seen.add(raw);
      const parsed = resolveOrgOwnedReuseUrl(raw, orgId);
      if (!parsed) continue;
      const hit = await locateReusableStoredObject(parsed);
      if (hit) {
        log.warn(
          { orgId, bucket: hit.bucket, fileName: hit.fileName },
          "[attachments] reuse via template row",
        );
        return hit;
      }
    }
  }
  return null;
}

async function parseAttachmentRequest(
  request: Request,
  orgId: string,
): Promise<{ ok: true; source: AttachmentSource } | { ok: false; response: NextResponse }> {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return {
        ok: false,
        response: NextResponse.json({ message: "JSON inválido." }, { status: 400 }),
      };
    }
    const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const reuseRaw = typeof rec.reuseUrl === "string" ? rec.reuseUrl : "";
    let parsedReuse = resolveOrgOwnedReuseUrl(reuseRaw, orgId);
    if (!parsedReuse) {
      parsedReuse = await ingestProductCoverForReuse(orgId, reuseRaw);
    }
    if (!parsedReuse) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            message:
              "URL de mídia inválida. Só é possível reutilizar arquivos do storage desta organização.",
          },
          { status: 400 },
        ),
      };
    }
    let resolved = await locateReusableStoredObject(parsedReuse);
    if (!resolved) {
      const fromTemplate = await locateFromTemplateRow(orgId, parsedReuse);
      if (fromTemplate) resolved = fromTemplate;
    }
    if (!resolved) {
      // GET /api/storage ainda 200 via STORAGE_FALLBACK_URL (arquivo só
      // no backend legado). Reuse só via Spaces — 404. Importa o body
      // para a key canônica e segue por referência. Env vazia retorna
      // imediatamente. Vídeo: 15s (700ms não baixa mp4).
      const cookie = request.headers.get("cookie");
      const names = reuseFileNameAliases(parsedReuse.fileName);
      let imported: Buffer | null = null;
      let importName = parsedReuse.fileName;
      for (const fileName of names) {
        const joined = `${parsedReuse.orgId}/${parsedReuse.bucket}/${fileName}`;
        imported = await readUpstreamFallbackBytes(joined, cookie);
        if (imported) {
          importName = fileName;
          break;
        }
      }
      if (imported) {
        if (
          imported.length > WHATSAPP_VIDEO_MAX_BYTES &&
          resolveMime("", importName, parsedReuse.fileName).startsWith("video/")
        ) {
          return {
            ok: false,
            response: NextResponse.json(
              {
                message: WHATSAPP_VIDEO_TOO_LARGE_MESSAGE,
                code: "WHATSAPP_VIDEO_TOO_LARGE",
              },
              { status: 413 },
            ),
          };
        }
        const saved = await saveFile({
          orgId: parsedReuse.orgId,
          bucket: parsedReuse.bucket,
          fileName: importName,
          buffer: imported,
        });
        log.warn(
          { orgId: parsedReuse.orgId, bucket: parsedReuse.bucket, importName },
          "[attachments] reuse imported from STORAGE_FALLBACK_URL",
        );
        resolved = {
          url: saved.url,
          orgId: parsedReuse.orgId,
          bucket: parsedReuse.bucket,
          fileName: importName,
        };
      }
    }
    if (!resolved) {
      log.warn(
        { orgId: parsedReuse.orgId, bucket: parsedReuse.bucket, fileName: parsedReuse.fileName },
        "[attachments] reuse miss",
      );
      return {
        ok: false,
        response: NextResponse.json(
          {
            message:
              "Mídia do modelo não está no storage. Abra o modelo e envie o arquivo de novo.",
            code: "TEMPLATE_MEDIA_MISSING",
          },
          { status: 404 },
        ),
      };
    }
    const fileName =
      typeof rec.fileName === "string" && rec.fileName.trim()
        ? rec.fileName.trim().slice(0, 255)
        : resolved.fileName;
    const clientMime =
      typeof rec.mimeType === "string"
        ? rec.mimeType
        : typeof rec.mediaType === "string"
          ? rec.mediaType
          : "";
    const mimeBase = resolveMime(
      clientMime,
      fileName,
      resolved.fileName,
      parsedReuse.fileName,
    );
    if (rec.asNote !== true && mimeBase.startsWith("video/") && !resolved.legacyRelative) {
      const st = await statStoredFile(resolved.orgId, resolved.bucket, resolved.fileName);
      if (st && st.size > WHATSAPP_VIDEO_MAX_BYTES) {
        return {
          ok: false,
          response: NextResponse.json(
            {
              message: WHATSAPP_VIDEO_TOO_LARGE_MESSAGE,
              code: "WHATSAPP_VIDEO_TOO_LARGE",
            },
            { status: 413 },
          ),
        };
      }
    }
    if (!ALLOWED_PREFIXES.some((p) => mimeBase.startsWith(p))) {
      return {
        ok: false,
        response: NextResponse.json(
          { message: `Tipo não suportado: ${mimeBase}` },
          { status: 400 },
        ),
      };
    }
    return {
      ok: true,
      source: {
        mode: "reuse",
        publicUrl: resolved.url,
        fileName,
        mimeBase,
        caption: typeof rec.caption === "string" ? rec.caption : "",
        requestedChannelId: readChannelId(rec.channelId),
        waitUntilSent: rec.waitUntilSent === true,
        deferChatUntilSent: rec.deferChatUntilSent === true,
        asNote: rec.asNote === true,
        productId: readChannelId(rec.productId) ?? undefined,
        dealId: readChannelId(rec.dealId) ?? undefined,
      },
    };
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch (err) {
    log.error({ err }, "[attachments] formData parse error");
    return {
      ok: false,
      response: NextResponse.json({ message: "Erro ao processar upload." }, { status: 400 }),
    };
  }

  const raw = form.get("file");
  if (!raw || !isFileLike(raw) || raw.size === 0) {
    return {
      ok: false,
      response: NextResponse.json({ message: "Nenhum arquivo enviado." }, { status: 400 }),
    };
  }

  return {
    ok: true,
    source: {
      mode: "upload",
      file: raw,
      caption: (form.get("caption") as string) ?? "",
      requestedChannelId: readChannelId(form.get("channelId")),
      asNote: form.get("asNote") === "1" || form.get("asNote") === "true",
      productId: readChannelId(form.get("productId")) ?? undefined,
      dealId: readChannelId(form.get("dealId")) ?? undefined,
    },
  };
}

// Bug 27/abr/26: usavamos `auth()` direto. A rota chama `withOrgFromCtx`
// (direto ou via service), avaliado ANTES da Prisma extension popular
// o ctx. Migrado para withOrgContext.
//
// Contrato de tempo (B4): a resposta 201 sai assim que o arquivo está no
// storage e a mensagem existe como `pending`. Upload à Graph e envio Meta
// rodam no worker (fila `meta-attach`, jobId `meta-attach-<messageId>`);
// Baileys vai pela fila `baileys-outbound`. Só `waitUntilSent: true` (pedido
// explícito do cliente: sequência de modelo/produto, para a Graph receber
// na ordem) espera o worker, com teto de 15 s. `Server-Timing` mostra as
// fases (auth, access, body, channel, store, db, queue, wait).
export async function POST(request: Request, context: RouteContext) {
  const timing = new ServerTiming();
  const res = await withOrgContext(async (session) => {
    timing.add("auth", timing.totalMs());
    try {
      const { id } = await context.params;
      // Acesso + conversa numa leitura só (antes: checagem de acesso e
      // `getConversationLite` liam a mesma linha, 3× com número na URL).
      const access = await timing.time("access", () =>
        requireConversationAccessAndLoad(session, id, (where) =>
          prisma.conversation.findFirst({ where, select: CONVERSATION_LITE_SELECT }),
        ),
      );
      if (access.response) return access.response;
      let conv = access.conversation;

      const parsed = await timing.time("body", () =>
        parseAttachmentRequest(request, conv.organizationId),
      );
      if (!parsed.ok) return parsed.response;
      const source = parsed.source;
      const caption = source.caption;
      const requestedChannelId = source.requestedChannelId;
      const asNote = source.asNote === true;

      // Webchat: o widget não baixa anexo (o arquivo fica atrás do
      // /api/storage autenticado) e o caminho Meta abaixo mandaria pelo
      // WhatsApp. Nota interna com anexo continua valendo.
      if (!asNote && isWebchatConversation(conv)) {
        return NextResponse.json(
          { message: WEBCHAT_UNSUPPORTED_SEND_MESSAGE, code: "WEBCHAT_UNSUPPORTED" },
          { status: WEBCHAT_UNSUPPORTED_STATUS },
        );
      }

      // Bloqueio por contato (a MESMA decisão central da última etapa), antes de reabrir ticket,
      // gravar a bolha ou subir o arquivo: 409 CONTACT_OPTED_OUT; consulta que falha = 423.
      // Resposta a mensagem do cliente (janela, conversa ativa, mesmo canal) sai; nota não é envio.
      if (!asNote && conv.contactId) {
        const gate = await outboundPrecheckResponse({
          destination: { contactId: conv.contactId, conversationId: conv.id },
          organizationId: session.user.organizationId,
          channelId: conv.channelId ?? null,
        });
        if (gate) return gate;
      }

      // Nota interna não reabre ticket nem passa pelo canal.
      const channel0 = performance.now();
      let reopenedConversationId: string | null = null;
      if (!asNote && conv.status === "RESOLVED" && conv.contactId) {
        const reopened = await reopenResolvedAsNewTicket(conv.id);
        if (reopened.id !== conv.id) {
          const fresh = await getConversationLite(reopened.id);
          if (fresh) {
            reopenedConversationId = reopened.id;
            conv = fresh;
          }
        }
      }

      let outboundChannelRef = conv.channelRef;
      let outboundChannelId = conv.channelId;
      let useBaileys = false;
      if (!asNote) {
        const sendDenied = await requireChannelScope(session.user, "send", conv.channelId);
        if (sendDenied) return sendDenied;

        const resolved = await resolveOutboundChannel({
          conv: {
            channelId: conv.channelId,
            channelRef: conv.channelRef,
            organizationId: conv.organizationId,
          },
          user: session.user as {
            id: string;
            role?: string | null;
            organizationId: string | null;
            isSuperAdmin?: boolean;
          },
          requestedChannelId,
        });
        if (!resolved.ok) return resolved.response;
        outboundChannelRef = resolved.channelRef;
        outboundChannelId = resolved.channelId;
        useBaileys = isBaileysChannel(outboundChannelRef);

        if (outboundChannelRef?.provider === "META_CLOUD_API") {
          const hasChannelOverride =
            !!requestedChannelId && requestedChannelId !== conv.channelId;
          const targetSession =
            hasChannelOverride && conv.contactId
              ? await getContactChannelSession(conv.contactId, outboundChannelRef.id)
              : await getConversationSession(conv);
          if (!targetSession.active) {
            return NextResponse.json(
              {
                message: "Sessão de 24h encerrada neste canal. Envie um template.",
                code: "SESSION_CLOSED",
              },
              { status: 409 },
            );
          }
        }
      }

      timing.add("channel", performance.now() - channel0);
      const senderName = session.user.name ?? session.user.email ?? "Agente";

      let fileName: string;
      let mimeBase: string;
      let publicUrl: string;

      if (source.mode === "reuse") {
        // Send-by-reference: aponta message.mediaUrl para o arquivo já
        // armazenado (biblioteca / automation-media). Não copia o blob.
        fileName = source.fileName;
        mimeBase = source.mimeBase;
        publicUrl = source.publicUrl;
      } else {
        const raw = source.file;
        if (raw.size > MAX_FILE_SIZE) {
          return NextResponse.json({ message: "Arquivo muito grande (máx 16 MB)." }, { status: 400 });
        }

        fileName = raw.name || "file";

        const store0 = performance.now();
        let buffer: Buffer;
        try {
          buffer = await blobToBuffer(raw);
        } catch (err) {
          log.error({ err }, "[attachments] buffer read error");
          return NextResponse.json({ message: "Erro ao ler arquivo." }, { status: 500 });
        }

        // Tipo real pelos magic bytes. O MIME declarado (já normalizado por
        // `resolveMime`, que trata ".mp4 / WhatsApp Video" como vídeo) só
        // desempata containers ambíguos (mp4 áudio×vídeo, zip docx×xlsx).
        const sniffed = sniffAttachment(buffer, {
          mime: resolveMime(raw.type, fileName),
          fileName,
        });
        if (!sniffed || !ALLOWED_PREFIXES.some((p) => sniffed.mime.startsWith(p))) {
          return NextResponse.json(
            { message: "Tipo de arquivo não suportado ou conteúdo não reconhecido." },
            { status: 415 },
          );
        }
        mimeBase = sniffed.mime;

        const safeFileName = generateFileName({ prefix: "att", ext: sniffed.ext });

        // PR 1.3: storage prefixado por org. Antes: `public/uploads/<file>`
        // (servido estático sem auth). Agora: `<STORAGE_ROOT>/<orgId>/attachments/<file>`,
        // entregue via `/api/storage/...` com validação de tenant.
        const saved = await saveFile({
          orgId: conv.organizationId,
          bucket: "attachments",
          fileName: safeFileName,
          buffer,
        });
        publicUrl = saved.url;
        timing.add("store", performance.now() - store0);
      }

      const mediaTypeResolved = resolveMediaType(mimeBase);
      const looksLikeVoice =
        mimeBase.startsWith("audio/webm") ||
        mimeBase.startsWith("audio/ogg") ||
        mimeBase === "audio/opus";

      if (asNote) {
        const noteType =
          mediaTypeResolved === "audio" && looksLikeVoice ? "ptt" : mediaTypeResolved;
        const trimmedCaption = caption.trim();
        const displayContent =
          mediaTypeResolved === "audio"
            ? trimmedCaption
            : mediaTypeResolved === "document"
              ? trimmedCaption
                ? `${trimmedCaption}\n📎 ${fileName}`
                : `📎 ${fileName}`
              : trimmedCaption || `📎 ${fileName}`;
        const saved = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId: conv.id,
            content: displayContent,
            direction: "out",
            messageType: noteType,
            isPrivate: true,
            senderName,
            mediaUrl: publicUrl,
          }),
        });
        void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
        const noteText = displayContent || `📎 ${fileName}`;
        void (async () => {
          const openDeal = conv.contactId
            ? await prisma.deal
                .findFirst({
                  where: { contactId: conv.contactId, status: "OPEN" },
                  select: { id: true },
                  orderBy: { updatedAt: "desc" },
                })
                .catch(() => null)
            : null;
          if (conv.contactId || openDeal?.id) {
            await prisma.note
              .create({
                data: withOrgFromCtx({
                  content: noteText,
                  contactId: conv.contactId ?? undefined,
                  dealId: openDeal?.id ?? undefined,
                  userId: session.user.id,
                }),
              })
              .catch(() => null);
          }
          await logEvent({
            type: "NOTE_ADDED",
            entityType: "MESSAGE",
            entityId: saved.id,
            entityLabel: senderName,
            conversationId: conv.id,
            contactId: conv.contactId,
            dealId: openDeal?.id ?? null,
            meta: {
              preview: noteText.slice(0, 200),
              source: "inbox_composer",
              isPrivate: true,
              hasMedia: true,
            },
          }).catch(() => null);
        })();
        return NextResponse.json(
          {
            message: {
              id: saved.id,
              content: displayContent,
              createdAt: saved.createdAt.toISOString(),
              direction: "out",
              messageType: noteType,
              isPrivate: true,
              senderName,
              mediaUrl: publicUrl,
            },
            conversationId: conv.id,
          },
          { status: 201 },
        );
      }

      // ── Send via WhatsApp (Meta Cloud API or Baileys) ──

      if (useBaileys) {
        const isAudio = mediaTypeResolved === "audio";
        const baileysType = isAudio
          ? looksLikeVoice ? "ptt" : "audio"
          : mediaTypeResolved;
        const displayContent =
          isAudio ? caption || "" : caption || `📎 ${fileName}`;
        const msgRow = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId: conv.id,
            channelId: outboundChannelId ?? undefined,
            content: displayContent,
            direction: "out",
            messageType: baileysType,
            senderName,
            mediaUrl: publicUrl,
            ...(isAudio ? { sendStatus: "pending" } : {}),
          }),
        });
        void noteMessageChange(msgRow.organizationId, msgRow.conversationId, "new", msgRow.id, msgRow.externalId);
        const baileysResult = await sendWhatsAppMedia({
          conversationId: conv.id,
          contactId: conv.contactId,
          channelRef: outboundChannelRef,
          messageId: msgRow.id,
          mediaUrl: publicUrl,
          messageType: baileysType,
          caption: caption || undefined,
          waJid: conv.waJid,
          mime: mimeBase,
          originalName: fileName,
        });
        const metaSendError = baileysResult.failed ? baileysResult.error : null;
        void markMessageProductSent({
          messageId: msgRow.id,
          productId: source.productId,
          dealId: source.dealId,
          conversationId: conv.id,
          contactId: conv.contactId,
          failed: baileysResult.failed,
        });
        if (metaSendError) {
          await prisma.message
            .updateMany({
              where: { id: msgRow.id, sendStatus: isAudio ? "pending" : undefined },
              data: { sendStatus: "failed", sendError: metaSendError },
            })
            .catch(() => {});
          void noteMessageChange(msgRow.organizationId, msgRow.conversationId, "upd", msgRow.id);
        }

        try {
          await prisma.conversation.update({
            where: { id: conv.id },
            data: {
              lastMessageDirection: "out",
              hasAgentReply: true,
              hasHumanReply: true,
              ...(metaSendError ? { hasError: true } : { hasError: false }),
            },
          });
          await touchChatLastMessageAt({ conversationId: conv.id, message: msgRow });
        } catch { /* columns may not exist yet */ }

        fireTrigger("message_sent", {
          contactId: conv.contactId,
          data: { channel: "WhatsApp", content: caption || "[Anexo]" },
        }).catch((err) => log.warn({ err }, "[automation trigger] message_sent"));

        try {
          publishNewMessage({
            organizationId: conv.organizationId,
            conversationId: conv.id,
            contactId: conv.contactId,
            direction: "out",
            content: displayContent,
            timestamp: msgRow.createdAt,
          });
        } catch {
          // best-effort
        }

        cancelPendingForConversation(conv.id, "agent_reply").catch((err) =>
          log.warn({ err }, "[scheduled-messages] falha ao cancelar apos envio de anexo (baileys)"),
        );

        return NextResponse.json({
          message: {
            id: msgRow.id,
            content: displayContent,
            createdAt: msgRow.createdAt.toISOString(),
            direction: "out",
            messageType: baileysType,
            senderName,
            mediaUrl: publicUrl,
            sendStatus: metaSendError ? "failed" : isAudio ? "pending" : "sent",
          },
          conversationId: conv.id,
          ...(reopenedConversationId ? { reopenedConversationId } : {}),
        }, { status: 201 });
      }

      const contact = await prisma.contact.findUnique({
        where: { id: conv.contactId },
        select: { phone: true, whatsappBsuid: true },
      });
      const digits = contact?.phone?.replace(/\D/g, "") ?? "";
      const to = digits.length >= 8 ? digits : undefined;
      const recipient = contact?.whatsappBsuid?.trim() || undefined;

      // CRITICO: respeitar o canal RESOLVIDO (com override) em vez do
      // singleton global. Sem isso, midias da org saiam pelo numero do .env
      // -> cross-tenant leak. Com override, o usuário pode escolher por
      // qual número da org enviar (caso `outboundChannelId != conv.channelId`).
      const channelConfig = outboundChannelRef?.config as Record<string, unknown> | null | undefined;
      const metaClient = metaClientFromConfig(channelConfig);

      // Produção: org sem canal com credencial não grava a mídia como
      // "enviada" (nada sairia) nem usa o número do ambiente: falha fechado
      // com erro claro e auditoria (mesmo guarda da rota de mensagens).
      if (!metaClient.configured && process.env.NODE_ENV === "production") {
        const noChannelMsg = await recordNoOrgChannel({
          source: "conversation_attachment",
          entityId: conv.id,
        });
        return NextResponse.json(
          {
            message: noChannelMsg,
            code: "no_org_channel",
            ...(reopenedConversationId ? { reopenedConversationId } : {}),
          },
          { status: 503 },
        );
      }

      // Meta: persiste original + mensagem pending e devolve 201.
      // Upload Graph + sendMediaById (e remux de áudio) rodam no worker-whatsapp.
      if (metaClient.configured && (to || recipient)) {
        const pendingType =
          mediaTypeResolved === "audio"
            ? looksLikeVoice ? "ptt" : "audio"
            : mediaTypeResolved;
        const displayContent =
          mediaTypeResolved === "audio" ? caption || "" : caption || `📎 ${fileName}`;

        const db0 = performance.now();
        const msgRow = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId: conv.id,
            channelId: outboundChannelId ?? undefined,
            content: displayContent,
            direction: "out",
            messageType: pendingType,
            senderName,
            mediaUrl: publicUrl,
            sendStatus: "pending",
          }),
        });
        void noteMessageChange(msgRow.organizationId, msgRow.conversationId, "new", msgRow.id, msgRow.externalId);

        // Antes do enqueue (não em paralelo): o worker pode marcar
        // `hasError: true` ao falhar, e este update não pode sobrescrever.
        try {
          await prisma.conversation.update({
            where: { id: conv.id },
            data: {
              lastMessageDirection: "out",
              hasAgentReply: true,
              hasHumanReply: true,
              hasError: false,
            },
          });
          await touchChatLastMessageAt({ conversationId: conv.id, message: msgRow });
        } catch { /* columns may not exist yet */ }
        timing.add("db", performance.now() - db0);

        const deferChat =
          source.mode === "reuse" && source.deferChatUntilSent === true;
        const publishChat = () => {
          try {
            publishNewMessage({
              organizationId: conv.organizationId,
              conversationId: conv.id,
              contactId: conv.contactId,
              direction: "out",
              content: displayContent,
              timestamp: msgRow.createdAt,
            });
          } catch {
            // best-effort
          }
        };
        // Encaminhar produto: a bolha só entra depois do worker.
        if (!deferChat) publishChat();

        cancelPendingForConversation(conv.id, "agent_reply").catch((err) =>
          log.warn({ err }, "[scheduled-messages] falha ao cancelar apos envio de anexo"),
        );

        const jobPayload = {
          conversationId: conv.id,
          messageId: msgRow.id,
          organizationId: conv.organizationId,
          originalName: fileName,
          mime: mimeBase,
          caption,
          kind: mediaTypeResolved,
        };
        const job = await timing.time("queue", () => enqueueMetaAttach(jobPayload));
        let sendStatus = "pending";
        let storedType = pendingType;
        let delivery: "voice" | "audio" | "document" | null = null;
        let queuedMetaError: string | null = null;
        if (!job) {
          const errMsg = "Fila de envio indisponível (Redis). Tente novamente.";
          log.warn("[meta-attach] enqueue falhou — marcando failed (sem sync na API)");
          await prisma.message
            .updateMany({
              where: { id: msgRow.id, sendStatus: "pending" },
              data: { sendStatus: "failed", sendError: errMsg },
            })
            .catch(() => {});
          void noteMessageChange(msgRow.organizationId, msgRow.conversationId, "upd", msgRow.id);
          await prisma.conversation
            .update({ where: { id: conv.id }, data: { hasError: true } })
            .catch(() => {});
          sendStatus = "failed";
          queuedMetaError = errMsg;
        } else if (source.waitUntilSent) {
          const waited = await timing.time("wait", () => waitForMessageSendStatus(msgRow.id));
          if (waited === "sent") sendStatus = "sent";
          if (waited === "failed") sendStatus = "failed";
        }
        if (deferChat) publishChat();

        void markMessageProductSent({
          messageId: msgRow.id,
          productId: source.productId,
          dealId: source.dealId,
          conversationId: conv.id,
          contactId: conv.contactId,
          failed: sendStatus === "failed",
        });

        return NextResponse.json({
          message: {
            id: msgRow.id,
            content: displayContent,
            createdAt: msgRow.createdAt.toISOString(),
            direction: "out",
            messageType: storedType,
            senderName,
            mediaUrl: publicUrl,
            sendStatus,
            status: sendStatus === "failed" ? "FAILED" : sendStatus === "sent" ? "SENT" : "PENDING",
            channelId: outboundChannelId ?? null,
          },
          conversationId: conv.id,
          ...(reopenedConversationId ? { reopenedConversationId } : {}),
          ...(delivery ? { audioDelivery: delivery } : {}),
          ...(queuedMetaError ? { metaError: queuedMetaError } : {}),
        }, { status: 201 });
      }

      if (!metaClient.configured) {
        log.warn(
          { channel: outboundChannelRef?.id ?? "ENV" },
          "[meta-attach] Meta API nao configurada para o canal, midia salva apenas localmente",
        );
      } else if (!to && !recipient) {
        log.warn("[meta-attach] Contato sem telefone nem BSUID WhatsApp");
      }

      const displayContent =
        mediaTypeResolved === "audio" ? caption || "" : caption || `📎 ${fileName}`;

      const localMsg = await prisma.message.create({
        data: withOrgFromCtx({
          conversationId: conv.id,
          channelId: outboundChannelId ?? undefined,
          content: displayContent,
          direction: "out",
          messageType: mediaTypeResolved === "audio" && looksLikeVoice ? "ptt" : mediaTypeResolved,
          senderName,
          mediaUrl: publicUrl,
        }),
      });
      void noteMessageChange(localMsg.organizationId, localMsg.conversationId, "new", localMsg.id, localMsg.externalId);
      void markMessageProductSent({
        messageId: localMsg.id,
        productId: source.productId,
        dealId: source.dealId,
        conversationId: conv.id,
        contactId: conv.contactId,
      });

      try {
        await prisma.conversation.update({
          where: { id: conv.id },
          data: {
            lastMessageDirection: "out",
            hasAgentReply: true,
            hasHumanReply: true,
            hasError: false,
          },
        });
        await touchChatLastMessageAt({ conversationId: conv.id, message: localMsg });
      } catch { /* columns may not exist yet */ }

      fireTrigger("message_sent", {
        contactId: conv.contactId,
        data: { channel: "WhatsApp", content: displayContent || "[Anexo]" },
      }).catch((err) => log.warn({ err }, "[automation trigger] message_sent"));

      try {
        publishNewMessage({
          organizationId: conv.organizationId,
          conversationId: conv.id,
          contactId: conv.contactId,
          direction: "out",
          content: displayContent,
          timestamp: localMsg.createdAt,
        });
      } catch {
        // best-effort
      }

      cancelPendingForConversation(conv.id, "agent_reply").catch((err) =>
        log.warn({ err }, "[scheduled-messages] falha ao cancelar apos envio de anexo"),
      );

      return NextResponse.json({
        message: {
          id: localMsg.id,
          content: displayContent,
          createdAt: localMsg.createdAt.toISOString(),
          direction: "out",
          messageType: localMsg.messageType,
          senderName,
          mediaUrl: publicUrl,
        },
        conversationId: conv.id,
        ...(reopenedConversationId ? { reopenedConversationId } : {}),
      }, { status: 201 });
    } catch (e: unknown) {
      log.error({ err: e }, "[attachments] Unhandled error");
      const msg = e instanceof Error ? e.message : "Erro ao enviar anexo.";
      return NextResponse.json({ message: msg }, { status: 500 });
    }
  });
  if (res instanceof Response) {
    res.headers.set("Server-Timing", timing.header());
    log.debug({ status: res.status, timing: timing.toJSON() }, "[attachments] tempos");
  }
  return res;
}
