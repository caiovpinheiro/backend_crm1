import { Prisma } from "@prisma/client";
import { recordNoOrgChannel } from "@/lib/outbound-no-channel";
import { NextResponse } from "next/server";

import { authenticateApiRequest, runWithApiUserContext } from "@/lib/api-auth";
import { userOrgFilter } from "@/lib/auth-helpers";
import { debugLog } from "@/lib/debug-log";
import type { AppUserRole } from "@/lib/auth-types";
import {
  canDoChannelAction,
  listAllowedChannelIds,
  requireChannelScope,
} from "@/lib/authz/resource-policy";
import { getContactChannelSession, getConversationSession } from "@/lib/channel-session";
import { getContactWhatsAppTargets } from "@/lib/contact-whatsapp-target";
import {
  CONVERSATION_ACCESS_SELECT,
  requireConversationAccess,
  requireConversationAccessAndLoad,
} from "@/lib/conversation-access";
import { touchChatLastMessageAt } from "@/lib/conversation-last-message";
import { resolveOutboundChannel } from "@/lib/outbound-channel";
import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import { metaWhatsApp, metaClientFromConfig } from "@/lib/meta-whatsapp/client";
import { withRateLimit } from "@/lib/rate-limit";
import { createRequestMemo } from "@/lib/request-memo";
import { enqueueMetaOutbound } from "@/lib/queue";
import { waitForMessageSendStatus } from "@/lib/wait-message-send-status";
import { sendWhatsAppText, isBaileysChannel } from "@/lib/send-whatsapp";
import {
  platformFromConversationChannel,
  sendMessengerOrInstagramText,
} from "@/lib/send-meta-messaging";
import { publishNewMessage } from "@/lib/realtime-events";
import { scheduleBoardInvalidationForMessage } from "@/lib/board-invalidation";
import { logEvent } from "@/services/activity-log";
import { getConversationLite, reopenResolvedAsNewTicket } from "@/services/conversations";
import { fireTrigger, buildMessageTriggerData } from "@/services/automation-triggers";
import { markMessageProductSent } from "@/services/product-sent-trigger";
import { cancelActiveContextsForContactIfAny } from "@/services/automation-context";
import { cancelPendingForConversation } from "@/services/scheduled-messages";
import { cancelAiReplyDebounce } from "@/services/ai/inbound-debounce";
import { isWhatsappOrderSnapshot } from "@/lib/whatsapp-catalog-order";
import { referralFromJson } from "@/lib/meta-referral";
import { sharedContactsFromJson, type SharedContact } from "@/lib/shared-contact";
import {
  enrichEventMessageActors,
  resolveLifecycleEventActor,
} from "@/services/conversation-event-actors";
import {
  buildOutboundTemplateMessageContent,
  extractLegacyBracketTemplateName,
} from "@/lib/whatsapp-outbound-template-label";
import { relabelFlowResponseContent } from "@/lib/meta-whatsapp/parse-flow-response";
import { occurredAtWindow } from "@/lib/activity-events-window";
import { getLogger } from "@/lib/logger";
import { outboundPrecheckResponse } from "@/lib/outbound-precheck-response";
import { declareApiIndividualReply } from "@/lib/proactive-send-guard";
import { notifyWebchatConversationStatus } from "@/lib/webchat/s2s/callback";
import { recordConditionalResponse } from "@/lib/metrics";
import {
  cursorEtagMatches,
  cursorStillFresh,
  decodeTimelineCursor,
  encodeTimelineCursor,
  isTimelineCursor,
  noteMessageChange,
  pageEtagMatches,
  pageEtagTag,
  planTimelineDelta,
  readMessageTimelineState,
  sortedTimelineIds,
  timelineCursorFromState,
  timelineEtag,
  type MessageTimelineState,
  type TimelineCursor,
} from "@/lib/cache/message-versions";

const log = getLogger("api/conversations/[id]/messages");

const FLOW_RESPONSE_MARK = /resposta\s+do\s+formul/i;

/** Rótulos do Flow (Nome, CPF…) para trocar a chave técnica na bolha. */
async function loadFlowFieldLabels(contents: string[]) {
  if (!contents.some((c) => FLOW_RESPONSE_MARK.test(c))) return [];
  const flows = await prisma.whatsappFlowDefinition.findMany({
    where: { status: { in: ["PUBLISHED", "DRAFT"] } },
    select: {
      screens: {
        select: { fields: { select: { fieldKey: true, label: true } } },
      },
    },
  });
  return flows.flatMap((flow) => flow.screens.flatMap((screen) => screen.fields));
}

/** Após humano enviar: mata salesbot ativo do contato (best-effort). */
async function stopAutomationsAfterHumanReply(
  contactId: string | null | undefined,
): Promise<void> {
  if (!contactId) return;
  try {
    await cancelActiveContextsForContactIfAny(contactId);
  } catch (err) {
    log.warn({ err }, "[automation] cancel after human reply");
  }
}

/** Consultor respondeu → card sai de Entrada/Aguardando. A API só
 *  enfileira drain; o worker confere queueLimit. */
function scheduleCapacityReleasedAfterHumanSend(userId?: string | null) {
  void import("@/services/distribution/pending")
    .then((m) =>
      m.scheduleProcessPendingDistributionQueue({
        trigger: "capacity_released",
        delayMs: 400,
        userId: userId ?? null,
      }),
    )
    .catch(() => {});
}
type RouteContext = { params: Promise<{ id: string }> };

// ── DTO ──────────────────────────────────────

/**
 * Entrada individual do JSON `Message.reactions`. Formato gravado pelo
 * webhook Meta em `applyIncomingReaction` (lib/meta-webhook/handler.ts):
 * um item por reator (WhatsApp permite 1 reação por pessoa em canais 1:1).
 *
 *   emoji: emoji cru (💚, 👍, …)
 *   from:  wa_id / BSUID de quem reagiu (contato)
 *   at:    ISO timestamp da reação mais recente
 */
export type ReactionDto = { emoji: string; from: string; at?: string };

export type InboxMessageDto = {
  id: number | string;
  content: string;
  createdAt: string | null;
  direction: "in" | "out" | "system";
  messageType: string | number | undefined;
  isPrivate?: boolean;
  senderName?: string | null;
  /** User.id do agente humano no EVENT (legado "Agente" resolve por este id). */
  senderUserId?: string | null;
  /**
   * Autoria explícita da mensagem (`human` | `bot` | `system`). Setado
   * pelos serviços que criam mensagens (automation-executor, AI handler,
   * whatsapp-flow-response). Usado pela UI para renderizar a badge
   * "AUTOMAÇÃO" independentemente do texto de `senderName` — antes a
   * detecção dependia de `senderName === "Automação"` hardcoded, o que
   * impedia mostrar o NOME da automação que executou o passo.
   */
  authorType?: "human" | "bot" | "system";
  /**
   * Nome do agente que disparou a automação MANUALMENTE. Quando presente
   * (mensagem `out` de bot), o inbox exibe o selo "Manual" + o avatar do
   * agente ao lado do robô (colab). NULL para envios automáticos/reativos.
   */
  triggeredByName?: string | null;
  /**
   * URL da foto de perfil do agente que assinou a mensagem (resolvido
   * server-side via match de `senderName` com `User.name` no workspace).
   * Permite que o avatar exibido no balão out (chat-window) HERDE a
   * mesma identidade visual do perfil do usuário em `/settings/profile`,
   * sem depender de FK direta — `Message.senderId` ainda não existe no
   * schema; quando existir, troca esse lookup por relação direta.
   */
  senderImageUrl?: string | null;
  mediaUrl?: string | null;
  replyToId?: string | null;
  replyToPreview?: string | null;
  reactions?: ReactionDto[];
  sendStatus?: string;
  sendError?: string;
  /**
   * Status de entrega normalizado (estilo WhatsApp) — derivado de
   * `sendStatus`. Apenas mensagens `out` o exibem. Alimenta os ticks
   * (✓ / ✓✓ / ✓✓ azul) no balão do chat.
   */
  status?: "PENDING" | "SENT" | "DELIVERED" | "READ" | "FAILED";
  /**
   * Conexão (Channel) por onde ESTA mensagem trafegou. Permite ao chat
   * distinguir, na mesma conversa, mensagens de contas distintas do mesmo
   * canal (ex.: dois WhatsApps da org). `null` = histórica/sem vínculo
   * (o frontend trata como "herda a conexão anterior", sem marcador).
   */
  channelId?: string | null;
  /**
   * Canal da conversa desta mensagem (`whatsapp`, `instagram`, `webchat`…).
   * Só nas conversas webchat: o histórico (`history=1`) junta os tickets do
   * contato em todos os canais e o chat mostra o selo de cada bloco.
   */
  channel?: string | null;
  /** Mensagem favoritada pelo agente LOGADO (marcador pessoal — não é
   *  compartilhado entre agentes). Alimenta a estrela preenchida no
   *  menu contextual e no bubble. */
  favoritedByMe?: boolean;
  /** Referral do anúncio Meta desta mensagem. Ausente quando não houve anúncio. */
  referral?: {
    sourceId?: string;
    sourceType?: string;
    ctwaClid?: string;
    headline?: string;
    body?: string;
    sourceUrl?: string;
    mediaType?: string;
    imageUrl?: string;
    videoUrl?: string;
    thumbnailUrl?: string;
    storedImageUrl?: string;
    storedThumbnailUrl?: string;
  } | null;
  /** Pedido do catálogo WhatsApp. Ausente em mensagens que não são `order`. */
  catalogOrder?: {
    catalogId: string;
    text: string | null;
    currency: string;
    total: number;
    items: Array<{
      productRetailerId: string;
      quantity: number;
      itemPrice: number;
      currency: string;
      productId: string | null;
      name: string;
      imageUrl: string | null;
    }>;
  } | null;
  /** Contatos compartilhados nesta mensagem. Ausente quando não houve. */
  sharedContacts?: SharedContact[] | null;
};

/** Resumo de uma conexão (Channel) para exibir o canal na UI do inbox/contato. */
export type ConnectionRefDto = {
  id: string;
  name: string;
  type: string;
  phoneNumber: string | null;
};

/** Normaliza o `sendStatus` (string livre) para o enum de status do DTO. */
function mapSendStatus(s: string | null | undefined): InboxMessageDto["status"] {
  switch ((s ?? "").toLowerCase()) {
    case "pending":
      return "PENDING";
    case "sent":
      return "SENT";
    case "delivered":
      return "DELIVERED";
    case "read":
      return "READ";
    case "failed":
      return "FAILED";
    default:
      return undefined; // "draft" e outros — sem ticks.
  }
}

/** Abre `[Template: nome]` com o corpo salvo no config local (mensagens antigas). */
async function expandLegacyTemplateContents(contents: string[]): Promise<Map<string, string>> {
  const names = new Set<string>();
  for (const c of contents) {
    const n = extractLegacyBracketTemplateName(c);
    if (n) names.add(n);
  }
  if (names.size === 0) return new Map();
  const rows = await prisma.whatsAppTemplateConfig.findMany({
    where: { metaTemplateName: { in: [...names] } },
    select: { metaTemplateName: true, bodyPreview: true, category: true },
  });
  const byName = new Map(rows.map((r) => [r.metaTemplateName, r]));
  const out = new Map<string, string>();
  for (const c of contents) {
    const n = extractLegacyBracketTemplateName(c);
    if (!n) continue;
    const hit = byName.get(n);
    out.set(
      c,
      buildOutboundTemplateMessageContent(
        n,
        /call_permission/i.test(n) ? "call_permission" : "generic",
        hit?.category,
        hit?.bodyPreview?.trim() || null,
      ),
    );
  }
  return out;
}

const MSG_SELECT = {
  id: true, externalId: true, content: true, createdAt: true,
  direction: true, messageType: true, isPrivate: true, senderName: true,
  authorType: true, triggeredByName: true,
  mediaUrl: true, replyToId: true, replyToPreview: true, reactions: true,
  sendStatus: true, sendError: true, channelId: true,
  catalogOrder: true,
  referral: true,
  sharedContacts: true,
} satisfies Prisma.MessageSelect;

type MsgRow = Prisma.MessageGetPayload<{ select: typeof MSG_SELECT }>;

/**
 * findMany de mensagens tolerante à ausência da coluna `triggeredByName`.
 * Em ambientes onde a migração `..._add_message_triggered_by_name` ainda não
 * rodou, selecionar a coluna faz o Prisma lançar P2022 e derruba TODO o GET
 * de mensagens — a conversa aparece VAZIA. Aqui, nesse caso, refazemos a
 * query sem o campo e devolvemos `triggeredByName: null`, mantendo o inbox
 * funcional até a migração ser aplicada.
 */
async function findMessagesSafe(args: {
  where: Prisma.MessageWhereInput;
  orderBy: Prisma.MessageOrderByWithRelationInput | Prisma.MessageOrderByWithRelationInput[];
  take: number;
}): Promise<MsgRow[]> {
  const select: Partial<typeof MSG_SELECT> = { ...MSG_SELECT };
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      // `as typeof MSG_SELECT`: o tipo literal evita a comparação profunda
      // `MessageSelect<DefaultArgs>` × cliente estendido (TS2321).
      const rows = await prisma.message.findMany({
        ...args,
        select: select as typeof MSG_SELECT,
      });
      return rows.map((r) => ({
        ...r,
        triggeredByName:
          "triggeredByName" in r ? (r.triggeredByName as string | null) : null,
        catalogOrder: "catalogOrder" in r ? r.catalogOrder : null,
        referral: "referral" in r ? r.referral : null,
        sharedContacts: "sharedContacts" in r ? r.sharedContacts : null,
      })) as MsgRow[];
    } catch (e) {
      const code = (e as { code?: string })?.code;
      const message = e instanceof Error ? e.message : String(e);
      const missing =
        code === "P2022" || /does not exist|Unknown field/i.test(message);
      if (!missing) throw e;
      if (/\breferral\b/i.test(message) && select.referral) {
        delete select.referral;
        continue;
      }
      if (/sharedContacts|shared_contacts/i.test(message) && select.sharedContacts) {
        delete select.sharedContacts;
        continue;
      }
      if (/catalogOrder|catalog_order/i.test(message) && select.catalogOrder) {
        delete select.catalogOrder;
        continue;
      }
      if (/triggeredByName/i.test(message) && select.triggeredByName) {
        delete select.triggeredByName;
        continue;
      }
      throw e;
    }
  }
  throw new Error("Falha ao listar mensagens.");
}

/** Dependências do mapeamento linha → DTO (resolvidas por página/delta). */
type MessageDtoDeps = {
  eventActorOf: (
    id: string,
    fallbackName: string | null,
  ) => { senderName: string | null; senderUserId: string | null };
  presentContent: (raw: string) => string;
  /** Avatar pelo nome do agente (minúsculo, sem espaços nas pontas). */
  senderAvatar: (name: string) => string | null;
  replyToDisplayId: (internalId: string | null | undefined) => string | null;
  favorited: (internalId: string) => boolean;
};

/** Linha do ticket atual → bolha (mesmo formato na página e no delta). */
function toInboxMessageDto(r: MsgRow, d: MessageDtoDeps): InboxMessageDto {
  const ev = d.eventActorOf(r.id, r.senderName);
  return {
    id: r.externalId ?? r.id,
    content: d.presentContent(r.content),
    createdAt: r.createdAt.toISOString(),
    direction: r.direction as InboxMessageDto["direction"],
    messageType: r.messageType,
    isPrivate: r.isPrivate || undefined,
    senderName: ev.senderName,
    senderUserId: ev.senderUserId,
    authorType: r.authorType as "human" | "bot" | "system",
    triggeredByName: r.triggeredByName ?? undefined,
    senderImageUrl:
      r.direction === "out" && ev.senderName
        ? d.senderAvatar(ev.senderName.trim().toLowerCase())
        : null,
    mediaUrl: r.mediaUrl,
    replyToId: d.replyToDisplayId(r.replyToId),
    replyToPreview: r.replyToPreview,
    reactions: Array.isArray(r.reactions) ? (r.reactions as ReactionDto[]) : [],
    sendStatus: r.sendStatus,
    sendError: r.sendError ?? undefined,
    status: r.direction === "out" ? mapSendStatus(r.sendStatus) : undefined,
    channelId: r.channelId ?? null,
    favoritedByMe: d.favorited(r.id) || undefined,
    catalogOrder: isWhatsappOrderSnapshot(r.catalogOrder) ? r.catalogOrder : null,
    referral: referralFromJson(r.referral),
    sharedContacts: sharedContactsFromJson(r.sharedContacts),
  };
}

type PinnedBundle = {
  pinnedNoteId: string | null;
  pinnedMessageIds: string[];
  /** Menor `expiresAt` das fixadas vigentes (ms) — a resposta envelhece aí. */
  nextExpiryMs: number | null;
};

/** Fixadas da conversa (as vencidas saem da lista e são apagadas em segundo plano). */
async function loadPinnedBundle(conv: {
  id: string;
  pinnedNoteId: string | null;
}): Promise<PinnedBundle> {
  try {
    const pins = await prisma.pinnedMessage.findMany({
      where: { conversationId: conv.id },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        expiresAt: true,
        message: { select: { id: true, externalId: true } },
      },
    });
    const now = new Date();
    const expiredIds = pins
      .filter((p) => p.expiresAt && p.expiresAt < now)
      .map((p) => p.id);
    if (expiredIds.length > 0) {
      void prisma.pinnedMessage
        .deleteMany({ where: { id: { in: expiredIds } } })
        .catch(() => undefined);
    }
    const live = pins.filter((p) => !(p.expiresAt && p.expiresAt < now));
    const expiries = live
      .map((p) => p.expiresAt?.getTime())
      .filter((t): t is number => typeof t === "number");
    return {
      pinnedNoteId: conv.pinnedNoteId ?? null,
      pinnedMessageIds: live.map((p) => p.message.externalId ?? p.message.id),
      nextExpiryMs: expiries.length > 0 ? Math.min(...expiries) : null,
    };
  } catch {
    return { pinnedNoteId: conv.pinnedNoteId ?? null, pinnedMessageIds: [], nextExpiryMs: null };
  }
}

/**
 * Quando a resposta envelhece sem nenhuma escrita: fim da janela de 24 h
 * (sessão ativa) ou a fixada que vence primeiro. `0` = não envelhece.
 */
function responseNotAfter(
  session: { active: boolean; expiresAt: Date | null },
  pinExpiryMs: number | null,
): number {
  const candidates: number[] = [];
  if (session.active && session.expiresAt) candidates.push(session.expiresAt.getTime());
  if (pinExpiryMs !== null) candidates.push(pinExpiryMs);
  return candidates.length > 0 ? Math.min(...candidates) : 0;
}

// ── Cache HTTP: ETag, 304 e delta (gate de carga, 15/10) ────────────
//
// Contrato (detalhe em `lib/cache/message-versions.ts`):
//
// - Página (`GET …/messages[?limit|before|history|budget]`): `ETag`
//   `W/"f.<hash>.<expira>"` (versões das conversas da linha do tempo +
//   famílias da org + usuário + parâmetros) e `cursor` no corpo.
//   `If-None-Match` igual e no prazo → 304 sem ler mensagem nenhuma (só a
//   leitura da conversa que decide o acesso — sem acesso continua 404).
// - Delta (`GET …/messages?after=<cursor>`): `{ delta: true, reset: false,
//   items, changed, deleted, cursor, pinnedNoteId, pinnedMessageIds,
//   session, channels }` com o que mudou DESDE o cursor: `items` =
//   mensagens novas, `changed` = alteradas (status, edição, reação,
//   favorito), `deleted` = ids excluídos (id da bolha e/ou interno). O
//   cliente manda sempre o cursor da última página inteira: o delta é
//   cumulativo e o navegador revalida a mesma URL (`ETag` = cursor atual →
//   304 sem banco). Sem como garantir o delta (outra conversa entrou na
//   linha do tempo, permissões mudaram, diário truncado): devolve a página
//   inteira com `reset: true`.

const MESSAGES_CACHE_CONTROL = "private, no-cache";
const MESSAGES_VARY = "Origin, Cookie, Authorization";
/** Linha que o diário anunciou e o banco ainda não mostra: espera este tanto antes de dar como excluída. */
const DELTA_MISSING_GRACE_MS = 30_000;

function messagesCacheHeaders(etag: string): Record<string, string> {
  return { ETag: etag, "Cache-Control": MESSAGES_CACHE_CONTROL, Vary: MESSAGES_VARY };
}

function messagesNotModified(etag: string, routePath: string): NextResponse {
  recordConditionalResponse(routePath, 304);
  return new NextResponse(null, { status: 304, headers: messagesCacheHeaders(etag) });
}

type PreloadedConvChannel = NonNullable<
  NonNullable<Parameters<typeof getConversationSession>[1]>["channel"]
>;

type DeltaArgs = {
  request: Request;
  routePath: string;
  conv: {
    id: string;
    contactId: string | null;
    channel: string;
    channelId: string | null;
    organizationId: string;
    pinnedNoteId: string | null;
  };
  convChannel: PreloadedConvChannel | null;
  userId: string;
  orgFilter: ReturnType<typeof userOrgFilter>;
  timelineIds: string[];
  timeline: MessageTimelineState;
  current: TimelineCursor;
  base: TimelineCursor;
};

/**
 * Responde `?after=<cursor>`. `null` = não dá para garantir o delta: o
 * chamador devolve a página inteira com `reset: true`.
 */
async function respondTimelineDelta(a: DeltaArgs): Promise<NextResponse | null> {
  const ifNoneMatch = a.request.headers.get("if-none-match");
  const planned = planTimelineDelta(a.base, a.current, a.timeline);
  if (planned.kind === "reset") {
    debugLog(`[messages] delta reset conv=${a.conv.id} motivo=${planned.reason}`);
    return null;
  }
  // Nada mudou desde a última resposta deste delta (o navegador guarda o
  // corpo e revalida a mesma URL): 304 sem banco.
  const same = cursorEtagMatches(ifNoneMatch, a.current);
  if (same) return messagesNotModified(timelineEtag(encodeTimelineCursor(same)), a.routePath);
  if (planned.kind === "unchanged" && cursorStillFresh(a.base)) {
    const tag = encodeTimelineCursor(a.base);
    recordConditionalResponse(a.routePath, 200);
    return NextResponse.json(
      { delta: true, reset: false, items: [], changed: [], deleted: [], cursor: tag },
      { headers: messagesCacheHeaders(timelineEtag(tag)) },
    );
  }
  // `unchanged` com o prazo vencido (janela de 24 h / fixada): só a sessão
  // e as fixadas mudam.
  const plan: Extract<typeof planned, { kind: "delta" }> =
    planned.kind === "delta"
      ? planned
      : {
          kind: "delta",
          created: new Set(),
          updated: new Set(),
          deleted: new Set(),
          meta: true,
          byEntry: [],
        };

  const wanted = [...new Set([...plan.created, ...plan.updated])];
  const [rows, pins, session] = await Promise.all([
    wanted.length > 0
      ? findMessagesSafe({
          where: {
            conversationId: { in: a.timelineIds },
            OR: [{ id: { in: wanted } }, { externalId: { in: wanted } }],
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: wanted.length * 2 + 10,
        })
      : Promise.resolve([] as MsgRow[]),
    loadPinnedBundle(a.conv),
    getConversationSession(a.conv, a.convChannel ? { channel: a.convChannel } : {}),
  ]);

  // Linha anunciada e ainda não visível (escrita em voo): segura o cursor
  // antes dela; passado o prazo, conta como excluída.
  const found = new Set<string>();
  for (const r of rows) {
    found.add(r.id);
    if (r.externalId) found.add(r.externalId);
  }
  const versions = [...a.current.versions];
  const deleted = new Set(plan.deleted);
  const now = Date.now();
  for (const id of wanted) {
    if (found.has(id)) continue;
    const hits = plan.byEntry.filter((e) => e.entry.ids.includes(id));
    if (hits.some((e) => now - e.entry.at < DELTA_MISSING_GRACE_MS)) {
      for (const e of hits) {
        versions[e.conversationIndex] = Math.min(
          versions[e.conversationIndex]!,
          e.entry.version - 1,
        );
      }
    } else {
      deleted.add(id);
    }
  }

  const presented = await presentDeltaRows(rows, {
    conversationId: a.conv.id,
    knownChannelId: a.conv.channelId,
    userId: a.userId,
    orgFilter: a.orgFilter,
  });
  const items: InboxMessageDto[] = [];
  const changed: InboxMessageDto[] = [];
  rows.forEach((r, i) => {
    const dto = presented.messages[i]!;
    const isNew =
      plan.created.has(r.id) || (r.externalId !== null && plan.created.has(r.externalId));
    (isNew ? items : changed).push(dto);
  });

  const notAfter = responseNotAfter(session, pins.nextExpiryMs);
  const cursor = encodeTimelineCursor({ ...a.current, versions, notAfter });
  recordConditionalResponse(a.routePath, 200);
  return NextResponse.json(
    {
      delta: true,
      reset: false,
      items,
      changed,
      deleted: [...deleted],
      cursor,
      pinnedNoteId: pins.pinnedNoteId,
      pinnedMessageIds: pins.pinnedMessageIds,
      channels: presented.channels,
      session: {
        lastInboundAt: session.lastInboundAt?.toISOString() ?? null,
        active: session.active,
        expiresAt: session.expiresAt?.toISOString() ?? null,
      },
    },
    { headers: messagesCacheHeaders(timelineEtag(cursor)) },
  );
}

/** Enriquecimento das linhas do delta (o mesmo da página, só destas linhas). */
async function presentDeltaRows(
  rows: MsgRow[],
  ctx: {
    conversationId: string;
    /** Canal da conversa: o cliente já tem no mapa da página. */
    knownChannelId: string | null;
    userId: string;
    orgFilter: ReturnType<typeof userOrgFilter>;
  },
): Promise<{ messages: InboxMessageDto[]; channels: Record<string, ConnectionRefDto> }> {
  if (rows.length === 0) return { messages: [], channels: {} };
  const contents = rows.map((r) => r.content);
  const outSenderNames = Array.from(
    new Set(
      rows
        .filter((r) => r.direction === "out" && r.senderName)
        .map((r) => r.senderName!.trim())
        .filter(Boolean),
    ),
  );
  const channelIds = [
    ...new Set(
      rows
        .map((r) => r.channelId)
        .filter((v): v is string => Boolean(v) && v !== ctx.knownChannelId),
    ),
  ];
  const loadedById = new Map(rows.map((r) => [r.id, r]));
  const replyDisplay = new Map<string, string>();
  const missingReply: string[] = [];
  const replyIds = new Set(rows.map((r) => r.replyToId).filter((v): v is string => Boolean(v)));
  for (const parentId of replyIds) {
    const parent = loadedById.get(parentId);
    if (parent) replyDisplay.set(parent.id, parent.externalId ?? parent.id);
    else missingReply.push(parentId);
  }
  const [favRows, agents, channelRows, templateContentMap, eventActors, replyParents, flowLabels] =
    await Promise.all([
      prisma.favoriteMessage
        .findMany({
          where: { userId: ctx.userId, messageId: { in: rows.map((r) => r.id) } },
          select: { messageId: true },
        })
        .catch(() => [] as { messageId: string }[]),
      outSenderNames.length > 0
        ? prisma.user.findMany({
            where: {
              OR: outSenderNames.map((name) => ({
                name: { equals: name, mode: "insensitive" as const },
              })),
              ...ctx.orgFilter,
            },
            select: { name: true, avatarUrl: true },
          })
        : Promise.resolve([] as { name: string; avatarUrl: string | null }[]),
      channelIds.length > 0
        ? prisma.channel.findMany({
            where: { id: { in: channelIds }, ...ctx.orgFilter },
            select: { id: true, name: true, type: true, phoneNumber: true },
          })
        : Promise.resolve(
            [] as { id: string; name: string; type: string; phoneNumber: string | null }[],
          ),
      expandLegacyTemplateContents(contents),
      enrichEventMessageActors([{ conversationId: ctx.conversationId, rows, contents }]).catch(
        () => new Map<string, { senderName: string; senderUserId: string | null }>(),
      ),
      missingReply.length > 0
        ? prisma.message.findMany({
            where: { id: { in: missingReply }, ...ctx.orgFilter },
            select: { id: true, externalId: true },
          })
        : Promise.resolve([] as { id: string; externalId: string | null }[]),
      loadFlowFieldLabels(contents),
    ]);
  for (const p of replyParents) replyDisplay.set(p.id, p.externalId ?? p.id);
  const favorited = new Set(favRows.map((f) => f.messageId));
  const avatars = new Map(agents.map((u) => [u.name.toLowerCase(), u.avatarUrl ?? null]));
  const deps: MessageDtoDeps = {
    eventActorOf: (id, fallbackName) => {
      const hit = eventActors.get(id);
      return {
        senderName: hit?.senderName ?? fallbackName,
        senderUserId: hit?.senderUserId ?? null,
      };
    },
    presentContent: (raw) =>
      relabelFlowResponseContent(templateContentMap.get(raw) ?? raw, flowLabels),
    senderAvatar: (name) => avatars.get(name) ?? null,
    replyToDisplayId: (internalId) =>
      internalId ? (replyDisplay.get(internalId) ?? internalId) : null,
    favorited: (id) => favorited.has(id),
  };
  const channels: Record<string, ConnectionRefDto> = {};
  for (const ch of channelRows) {
    channels[ch.id] = {
      id: ch.id,
      name: ch.name,
      type: ch.type,
      phoneNumber: ch.phoneNumber ?? null,
    };
  }
  return { messages: rows.map((r) => toInboxMessageDto(r, deps)), channels };
}

// ── GET ──────────────────────────────────────

/** Teto de tickets ativos do mesmo contato+canal unificados na timeline. */
const MAX_ACTIVE_SIBLINGS = 20;
/** Tickets ativos do contato lidos junto com a conversa (todos os canais). */
const ACTIVE_TICKETS_SCAN = 60;

/**
 * Linha da conversa para o GET, numa leitura só: os campos da decisão de
 * acesso, os que o handler usa (subconjunto de `getConversationLite`), o
 * Channel da conversa e os tickets ATIVOS do contato — que antes eram uma
 * consulta à parte, em série, só para montar o `where` das mensagens.
 *
 * Os tickets vêm de todos os canais (o canal da conversa só é conhecido
 * depois de ler a linha); o handler recorta canal e org em memória e fica
 * com até `MAX_ACTIVE_SIBLINGS`, como antes.
 */
const MESSAGES_CONVERSATION_SELECT = {
  ...CONVERSATION_ACCESS_SELECT,
  number: true,
  channel: true,
  createdAt: true,
  pinnedNoteId: true,
  channelRef: {
    select: {
      id: true,
      organizationId: true,
      provider: true,
      config: true,
      name: true,
      phoneNumber: true,
      type: true,
    },
  },
  contact: {
    select: {
      conversations: {
        where: { status: { not: "RESOLVED" } },
        orderBy: { updatedAt: "desc" },
        take: ACTIVE_TICKETS_SCAN,
        select: { id: true, channel: true, organizationId: true },
      },
    },
  },
} satisfies Prisma.ConversationSelect;

export async function GET(request: Request, context: RouteContext) {
  try {
    const authResult = await authenticateApiRequest(request);
    if (!authResult.ok) return authResult.response;

    return await runWithApiUserContext(authResult.user, async () => {
    const { id } = await context.params;
    const accessUser = authResult.user as { id: string; role: AppUserRole };

    // ── Fase 1: a conversa e os pré-checks de autorização ──────────────
    // Uma leitura da linha (acesso + dados do handler + tickets ativos do
    // contato) em paralelo com authz/visibilidade/canal. O memo faz o
    // `canReply` lá embaixo reaproveitar flag, grants e papéis lidos aqui.
    const memo = createRequestMemo();
    const access = await requireConversationAccessAndLoad(
      { user: authResult.user },
      id,
      (where) =>
        prisma.conversation.findFirst({ where, select: MESSAGES_CONVERSATION_SELECT }),
      { memo, prefetch: true },
    );
    if (access.response) return access.response;
    const conv = access.conversation;

    const url = new URL(request.url);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    const before = url.searchParams.get("before");
    const after = url.searchParams.get("after");
    const includeHistory = url.searchParams.get("history") === "1";

    // Unifica mensagens de todas as conversas ATIVAS do mesmo contato+canal
    // em uma única timeline cronológica. Tickets RESOLVED continuam no
    // histórico (history=1), com separadores. Os tickets ativos do contato
    // já vieram junto com a conversa; aqui só se recorta canal e org.
    const siblingActiveConversationIds =
      conv.contactId && conv.channel
        ? (conv.contact?.conversations ?? [])
            .filter(
              (c) =>
                c.id !== conv.id &&
                c.channel === conv.channel &&
                c.organizationId === conv.organizationId,
            )
            .slice(0, MAX_ACTIVE_SIBLINGS)
            .map((c) => c.id)
        : [];
    const activeMessageConversationFilter: Prisma.MessageWhereInput =
      siblingActiveConversationIds.length > 0
        ? { conversationId: { in: [conv.id, ...siblingActiveConversationIds] } }
        : { conversationId: conv.id };

    // ── Cache HTTP: versões no Redis ANTES de qualquer leitura de mensagem
    // (versão velha + dado novo só custa um 200 a mais; o contrário daria
    // 304 para dado velho). Uma ida ao Redis; sem Redis, segue sem ETag.
    const userId = (authResult.user as { id: string }).id;
    const orgId = conv.organizationId;
    const routePath = url.pathname;
    const timelineIds = sortedTimelineIds([conv.id, ...siblingActiveConversationIds]);
    const wantsDelta = isTimelineCursor(after);
    const legacyAfter = wantsDelta ? null : after;
    const baseCursor = wantsDelta ? decodeTimelineCursor(after) : null;
    const timeline = await readMessageTimelineState(
      orgId,
      timelineIds,
      baseCursor && baseCursor.versions.length === timelineIds.length
        ? baseCursor.versions
        : undefined,
    );
    const stateCursor = timeline
      ? timelineCursorFromState(orgId, userId, timeline, 0)
      : null;
    const pageVariant = [
      limit,
      before ?? "",
      legacyAfter ?? "",
      includeHistory ? "1" : "0",
      url.searchParams.get("budget") ?? "",
    ].join("|");
    const ifNoneMatch = request.headers.get("if-none-match");
    if (wantsDelta && timeline && stateCursor && baseCursor) {
      const delta = await respondTimelineDelta({
        request,
        routePath,
        conv,
        convChannel:
          conv.channelRef &&
          conv.channelRef.id === conv.channelId &&
          conv.channelRef.organizationId === conv.organizationId
            ? conv.channelRef
            : null,
        userId,
        orgFilter: userOrgFilter({ user: authResult.user }),
        timelineIds,
        timeline,
        current: stateCursor,
        base: baseCursor,
      });
      if (delta) return delta;
    }
    if (!wantsDelta && stateCursor && ifNoneMatch) {
      const matched = pageEtagMatches(ifNoneMatch, pageEtagTag(orgId, stateCursor, pageVariant));
      if (matched) return messagesNotModified(timelineEtag(matched), routePath);
    }

    // Mesmo recorte do `previousTickets` (encerrados ANTERIORES a este, do
    // mesmo canal): `hasOlderTickets` só promete o que `?history=1` entrega.
    // Sem o `createdAt`, um ticket encerrado mais novo fazia o chat pedir um
    // histórico que nunca vinha.
    // Webchat: o histórico é do contato em TODOS os canais (encerrados de
    // qualquer canal + ativos dos outros canais — os ativos do próprio
    // webchat já estão na página principal). docs/decisoes/webchat-widget.md §3.2.
    const unifiedHistory = conv.channel === "webchat";
    // O histórico unificado cruza canais: respeita o escopo de canais do
    // agente (mesma regra do GET /conversations). Os tickets do próprio canal
    // da conversa continuam (ele já tem acesso a ela). Sem política de canal
    // (`null`) não há recorte.
    const historyChannelIds = unifiedHistory
      ? await listAllowedChannelIds(
          {
            id: accessUser.id,
            role: accessUser.role,
            organizationId:
              (authResult.user as { organizationId?: string | null }).organizationId ??
              conv.organizationId,
            isSuperAdmin: Boolean(
              (authResult.user as { isSuperAdmin?: boolean | null }).isSuperAdmin,
            ),
          },
          memo,
        )
      : null;
    const historyTicketWhere: Prisma.ConversationWhereInput = unifiedHistory
      ? {
          AND: [
            { OR: [{ status: "RESOLVED" }, { channel: { not: conv.channel } }] },
            ...(historyChannelIds
              ? [
                  {
                    OR: [
                      ...(conv.channelId ? [{ channelId: conv.channelId }] : []),
                      { channelId: { in: historyChannelIds } },
                    ],
                  },
                ]
              : []),
          ],
        }
      : { status: "RESOLVED", ...(conv.channel ? { channel: conv.channel } : {}) };
    const olderTicketsProbe =
      !includeHistory && !before && conv.contactId
        ? prisma.conversation.findFirst({
            where: {
              contactId: conv.contactId,
              id: { not: conv.id },
              createdAt: { lt: conv.createdAt },
              ...historyTicketWhere,
            },
            select: { id: true },
          })
        : Promise.resolve(null);

    // Histórico = apenas tickets encerrados (RESOLVED) anteriores a este.
    // Conversas ativas do mesmo contato+canal já são unificadas na página
    // principal em ordem cronológica.
    const previousTickets =
      includeHistory && conv.contactId && conv.channel
        ? prisma.conversation.findMany({
            where: {
              contactId: conv.contactId,
              id: { not: conv.id },
              createdAt: { lt: conv.createdAt },
              ...historyTicketWhere,
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, number: true, closedAt: true, createdAt: true, channel: true },
            take: 40,
          })
        : Promise.resolve(
            [] as {
              id: string;
              number: number;
              closedAt: Date | null;
              createdAt: Date;
              channel: string | null;
            }[],
          );

    // O Channel da conversa veio no `channelRef`: a sessão de 24h não
    // precisa reler o `config`. Só vale se for mesmo a linha que a consulta
    // escopada devolveria (mesmo id, mesma org).
    const convChannel =
      conv.channelRef &&
      conv.channelRef.id === conv.channelId &&
      conv.channelRef.organizationId === conv.organizationId
        ? conv.channelRef
        : null;

    // ── Fase 2: tudo que só depende da conversa ────────────────────────
    // Cold path: 1ª página + probe barato (só pra saber se o prefetch/
    // scroll-up deve pedir history). history=1 sem `before` = 1 ticket.
    const [pinnedBundle, convSession, rowsDesc, olderTicket, prevConvs] = await Promise.all([
      loadPinnedBundle(conv),
      getConversationSession(conv, convChannel ? { channel: convChannel } : {}),
      includeHistory
        ? Promise.resolve([] as MsgRow[])
        : findMessagesSafe({
            where: {
              ...activeMessageConversationFilter,
              ...(before
                ? { createdAt: { lt: new Date(before) } }
                : legacyAfter
                  ? { createdAt: { gt: new Date(legacyAfter) } }
                  : {}),
            },
            // id desempata mensagens no mesmo segundo (timestamp do WhatsApp).
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: limit,
          }),
      olderTicketsProbe,
      previousTickets,
    ]);

    const hasMore = includeHistory ? false : rowsDesc.length === limit;
    let hasOlderTickets = !includeHistory && Boolean(olderTicket);
    const historyBudget = includeHistory
      ? Math.min(40, Math.max(8, Number(url.searchParams.get("budget") || limit) || 25))
      : null;
    const beforeDate = before ? new Date(before) : null;
    const pinnedNoteId = pinnedBundle.pinnedNoteId;
    const pinnedMessageIds = pinnedBundle.pinnedMessageIds;
    const lastInboundAt = convSession.lastInboundAt;
    const sessionActive = convSession.active;
    const sessionExpiresAt = convSession.expiresAt?.toISOString() ?? null;
    const rows = [...rowsDesc].reverse();

    debugLog(
      `[session] conv=${conv.id} lastInbound=${lastInboundAt?.toISOString() ?? "NULL"} active=${sessionActive}`
    );

    type HistoryTicket = {
      id: string;
      number: number;
      closedAt: Date | null;
      createdAt: Date | null;
      channel: string | null;
      rows: (typeof rows)[number][];
    };
    let historyTickets: HistoryTicket[] = [];
    if (includeHistory && conv.contactId && conv.channel) {
      let remaining = historyBudget ?? 25;
      const loaded: HistoryTicket[] = [];
      for (let i = 0; i < prevConvs.length; i++) {
        if (remaining <= 0) {
          hasOlderTickets = true;
          break;
        }
        const pc = prevConvs[i];
        const pRows = await findMessagesSafe({
          where: {
            conversationId: pc.id,
            ...(beforeDate ? { createdAt: { lt: beforeDate } } : {}),
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: remaining,
        });
        if (pRows.length === 0) continue;
        if (pRows.length === remaining) hasOlderTickets = true;
        pRows.reverse();
        loaded.push({
          id: pc.id,
          number: pc.number,
          closedAt: pc.closedAt,
          createdAt: pc.createdAt,
          channel: pc.channel ?? null,
          rows: pRows,
        });
        remaining -= pRows.length;
        // Uma fatia = um ticket (prefetch e scroll-up). Atravessar o
        // resto até encher o budget virava dump (ex.: 8 tickets curtos).
        if (i < prevConvs.length - 1) hasOlderTickets = true;
        break;
      }
      historyTickets = loaded.reverse();
    }

    const allRows = [...rows, ...historyTickets.flatMap((t) => t.rows)];
    const allContents = allRows.map((r) => r.content);

    const outSenderNames = Array.from(
      new Set(
        rows
          .filter((r) => r.direction === "out" && r.senderName)
          .map((r) => r.senderName!.trim())
          .filter(Boolean),
      ),
    );

    const referencedChannelIds = Array.from(
      new Set(
        [conv.channelId, ...rows.map((r) => r.channelId)].filter(
          (v): v is string => Boolean(v),
        ),
      ),
    );
    // Caso comum: todas as mensagens trafegaram pelo canal da conversa, que
    // já está em mãos — o mapa de conexões sai do `channelRef` sem consulta.
    // Só vale quando o filtro de org da consulta original o devolveria.
    const orgFilter = userOrgFilter({ user: authResult.user });
    const onlyConvChannel =
      convChannel !== null &&
      (orgFilter.organizationId === undefined ||
        orgFilter.organizationId === convChannel.organizationId) &&
      referencedChannelIds.every((channelId) => channelId === convChannel.id);

    // replyToId no banco = cuid interno; bolha usa externalId ?? id.
    // Mapeia para o id de exibição pra o FE rolar até a citação. A maioria
    // das citações aponta para mensagem desta mesma página: resolve em
    // memória e só consulta as que ficaram de fora.
    const replyParentIds = [
      ...new Set(
        allRows
          .map((r) => r.replyToId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    const replyDisplayByInternalId = new Map<string, string>();
    const loadedRowsById = new Map(allRows.map((r) => [r.id, r]));
    const missingReplyParentIds: string[] = [];
    for (const parentId of replyParentIds) {
      const parent = loadedRowsById.get(parentId);
      if (parent) replyDisplayByInternalId.set(parent.id, parent.externalId ?? parent.id);
      else missingReplyParentIds.push(parentId);
    }

    // ── Fase 3: tudo que depende das mensagens carregadas ──────────────
    // (antes: 4 consultas em paralelo e mais 4 em série depois delas).
    // `canReply` não vai mais ao banco/Redis: usa o memo da fase 1.
    const [
      favRows,
      agents,
      channelRows,
      canReply,
      templateContentMap,
      eventActors,
      replyParents,
      flowLabelSources,
      lifeEvents,
    ] = await Promise.all([
      rows.length > 0
        ? prisma.favoriteMessage
            .findMany({
              where: {
                userId: (authResult.user as { id: string }).id,
                messageId: { in: rows.map((r) => r.id) },
              },
              select: { messageId: true },
            })
            .catch(() => [] as { messageId: string }[])
        : Promise.resolve([] as { messageId: string }[]),
      outSenderNames.length > 0
        ? prisma.user.findMany({
            where: {
              OR: outSenderNames.map((name) => ({
                name: { equals: name, mode: "insensitive" as const },
              })),
              ...orgFilter,
            },
            select: { name: true, avatarUrl: true },
          })
        : Promise.resolve([] as { name: string; avatarUrl: string | null }[]),
      referencedChannelIds.length === 0
        ? Promise.resolve(
            [] as {
              id: string;
              name: string;
              type: string;
              phoneNumber: string | null;
            }[],
          )
        : onlyConvChannel && convChannel
          ? Promise.resolve([
              {
                id: convChannel.id,
                name: convChannel.name,
                type: convChannel.type as string,
                phoneNumber: convChannel.phoneNumber,
              },
            ])
          : prisma.channel.findMany({
              where: {
                id: { in: referencedChannelIds },
                ...orgFilter,
              },
              select: { id: true, name: true, type: true, phoneNumber: true },
            }),
      canDoChannelAction(accessUser, "send", conv.channelId, memo),
      expandLegacyTemplateContents(allContents),
      enrichEventMessageActors([
        {
          conversationId: conv.id,
          rows,
          contents: rows.map((r) => r.content),
        },
        ...historyTickets.map((t) => ({
          conversationId: t.id,
          rows: t.rows,
          contents: t.rows.map((r) => r.content),
        })),
      ]).catch(() => new Map<string, { senderName: string; senderUserId: string | null }>()),
      missingReplyParentIds.length > 0
        ? prisma.message.findMany({
            where: {
              id: { in: missingReplyParentIds },
              ...orgFilter,
            },
            select: { id: true, externalId: true },
          })
        : Promise.resolve([] as { id: string; externalId: string | null }[]),
      loadFlowFieldLabels(allContents),
      // Quem abriu/encerrou cada ticket — só com histórico na resposta.
      historyTickets.length > 0
        ? prisma.activityEvent
            .findMany({
              where: {
                conversationId: { in: [...historyTickets.map((t) => t.id), conv.id] },
                type: { in: ["CONVERSATION_CREATED", "CONVERSATION_CLOSED"] },
                // Poda de partição de activity_events: nenhum evento destes
                // tickets é anterior à abertura do mais antigo deles.
                occurredAt: occurredAtWindow(
                  historyTickets.every((t) => t.createdAt)
                    ? new Date(
                        Math.min(...historyTickets.map((t) => t.createdAt!.getTime())),
                      )
                    : null,
                ),
              },
              select: {
                conversationId: true,
                type: true,
                actorUserId: true,
                actorLabel: true,
                actorType: true,
                actorUser: { select: { name: true, email: true, type: true } },
              },
              orderBy: { occurredAt: "asc" },
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const favoritedIds = new Set(favRows.map((f) => f.messageId));
    const senderAvatarMap = new Map<string, string | null>();
    for (const agent of agents) {
      senderAvatarMap.set(agent.name.toLowerCase(), agent.avatarUrl ?? null);
    }

    const openedContent = (raw: string) => templateContentMap.get(raw) ?? raw;

    const eventActorOf = (id: string, fallbackName: string | null) => {
      const hit = eventActors.get(id);
      return {
        senderName: hit?.senderName ?? fallbackName,
        senderUserId: hit?.senderUserId ?? null,
      };
    };

    for (const p of replyParents) {
      replyDisplayByInternalId.set(p.id, p.externalId ?? p.id);
    }
    const replyToDisplayId = (internalId: string | null | undefined) => {
      if (!internalId) return null;
      return replyDisplayByInternalId.get(internalId) ?? internalId;
    };

    const presentContent = (raw: string) =>
      relabelFlowResponseContent(openedContent(raw), flowLabelSources);

    const messages: InboxMessageDto[] = rows.map((r) =>
      toInboxMessageDto(r, {
        eventActorOf,
        presentContent,
        senderAvatar: (name) => senderAvatarMap.get(name) ?? null,
        replyToDisplayId,
        favorited: (internalId) => favoritedIds.has(internalId),
      }),
    );
    if (unifiedHistory) {
      for (const m of messages) m.channel = conv.channel;
    }

    const channelsMap: Record<string, ConnectionRefDto> = {};
    for (const ch of channelRows) {
      channelsMap[ch.id] = {
        id: ch.id,
        name: ch.name,
        type: ch.type,
        phoneNumber: ch.phoneNumber ?? null,
      };
    }
    const currentChannel: ConnectionRefDto | null =
      (conv.channelId && channelsMap[conv.channelId]) || null;

    // Monta a linha do tempo completa: tickets anteriores (com separadores)
    // + mensagens do ticket atual.
    let finalMessages: InboxMessageDto[] = messages;
    if (historyTickets.length > 0) {
      const mapRows = (rr: typeof rows, channel: string | null): InboxMessageDto[] =>
        rr.map((r) => ({
          id: r.externalId ?? r.id,
          content: presentContent(r.content),
          createdAt: r.createdAt.toISOString(),
          direction: r.direction as InboxMessageDto["direction"],
          messageType: r.messageType,
          isPrivate: r.isPrivate || undefined,
          senderName: eventActorOf(r.id, r.senderName).senderName,
          senderUserId: eventActorOf(r.id, r.senderName).senderUserId,
          authorType: r.authorType as "human" | "bot" | "system",
          triggeredByName: r.triggeredByName ?? undefined,
          mediaUrl: r.mediaUrl,
          replyToId: replyToDisplayId(r.replyToId),
          replyToPreview: r.replyToPreview,
          reactions: Array.isArray(r.reactions) ? (r.reactions as ReactionDto[]) : [],
          sendStatus: r.sendStatus,
          sendError: r.sendError ?? undefined,
          status: r.direction === "out" ? mapSendStatus(r.sendStatus) : undefined,
          channelId: r.channelId ?? null,
          catalogOrder: isWhatsappOrderSnapshot(r.catalogOrder) ? r.catalogOrder : null,
          referral: referralFromJson(r.referral),
          sharedContacts: sharedContactsFromJson(r.sharedContacts),
          ...(unifiedHistory ? { channel } : {}),
        }));

      const createdByConv = new Map<string, (typeof lifeEvents)[number]>();
      const closedByConv = new Map<string, (typeof lifeEvents)[number]>();
      for (const ev of lifeEvents) {
        if (!ev.conversationId) continue;
        if (ev.type === "CONVERSATION_CREATED" && !createdByConv.has(ev.conversationId)) {
          createdByConv.set(ev.conversationId, ev);
        }
        if (ev.type === "CONVERSATION_CLOSED") {
          closedByConv.set(ev.conversationId, ev);
        }
      }

      const historical: InboxMessageDto[] = [];
      for (const ticket of historyTickets) {
        const opened = resolveLifecycleEventActor(createdByConv.get(ticket.id));
        const closed = resolveLifecycleEventActor(closedByConv.get(ticket.id));
        historical.push({
          id: `__ticket_sep_${ticket.id}`,
          content: JSON.stringify({
            number: ticket.number,
            closedAt: ticket.closedAt?.toISOString() ?? null,
            openedAt: ticket.createdAt?.toISOString() ?? null,
            openedByName: opened.name,
            openedByUserId: opened.userId,
            closedByName: closed.name,
            closedByUserId: closed.userId,
            ...(unifiedHistory ? { channel: ticket.channel } : {}),
          }),
          createdAt: ticket.createdAt?.toISOString() ?? ticket.closedAt?.toISOString() ?? new Date(0).toISOString(),
          direction: "system",
          messageType: "ticket-separator",
          ...(unifiedHistory ? { channel: ticket.channel } : {}),
        });
        historical.push(...mapRows(ticket.rows, ticket.channel));
      }
      const opened = resolveLifecycleEventActor(createdByConv.get(conv.id));

      // Separador do ticket atual (só se houver histórico).
      historical.push({
        id: `__ticket_sep_${conv.id}`,
        content: JSON.stringify({
          number: conv.number,
          closedAt: null,
          isCurrent: true,
          openedAt: conv.createdAt?.toISOString?.() ?? null,
          openedByName: opened.name,
          openedByUserId: opened.userId,
          ...(unifiedHistory ? { channel: conv.channel } : {}),
        }),
        createdAt: conv.createdAt?.toISOString?.() ?? new Date().toISOString(),
        direction: "system",
        messageType: "ticket-separator",
        ...(unifiedHistory ? { channel: conv.channel } : {}),
      });
      finalMessages = [...historical, ...messages];
    }

    const body = {
      messages: finalMessages,
      hasMore,
      hasOlderTickets,
      pinnedNoteId,
      pinnedMessageIds,
      channelProvider: conv.channelRef?.provider ?? null,
      channel: currentChannel,
      channels: channelsMap,
      canReply,
      session: {
        lastInboundAt: lastInboundAt?.toISOString() ?? null,
        active: sessionActive,
        expiresAt: sessionExpiresAt,
      },
    };
    if (!stateCursor) return NextResponse.json(body);
    const notAfter = responseNotAfter(convSession, pinnedBundle.nextExpiryMs);
    const cursor = encodeTimelineCursor({ ...stateCursor, notAfter });
    recordConditionalResponse(routePath, 200);
    return NextResponse.json(
      { ...body, cursor, ...(wantsDelta ? { reset: true } : {}) },
      {
        headers: messagesCacheHeaders(
          timelineEtag(pageEtagTag(orgId, { ...stateCursor, notAfter }, pageVariant)),
        ),
      },
    );
    });
  } catch (e: unknown) {
    log.error({ err: e }, "GET falhou");
    const msg = e instanceof Error ? e.message : "Erro ao carregar mensagens.";
    return NextResponse.json({ message: msg }, { status: 500 });
  }
}

// ── POST ─────────────────────────────────────

export async function POST(request: Request, context: RouteContext) {
  try {
    const authResult = await authenticateApiRequest(request);
    if (!authResult.ok) return authResult.response;

    // Bearer/integração: teto de org isolado. Sessão já tem api.session
    // (600/user) — não misturar com o RPM da API de fora.
    if (authResult.viaToken) {
      const userOrgId =
        (authResult.user as { organizationId?: string | null }).organizationId ??
        null;
      const rl = await withRateLimit({
        route: "/api/conversations/:id/messages",
        profile: "api.default",
        scope: "org",
        id: userOrgId,
      });
      if (!rl.ok) return rl.response;
    }

    return await runWithApiUserContext(authResult.user, async () => {
    const { id } = await context.params;
    const accessUser = authResult.user as { id: string; role: AppUserRole };
    const denied = await requireConversationAccess({ user: authResult.user }, id);
    if (denied) return denied;

    let conv = await getConversationLite(id);
    if (!conv) {
      return NextResponse.json({ message: "Conversa não encontrada." }, { status: 404 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ message: "JSON inválido." }, { status: 400 });
    }

    const b = body as Record<string, unknown>;
    const content = typeof b.content === "string" ? b.content.trim() : "";
    if (!content) {
      return NextResponse.json({ message: "Mensagem vazia." }, { status: 400 });
    }
    const waitUntilSent = b.waitUntilSent === true;
    const productMarkId =
      typeof b.productId === "string" && b.productId ? b.productId : undefined;
    const productMarkDealId =
      typeof b.dealId === "string" && b.dealId ? b.dealId : undefined;

    const messageType =
      typeof b.messageType === "string" && b.messageType.length > 0
        ? b.messageType
        : "outgoing";
    const isPrivateNote = b.private === true || messageType === "note";

    // Bloqueio por contato (decisão central, a mesma da última etapa): vale para
    // pessoa na tela e para token. Resposta a mensagem do cliente (janela,
    // conversa ativa, mesmo canal) sai; texto proativo não. 409
    // CONTACT_OPTED_OUT; consulta que falha = 423, como o kill switch.
    if (!isPrivateNote && conv.contactId) {
      // Envio individual por token a ESTA conversa: pode ser resposta, pela mesma regra de contexto
      // de pessoa e IA (conferida no banco na decisão). Sem isto a API é proativa.
      if (authResult.viaToken) declareApiIndividualReply(conv.id);
      const gate = await outboundPrecheckResponse({
        destination: { contactId: conv.contactId, conversationId: conv.id },
        organizationId: authResult.user.organizationId,
        channelId: conv.channelId,
      });
      if (gate) return gate;
    }

    // Regra "reabrir = novo id": responder numa conversa ENCERRADA reabre
    // como NOVO ticket. A mensagem entra no ticket novo; o id antigo fica
    // como historico. Notas internas NAO reabrem (sao anotacoes do ticket).
    let reopenedConversationId: string | null = null;
    if (!isPrivateNote && conv.status === "RESOLVED" && conv.contactId) {
      const reopened = await reopenResolvedAsNewTicket(conv.id);
      if (reopened.id !== conv.id) {
        const fresh = await getConversationLite(reopened.id);
        if (fresh) {
          reopenedConversationId = reopened.id;
          const previousConversationId = conv.id;
          if (reopened.created) {
            void logEvent({
              type: "CONVERSATION_CREATED",
              entityType: "CONVERSATION",
              entityId: fresh.id,
              entityLabel: null,
              conversationId: fresh.id,
              contactId: fresh.contactId,
              meta: { channel: fresh.channel, source: "reply_reopen", previousConversationId },
            });
            fireTrigger("conversation_created", {
              contactId: fresh.contactId ?? undefined,
              data: { channel: fresh.channel, source: "reply_reopen", previousConversationId },
            }).catch(() => { /* fire-and-forget */ });
          }
          conv = fresh;
        }
      }
    }

    // Override de canal vindo do composer (UI permite escolher por qual
    // WhatsApp enviar quando a org tem >1 conectado). Quando ausente ou
    // igual ao canal "atual" da conversa, comportamento legacy preservado.
    // Notas privadas ignoram override — são internas e não passam pelo canal.
    const requestedChannelId =
      typeof b.channelId === "string" ? b.channelId : null;

    // Escopo de canal: enviar mensagem exige permissão de "send" no canal
    // da conversa. Notas privadas são internas e não passam pelo canal.
    if (!isPrivateNote) {
      const sendDenied = await requireChannelScope(authResult.user, "send", conv.channelId);
      if (sendDenied) return sendDenied;
    }

    // Resolve o canal de envio (com override se válido). Vem ANTES do
    // `prisma.message.create` para que o snapshot `message.channelId` já
    // grave o canal certo.
    let outboundChannelRef = conv.channelRef;
    let outboundChannelId = conv.channelId;
    if (!isPrivateNote) {
      const resolved = await resolveOutboundChannel({
        conv: {
          channelId: conv.channelId,
          channelRef: conv.channelRef,
          organizationId: conv.organizationId,
        },
        user: authResult.user as {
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

      // Bloqueio duro para envio HUMANO (sessão NextAuth) de texto livre
      // fora da janela de 24h em canal Meta Cloud API: a mensagem nem é
      // criada — nunca chega a falhar na Meta (131047). Com override de
      // canal, valida a janela NO canal de destino; sem override, usa o
      // lastInboundAt da conversa (mesmo critério do GET messages — roda
      // DEPOIS do "reabrir = novo ticket", com o estado fresco de `conv`).
      // Integrações (Bearer) e automações não levam 409: nelas o envio
      // fora da janela deve seguir pra Meta e marcar erro (sendStatus
      // failed / hasError). Templates usam a rota /template (não entram
      // aqui); notas privadas nem chegam neste bloco.
      if (
        !authResult.viaToken &&
        outboundChannelRef?.provider === "META_CLOUD_API"
      ) {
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

    const senderName = authResult.user.name ?? authResult.user.email ?? "Agente";
    const replyRef = typeof b.replyToId === "string" ? b.replyToId.trim() : "";

    let replyToPreview: string | null = null;
    let replyParentInternalId: string | null = null;
    let replyContextWamid: string | null = null;
    if (replyRef) {
      const parent = await prisma.message.findFirst({
        where: {
          conversationId: conv.id,
          OR: [{ id: replyRef }, { externalId: replyRef }],
        },
        select: { id: true, content: true, externalId: true },
      });
      if (parent) {
        replyParentInternalId = parent.id;
        replyContextWamid = parent.externalId?.trim() || null;
        replyToPreview = parent.content.length > 120
          ? parent.content.slice(0, 117) + "…"
          : parent.content;
      }
    }

    if (isPrivateNote) {
      const saved = await prisma.message.create({
        data: withOrgFromCtx({
          conversationId: conv.id,
          content,
          direction: "out",
          messageType: "note",
          isPrivate: true,
          senderName,
          replyToId: replyParentInternalId,
          replyToPreview,
        }),
      });
      void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);

      // Activity Log: nota inserida pelo composer do Inbox. Antes deste
      // bloco o `return` abaixo curto-circuitava o `logEvent` que vem
      // depois (caminho de mensagem enviada), e a nota nao aparecia no
      // /logs. Resolvendo dealId via conversation->contact->open deal
      // para o feed conseguir filtrar pelo deal correspondente.
      void (async () => {
        const openDeal = conv.contactId
          ? await prisma.deal.findFirst({
              where: { contactId: conv.contactId, status: "OPEN" },
              select: { id: true },
              orderBy: { updatedAt: "desc" },
            }).catch(() => null)
          : null;

        // Persistir também na tabela `Note` — assim a nota escrita no chat
        // aparece no "histórico de notas" (aba Notas do deal/contato), que
        // lê `Note`, não `Message`. Sem isto a nota só existia como mensagem
        // interna e ficava invisível fora da conversa. Criamos direto via
        // prisma (sem createDealEvent) pra não duplicar o NOTE_ADDED que já
        // é logado logo abaixo.
        if (conv.contactId || openDeal?.id) {
          await prisma.note
            .create({
              data: withOrgFromCtx({
                content,
                contactId: conv.contactId ?? undefined,
                dealId: openDeal?.id ?? undefined,
                userId: authResult.user.id,
              }),
            })
            .catch(() => null);
          // Nota conta como "última interação" no board: sobe a versão de
          // atividade (coalescida 1/min por funil), como uma mensagem.
          void scheduleBoardInvalidationForMessage(saved.organizationId, {
            contactId: conv.contactId,
            conversationId: conv.id,
          }).catch(() => null);
        }

        await logEvent({
          type: "NOTE_ADDED",
          entityType: "MESSAGE",
          entityId: saved.id,
          entityLabel: senderName ?? "Nota interna",
          conversationId: conv.id,
          contactId: conv.contactId,
          dealId: openDeal?.id ?? null,
          meta: {
            preview: content.slice(0, 200),
            source: "inbox_composer",
            isPrivate: true,
          },
        });
      })();

      return NextResponse.json({
        message: {
          id: saved.id,
          content,
          createdAt: saved.createdAt.toISOString(),
          direction: "out",
          messageType: "note",
          isPrivate: true,
          senderName,
        } satisfies InboxMessageDto,
      }, { status: 201 });
    }

    // ── Webchat (widget no site da org) ──
    // Sem API externa: a entrega é o próprio banco — o widget busca em
    // `GET /api/public/webchat/messages` (sent → delivered) e reporta a
    // leitura em `/read`. Sempre pelo canal da conversa (override de canal
    // do composer não se aplica). docs/decisoes/webchat-widget.md §3.6.
    if (conv.channel === "webchat") {
      const webchatChannelId = conv.channelId;
      const savedMsg = await prisma.message.create({
        data: withOrgFromCtx({
          conversationId: conv.id,
          channelId: webchatChannelId ?? undefined,
          content,
          direction: "out",
          messageType: "text",
          senderName,
          sendStatus: "sent",
          replyToId: replyParentInternalId,
          replyToPreview,
        }),
      });
      void noteMessageChange(savedMsg.organizationId, savedMsg.conversationId, "new", savedMsg.id, savedMsg.externalId);
      const productMarkArgs1 = {
        messageId: savedMsg.id,
        productId: productMarkId,
        dealId: productMarkDealId,
        conversationId: conv.id,
        contactId: conv.contactId,
      };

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
        await touchChatLastMessageAt({ conversationId: conv.id, message: savedMsg });
      } catch { /* colunas opcionais */ }

      scheduleCapacityReleasedAfterHumanSend(
        conv.assignedToId ?? authResult.user.id,
      );

      const humanStop1 = stopAutomationsAfterHumanReply(conv.contactId);
      void humanStop1.then(() => markMessageProductSent(productMarkArgs1));
      void humanStop1.then(() =>
        fireTrigger("message_sent", {
          contactId: conv.contactId,
          data: buildMessageTriggerData({
            channel: "webchat",
            channelId: webchatChannelId,
            conversationId: conv.id,
            content,
          }),
        }).catch((err) => log.warn({ err }, "[automation trigger] message_sent")),
      );

      void logEvent({
        type: "MESSAGE_SENT",
        entityType: "MESSAGE",
        entityId: savedMsg.id,
        entityLabel: senderName ?? "Mensagem enviada",
        conversationId: conv.id,
        contactId: conv.contactId,
        meta: {
          preview: content.slice(0, 200),
          channel: "Webchat",
          via: "webchat",
        },
      });

      try {
        publishNewMessage({
          organizationId: conv.organizationId,
          conversationId: conv.id,
          contactId: conv.contactId,
          direction: "out",
          content,
          senderName,
          timestamp: savedMsg.createdAt,
        });
      } catch { /* best-effort */ }

      cancelPendingForConversation(conv.id, "agent_reply", authResult.user.id).catch(
        (err) =>
          log.warn({ err }, "[scheduled-messages] falha ao cancelar apos envio manual"),
      );

      // Webchat v2 §9.6: callback "attended" dos refs da conversa (em segundo plano).
      notifyWebchatConversationStatus({ organizationId: conv.organizationId, conversationIds: [conv.id], status: "attended", channel: "webchat" });

      return NextResponse.json(
        {
          message: {
            id: savedMsg.id,
            content,
            createdAt: savedMsg.createdAt.toISOString(),
            direction: "out",
            messageType: "text",
            senderName,
            replyToId: replyParentInternalId,
            replyToPreview,
            sendStatus: "sent",
            status: "SENT",
            channelId: webchatChannelId ?? null,
            channel: "webchat",
          } satisfies InboxMessageDto,
          conversationId: conv.id,
          ...(reopenedConversationId ? { reopenedConversationId } : {}),
        },
        { status: 201 },
      );
    }

    // ── Send via Facebook Messenger / Instagram Direct ──
    // Branch antes do fluxo WhatsApp: canais IG/FB tem identificadores
    // (PSID/IGSID) e endpoints distintos e nao passam pelo getContactWhatsAppTargets.
    const messagingPlatform = platformFromConversationChannel(conv.channel);
    if (messagingPlatform) {
      const savedMsg = await prisma.message.create({
        data: withOrgFromCtx({
          conversationId: conv.id,
          channelId: outboundChannelId ?? undefined,
          content,
          direction: "out",
          messageType: "text",
          senderName,
          replyToId: replyParentInternalId,
          replyToPreview,
        }),
      });
      void noteMessageChange(savedMsg.organizationId, savedMsg.conversationId, "new", savedMsg.id, savedMsg.externalId);

      const sendRes = await sendMessengerOrInstagramText({
        conversationId: conv.id,
        contactId: conv.contactId,
        channelRef: outboundChannelRef
          ? { id: outboundChannelRef.id, config: outboundChannelRef.config }
          : null,
        content,
        messageId: savedMsg.id,
        platform: messagingPlatform,
      });

      const channelLabel =
        messagingPlatform === "instagram" ? "Instagram" : "Messenger";

      const productMarkArgs2 = {
        messageId: savedMsg.id,
        productId: productMarkId,
        dealId: productMarkDealId,
        conversationId: conv.id,
        contactId: conv.contactId,
        failed: sendRes.failed,
      };

      try {
        await prisma.conversation.update({
          where: { id: conv.id },
          data: {
            lastMessageDirection: "out",
            hasAgentReply: true,
            hasHumanReply: true,
            ...(sendRes.failed ? { hasError: true } : { hasError: false }),
          },
        });
        await touchChatLastMessageAt({ conversationId: conv.id, message: savedMsg });
      } catch { /* colunas opcionais */ }

      scheduleCapacityReleasedAfterHumanSend(
        conv.assignedToId ?? authResult.user.id,
      );

      const humanStop2 = stopAutomationsAfterHumanReply(conv.contactId);
      void humanStop2.then(() => markMessageProductSent(productMarkArgs2));
      void humanStop2.then(() =>
        fireTrigger("message_sent", {
          contactId: conv.contactId,
          data: buildMessageTriggerData({
            channel: channelLabel,
            channelId: outboundChannelId,
            conversationId: conv.id,
            content,
          }),
        }).catch((err) => log.warn({ err }, "[automation trigger] message_sent")),
      );

      if (!sendRes.failed) {
        void logEvent({
          type: "MESSAGE_SENT",
          entityType: "MESSAGE",
          entityId: savedMsg.id,
          entityLabel: senderName ?? "Mensagem enviada",
          conversationId: conv.id,
          contactId: conv.contactId,
          meta: {
            preview: content.slice(0, 200),
            channel: channelLabel,
            via: "meta_messaging",
            externalId: sendRes.externalId,
          },
        });
      }

      try {
        publishNewMessage({
          organizationId: conv.organizationId,
          conversationId: conv.id,
          contactId: conv.contactId,
          direction: "out",
          content,
          senderName,
          timestamp: savedMsg.createdAt,
        });
      } catch { /* best-effort */ }

      cancelPendingForConversation(conv.id, "agent_reply", authResult.user.id).catch(
        (err) =>
          log.warn({ err }, "[scheduled-messages] falha ao cancelar apos envio manual"),
      );

      return NextResponse.json(
        {
          message: {
            id: sendRes.externalId ?? savedMsg.id,
            content,
            createdAt: savedMsg.createdAt.toISOString(),
            direction: "out",
            messageType: "text",
            senderName,
            replyToId: replyParentInternalId,
            replyToPreview,
            status: sendRes.error ? "FAILED" : "SENT",
            channelId: outboundChannelId ?? null,
          } satisfies InboxMessageDto,
          conversationId: conv.id,
          ...(reopenedConversationId ? { reopenedConversationId } : {}),
          ...(sendRes.error ? { metaError: sendRes.error } : {}),
        },
        { status: 201 },
      );
    }

    // ── Send via WhatsApp (Meta Cloud API or Baileys) ──

    const useBaileys = isBaileysChannel(outboundChannelRef);

    const channelConfig = outboundChannelRef?.config as Record<string, unknown> | null | undefined;
    const metaClient = useBaileys ? metaWhatsApp : metaClientFromConfig(channelConfig);

    // Modo "local/test": sem canal WhatsApp configurado (conversas mock ou
    // ambiente de desenvolvimento sem Meta/Baileys). Ainda persistimos a
    // mensagem no banco para que o chat funcione localmente; apenas pulamos
    // o envio externo e avisamos via metaError.
    const localOnly = !useBaileys && !metaClient.configured;
    // Produção: org sem canal com credencial não "finge" envio local nem usa o
    // número do ambiente — falha fechado com erro claro e auditoria.
    if (localOnly && process.env.NODE_ENV === "production") {
      const noChannelMsg = await recordNoOrgChannel({ source: "conversation_message", entityId: conv.id });
      return NextResponse.json(
        {
          message: noChannelMsg,
          code: "no_org_channel",
          ...(reopenedConversationId ? { reopenedConversationId } : {}),
        },
        { status: 503 },
      );
    }

    if (!useBaileys && !localOnly) {
      if (!conv.contactId) {
        return NextResponse.json(
          { message: "Contato sem telefone nem BSUID WhatsApp (Meta)." },
          { status: 400 }
        );
      }
      const waTarget = await getContactWhatsAppTargets(conv.contactId);
      if (!waTarget) {
        return NextResponse.json(
          { message: "Contato sem telefone nem BSUID WhatsApp (Meta)." },
          { status: 400 }
        );
      }
    }

    const saved = await prisma.message.create({
      data: withOrgFromCtx({
        conversationId: conv.id,
        channelId: outboundChannelId ?? undefined,
        content,
        direction: "out",
        messageType: "text",
        senderName,
        replyToId: replyParentInternalId,
        replyToPreview,
        ...(localOnly ? { sendStatus: "sent" } : !useBaileys ? { sendStatus: "pending" } : {}),
      }),
    });
    void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);

    if (!useBaileys && !localOnly) {
      if (!conv.contactId) {
        return NextResponse.json(
          { message: "Contato sem telefone nem BSUID WhatsApp (Meta)." },
          { status: 400 }
        );
      }
      const lastInbound = await prisma.message.findFirst({
        where: { conversationId: conv.id, direction: "in", externalId: { not: null } },
        orderBy: { createdAt: "desc" },
        select: { externalId: true },
      });
      if (lastInbound?.externalId) {
        metaClient.sendTypingIndicator(lastInbound.externalId).catch(() => {});
      }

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
        await touchChatLastMessageAt({ conversationId: conv.id, message: saved });
      } catch { /* columns may not exist yet */ }

      scheduleCapacityReleasedAfterHumanSend(
        conv.assignedToId ?? authResult.user.id,
      );

      const humanStop3 = stopAutomationsAfterHumanReply(conv.contactId);

      try {
        publishNewMessage({
          organizationId: conv.organizationId,
          conversationId: conv.id,
          contactId: conv.contactId,
          direction: "out",
          content,
          senderName,
          timestamp: saved.createdAt,
        });
      } catch {
        // best-effort
      }

      cancelPendingForConversation(conv.id, "agent_reply", authResult.user.id).catch(
        (err) =>
          log.warn({ err }, "[scheduled-messages] falha ao cancelar apos envio manual"),
      );
      cancelAiReplyDebounce(conv.id, "human_outbound");

      const outboundPayload = {
        conversationId: conv.id,
        messageId: saved.id,
        organizationId: conv.organizationId,
        contactId: conv.contactId,
        content,
        channelId: outboundChannelId ?? null,
        replyContextWamid,
        waJid: conv.waJid,
        senderName,
      };
      const job = await enqueueMetaOutbound(outboundPayload);
      let sendStatus = "pending";
      let externalId: string | null = null;
      let sendErrorMsg: string | undefined;
      if (!job) {
        // Sem fail-open sync na API — mensagem fica failed; UI pode reenviar.
        const errMsg = "Fila de envio indisponível (Redis). Tente novamente.";
        log.warn("[meta-outbound] enqueue falhou — marcando failed (sem sync na API)");
        await prisma.message
          .updateMany({
            where: { id: saved.id, sendStatus: "pending" },
            data: { sendStatus: "failed", sendError: errMsg },
          })
          .catch(() => {});
        void noteMessageChange(saved.organizationId, saved.conversationId, "upd", saved.id);
        await prisma.conversation
          .update({ where: { id: conv.id }, data: { hasError: true } })
          .catch(() => {});
        sendStatus = "failed";
        sendErrorMsg = errMsg;
      } else if (waitUntilSent) {
        // RT-7: acorda pelo sinal do worker (Redis pub/sub) com polling de
        // fallback em backoff; teto de 15 s. Se estourar, devolve `pending`
        // e o `message_status` do SSE atualiza o cliente.
        const waited = await waitForMessageSendStatus(saved.id);
        if (waited === "sent") sendStatus = "sent";
        if (waited === "failed") sendStatus = "failed";
      }

      void humanStop3.then(() =>
        markMessageProductSent({
          messageId: saved.id,
          productId: productMarkId,
          dealId: productMarkDealId,
          conversationId: conv.id,
          contactId: conv.contactId,
          failed: sendStatus === "failed",
        }),
      );

      return NextResponse.json({
        message: {
          id: externalId ?? saved.id,
          content,
          createdAt: saved.createdAt.toISOString(),
          direction: "out",
          messageType: "text",
          senderName,
          replyToId: replyParentInternalId,
          replyToPreview,
          sendStatus,
          status: sendStatus === "failed" ? "FAILED" : sendStatus === "sent" ? "SENT" : "PENDING",
          channelId: outboundChannelId ?? null,
        } satisfies InboxMessageDto,
        conversationId: conv.id,
        ...(reopenedConversationId ? { reopenedConversationId } : {}),
        ...(sendErrorMsg ? { metaError: sendErrorMsg } : {}),
      }, { status: 201 });
    }

    const sendResult = localOnly
      ? { externalId: null as string | null, failed: false, error: undefined as string | undefined }
      : await sendWhatsAppText({
          conversationId: conv.id,
          contactId: conv.contactId,
          channelRef: outboundChannelRef,
          content,
          messageId: saved.id,
          replyContextWamid,
          waJid: conv.waJid,
        });

    const externalId = sendResult.externalId;
    const sendFailed = sendResult.failed;
    const sendErrorMsg = sendResult.error;

    const productMarkArgs4 = {
      messageId: saved.id,
      productId: productMarkId,
      dealId: productMarkDealId,
      conversationId: conv.id,
      contactId: conv.contactId,
      failed: sendFailed,
    };

    // Update conversation tracking fields
    try {
      await prisma.conversation.update({
        where: { id: conv.id },
        data: {
          lastMessageDirection: "out",
          hasAgentReply: true,
          hasHumanReply: true,
          ...(sendFailed ? { hasError: true } : { hasError: false }),
        },
      });
      await touchChatLastMessageAt({ conversationId: conv.id, message: saved });
    } catch { /* columns may not exist yet */ }

    scheduleCapacityReleasedAfterHumanSend(
      conv.assignedToId ?? authResult.user.id,
    );

    const humanStop4 = stopAutomationsAfterHumanReply(conv.contactId);
    void humanStop4.then(() => markMessageProductSent(productMarkArgs4));
    void humanStop4.then(() =>
      fireTrigger("message_sent", {
        contactId: conv.contactId,
        data: buildMessageTriggerData({
          channel: "WhatsApp",
          channelId: outboundChannelId,
          conversationId: conv.id,
          content,
        }),
      }).catch((err) => log.warn({ err }, "[automation trigger] message_sent")),
    );

    // Log unificado de atividade (Activity Log) — fire-and-forget.
    // Falhas de envio sao registradas como MESSAGE_FAILED dentro de
    // sendWhatsAppText (markFailed) — aqui so logamos o sucesso para
    // nao duplicar o evento nem poluir as estatisticas.
    if (!sendFailed) {
      void logEvent({
        type: "MESSAGE_SENT",
        entityType: "MESSAGE",
        entityId: saved.id,
        entityLabel: senderName ?? "Mensagem enviada",
        conversationId: conv.id,
        contactId: conv.contactId,
        meta: {
          preview: content.slice(0, 200),
          channel: "WhatsApp",
          via: useBaileys ? "baileys" : localOnly ? "local" : "meta",
          externalId,
        },
      });
    }

    // Notifica abas/inboxes em tempo real: a conversa acabou de mudar de
    // 'esperando' para 'respondidas' (ou similar). Sem isso, a UI so
    // atualizava no proximo polling (15-20s) — usuario percebia delay.
    try {
      publishNewMessage({
        organizationId: conv.organizationId,
        conversationId: conv.id,
        contactId: conv.contactId,
        direction: "out",
        content,
        senderName,
        timestamp: saved.createdAt,
      });
    } catch {
      // best-effort: nunca derruba o envio por falha de SSE.
    }

    // Agente enviou mensagem manual: cancela qualquer agendamento pendente
    // da conversa (convenção do "qualquer interação cancela"). Uso
    // cancelledById=null porque o cancelamento é automático, não manual.
    cancelPendingForConversation(conv.id, "agent_reply", authResult.user.id).catch(
      (err) =>
        log.warn({ err }, "[scheduled-messages] falha ao cancelar apos envio manual"),
    );
    // Humano respondeu: invalida debounce do Agente IA pendente.
    cancelAiReplyDebounce(conv.id, "human_outbound");

    return NextResponse.json({
      message: {
        id: externalId ?? saved.id,
        content,
        createdAt: saved.createdAt.toISOString(),
        direction: "out",
        messageType: "text",
        senderName,
        replyToId: replyParentInternalId,
        replyToPreview,
        status: sendErrorMsg ? "FAILED" : "SENT",
        channelId: outboundChannelId ?? null,
      } satisfies InboxMessageDto,
      conversationId: conv.id,
      ...(reopenedConversationId ? { reopenedConversationId } : {}),
      ...(sendErrorMsg ? { metaError: sendErrorMsg } : {}),
    }, { status: 201 });
    });
  } catch (e: unknown) {
    log.error({ err: e }, "POST falhou");
    const msg = e instanceof Error ? e.message : "Erro ao enviar mensagem.";
    return NextResponse.json({ message: msg }, { status: 500 });
  }
}
