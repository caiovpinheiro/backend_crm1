import { Prisma, type ConversationStatus } from "@prisma/client";

import type { AppUserRole } from "@/lib/auth-types";
import { cache } from "@/lib/cache";
import { getLogger } from "@/lib/logger";
import {
  inboxTabCountsFingerprint,
  inboxTabCountsHistKey,
  inboxTabCountsKey,
  scheduleTabCountsInvalidation,
} from "@/lib/cache/keys";
import {
  resolveConversationId,
  userHasConversationAccess,
} from "@/lib/conversation-access";
import { canRoleSelfAssign } from "@/lib/self-assign";
import { prettifyChatMessageBody } from "@/lib/whatsapp-outbound-template-label";
import { allocateOrgNumber, prisma, type ScopedTx } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import {
  countableReplyWhere,
  countAgentReplyAsAnswered,
  inboxClosedCardGroupKey,
  noCountableReplyWhere,
} from "@/lib/conversation-reply-marking";
import { chatMessageSqlFilter } from "@/lib/conversation-last-message";
import { automationQueueDelayAgo } from "@/lib/inbox-automation-queue";
import {
  activeInboxQueueGuardWhere,
  encerradasTabWhere,
  resolvidosTabWhere,
  withActiveInboxQueueGuard,
} from "@/lib/inbox-queue-membership";
import {
  getOrgIdOrNull,
  getOrgIdOrThrow,
  getRequestContext,
} from "@/lib/request-context";
import {
  DEFAULT_LIST_SORT_BY,
  InvalidListCursorError,
  encodeListCursor,
  listKeysetSql,
  listKeysetWhere,
  listSortColumnSql,
  listSortValueOf,
  parseListCursor,
  type ListCursor,
  type ListSortBy,
  type ListSortOrder,
} from "@/services/conversation-list-cursor";
import {
  publishConversationTimelineUpdated,
  publishConversationUpdated,
} from "@/lib/realtime-events";
import { createEffectQueue, type EffectQueue } from "@/jobs/leads/_concurrency";
import {
  logEvent,
  logEventsMany,
  userIdForFk,
  type LogEventInput,
} from "@/services/activity-log";
import { enrichContactsWithUserAvatarFallback } from "@/lib/contact-avatar-fallback";
import { parseSessionResetAt } from "@/lib/channel-session";
import { metaSessionWindowWhere } from "@/lib/meta-session-window";
import { parseInboxFilterChannelIds } from "@/services/channels";
import {
  findContactIdsByPhoneDigits,
  resolveConversationSearchCandidates,
  SOURCE_NONE,
} from "@/services/kanban-filters";
import { normalizeHoursBeforeExpiry, WHATSAPP_SESSION_WINDOW_MS } from "@/services/whatsapp-session-expiry";
import { notifyWebchatConversationStatus } from "@/lib/webchat/s2s/callback";

const log = getLogger("conversations");
/**
 * Badges aceitam stale até o TTL. Não invalidar em cada `new_message`
 * (preview) — isso matava o Redis e o `?counts=1` seguinte recomputava
 * as duas queries de badge. Invalidar só quando o ticket muda de aba
 * (assign / resolve / reopen / transfer / departamento / status).
 * 90s é rede de segurança se a invalidação falhar.
 */
const TAB_COUNTS_CACHE_TTL_SEC = 90;

/**
 * Stale-while-revalidate: passados os 90 s, a requisição recebe o número
 * vencido na hora e a consulta roda em segundo plano (uma por chave), em
 * vez de segurar a carga do inbox. Teto de staleness = 90 + 90 = 180 s;
 * além disso (ou depois de uma invalidação por mudança de aba, que troca a
 * versão da chave) a requisição recalcula antes de responder, como antes.
 */
const TAB_COUNTS_STALE_SEC = 90;

/**
 * Abas históricas (todos/resolvidos/finalizados) varrem todas as conversas
 * da org, inclusive fechadas (~620 ms). Cache próprio (`:hist`), fora da
 * invalidação por mudança de aba: podem ficar até 10 min desatualizadas.
 */
const TAB_COUNTS_HIST_CACHE_TTL_SEC = 600;

/** SWR da histórica: vencida, ainda é servida por mais 5 min (teto 15 min). */
const TAB_COUNTS_HIST_STALE_SEC = 300;

/**
 * 1ª página de Encerradas: em vez de DISTINCT ON em todo o histórico
 * RESOLVED, varre só os N tickets mais recentes e colapsa esse recorte.
 * 2000 cobre ~50 cards únicos mesmo com vários encerramentos por número.
 */
const COLLAPSE_FIRST_PAGE_SCAN = 2_000;

/** Int4 Postgres — ticket `number` não pode ultrapassar isso na query. */
const PG_INT4_MAX = 2_147_483_647;

/** Abas de categoria (filtro OR em "Todos" para membros com escopo limitado). */
export const INBOX_CATEGORY_TABS = [
  "entrada",
  "esperando",
  "respondidas",
  "agente_ia",
  "automacao",
  "resolvidos",
  "finalizados",
  "erro",
] as const;

export type InboxCategoryTab = (typeof INBOX_CATEGORY_TABS)[number];
/**
 * `abertas` = TODAS as conversas em aberto (status OPEN), sem subdividir por
 * categoria e excluindo as Resolvidas. Igual a `todos`, é um "super-tab" e não
 * uma categoria (não entra em `INBOX_CATEGORY_TABS`).
 *
 * `ligar` = fila de trabalho de WhatsApp com opt-in de voz ativo (GRANTED e
 * não expirado). Também não é categoria: a conversa continua em
 * Entrada/Aguardando/Respondidas, mas a aba aparece na barra da Inbox.
 */
export type InboxTab = InboxCategoryTab | "todos" | "abertas" | "ligar";

const ALL_INBOX_TABS: readonly InboxTab[] = [
  ...INBOX_CATEGORY_TABS,
  "todos",
  "abertas",
  "ligar",
];

const INBOX_TAB_SET = new Set<string>(ALL_INBOX_TABS);

/**
 * `?tab=entrada` ou `?tab=entrada,ligar,esperando`.
 * Ignora ids desconhecidos; `todos` com outras filas vira só `todos`.
 */
export function parseInboxTabParam(
  raw: string | undefined | null,
): InboxTab[] {
  if (!raw) return [];
  const seen = new Set<InboxTab>();
  const out: InboxTab[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (!INBOX_TAB_SET.has(id) || seen.has(id as InboxTab)) continue;
    seen.add(id as InboxTab);
    out.push(id as InboxTab);
  }
  if (out.includes("todos")) return ["todos"];
  return out;
}

function listTabsOf(params: GetConversationsParams): InboxTab[] {
  if (!params.tab) return [];
  return Array.isArray(params.tab) ? params.tab : [params.tab];
}

export type GetConversationsParams = {
  contactId?: string;
  status?: ConversationStatus;
  channel?: string;
  /** IDs de instância de Channel (e sentinelas `__missing__:` / `__deleted__`). */
  channelIds?: string[];
  /** Uma fila ou união (OR) de filas. */
  tab?: InboxTab | InboxTab[];
  /**
   * Com `tab: "todos"` e papel MEMBER: OR destas categorias (só o que o
   * utilizador pode ver). Omitir para ADMIN/MANAGER (todas as conversas
   * visíveis, só `visibilityWhere`).
   */
  todosCategoryTabs?: InboxCategoryTab[];
  /** Busca: nome/telefone/ticket/etc. Combinada em AND com a aba (não substitui). */
  search?: string;
  page?: number;
  perPage?: number;
  /**
   * Keyset da próxima página — o `nextCursor` opaco da resposta anterior
   * (ver `conversation-list-cursor.ts`). Preferir sobre `page`/`skip` —
   * OFFSET desloca quando chega mensagem no topo e relê tudo o que pula.
   * Sem cursor, `page` continua válido (clientes velhos).
   */
  cursor?: string;
  /** Hidrata cards por id (SSE / deep-link em lote). Sem aba/filtro. */
  ids?: string[];
  visibilityWhere?: Prisma.ConversationWhereInput;
  ownerId?: string;
  /** Multi-seleção de responsáveis (OR). Preferir sobre `ownerId`. */
  ownerIds?: string[];
  /** true = só conversas sem responsável (`assignedToId` null). */
  withoutOwner?: boolean;
  stageId?: string;
  /** Multi-seleção de etapas (OR). Preferir sobre `stageId`. */
  stageIds?: string[];
  tagIds?: string[];
  /** Origens do contato (Contact.source). Pode incluir `SOURCE_NONE`. */
  sources?: string[];
  /** true = só conversas cujo contato não tem origem. */
  withoutSource?: boolean;
  /** Padrão `lastMessageAt` (última mensagem de chat; ver `conversation-list-cursor.ts`). */
  sortBy?: ListSortBy;
  sortOrder?: "asc" | "desc";
  /**
   * Escopo de canais por usuário (IDs de `Channel`). `null/undefined` → sem
   * restrição; array (mesmo vazio) → restringe conversas a esses canais.
   */
  allowedChannelIds?: string[] | null;
  /** Sessões Meta ainda abertas que expiram entre agora e agora + X horas. */
  sessionExpiresWithinHours?: number;
  /** IDs resolvidos pelo agregador contato+canal antes de montar o where. */
  sessionExpiringConversationIds?: string[];
  /**
   * Janela 24h da Meta (WhatsApp Cloud): aberta = lastInboundAt < 24h,
   * fechada = sem inbound ou inbound vencido. Não é status RESOLVED.
   * Tem de ir no mesmo `where` da lista, dos badges e do bulk.
   */
  windowState?: "open" | "closed";
};

const listSelect = {
  id: true,
  number: true,
  channel: true,
  channelId: true,
  status: true,
  unreadCount: true,
  hasError: true,
  /** Preciso no FE para Entrada vs Aguardando (mesmo predicado de `tabToWhere`). */
  hasHumanReply: true,
  hasAgentReply: true,
  lastInboundAt: true,
  lastMessageDirection: true,
  closedAt: true,
  followUpAt: true,
  /**
   * Coluna crua (chave do cursor). No item da resposta o campo é
   * sobrescrito pelo horário da prévia (`paintListRows`) — mesmo valor
   * depois do backfill, e nunca NULL quando existe mensagem de chat.
   */
  lastMessageAt: true,
  updatedAt: true,
  createdAt: true,
  assignedToId: true,
  departmentId: true,
  department: { select: { id: true, name: true, requireTabulationOnClose: true } },
  tabulationId: true,
  assignedTo: {
    select: { id: true, name: true, avatarUrl: true, type: true },
  },
  contact: {
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      avatarUrl: true,
      tags: {
        select: {
          tag: { select: { id: true, name: true, color: true } },
        },
      },
      // `deals.tags` removido: o card/header usa só tags do contato.
      // Tags do negócio vêm pelo detalhe do deal quando necessário.
    },
  },
} satisfies Prisma.ConversationSelect;

export type ConversationLastMessagePreview = {
  content: string;
  messageType: string;
  mediaUrl: string | null;
  direction: string;
  /** Ack de entrega (só relevante para direction=out). */
  sendStatus: string | null;
  /** Motivo da falha quando sendStatus=failed. */
  sendError: string | null;
};

export type ConversationTag = {
  id: string;
  name: string;
  color: string;
};

export type ConversationListItem = Prisma.ConversationGetPayload<{
  select: typeof listSelect;
}> & {
  lastMessagePreview: ConversationLastMessagePreview | null;
  /** Última mensagem do cliente — texto e horário exibidos no card. */
  lastInboundPreview: ConversationLastInboundPreview | null;
  lastMessageAt: Date | null;
  tags: ConversationTag[];
  /** Fila Automação: contexto vivo ou atendimento só do robô. */
  hasActiveAutomation: boolean;
};

/**
 * Lista: preenche `lastInboundAt` nulo (ticket reaberto sem inbound) com o
 * MAX denormalizado dos irmãos contato+canal — sem tocar em `messages`.
 */
async function fillMissingLastInboundFromSiblings(
  rows: { id: string; contactId: string | null; lastInboundAt: Date | null }[],
  map: Map<string, Date>,
): Promise<void> {
  const missingIds = rows
    .filter((r) => r.contactId && !map.has(r.id))
    .map((r) => r.id);
  if (missingIds.length === 0) return;
  const orgId = getOrgIdOrThrow();
  const siblingRows = await prisma.$queryRaw<{ conversationId: string; lastIn: Date }[]>`
    SELECT c.id AS "conversationId", MAX(c2."lastInboundAt") AS "lastIn"
    FROM conversations c
    JOIN conversations c2
      ON c2."contactId" = c."contactId"
     AND c2.channel = c.channel
     AND c2."organizationId" = c."organizationId"
     AND c2."lastInboundAt" IS NOT NULL
    WHERE c.id = ANY(${missingIds})
      AND c."organizationId" = ${orgId}
    GROUP BY c.id
  `;
  for (const r of siblingRows) {
    if (r.lastIn) map.set(r.conversationId, r.lastIn);
  }
}

/** Inbound anterior à troca de phoneNumberId/WABA não reabre a janela 24h. */
async function applyChannelSessionResetToInboundMap(
  conversationIds: string[],
  map: Map<string, Date>,
): Promise<void> {
  if (map.size === 0) return;
  const convs = await prisma.conversation.findMany({
    where: { id: { in: conversationIds } },
    select: { id: true, channelRef: { select: { config: true } } },
  });
  for (const c of convs) {
    const resetAt = parseSessionResetAt(c.channelRef?.config);
    if (!resetAt) continue;
    const lastIn = map.get(c.id);
    if (lastIn && lastIn.getTime() < resetAt.getTime()) {
      map.delete(c.id);
    }
  }
}

/** Última mensagem do CLIENTE — é o que os cards exibem. */
export type ConversationLastInboundPreview = {
  content: string;
  messageType: string;
  createdAt: Date;
};

type PreviewBatchEntry = {
  preview: ConversationLastMessagePreview;
  createdAt: Date;
  inbound: ConversationLastInboundPreview | null;
};

function clampPreview(text: string): string {
  return text.length > 140 ? `${text.slice(0, 137)}…` : text;
}

/**
 * Por conversa: a última mensagem de chat de qualquer lado (`preview`,
 * segue dirigindo ticks/erro/ordenação) e a última do cliente
 * (`inbound`, o texto do card). Uma consulta só (UNION ALL de dois
 * DISTINCT ON).
 */
async function lastMessagePreviewsBatch(
  conversationIds: string[]
): Promise<Map<string, PreviewBatchEntry>> {
  if (conversationIds.length === 0) return new Map();
  const orgId = getOrgIdOrThrow();

  const rows = await prisma.$queryRaw<{
    kind: "any" | "in";
    conversationId: string;
    content: string;
    messageType: string;
    direction: string;
    sendStatus: string | null;
    sendError: string | null;
    createdAt: Date;
  }[]>`
    WITH chat AS (
      SELECT id, "conversationId", "content", "messageType", "direction",
        "sendStatus", "sendError", "createdAt"
      FROM "messages"
      WHERE "conversationId" = ANY(${conversationIds})
        AND "organizationId" = ${orgId}
        -- Mesma regra do board: preview = chat real, não nota/sistema.
        -- É também o recorte de "conversations"."lastMessageAt".
        AND ${chatMessageSqlFilter()}
    )
    -- Desempate no mesmo segundo: o WhatsApp manda timestamp em segundos
    -- e 3 mensagens seguidas empatavam (o card mostrava qualquer uma).
    -- id (cuid) cresce com a ordem de gravação.
    (SELECT DISTINCT ON ("conversationId") 'any' AS kind, "conversationId",
       "content", "messageType", "direction", "sendStatus", "sendError", "createdAt"
     FROM chat
     ORDER BY "conversationId", "createdAt" DESC, id DESC)
    UNION ALL
    (SELECT DISTINCT ON ("conversationId") 'in' AS kind, "conversationId",
       "content", "messageType", "direction", "sendStatus", "sendError", "createdAt"
     FROM chat
     WHERE direction = 'in'
     ORDER BY "conversationId", "createdAt" DESC, id DESC)
  `;

  const map = new Map<string, PreviewBatchEntry>();
  const entryFor = (id: string): PreviewBatchEntry => {
    let e = map.get(id);
    if (!e) {
      e = {
        preview: {
          content: "",
          messageType: "text",
          mediaUrl: null,
          direction: "in",
          sendStatus: null,
          sendError: null,
        },
        createdAt: new Date(0),
        inbound: null,
      };
      map.set(id, e);
    }
    return e;
  };
  for (const r of rows) {
    const text = clampPreview(prettifyChatMessageBody(r.content ?? "").trim());
    const e = entryFor(r.conversationId);
    if (r.kind === "in") {
      e.inbound = {
        content: text,
        messageType: r.messageType || "text",
        createdAt: r.createdAt,
      };
      continue;
    }
    e.preview = {
      content: text,
      messageType: r.messageType || "text",
      // Card da lista não renderiza mídia — URL S3/local inchava ~50×300B.
      mediaUrl: null,
      direction: r.direction || "in",
      sendStatus: r.sendStatus ?? null,
      sendError:
        r.sendStatus === "failed" && r.sendError
          ? r.sendError.length > 80
            ? `${r.sendError.slice(0, 77)}…`
            : r.sendError
          : null,
    };
    e.createdAt = r.createdAt;
  }
  return map;
}

function buildConversationSourceCondition(
  sources?: string[],
  withoutSource?: boolean,
): Prisma.ConversationWhereInput | null {
  const real = (sources ?? []).filter((s) => s && s !== SOURCE_NONE);
  const wantNone = withoutSource === true || (sources ?? []).includes(SOURCE_NONE);
  const or: Prisma.ConversationWhereInput[] = [];
  if (real.length) or.push({ contact: { source: { in: real } } });
  if (wantNone) {
    or.push({
      OR: [
        { contactId: null },
        { contact: { is: { source: null } } },
        { contact: { is: { source: "" } } },
      ],
    });
  }
  if (or.length === 0) return null;
  return or.length === 1 ? or[0] : { OR: or };
}

/**
 * Contexto de automação ainda "vivo" no contato: RUNNING (executando) ou
 * PAUSED (aguardando reply/botão — típico pós-template de campanha).
 * Entrada só excluía RUNNING; PAUSED sem dono caía em Entrada e poluía a
 * fila dos consultores após disparos AUTOMATION.
 */
const ACTIVE_AUTOMATION_CTX: Prisma.EnumAutomationCtxStatusFilter = {
  in: ["RUNNING", "PAUSED"],
};

function activeAutomationContactWhere(): Prisma.ConversationWhereInput {
  return {
    contact: {
      automationContexts: {
        some: {
          status: ACTIVE_AUTOMATION_CTX,
          createdAt: { lte: automationQueueDelayAgo() },
        },
      },
    },
  };
}

/** Execução começou há menos de 15s — card ainda não vai para Automação. */
function recentAutomationStartWhere(): Prisma.ConversationWhereInput {
  return {
    contact: {
      automationContexts: {
        some: { createdAt: { gt: automationQueueDelayAgo() } },
      },
    },
  };
}

/** Robô falou por último e o consultor ainda não assumiu o fio. */
function botOwnedOutboundWhere(): Prisma.ConversationWhereInput {
  return {
    hasAgentReply: true,
    hasHumanReply: false,
    lastMessageDirection: "out",
  };
}

/**
 * Fila Automação: contexto vivo OU atendimento só do robô, só depois
 * de 15s do início da execução. Assignee IA continua em `agente_ia`.
 */
function inAutomationQueueWhere(): Prisma.ConversationWhereInput {
  return {
    hasError: false,
    OR: [{ assignedToId: null }, { assignedTo: { is: { type: "HUMAN" } } }],
    AND: [
      { OR: [activeAutomationContactWhere(), botOwnedOutboundWhere()] },
      { NOT: recentAutomationStartWhere() },
    ],
  };
}

/** Tira o card das filas humanas enquanto o robô ainda é o dono do fio. */
function withoutAutomationQueue(
  where: Prisma.ConversationWhereInput,
): Prisma.ConversationWhereInput {
  return { AND: [where, { NOT: inAutomationQueueWhere() }] };
}

function isAiAssignee(
  assignedTo: { type?: string | null } | null | undefined,
): boolean {
  return (assignedTo?.type ?? "").toUpperCase() === "AI";
}

function rowInAutomationQueue(
  row: {
    hasAgentReply: boolean;
    hasHumanReply: boolean;
    lastMessageDirection: string | null;
    assignedTo?: { type?: string | null } | null;
    contact?: { id?: string | null } | null;
  },
  flags: { eligible: Set<string>; recentStart: Set<string> },
): boolean {
  if (isAiAssignee(row.assignedTo)) return false;
  const cid = row.contact?.id;
  if (cid && flags.recentStart.has(cid)) return false;
  if (cid && flags.eligible.has(cid)) return true;
  return (
    row.hasAgentReply === true &&
    row.hasHumanReply === false &&
    row.lastMessageDirection === "out"
  );
}

async function loadAutomationQueueContactFlags(
  contactIds: string[],
): Promise<{ eligible: Set<string>; recentStart: Set<string> }> {
  if (contactIds.length === 0) {
    return { eligible: new Set(), recentStart: new Set() };
  }
  const ago = automationQueueDelayAgo();
  const [agedLive, recent] = await Promise.all([
    prisma.automationContext.findMany({
      where: {
        contactId: { in: contactIds },
        status: { in: ["RUNNING", "PAUSED"] },
        createdAt: { lte: ago },
      },
      select: { contactId: true },
      distinct: ["contactId"],
    }),
    prisma.automationContext.findMany({
      where: {
        contactId: { in: contactIds },
        createdAt: { gt: ago },
      },
      select: { contactId: true },
      distinct: ["contactId"],
    }),
  ]);
  return {
    eligible: new Set(agedLive.map((r) => r.contactId)),
    recentStart: new Set(recent.map((r) => r.contactId)),
  };
}

function tabToWhere(
  tab: InboxCategoryTab,
  countAgentReply = false,
): Prisma.ConversationWhereInput {
  switch (tab) {
    case "entrada":
      // Entrada = (1) sem dono e fora do robô, OU (2) já com consultor
      // humano aguardando a 1ª msg dele, OU (3) sem dono após redistribuição
      // manual com fila cheia (hasHumanReply=true — antes sumia das abas).
      // Aguardando exige assignee + reply humano; aqui o último inbound é do
      // cliente e o consultor precisa ver. Com countAgentReplyAsAnswered,
      // “já houve reply” também inclui hasAgentReply.
      // Em (2) NÃO exigimos “sem RUNNING”: no handoff “Falar com equipe” o
      // contexto PIPE pode ainda estar RUNNING por um instante.
      // Assignee IA NÃO entra aqui: tem aba própria (`agente_ia`). O card
      // volta para Entrada quando o handoff libera o responsável (fila de
      // espera) ou atribui um consultor.
      return withoutAutomationQueue(
        withActiveInboxQueueGuard({
          hasError: false,
          OR: [
            {
              ...noCountableReplyWhere(countAgentReply),
              OR: [
                {
                  // Sem inbound = só disparo/órfão — não é Entrada (aparece
                  // quando o aluno responder e lastInboundAt for setado).
                  assignedToId: null,
                  lastInboundAt: { not: null },
                },
                { assignedTo: { is: { type: "HUMAN" } } },
              ],
            },
            {
              ...countableReplyWhere(countAgentReply),
              assignedToId: null,
            },
          ],
        }),
      );
    case "esperando":
      // "Aguardando" = já teve atendimento (humano; + agente se setting) e o
      // cliente falou por último (`lastMessageDirection = "in"`).
      // Só assignee HUMANO: com a IA como responsável o card fica em
      // `agente_ia` até o handoff.
      return withoutAutomationQueue(
        withActiveInboxQueueGuard({
          assignedTo: { is: { type: "HUMAN" } },
          AND: [countableReplyWhere(countAgentReply)],
          lastMessageDirection: "in",
          hasError: false,
        }),
      );
    case "respondidas":
      // "Respondidas" = já teve atendimento e nós falamos por último
      // (`lastMessageDirection = "out"`). Com setting OFF, só hasHumanReply
      // (aviso automático da distribuição sem reply humano fica em Entrada).
      // Assignee IA fica em `agente_ia`.
      return withoutAutomationQueue(
        withActiveInboxQueueGuard({
          assignedTo: { is: { type: "HUMAN" } },
          AND: [countableReplyWhere(countAgentReply)],
          lastMessageDirection: "out",
          hasError: false,
        }),
      );
    case "agente_ia":
      // Fila do Agente IA: TODA conversa em aberto cujo responsável é um
      // usuário `type: AI`, tenha o aluno falado ou não. Sai daqui quando o
      // handoff atribui um consultor OU libera o responsável (fila de
      // espera) — em ambos os casos o card cai em Entrada.
      return withActiveInboxQueueGuard({
        hasError: false,
        assignedTo: { is: { type: "AI" } },
      });
    case "automacao":
      // Contexto RUNNING/PAUSED ou robô falou por último sem reply
      // humano. Dono humano + outbound do bot não caem em Em Atendimento.
      // Assignee IA fica em `agente_ia`. Erro continua na aba Erro.
      return withActiveInboxQueueGuard(inAutomationQueueWhere());
    case "resolvidos":
      return resolvidosTabWhere();
    case "finalizados":
      return encerradasTabWhere();
    case "erro":
      return erroTabWhere();
    default: {
      const _exhaustive: never = tab;
      return _exhaustive;
    }
  }
}

/**
 * Predicado único da aba Erro — lista, badges e bulk-resolve.
 * Só OPEN + hasError. Encerrar (individual ou massa) zera a flag;
 * RESOLVED com hasError sticky não entra.
 *
 * Códigos Meta de elegibilidade (131047, 131049, 131026, 130472, 131050, 133010)
 * deixam de marcar hasError em envios novos, mas NÃO são excluídos
 * daqui: tickets já flagados continuam visíveis até encerrar. Excluir
 * só do badge (e não da lista) recria o 233 zumbi.
 */
export function erroTabWhere(): Prisma.ConversationWhereInput {
  return withActiveInboxQueueGuard({ hasError: true });
}

/** WhatsApp OPEN com permissão de ligação ativa (permanente ou TTL vigente). */
export function ligarTabWhere(): Prisma.ConversationWhereInput {
  return withActiveInboxQueueGuard({
    channel: "whatsapp",
    hasError: false,
    whatsappCallConsentStatus: "GRANTED",
    OR: [
      { whatsappCallConsentExpiresAt: null },
      { whatsappCallConsentExpiresAt: { gt: new Date() } },
    ],
  });
}

/**
 * Condições OR da busca textual (nome, telefone, ticket #, etc.).
 * Extraído para reuso entre listagem e contadores — busca e aba/filtros
 * devem ser aplicados em AND (nunca um exclui o outro).
 */
export async function buildConversationSearchWhere(
  search: string | undefined | null,
): Promise<Prisma.ConversationWhereInput | null> {
  const q = search?.trim() ?? "";
  if (q.length === 0) return null;

  // O `where` final só toca colunas de `conversations`. Tudo que exige join
  // (contato, empresa, campos personalizados, título de negócio, responsável)
  // é resolvido antes em pré-queries indexadas — ver
  // `resolveConversationSearchCandidates`. Agrupar os predicados por join,
  // como fazíamos até 26/ago/26, reduziu o número de LEFT JOINs mas manteve
  // ILIKE cross-table e EXISTS por linha no mesmo OR: 4s por busca em prod.
  const or: Prisma.ConversationWhereInput[] = [
    { inboxName: { contains: q, mode: "insensitive" } },
  ];

  // Telefone parcial por dígitos (ignora +, espaços, DDI): "11945" casa
  // "+55 11 94501-0493". Mesma regra de deals/contatos/kanban.
  const digits = q.replace(/\D+/g, "");
  const [candidates, phoneContactIds] = await Promise.all([
    resolveConversationSearchCandidates(q),
    digits.length >= 3 ? findContactIdsByPhoneDigits(digits) : Promise.resolve([]),
  ]);

  const contactIds = new Set([...candidates.contactIds, ...phoneContactIds]);
  if (contactIds.size > 0) {
    or.push({ contactId: { in: [...contactIds] } });
  }
  if (candidates.assignedToIds.length > 0) {
    or.push({ assignedToId: { in: candidates.assignedToIds } });
  }
  // Busca pelo #número do ticket ("1234" ou "#1234") — match exato.
  // Só Int4 válido: telefone completo (11 dígitos) estoura o Int e quebrava
  // a query inteira (loading longo + zero resultados).
  const numeric = q.replace(/^#/, "");
  if (/^\d+$/.test(numeric)) {
    const n = Number(numeric);
    if (Number.isInteger(n) && n >= 0 && n <= PG_INT4_MAX) {
      or.push({ number: n });
    }
  }
  return { OR: or };
}

function tabFilterWhere(
  tab: InboxTab,
  todosCategoryTabs?: InboxCategoryTab[],
  countAgentReply = false,
): Prisma.ConversationWhereInput | null {
  if (tab === "todos") {
    if (todosCategoryTabs && todosCategoryTabs.length > 0) {
      return {
        OR: todosCategoryTabs.map((t) => tabToWhere(t, countAgentReply)),
      };
    }
    return null;
  }
  if (tab === "abertas") return activeInboxQueueGuardWhere();
  if (tab === "ligar") return ligarTabWhere();
  return tabToWhere(tab, countAgentReply);
}

/** União (OR) das filas pedidas. `todos` sozinho (ou com outras) = visão todas. */
function tabsFilterWhere(
  tabs: InboxTab[],
  todosCategoryTabs?: InboxCategoryTab[],
  countAgentReply = false,
): Prisma.ConversationWhereInput | null {
  if (tabs.length === 0) return null;
  if (tabs.includes("todos")) {
    return tabFilterWhere("todos", todosCategoryTabs, countAgentReply);
  }
  const parts = tabs
    .map((t) => tabFilterWhere(t, todosCategoryTabs, countAgentReply))
    .filter((w): w is Prisma.ConversationWhereInput => w != null);
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0] ?? null;
  return { OR: parts };
}

/**
 * Monta o `where` da listagem de conversas (visibilidade + busca/aba +
 * filtros). Extraído de `getConversations` para ser reaproveitado pelo
 * encerramento em massa "por filtro" (`getResolvableConversationIds`),
 * garantindo que a seleção "todas do filtro" case exatamente com a lista.
 *
 * Busca e aba são AND: com termo digitado, a aba continua filtrando
 * (ex.: Encerradas + telefone). Antes a busca substituía a aba e o
 * operador via conversa RESOLVED dentro de "Entrada".
 */
export async function buildConversationListWhere(
  params: GetConversationsParams,
): Promise<Prisma.ConversationWhereInput> {
  const conditions: Prisma.ConversationWhereInput[] = [];

  if (params.visibilityWhere && Object.keys(params.visibilityWhere).length > 0) {
    conditions.push(params.visibilityWhere);
  }

  const searchWhere = await buildConversationSearchWhere(params.search);
  if (searchWhere) conditions.push(searchWhere);

  const countAgentReply = await countAgentReplyAsAnswered();
  const tabs = listTabsOf(params);
  if (tabs.length > 0) {
    const tabWhere = tabsFilterWhere(
      tabs,
      params.todosCategoryTabs,
      countAgentReply,
    );
    if (tabWhere) conditions.push(tabWhere);
  }
  if (params.status && tabs.length === 0) conditions.push({ status: params.status });
  if (params.allowedChannelIds) {
    conditions.push({ channelId: { in: params.allowedChannelIds } });
  }
  const filterWhere = buildInboxFilterConditions(params);
  conditions.push(...filterWhere);

  return conditions.length > 0 ? { AND: conditions } : {};
}

const CONVERSATION_CHANNEL_TYPES = new Set([
  "whatsapp",
  "instagram",
  "meta",
  "facebook",
  "telegram",
  "email",
  "webchat",
  "messaging",
  "whatsapp_meta",
  "meta_whatsapp",
]);

function isConversationChannelType(value: string): boolean {
  return CONVERSATION_CHANNEL_TYPES.has(value.toLowerCase());
}

function buildChannelInstanceFilter(
  channelIds: string[] | undefined,
): Prisma.ConversationWhereInput | null {
  if (!channelIds?.length) return null;
  const parsed = parseInboxFilterChannelIds(channelIds);
  const branches: Prisma.ConversationWhereInput[] = [];
  if (parsed.channelIds.length > 0) {
    branches.push({ channelId: { in: parsed.channelIds } });
  }
  if (parsed.missingInboxNames.length > 0) {
    branches.push({
      channelId: null,
      inboxName: { in: parsed.missingInboxNames },
    });
  }
  if (parsed.includeUnnamedDeleted) {
    branches.push({
      channelId: null,
      OR: [{ inboxName: null }, { inboxName: "" }],
    });
  }
  if (branches.length === 0) return null;
  if (branches.length === 1) return branches[0] ?? null;
  return { OR: branches };
}

/**
 * Condições dos FILTROS do inbox (funil): responsável, estágio, tags, origem,
 * canal e contato. NÃO inclui aba/busca/visibilidade — isso permite reaproveitar
 * o MESMO recorte tanto na listagem quanto na CONTAGEM por aba (para os
 * contadores refletirem o filtro ativo). Retorna um array de condições (AND).
 */
export function buildInboxFilterConditions(
  params: GetConversationsParams,
): Prisma.ConversationWhereInput[] {
  const conditions: Prisma.ConversationWhereInput[] = [];
  if (params.contactId) conditions.push({ contactId: params.contactId });
  if (params.channel) {
    if (isConversationChannelType(params.channel)) {
      conditions.push({ channel: params.channel });
    } else {
      const asInstance = buildChannelInstanceFilter([params.channel]);
      if (asInstance) conditions.push(asInstance);
    }
  }
  const channelIdFilter = buildChannelInstanceFilter(params.channelIds);
  if (channelIdFilter) conditions.push(channelIdFilter);
  if (params.sessionExpiresWithinHours !== undefined) {
    conditions.push({ id: { in: params.sessionExpiringConversationIds ?? [] } });
  }

  if (params.withoutOwner) {
    conditions.push({ assignedToId: null });
  } else {
    const ownerIds = Array.from(
      new Set(
        [...(params.ownerIds ?? []), ...(params.ownerId ? [params.ownerId] : [])].filter(
          Boolean,
        ),
      ),
    );
    if (ownerIds.length > 0) {
      // Filtro da aba "Conversa > Responsável" corresponde ao responsável
      // exibido no card (Conversation.assignedTo). Antes usávamos um OR que
      // também incluía contatos cujo deal fosse do usuário ou cujo owner
      // padrão fosse o usuário — isso trazia conversas atribuídas a outros
      // agentes só porque o contato tinha algum vínculo com o filtrado,
      // gerando o bug do inbox (Breno trazia conversas de Beatriz/Julia).
      conditions.push({ assignedToId: { in: ownerIds } });
    }
  }
  const stageIds = Array.from(
    new Set(
      [...(params.stageIds ?? []), ...(params.stageId ? [params.stageId] : [])].filter(
        Boolean,
      ),
    ),
  );
  if (stageIds.length > 0) {
    conditions.push({
      contact: { deals: { some: { stageId: { in: stageIds } } } },
    });
  }
  if (params.tagIds && params.tagIds.length > 0) {
    conditions.push({
      contact: { tags: { some: { tagId: { in: params.tagIds } } } },
    });
  }
  const sourceCond = buildConversationSourceCondition(
    params.sources,
    params.withoutSource,
  );
  if (sourceCond) conditions.push(sourceCond);
  if (params.windowState === "open" || params.windowState === "closed") {
    conditions.push(metaSessionWindowWhere(params.windowState));
  }
  return conditions;
}

export async function findSessionExpiringConversationIds(
  hoursValue: unknown,
  now = new Date(),
): Promise<string[]> {
  const hours = normalizeHoursBeforeExpiry(hoursValue);
  if (hours === null) return [];
  const organizationId = getOrgIdOrThrow();
  const oldestInbound = new Date(now.getTime() - WHATSAPP_SESSION_WINDOW_MS);
  const newestInbound = new Date(
    oldestInbound.getTime() + hours * 60 * 60 * 1000,
  );
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    WITH sessions AS (
      SELECT
        c."organizationId",
        c."contactId",
        c."channel",
        MAX(m."createdAt") AS "lastInboundAt"
      FROM "conversations" c
      JOIN "messages" m
        ON m."conversationId" = c."id"
       AND m."direction" = 'in'
      WHERE c."contactId" IS NOT NULL
        AND c."organizationId" = ${organizationId}
        AND LOWER(c."channel") IN ('whatsapp', 'whatsapp_meta', 'meta_whatsapp')
      GROUP BY c."organizationId", c."contactId", c."channel"
      HAVING MAX(m."createdAt") > ${oldestInbound}
         AND MAX(m."createdAt") <= ${newestInbound}
    )
    SELECT rep."id"
    FROM sessions s
    JOIN LATERAL (
      SELECT c2."id"
      FROM "conversations" c2
      JOIN "channels" ch
        ON ch."id" = c2."channelId"
       AND ch."provider" = 'META_CLOUD_API'
      WHERE c2."organizationId" = s."organizationId"
        AND c2."contactId" = s."contactId"
        AND c2."channel" = s."channel"
      ORDER BY (c2."status" <> 'RESOLVED') DESC, c2."updatedAt" DESC
      LIMIT 1
    ) rep ON TRUE
  `);
  return rows.map((row) => row.id);
}

async function withResolvedSessionFilter(
  params: GetConversationsParams,
): Promise<GetConversationsParams> {
  if (params.sessionExpiresWithinHours === undefined) return params;
  return {
    ...params,
    sessionExpiringConversationIds:
      params.sessionExpiringConversationIds ??
      (await findSessionExpiringConversationIds(params.sessionExpiresWithinHours)),
  };
}

/**
 * IDs das conversas ENCERRÁVEIS que casam com um filtro de listagem — usado
 * pelo "selecionar todas do filtro → Encerrar". Aplica o MESMO `where` da
 * lista, mas restringe a `status != RESOLVED` (já resolvidas são no-op) e
 * separa as que estão em departamento com tabulação obrigatória no
 * encerramento (`requireTabulationOnClose`) quando o lote NÃO traz folha.
 *
 * Com `tabulationDepartmentId` (folha no request): todas entram — a
 * tabulação escolhida vale para o lote inteiro, inclusive outros depts.
 *
 * Sem tabulação: `allowCloseWithoutTabulation` (ADMIN / super-admin)
 * inclui todos; não-admin pulam os depts que exigem tabulação.
 */
export async function getResolvableConversationIds(
  params: GetConversationsParams,
  opts?: {
    allowCloseWithoutTabulation?: boolean;
    tabulationDepartmentId?: string | null;
    /** Folha válida no request — inclui o lote inteiro, qualquer dept. */
    hasChosenTabulation?: boolean;
  },
): Promise<{ ids: string[]; skippedIds: string[] }> {
  const baseWhere = await buildConversationListWhere(
    await withResolvedSessionFilter(params),
  );
  const openWhere: Prisma.ConversationWhereInput = {
    AND: [baseWhere, { status: { not: "RESOLVED" } }],
  };

  const rows = await prisma.conversation.findMany({
    where: openWhere,
    select: {
      id: true,
      departmentId: true,
      department: { select: { requireTabulationOnClose: true } },
    },
  });

  const ids: string[] = [];
  const skippedIds: string[] = [];
  const skipTabulationFilter = opts?.allowCloseWithoutTabulation === true;
  const hasChosenTabulation =
    opts?.hasChosenTabulation === true || Boolean(opts?.tabulationDepartmentId);
  for (const r of rows) {
    const requires = !!r.department?.requireTabulationOnClose;
    if (hasChosenTabulation || !requires || skipTabulationFilter) {
      ids.push(r.id);
      continue;
    }
    skippedIds.push(r.id);
  }
  return { ids, skippedIds };
}

/** IDs que casam com o filtro da listagem — usado no bulk assign "todas do filtro". */
export async function getFilteredConversationIds(
  params: GetConversationsParams,
): Promise<string[]> {
  const where = await buildConversationListWhere(
    await withResolvedSessionFilter(params),
  );
  const rows = await prisma.conversation.findMany({
    where,
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

type CollapsedConversationPage = {
  /** Até `take` IDs a partir de `skip` (já colapsados). */
  ids: string[];
  hasMore: boolean;
  /** Total exato quando a varredura esgotou o conjunto colapsado. */
  knownTotal: number | null;
};

/** DISTINCT Encerradas/Resolvendo: contato+plataforma (sem channelId). */
function inboxClosedCardGroupSql() {
  return Prisma.sql`CASE
    WHEN c."contactId" IS NULL THEN 'id:' || c.id
    ELSE 'c:' || c."contactId" || '::' || COALESCE(c.channel, '')
  END`;
}

type ListPageArgs = {
  where: Prisma.ConversationWhereInput;
  collapse: boolean;
  sortBy: ListSortBy;
  sortOrder: ListSortOrder;
  /** Só para o cliente antigo (`page` sem `cursor`). Com cursor é ignorado. */
  skip: number;
  take: number;
  cursor?: ListCursor | null;
};

/**
 * SQL de uma página de IDs da lista. `whereSql` é o `where` da lista já
 * traduzido (alias `c`, com `organizationId`).
 *
 * Com `cursor` (keyset) nenhuma variante usa OFFSET:
 *
 *  - sem colapso: `WHERE … AND (chave, id) < (cursor) ORDER BY … LIMIT n`.
 *  - com colapso (Encerradas/Resolvendo, 1 card por contato+canal): devolve
 *    só o REPRESENTANTE de cada grupo — a linha sem irmã mais nova no mesmo
 *    escopo (`NOT EXISTS`) — depois do cursor. Lê na ordem do índice e para
 *    no `LIMIT`; antes era `DISTINCT ON` sobre todas as conversas do escopo
 *    a cada página.
 *
 * Sem cursor: 1ª página (sem OFFSET) ou, para o cliente antigo que ainda
 * manda `page`, o caminho com OFFSET de sempre.
 */
export function buildConversationListPageSql(
  args: Omit<ListPageArgs, "where"> & { whereSql: Prisma.Sql },
): Prisma.Sql {
  const { whereSql, sortBy, sortOrder, take } = args;
  const sortCol = listSortColumnSql(sortBy);
  const sortDir = sortOrder === "asc" ? Prisma.sql`ASC` : Prisma.sql`DESC`;
  const cursor = args.cursor ?? null;
  const skip = cursor ? 0 : args.skip;

  if (!args.collapse) {
    if (cursor) {
      return Prisma.sql`
        SELECT c.id
        FROM conversations c
        WHERE (${whereSql}) AND ${listKeysetSql(sortBy, cursor, sortOrder)}
        ORDER BY ${sortCol} ${sortDir}, c.id ${sortDir}
        LIMIT ${take}
      `;
    }
    const offset = skip > 0 ? Prisma.sql`OFFSET ${skip}` : Prisma.empty;
    return Prisma.sql`
      SELECT c.id
      FROM conversations c
      WHERE (${whereSql})
      ORDER BY ${sortCol} ${sortDir}, c.id ${sortDir}
      LIMIT ${take} ${offset}
    `;
  }

  if (cursor) {
    // Irmã "melhor" = a que o DISTINCT ON escolheria no lugar desta linha.
    const better = sortOrder === "desc" ? Prisma.sql`>` : Prisma.sql`<`;
    return Prisma.sql`
      SELECT o.id
      FROM (
        SELECT
          c.id,
          ${sortCol} AS sort_val,
          c."contactId" AS contact_id,
          COALESCE(c.channel, '') AS chan
        FROM conversations c
        WHERE (${whereSql}) AND ${listKeysetSql(sortBy, cursor, sortOrder)}
      ) o
      WHERE NOT EXISTS (
        SELECT 1
        FROM conversations c
        WHERE (${whereSql})
          AND c."contactId" = o.contact_id
          AND COALESCE(c.channel, '') = o.chan
          AND (${sortCol}, c.id) ${better} (o.sort_val, o.id)
      )
      ORDER BY o.sort_val ${sortDir}, o.id ${sortDir}
      LIMIT ${take}
    `;
  }

  if (skip === 0) {
    return Prisma.sql`
      SELECT reps.id
      FROM (
        SELECT DISTINCT ON (inner_c.grp)
          inner_c.id,
          inner_c.sort_val
        FROM (
          SELECT
            c.id,
            ${sortCol} AS sort_val,
            ${inboxClosedCardGroupSql()} AS grp
          FROM conversations c
          WHERE ${whereSql}
          ORDER BY ${sortCol} ${sortDir}, c.id ${sortDir}
          LIMIT ${COLLAPSE_FIRST_PAGE_SCAN}
        ) inner_c
        ORDER BY inner_c.grp, inner_c.sort_val ${sortDir}, inner_c.id ${sortDir}
      ) reps
      ORDER BY reps.sort_val ${sortDir}, reps.id ${sortDir}
      LIMIT ${take}
    `;
  }

  // Cliente antigo (`page` ≥ 2 sem cursor): colapsa o escopo e pula `skip`.
  return Prisma.sql`
    SELECT reps.id
    FROM (
      SELECT DISTINCT ON (inner_c.grp)
        inner_c.id,
        inner_c.sort_val
      FROM (
        SELECT
          c.id,
          ${sortCol} AS sort_val,
          ${inboxClosedCardGroupSql()} AS grp
        FROM conversations c
        WHERE ${whereSql}
      ) inner_c
      ORDER BY inner_c.grp, inner_c.sort_val ${sortDir}, inner_c.id ${sortDir}
    ) reps
    ORDER BY reps.sort_val ${sortDir}, reps.id ${sortDir}
    LIMIT ${take} OFFSET ${skip}
  `;
}

/**
 * Uma página de IDs da lista (colapsada por contato+canal quando
 * `collapse`). Fallback: varredura em lotes pelo Prisma se o `where` não
 * traduzir para SQL.
 */
async function findCollapsedConversationPage(
  args: ListPageArgs,
): Promise<CollapsedConversationPage> {
  const orgId = getOrgIdOrNull();
  const skip = args.cursor ? 0 : args.skip;
  if (orgId) {
    const scoped: Prisma.ConversationWhereInput = {
      AND: [args.where, { organizationId: orgId }],
    };
    const whereSql = sqlConversationWhere(scoped, orgId);
    if (whereSql) {
      try {
        const rows = await prisma.$queryRaw<{ id: string }[]>(
          buildConversationListPageSql({ ...args, whereSql }),
        );
        const ids = rows.map((r) => r.id);
        const hasMore = ids.length === args.take;
        const emptyPastEnd = skip > 0 && ids.length === 0;
        return {
          ids,
          hasMore,
          knownTotal:
            args.cursor || hasMore || emptyPastEnd ? null : skip + ids.length,
        };
      } catch (err) {
        getLogger("conversations").warn(
          { err },
          "collapsed list SQL failed — falling back to JS scan",
        );
      }
    }
  }
  return scanCollapsedRepIdsJs(args);
}

/**
 * Fallback sem SQL cru: lotes pelo Prisma, cada lote começando DEPOIS do
 * último item do anterior (keyset) — antes era `skip: <já lidos>`, um
 * OFFSET que crescia a cada lote.
 *
 * Com cursor o primeiro lote já começa depois dele. No modo colapsado isso
 * exige saber quais grupos já tiveram representante numa página anterior:
 * uma consulta por lote procura irmãs dos candidatos antes do cursor.
 */
const scanRowSelect = {
  id: true,
  contactId: true,
  channel: true,
  channelId: true,
  lastMessageAt: true,
  updatedAt: true,
  createdAt: true,
  unreadCount: true,
} satisfies Prisma.ConversationSelect;

type ScanRow = Prisma.ConversationGetPayload<{ select: typeof scanRowSelect }>;

/**
 * Próximo lote do caminho Prisma, na ordem da lista, depois de `after`.
 *
 * A chave padrão é `COALESCE(lastMessageAt, updatedAt)`, que o `orderBy`
 * do Prisma não expressa: lê dois fluxos já ordenados — conversas COM
 * `lastMessageAt` (ordem pela coluna) e SEM (ordem por `updatedAt`) — e
 * intercala. Os `take` primeiros da intercalação são exatos: cada um deles
 * está entre os `take` primeiros do próprio fluxo.
 */
async function fetchListScanBatch(
  args: ListPageArgs,
  after: ListCursor | null,
  take: number,
): Promise<ScanRow[]> {
  const keyset = (where: Prisma.ConversationWhereInput): Prisma.ConversationWhereInput =>
    after
      ? { AND: [where, listKeysetWhere(args.sortBy, after, args.sortOrder)] }
      : where;
  if (args.sortBy !== "lastMessageAt") {
    return prisma.conversation.findMany({
      where: keyset(args.where),
      orderBy: [{ [args.sortBy]: args.sortOrder }, { id: args.sortOrder }],
      select: scanRowSelect,
      take,
    });
  }
  const [withCol, withoutCol] = await Promise.all([
    prisma.conversation.findMany({
      where: keyset({ AND: [args.where, { lastMessageAt: { not: null } }] }),
      orderBy: [{ lastMessageAt: args.sortOrder }, { id: args.sortOrder }],
      select: scanRowSelect,
      take,
    }),
    prisma.conversation.findMany({
      where: keyset({ AND: [args.where, { lastMessageAt: null }] }),
      orderBy: [{ updatedAt: args.sortOrder }, { id: args.sortOrder }],
      select: scanRowSelect,
      take,
    }),
  ]);
  const dir = args.sortOrder === "asc" ? 1 : -1;
  const key = (r: ScanRow) => (r.lastMessageAt ?? r.updatedAt).getTime();
  return [...withCol, ...withoutCol]
    .sort((a, b) => {
      const d = key(a) - key(b);
      if (d !== 0) return d * dir;
      return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * dir;
    })
    .slice(0, take);
}

async function scanCollapsedRepIdsJs(
  args: ListPageArgs,
): Promise<CollapsedConversationPage> {
  const cursor = args.cursor ?? null;
  const needReps = cursor ? args.take : args.skip + args.take;
  const BATCH = 500;
  const HARD_CAP = 8_000;
  const seenGroups = new Set<string>();
  const repIds: string[] = [];
  let scanned = 0;
  let exhausted = false;
  let after: ListCursor | null = cursor;

  while (repIds.length < needReps && scanned < HARD_CAP) {
    const take = Math.min(BATCH, HARD_CAP - scanned);
    const batch = await fetchListScanBatch(args, after, take);
    if (batch.length === 0) {
      exhausted = true;
      break;
    }
    scanned += batch.length;
    if (batch.length < take) exhausted = true;
    const tail = batch[batch.length - 1]!;
    after = { sortVal: listSortValueOf(args.sortBy, tail), id: tail.id };

    if (args.collapse && cursor) {
      const contactIds = [
        ...new Set(
          batch
            .filter((r) => r.contactId && !seenGroups.has(inboxClosedCardGroupKey(r)))
            .map((r) => r.contactId as string),
        ),
      ];
      if (contactIds.length > 0) {
        const shown = await prisma.conversation.findMany({
          where: {
            AND: [
              args.where,
              { contactId: { in: contactIds } },
              { NOT: listKeysetWhere(args.sortBy, cursor, args.sortOrder) },
            ],
          },
          select: { id: true, contactId: true, channel: true },
        });
        for (const s of shown) seenGroups.add(inboxClosedCardGroupKey(s));
      }
    }

    for (const r of batch) {
      const groupKey = args.collapse ? inboxClosedCardGroupKey(r) : `id:${r.id}`;
      if (seenGroups.has(groupKey)) continue;
      seenGroups.add(groupKey);
      repIds.push(r.id);
      if (repIds.length >= needReps) break;
    }
    if (exhausted) break;
  }

  const ids = cursor
    ? repIds.slice(0, args.take)
    : repIds.slice(args.skip, args.skip + args.take);
  const capped = !exhausted && scanned >= HARD_CAP;
  const hasMore = ids.length === args.take || (capped && ids.length > 0);
  return {
    ids,
    hasMore,
    knownTotal: !cursor && exhausted && !capped ? repIds.length : null,
  };
}

type ConversationListPage = {
  items: ConversationListItem[];
  /**
   * Total real do filtro, ou `null` quando não se sabe sem um COUNT (modo
   * cursor fora da última página e sem badge em cache). Nunca estimado.
   */
  total: number | null;
  /** Nº da página só no modo legado (`page` sem `cursor`); com cursor, `null`. */
  page: number | null;
  perPage: number;
  hasMore: boolean;
  nextCursor: string | null;
};

async function paintListRows(
  rows: Prisma.ConversationGetPayload<{ select: typeof listSelect }>[],
  previewMapReady?: Map<string, PreviewBatchEntry>,
): Promise<ConversationListItem[]> {
  const convIds = rows.map((r) => r.id);
  const previewMap =
    previewMapReady ??
    (convIds.length === 0
      ? new Map<string, PreviewBatchEntry>()
      : await lastMessagePreviewsBatch(convIds));
  const lastInboundMap = new Map<string, Date>();
  for (const row of rows) {
    if (row.lastInboundAt) lastInboundMap.set(row.id, row.lastInboundAt);
  }
  await fillMissingLastInboundFromSiblings(
    rows.map((r) => ({
      id: r.id,
      contactId: r.contact?.id ?? null,
      lastInboundAt: r.lastInboundAt,
    })),
    lastInboundMap,
  );
  await applyChannelSessionResetToInboundMap(convIds, lastInboundMap);
  await enrichContactsWithUserAvatarFallback(
    rows.map((r) => r.contact).filter((c): c is NonNullable<typeof c> => c !== null),
  );

  const contactIds = [
    ...new Set(
      rows
        .map((r) => r.contact?.id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const automationQueueFlags = await loadAutomationQueueContactFlags(contactIds);

  return rows.map((row) => {
    const tagMap = new Map<string, ConversationTag>();
    for (const t of row.contact?.tags ?? []) {
      if (t.tag) tagMap.set(t.tag.id, t.tag);
    }
    return {
      ...row,
      lastInboundAt: lastInboundMap.get(row.id) ?? null,
      lastMessagePreview: previewMap.get(row.id)?.preview ?? null,
      lastInboundPreview: previewMap.get(row.id)?.inbound ?? null,
      lastMessageAt: previewMap.get(row.id)?.createdAt ?? null,
      tags: Array.from(tagMap.values()),
      hasActiveAutomation: rowInAutomationQueue(row, automationQueueFlags),
    };
  });
}

async function hydrateConversationsByIds(
  params: GetConversationsParams,
): Promise<ConversationListPage> {
  const ids = [...new Set((params.ids ?? []).filter(Boolean))].slice(0, 80);
  const perPage = ids.length || 1;
  if (ids.length === 0) {
    return { items: [], total: 0, page: 1, perPage, hasMore: false, nextCursor: null };
  }
  const conditions: Prisma.ConversationWhereInput[] = [{ id: { in: ids } }];
  if (params.visibilityWhere && Object.keys(params.visibilityWhere).length > 0) {
    conditions.push(params.visibilityWhere);
  }
  if (params.allowedChannelIds) {
    conditions.push({ channelId: { in: params.allowedChannelIds } });
  }
  const hydrated = await prisma.conversation.findMany({
    where: { AND: conditions },
    select: listSelect,
  });
  const byId = new Map(hydrated.map((r) => [r.id, r]));
  const rows = ids
    .map((id) => byId.get(id))
    .filter((r): r is (typeof hydrated)[number] => r !== undefined);
  const items = await paintListRows(rows);
  return { items, total: items.length, page: 1, perPage, hasMore: false, nextCursor: null };
}

/**
 * DISTINCT ON (contato+canal) materializa TODOS os grupos antes do
 * LIMIT — 5s+ na 1ª página de `todos` (OPEN+RESOLVED da org). Filas
 * OPEN já são 1:1 por conta (`conversations_active_contact_channel_account`). `todos` e
 * o picker sem aba usam ORDER BY + LIMIT; o FE colapsa o card e o
 * badge de Encerradas conta DISTINCT contato+canal. Encerradas/Resolvidos colapsam
 * no SQL (N tickets RESOLVED por número).
 */
function listNeedsContactChannelCollapse(params: GetConversationsParams): boolean {
  if (params.contactId) return false;
  const tabs = listTabsOf(params);
  // Encerradas/Resolvendo: DISTINCT contato+canal. Filas quentes (Entrada,
  // Aguardando, …) não — DISTINCT na org inteira é caro. União mista com
  // fila quente também fica sem DISTINCT; o FE colapsa o card.
  return (
    tabs.length > 0 &&
    tabs.every((t) => t === "finalizados" || t === "resolvidos")
  );
}

export async function getConversations(
  params: GetConversationsParams = {}
): Promise<ConversationListPage> {
  params = await withResolvedSessionFilter(params);
  if (params.ids?.length) {
    return hydrateConversationsByIds(params);
  }

  const page = Math.max(1, params.page ?? 1);
  // 27/mai/26 — Cap subido de 100 → 200 pra acomodar o infinite scroll
  // da lista de conversas (operador com 455+ conversas em "Entrada"
  // travava porque o front pedia 60 e nunca pedia mais).
  const perPage = Math.min(200, Math.max(1, params.perPage ?? 20));
  const skip = (page - 1) * perPage;

  const where = await buildConversationListWhere(params);

  const sortBy = params.sortBy ?? DEFAULT_LIST_SORT_BY;
  const sortOrder = params.sortOrder ?? "desc";
  const cursor = parseListCursor(params.cursor, sortBy);
  if (params.cursor && !cursor) throw new InvalidListCursorError();

  // Colapso SQL só em Encerradas/Resolvidos. `todos` / sem aba / filas
  // OPEN: ORDER BY + LIMIT (1ª página) — DISTINCT ON em OPEN+RESOLVED
  // da org materializa todos os grupos (5s+). O FE colapsa o card; o
  // badge (?counts=1) usa COUNT DISTINCT contato+canal.
  // OFFSET só se o cliente velho mandar `page` sem `cursor`.
  const collapse = listNeedsContactChannelCollapse(params);
  const { ids: windowIds, hasMore, knownTotal } = await findCollapsedConversationPage({
    where,
    collapse,
    sortBy,
    sortOrder,
    skip: cursor ? 0 : skip,
    take: perPage + 1,
    cursor,
  });
  const pageIds = windowIds.slice(0, perPage);
  const [cachedTotal, hydrated, previewMap] = await Promise.all([
    knownTotal == null ? peekCachedTabTotal(params, collapse) : Promise.resolve(null),
    pageIds.length === 0
      ? Promise.resolve([])
      : prisma.conversation.findMany({
          where: { id: { in: pageIds } },
          select: listSelect,
        }),
    lastMessagePreviewsBatch(pageIds),
  ]);
  // `total` só quando é o número real do filtro: varredura esgotada ou o
  // badge em cache. Nunca o antigo `skip + perPage + 1` (em modo cursor era
  // sempre perPage+1 e o cliente não tinha como distinguir).
  const total = knownTotal ?? cachedTotal ?? null;
  const byIdRow = new Map(hydrated.map((r) => [r.id, r]));
  const rows = pageIds
    .map((id) => byIdRow.get(id))
    .filter((r): r is (typeof hydrated)[number] => r !== undefined);

  const items = await paintListRows(rows, previewMap);
  // Chave do cursor pela linha CRUA (coluna `lastMessageAt`), não pelo item
  // pintado — no item `lastMessageAt` é o horário da prévia.
  const lastRow = rows[rows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeListCursor(sortBy, listSortValueOf(sortBy, lastRow), lastRow.id)
      : null;

  // Com cursor a página não tem número (keyset): `page: null`.
  return { items, total, page: cursor ? null : page, perPage, hasMore, nextCursor };
}

/** Lista só categorias (exclui "todos") — contagens por aba e grants. */
export const INBOX_TAB_LIST: readonly InboxCategoryTab[] = INBOX_CATEGORY_TABS;

/** @deprecated use INBOX_TAB_LIST */
const TAB_LIST = INBOX_TAB_LIST;

/**
 * Contagem que ESPELHA a semântica da lista: `getConversations` colapsa os
 * tickets por CONTATO (1 card por pessoa/canal — ver comentário do colapso
 * lá), porque encerrar e receber nova mensagem cria um ticket NOVO. Contar
 * linhas de `conversations` inflava o badge (ex.: 1 contato com 19
 * encerramentos contava 19 — badge "Encerradas 20" para uma lista de 2
 * cards). Contamos então CONTATOS distintos que possuem ≥1 conversa
 * casando o `where`, via semi-join no Postgres (`contacts WHERE EXISTS
 * (...)`) — um único COUNT escalar, sem trazer os grupos para memória
 * (o org maior tem 28k grupos; `groupBy` custaria MBs por aba).
 *
 * Contato x contato+canal: Encerradas agrupa por `contactId::channel` (sem
 * `channelId` — órfã NULL e conta preenchida no mesmo WhatsApp são 1 card).
 * Em `dnawork` contato vs par divergem (3 cards) — o badge segue a lista.
 *
 * `collapseByContact = false` (filtro por `contactId`) espelha a lista quando
 * ela NÃO colapsa: aí cada ticket é um card e contamos linhas.
 */
type AssigneeIdsByType = { HUMAN: string[]; AI: string[] };

/**
 * IDs de users HUMAN/AI da org — só muda quando alguém entra/sai da equipe
 * ou vira agente IA. Recomputado a cada `computeTabCounts` custava ~136k
 * queries em 12d (pg_stat). Cache de 60s sem invalidação explícita: a lista
 * alimenta só o rewrite de `assignedTo: { type }` nas contagens de aba, que
 * já são cacheadas 90s downstream e toleram stale.
 */
async function loadAssigneeIdsByType(): Promise<AssigneeIdsByType> {
  const orgId = getOrgIdOrNull();
  if (!orgId) return { HUMAN: [], AI: [] };
  return cache.wrap(`assignee_ids_by_type:${orgId}`, 60, async () => {
    const rows = await prisma.user.findMany({
      where: { organizationId: orgId, type: { in: ["HUMAN", "AI"] } },
      select: { id: true, type: true },
    });
    const HUMAN: string[] = [];
    const AI: string[] = [];
    for (const r of rows) {
      if (r.type === "AI") AI.push(r.id);
      else HUMAN.push(r.id);
    }
    return { HUMAN, AI };
  });
}

function rewriteAssignedToType(
  where: Prisma.ConversationWhereInput,
  byType: AssigneeIdsByType,
): Prisma.ConversationWhereInput {
  const assignedTo = where.assignedTo as { is?: { type?: string } } | undefined;
  const type = assignedTo?.is?.type;
  const out: Prisma.ConversationWhereInput = { ...where };
  if (type === "HUMAN" || type === "AI") {
    delete out.assignedTo;
    out.assignedToId = { in: byType[type] };
  }
  if (where.AND) {
    const and = Array.isArray(where.AND) ? where.AND : [where.AND];
    out.AND = and.map((w) =>
      w && typeof w === "object"
        ? rewriteAssignedToType(w as Prisma.ConversationWhereInput, byType)
        : w,
    );
  }
  if (where.OR) {
    out.OR = where.OR.map((w) => rewriteAssignedToType(w, byType));
  }
  if (where.NOT) {
    const not = where.NOT;
    if (Array.isArray(not)) {
      out.NOT = not.map((w) => rewriteAssignedToType(w, byType));
    } else if (typeof not === "object") {
      out.NOT = rewriteAssignedToType(not, byType);
    }
  }
  return out;
}

function sqlIn(column: Prisma.Sql, values: unknown[]): Prisma.Sql {
  if (values.length === 0) return Prisma.sql`FALSE`;
  return Prisma.sql`${column} IN (${Prisma.join(values)})`;
}

function sqlScalar(
  column: Prisma.Sql,
  value: unknown,
  enumCast?: string,
): Prisma.Sql | null {
  if (value === null) return Prisma.sql`${column} IS NULL`;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return enumCast
      ? Prisma.sql`${column} = ${value}::${Prisma.raw(`"${enumCast}"`)}`
      : Prisma.sql`${column} = ${value}`;
  }
  if (typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if ("in" in v) {
    const arr = Array.isArray(v.in) ? v.in : [];
    if (arr.length === 0) return Prisma.sql`FALSE`;
    if (enumCast) {
      return Prisma.sql`${column} IN (${Prisma.join(
        arr.map((x) => Prisma.sql`${x}::${Prisma.raw(`"${enumCast}"`)}`),
      )})`;
    }
    return sqlIn(column, arr);
  }
  if ("not" in v) {
    if (v.not === null) return Prisma.sql`${column} IS NOT NULL`;
    if (typeof v.not === "string" || typeof v.not === "number" || typeof v.not === "boolean") {
      return enumCast
        ? Prisma.sql`${column} <> ${v.not}::${Prisma.raw(`"${enumCast}"`)}`
        : Prisma.sql`${column} <> ${v.not}`;
    }
    if (v.not && typeof v.not === "object" && "in" in (v.not as object)) {
      const arr = Array.isArray((v.not as { in: unknown[] }).in)
        ? (v.not as { in: unknown[] }).in
        : [];
      if (arr.length === 0) return Prisma.sql`TRUE`;
      return Prisma.sql`${column} NOT IN (${Prisma.join(arr)})`;
    }
    return null;
  }
  if ("equals" in v) {
    if (v.equals === null) return Prisma.sql`${column} IS NULL`;
    return enumCast
      ? Prisma.sql`${column} = ${v.equals}::${Prisma.raw(`"${enumCast}"`)}`
      : Prisma.sql`${column} = ${v.equals}`;
  }
  if ("contains" in v && typeof v.contains === "string") {
    return Prisma.sql`${column} ILIKE ${`%${v.contains}%`}`;
  }
  const parts: Prisma.Sql[] = [];
  if ("gt" in v) parts.push(Prisma.sql`${column} > ${v.gt}`);
  if ("gte" in v) parts.push(Prisma.sql`${column} >= ${v.gte}`);
  if ("lt" in v) parts.push(Prisma.sql`${column} < ${v.lt}`);
  if ("lte" in v) parts.push(Prisma.sql`${column} <= ${v.lte}`);
  if (parts.length === 0) return null;
  return Prisma.join(parts, " AND ");
}

function sqlContactFilter(
  contact: Prisma.ContactWhereInput,
  orgId: string,
): Prisma.Sql | null {
  const parts: Prisma.Sql[] = [];
  const push = (sql: Prisma.Sql | null) => {
    if (sql) parts.push(sql);
    return sql !== null;
  };

  if (contact.OR) {
    const orParts: Prisma.Sql[] = [];
    for (const branch of contact.OR) {
      const s = sqlContactFilter(branch, orgId);
      if (!s) return null;
      orParts.push(s);
    }
    if (orParts.length > 0) parts.push(Prisma.sql`(${Prisma.join(orParts, " OR ")})`);
  }
  if (contact.AND) {
    const and = Array.isArray(contact.AND) ? contact.AND : [contact.AND];
    for (const branch of and) {
      if (!branch || typeof branch !== "object") continue;
      const s = sqlContactFilter(branch as Prisma.ContactWhereInput, orgId);
      if (!s) return null;
      parts.push(s);
    }
  }

  if (contact.assignedToId !== undefined) {
    if (!push(sqlScalar(Prisma.sql`ct."assignedToId"`, contact.assignedToId))) return null;
  }
  if (contact.source !== undefined) {
    if (!push(sqlScalar(Prisma.sql`ct.source`, contact.source))) return null;
  }

  const deals = contact.deals as { some?: Prisma.DealWhereInput } | undefined;
  if (deals?.some) {
    const d = deals.some;
    const dParts: Prisma.Sql[] = [
      Prisma.sql`d."contactId" = c."contactId"`,
      Prisma.sql`d."organizationId" = ${orgId}`,
    ];
    if (d.stageId !== undefined) {
      const s = sqlScalar(Prisma.sql`d."stageId"`, d.stageId);
      if (!s) return null;
      dParts.push(s);
    }
    if (d.ownerId !== undefined) {
      const s = sqlScalar(Prisma.sql`d."ownerId"`, d.ownerId);
      if (!s) return null;
      dParts.push(s);
    }
    const extraKeys = Object.keys(d).filter((k) => !["stageId", "ownerId"].includes(k));
    if (extraKeys.length > 0) return null;
    parts.push(Prisma.sql`EXISTS (SELECT 1 FROM deals d WHERE ${Prisma.join(dParts, " AND ")})`);
  }

  const tags = contact.tags as { some?: { tagId?: unknown } } | undefined;
  if (tags?.some) {
    const tagId = tags.some.tagId;
    const s = sqlScalar(Prisma.sql`toc."tagId"`, tagId);
    if (!s) return null;
    parts.push(
      Prisma.sql`EXISTS (SELECT 1 FROM tags_on_contacts toc WHERE toc."contactId" = c."contactId" AND ${s})`,
    );
  }

  const ctxs = contact.automationContexts as {
    some?: { status?: unknown; createdAt?: unknown };
  } | undefined;
  if (ctxs?.some) {
    const inner: Prisma.Sql[] = [
      Prisma.sql`ac."contactId" = c."contactId"`,
      Prisma.sql`ac."organizationId" = ${orgId}`,
    ];
    if (ctxs.some.status !== undefined) {
      const s = sqlScalar(
        Prisma.sql`ac.status`,
        ctxs.some.status,
        "AutomationCtxStatus",
      );
      if (!s) return null;
      inner.push(s);
    }
    if (ctxs.some.createdAt !== undefined) {
      const created = sqlScalar(Prisma.sql`ac."createdAt"`, ctxs.some.createdAt);
      if (!created) return null;
      inner.push(created);
    }
    if (ctxs.some.status === undefined && ctxs.some.createdAt === undefined) {
      return null;
    }
    parts.push(
      Prisma.sql`EXISTS (
        SELECT 1 FROM automation_contexts ac
        WHERE ${Prisma.join(inner, " AND ")}
      )`,
    );
  }

  const isRel = (contact as { is?: Prisma.ContactWhereInput }).is;
  if (isRel) {
    const inner = sqlContactFilter(isRel, orgId);
    if (!inner) return null;
    parts.push(inner);
  }

  const used = new Set([
    "OR",
    "AND",
    "assignedToId",
    "source",
    "deals",
    "tags",
    "automationContexts",
    "is",
  ]);
  if (Object.keys(contact).some((k) => !used.has(k) && contact[k as keyof Prisma.ContactWhereInput] !== undefined)) {
    return null;
  }
  if (parts.length === 0) return Prisma.sql`TRUE`;
  return Prisma.sql`EXISTS (
    SELECT 1 FROM contacts ct
    WHERE ct.id = c."contactId"
      AND ct."organizationId" = ${orgId}
      AND ${Prisma.join(parts, " AND ")}
  )`;
}

function sqlConversationWhere(
  where: Prisma.ConversationWhereInput,
  orgId: string,
): Prisma.Sql | null {
  const parts: Prisma.Sql[] = [];

  if (where.AND) {
    const and = Array.isArray(where.AND) ? where.AND : [where.AND];
    for (const branch of and) {
      if (!branch || typeof branch !== "object") continue;
      const s = sqlConversationWhere(branch as Prisma.ConversationWhereInput, orgId);
      if (!s) return null;
      parts.push(s);
    }
  }
  if (where.OR) {
    const orParts: Prisma.Sql[] = [];
    for (const branch of where.OR) {
      const s = sqlConversationWhere(branch, orgId);
      if (!s) return null;
      orParts.push(s);
    }
    if (orParts.length > 0) parts.push(Prisma.sql`(${Prisma.join(orParts, " OR ")})`);
  }
  if (where.NOT) {
    const not = Array.isArray(where.NOT) ? { AND: where.NOT } : where.NOT;
    const s = sqlConversationWhere(not, orgId);
    if (!s) return null;
    parts.push(Prisma.sql`NOT (${s})`);
  }

  const scalars: Array<[keyof Prisma.ConversationWhereInput, Prisma.Sql, string?]> = [
    ["organizationId", Prisma.sql`c."organizationId"`],
    ["id", Prisma.sql`c.id`],
    ["contactId", Prisma.sql`c."contactId"`],
    ["assignedToId", Prisma.sql`c."assignedToId"`],
    ["channelId", Prisma.sql`c."channelId"`],
    ["channel", Prisma.sql`c.channel`],
    ["status", Prisma.sql`c.status`, "ConversationStatus"],
    ["closedAt", Prisma.sql`c."closedAt"`],
    ["followUpAt", Prisma.sql`c."followUpAt"`],
    ["hasError", Prisma.sql`c."hasError"`],
    ["hasHumanReply", Prisma.sql`c."hasHumanReply"`],
    ["hasAgentReply", Prisma.sql`c."hasAgentReply"`],
    ["lastInboundAt", Prisma.sql`c."lastInboundAt"`],
    ["lastMessageDirection", Prisma.sql`c."lastMessageDirection"`],
    ["inboxName", Prisma.sql`c."inboxName"`],
    ["number", Prisma.sql`c.number`],
    ["departmentId", Prisma.sql`c."departmentId"`],
    ["whatsappCallConsentStatus", Prisma.sql`c."whatsappCallConsentStatus"`, "WhatsappCallConsentStatus"],
    ["whatsappCallConsentExpiresAt", Prisma.sql`c."whatsappCallConsentExpiresAt"`],
  ];

  for (const [key, col, enumCast] of scalars) {
    if (where[key] === undefined) continue;
    const s = sqlScalar(col, where[key], enumCast);
    if (!s) return null;
    parts.push(s);
  }

  if (where.assignedTo) {
    const assignedTo = where.assignedTo as { is?: { type?: string } };
    const type = assignedTo.is?.type;
    if (type !== "HUMAN" && type !== "AI") return null;
    parts.push(
      Prisma.sql`EXISTS (
        SELECT 1 FROM users u
        WHERE u.id = c."assignedToId"
          AND u.type = ${type}::"UserType"
      )`,
    );
  }

  if (where.contact) {
    const contactBag = where.contact as Prisma.ContactWhereInput & {
      is?: Prisma.ContactWhereInput;
    };
    const contactWhere =
      contactBag.is && !("source" in contactBag)
        ? contactBag.is
        : contactBag;
    const s = sqlContactFilter(contactWhere, orgId);
    if (!s) return null;
    if (where.contactId === null) {
      parts.push(Prisma.sql`(c."contactId" IS NULL OR ${s})`);
    } else {
      parts.push(s);
    }
  }

  const known = new Set([
    "AND",
    "OR",
    "NOT",
    "organizationId",
    "id",
    "contactId",
    "assignedToId",
    "channelId",
    "channel",
    "status",
    "closedAt",
    "followUpAt",
    "hasError",
    "hasHumanReply",
    "hasAgentReply",
    "lastInboundAt",
    "lastMessageDirection",
    "inboxName",
    "number",
    "departmentId",
    "whatsappCallConsentStatus",
    "whatsappCallConsentExpiresAt",
    "assignedTo",
    "contact",
  ]);
  if (
    Object.keys(where).some(
      (k) => !known.has(k) && where[k as keyof Prisma.ConversationWhereInput] !== undefined,
    )
  ) {
    return null;
  }
  if (parts.length === 0) return Prisma.sql`TRUE`;
  return Prisma.join(parts, " AND ");
}

async function countConversationsLikeList(
  conditions: Prisma.ConversationWhereInput[],
  collapseByContact: boolean,
  assigneeIdsByType?: AssigneeIdsByType,
): Promise<number> {
  const byType = assigneeIdsByType ?? (await loadAssigneeIdsByType());
  const collapsed = conditions.map((c) => rewriteAssignedToType(c, byType));
  const where: Prisma.ConversationWhereInput =
    collapsed.length > 0 ? { AND: collapsed } : {};
  if (!collapseByContact) return prisma.conversation.count({ where });

  const orgId = getOrgIdOrNull();
  if (!orgId) return prisma.conversation.count({ where });

  const scoped: Prisma.ConversationWhereInput = {
    AND: [...collapsed, { organizationId: orgId }],
  };
  const sql = sqlConversationWhere(scoped, orgId);
  if (!sql) {
    return prisma.contact.count({
      where: { conversations: { some: scoped } },
    });
  }
  const rows = await prisma.$queryRaw<[{ n: number }]>`
    SELECT COUNT(DISTINCT ${inboxClosedCardGroupSql()})::int AS n
    FROM conversations c
    WHERE ${sql}
  `;
  return rows[0]?.n ?? 0;
}

async function countTodosTab(
  visibilityWhere: Prisma.ConversationWhereInput | undefined,
  memberOrTabs: InboxCategoryTab[] | null,
  allowedChannelIds?: string[] | null,
  filterConditions?: Prisma.ConversationWhereInput[],
  searchWhere?: Prisma.ConversationWhereInput | null,
  countAgentReply = false,
  collapseByContact = true,
  assigneeIdsByType?: AssigneeIdsByType,
): Promise<number> {
  const conditions: Prisma.ConversationWhereInput[] = [];
  if (visibilityWhere && Object.keys(visibilityWhere).length > 0) {
    conditions.push(visibilityWhere);
  }
  if (memberOrTabs && memberOrTabs.length > 0) {
    conditions.push({
      OR: memberOrTabs.map((t) => tabToWhere(t, countAgentReply)),
    });
  }
  if (allowedChannelIds) {
    conditions.push({ channelId: { in: allowedChannelIds } });
  }
  if (filterConditions && filterConditions.length > 0) {
    conditions.push(...filterConditions);
  }
  if (searchWhere) conditions.push(searchWhere);
  return countConversationsLikeList(conditions, collapseByContact, assigneeIdsByType);
}

function inboxTabCountsScopeFp(args: {
  visibilityWhere?: Prisma.ConversationWhereInput;
  todosMemberCategoryTabs?: InboxCategoryTab[] | null;
  allowedChannelIds?: string[] | null;
  filterConditions?: Prisma.ConversationWhereInput[];
  search?: string | null;
  collapseByContact: boolean;
}): string | null {
  try {
    // Corte relativo ao agora (aba Automação, janela 24 h) entra pelo rótulo,
    // não pelo instante — chave estável; ver `inboxTabCountsFingerprint`.
    return inboxTabCountsFingerprint({
      k: 12,
      v: args.visibilityWhere ?? null,
      m: args.todosMemberCategoryTabs ?? null,
      c: args.allowedChannelIds ?? null,
      f: args.filterConditions ?? [],
      s: args.search?.trim() || null,
      g: args.collapseByContact,
    });
  } catch {
    return null;
  }
}

/** Peek do Redis das badges — não recomputa COUNT no miss. */
async function peekCachedTabTotal(
  params: GetConversationsParams,
  collapse: boolean,
): Promise<number | null> {
  const tabs = listTabsOf(params);
  if (tabs.length !== 1) return null;
  const tab = tabs[0];
  if (!tab) return null;
  const orgId = getOrgIdOrNull();
  if (!orgId) return null;
  const fp = inboxTabCountsScopeFp({
    visibilityWhere: params.visibilityWhere,
    todosMemberCategoryTabs: params.todosCategoryTabs ?? null,
    allowedChannelIds: params.allowedChannelIds,
    filterConditions: buildInboxFilterConditions(params),
    search: params.search,
    collapseByContact: collapse,
  });
  if (!fp) return null;
  const cached = await cache.peekSwr<Record<InboxTab, number>>(
    await inboxTabCountsKey(orgId, fp),
  );
  if (!cached) return null;
  const n = cached[tab];
  return typeof n === "number" && n >= 0 ? n : null;
}

export async function getTabCounts(
  visibilityWhere?: Prisma.ConversationWhereInput,
  /** `null` = ADMIN/MANAGER (todas as conversas visíveis). Array = MEMBER (OR das categorias). */
  todosMemberCategoryTabs?: InboxCategoryTab[] | null,
  /** Escopo de canais por usuário (IDs de `Channel`). `null` = sem restrição. */
  allowedChannelIds?: string[] | null,
  /** Filtros ativos (funil): responsável, tags, origem, estágio… Aplicados a
   *  TODAS as contagens para que os badges reflitam o filtro selecionado. */
  filterConditions?: Prisma.ConversationWhereInput[],
  /** Busca textual — mesma regra da listagem, para badges casarem com a lista. */
  search?: string | null,
  /** `false` quando a lista NÃO colapsa por contato (filtro por `contactId`). */
  collapseByContact = true,
): Promise<Record<InboxTab, number>> {
  const orgId = getOrgIdOrNull() ?? "noorg";
  const scopeFp = inboxTabCountsScopeFp({
    visibilityWhere,
    todosMemberCategoryTabs,
    allowedChannelIds,
    filterConditions,
    search,
    collapseByContact,
  });
  if (!scopeFp) {
    return computeTabCounts(
      visibilityWhere,
      todosMemberCategoryTabs,
      allowedChannelIds,
      filterConditions,
      search,
      collapseByContact,
    );
  }

  return cache.wrapSwr(
    await inboxTabCountsKey(orgId, scopeFp),
    { ttlSec: TAB_COUNTS_CACHE_TTL_SEC, staleSec: TAB_COUNTS_STALE_SEC },
    () => computeTabCounts(
      visibilityWhere,
      todosMemberCategoryTabs,
      allowedChannelIds,
      filterConditions,
      search,
      collapseByContact,
      inboxTabCountsHistKey(orgId, scopeFp),
    ),
  );
}

function tabCountExpr(tabCond: Prisma.Sql, collapse: boolean): Prisma.Sql {
  if (collapse) {
    return Prisma.sql`COUNT(DISTINCT ${inboxClosedCardGroupSql()}) FILTER (WHERE ${tabCond})::int`;
  }
  return Prisma.sql`COUNT(*) FILTER (WHERE ${tabCond})::int`;
}

/** Consulta histórica: todas as conversas do escopo, inclusive fechadas. */
type HistTabCounts = {
  /** Só MEMBER (OR das categorias). ADMIN soma abertas + resolvidos + finalizados. */
  todos: number | null;
  resolvidos: number;
  finalizados: number;
};

/** Consulta ativa: só conversas abertas (closedAt e followUpAt nulos). */
type ActiveTabCounts = Record<
  | "entrada"
  | "esperando"
  | "respondidas"
  | "agente_ia"
  | "automacao"
  | "erro"
  | "abertas"
  | "ligar",
  number
>;

type TabCountsScope = {
  visibilityCollapsed?: Prisma.ConversationWhereInput;
  todosMemberCategoryTabs?: InboxCategoryTab[] | null;
  allowedChannelIds?: string[] | null;
  extra: Prisma.ConversationWhereInput[];
  searchWhere: Prisma.ConversationWhereInput | null;
  countAgentReply: boolean;
  collapseByContact: boolean;
  assigneeIdsByType: AssigneeIdsByType;
};

function tabCountsSharedWhere(
  scope: TabCountsScope,
  orgId: string,
): Prisma.ConversationWhereInput[] {
  const shared: Prisma.ConversationWhereInput[] = [{ organizationId: orgId }];
  if (scope.visibilityCollapsed && Object.keys(scope.visibilityCollapsed).length > 0) {
    shared.push(scope.visibilityCollapsed);
  }
  if (scope.allowedChannelIds) {
    shared.push({ channelId: { in: scope.allowedChannelIds } });
  }
  if (scope.extra.length > 0) shared.push(...scope.extra);
  if (scope.searchWhere) shared.push(scope.searchWhere);
  return shared;
}

function memberTodosTabs(scope: TabCountsScope): InboxCategoryTab[] | null {
  return scope.todosMemberCategoryTabs && scope.todosMemberCategoryTabs.length > 0
    ? scope.todosMemberCategoryTabs
    : null;
}

// Encerradas / Resolvendo: DISTINCT contato+canal (sem channelId).
// Admin "todos" = abertas + fechadas únicas (mesmo número de antes).
// MEMBER = COUNT das filas permitidas. Varre todas as conversas da org.
async function tryComputeHistTabCountsOneSql(
  scope: TabCountsScope,
): Promise<HistTabCounts | null> {
  const orgId = getOrgIdOrNull();
  if (!orgId) return null;

  const sharedSql = sqlConversationWhere(
    { AND: tabCountsSharedWhere(scope, orgId) },
    orgId,
  );
  if (!sharedSql) return null;

  const resolvidos = sqlConversationWhere(
    tabToWhere("resolvidos", scope.countAgentReply),
    orgId,
  );
  const finalizados = sqlConversationWhere(
    tabToWhere("finalizados", scope.countAgentReply),
    orgId,
  );
  const memberTabs = memberTodosTabs(scope);
  const todos = memberTabs
    ? sqlConversationWhere(
        { OR: memberTabs.map((t) => tabToWhere(t, scope.countAgentReply)) },
        orgId,
      )
    : Prisma.sql`TRUE`;
  if (!resolvidos || !finalizados || !todos) return null;

  const collapse = scope.collapseByContact;
  try {
    const rows = await prisma.$queryRaw<
      [{ todos: number; resolvidos: number; finalizados: number }]
    >`
      SELECT
        ${
          memberTabs
            ? Prisma.sql`${tabCountExpr(todos, false)} AS todos`
            : Prisma.sql`COUNT(*)::int AS todos`
        },
        ${tabCountExpr(resolvidos, collapse)} AS resolvidos,
        ${tabCountExpr(finalizados, collapse)} AS finalizados
      FROM conversations c
      WHERE ${sharedSql}
    `;
    const row = rows[0];
    if (!row) return null;
    return {
      todos: memberTabs ? (row.todos ?? 0) : null,
      resolvidos: row.resolvidos ?? 0,
      finalizados: row.finalizados ?? 0,
    };
  } catch (err) {
    getLogger("conversations").warn(
      { err, part: "hist" },
      "tab counts one-SQL failed — falling back to sequential COUNT",
    );
    return null;
  }
}

// Abas OPEN usam o índice parcial conversations_inbox_open_idx
// (closedAt/followUpAt nulos).
async function tryComputeActiveTabCountsOneSql(
  scope: TabCountsScope,
): Promise<ActiveTabCounts | null> {
  const orgId = getOrgIdOrNull();
  if (!orgId) return null;

  const tabSql = (where: Prisma.ConversationWhereInput): Prisma.Sql | null =>
    sqlConversationWhere(where, orgId);

  const entrada = tabSql(tabToWhere("entrada", scope.countAgentReply));
  const esperando = tabSql(tabToWhere("esperando", scope.countAgentReply));
  const respondidas = tabSql(tabToWhere("respondidas", scope.countAgentReply));
  const agenteIa = tabSql(tabToWhere("agente_ia", scope.countAgentReply));
  const automacao = tabSql(tabToWhere("automacao", scope.countAgentReply));
  const erro = tabSql(tabToWhere("erro", scope.countAgentReply));
  const abertas = tabSql(activeInboxQueueGuardWhere());
  const ligar = tabSql(ligarTabWhere());
  if (
    !entrada ||
    !esperando ||
    !respondidas ||
    !agenteIa ||
    !automacao ||
    !erro ||
    !abertas ||
    !ligar
  ) {
    return null;
  }

  const openSql = tabSql({
    AND: [...tabCountsSharedWhere(scope, orgId), { closedAt: null, followUpAt: null }],
  });
  if (!openSql) return null;

  try {
    const rows = await prisma.$queryRaw<[ActiveTabCounts]>`
      SELECT
        ${tabCountExpr(entrada, false)} AS entrada,
        ${tabCountExpr(esperando, false)} AS esperando,
        ${tabCountExpr(respondidas, false)} AS respondidas,
        ${tabCountExpr(agenteIa, false)} AS agente_ia,
        ${tabCountExpr(automacao, false)} AS automacao,
        ${tabCountExpr(erro, false)} AS erro,
        ${tabCountExpr(abertas, false)} AS abertas,
        ${tabCountExpr(ligar, false)} AS ligar
      FROM conversations c
      WHERE ${openSql}
    `;
    const row = rows[0];
    if (!row) return null;
    return {
      entrada: row.entrada ?? 0,
      esperando: row.esperando ?? 0,
      respondidas: row.respondidas ?? 0,
      agente_ia: row.agente_ia ?? 0,
      automacao: row.automacao ?? 0,
      erro: row.erro ?? 0,
      abertas: row.abertas ?? 0,
      ligar: row.ligar ?? 0,
    };
  } catch (err) {
    getLogger("conversations").warn(
      { err, part: "active" },
      "tab counts one-SQL failed — falling back to sequential COUNT",
    );
    return null;
  }
}

// ── Fallback: where não traduziu para SQL (filtro raro) ────────────
//
// Paraleliza COUNT se o pool (DB_POOL_MAX) couber; senão sequencial.

const TAB_COUNTS_LIGHT_TABS = TAB_LIST.filter(
  (t) => t !== "finalizados" && t !== "resolvidos",
);

function tabCountsRunSequential(): boolean {
  // Mirror de defaultPoolMax em prisma-base (api=20) — sem export novo.
  const poolMax = (() => {
    const raw = process.env.DB_POOL_MAX?.trim();
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
    const mode = (process.env.APP_MODE ?? "api").trim().toLowerCase() || "api";
    if (mode === "api-public") return 10;
    if (!mode.startsWith("worker")) return 20;
    if (mode === "worker-whatsapp") return 8;
    if (mode === "worker-campaigns") return 16;
    if (mode === "worker-meta-webhook") return 16;
    if (mode === "worker-leads") return 10;
    if (mode === "worker-distribution") return 4;
    if (mode === "worker-automation") return 6;
    return 4;
  })();
  const parallelBudget = TAB_COUNTS_LIGHT_TABS.length + 4; // +resolvidos +finalizados +abertas +ligar
  return poolMax < parallelBudget;
}

function countTabFallback(scope: TabCountsScope, tab: InboxCategoryTab): Promise<number> {
  const conditions: Prisma.ConversationWhereInput[] = [];
  if (scope.visibilityCollapsed && Object.keys(scope.visibilityCollapsed).length > 0) {
    conditions.push(scope.visibilityCollapsed);
  }
  conditions.push(tabToWhere(tab, scope.countAgentReply));
  if (scope.allowedChannelIds) {
    conditions.push({ channelId: { in: scope.allowedChannelIds } });
  }
  if (scope.extra.length > 0) conditions.push(...scope.extra);
  if (scope.searchWhere) conditions.push(scope.searchWhere);
  return countConversationsLikeList(
    conditions,
    scope.collapseByContact && (tab === "finalizados" || tab === "resolvidos"),
    scope.assigneeIdsByType,
  );
}

/** `abertas` / `ligar`: guard da fila no lugar da aba. */
function countGuardFallback(
  scope: TabCountsScope,
  guard: Prisma.ConversationWhereInput,
): Promise<number> {
  const conditions: Prisma.ConversationWhereInput[] = [];
  if (scope.visibilityCollapsed && Object.keys(scope.visibilityCollapsed).length > 0) {
    conditions.push(scope.visibilityCollapsed);
  }
  conditions.push(guard);
  if (scope.allowedChannelIds) conditions.push({ channelId: { in: scope.allowedChannelIds } });
  if (scope.extra.length > 0) conditions.push(...scope.extra);
  if (scope.searchWhere) conditions.push(scope.searchWhere);
  return countConversationsLikeList(conditions, false, scope.assigneeIdsByType);
}

async function computeHistTabCountsFallback(scope: TabCountsScope): Promise<HistTabCounts> {
  let resolvidos: number;
  let finalizados: number;
  if (tabCountsRunSequential()) {
    resolvidos = await countTabFallback(scope, "resolvidos");
    finalizados = await countTabFallback(scope, "finalizados");
  } else {
    [resolvidos, finalizados] = await Promise.all([
      countTabFallback(scope, "resolvidos"),
      countTabFallback(scope, "finalizados"),
    ]);
  }
  const memberTabs = memberTodosTabs(scope);
  const todos = memberTabs
    ? await countTodosTab(
        scope.visibilityCollapsed,
        memberTabs,
        scope.allowedChannelIds,
        scope.extra,
        scope.searchWhere,
        scope.countAgentReply,
        false,
        scope.assigneeIdsByType,
      )
    : null;
  return { todos, resolvidos, finalizados };
}

async function computeActiveTabCountsFallback(
  scope: TabCountsScope,
): Promise<ActiveTabCounts> {
  let lightResults: Array<readonly [InboxCategoryTab, number]>;
  let abertas: number;
  let ligar: number;

  if (tabCountsRunSequential()) {
    lightResults = [];
    for (const tab of TAB_COUNTS_LIGHT_TABS) {
      lightResults.push([tab, await countTabFallback(scope, tab)]);
    }
    abertas = await countGuardFallback(scope, activeInboxQueueGuardWhere());
    ligar = await countGuardFallback(scope, ligarTabWhere());
  } else {
    const [light, ab, lig] = await Promise.all([
      Promise.all(
        TAB_COUNTS_LIGHT_TABS.map(
          async (tab) => [tab, await countTabFallback(scope, tab)] as const,
        ),
      ),
      countGuardFallback(scope, activeInboxQueueGuardWhere()),
      countGuardFallback(scope, ligarTabWhere()),
    ]);
    lightResults = light;
    abertas = ab;
    ligar = lig;
  }

  const light = Object.fromEntries(lightResults) as Omit<ActiveTabCounts, "abertas" | "ligar">;
  return { ...light, abertas, ligar };
}

/**
 * As duas consultas rodam em paralelo. A histórica (~620 ms) tem cache
 * próprio em `histCacheKey` (TTL 10 min, SWR): quando só a ativa expira,
 * roda apenas a consulta das abertas (~95 ms). Cada parte cai no COUNT
 * sequencial sozinha se o where dela não traduzir para SQL.
 */
async function computeTabCounts(
  visibilityWhere?: Prisma.ConversationWhereInput,
  todosMemberCategoryTabs?: InboxCategoryTab[] | null,
  allowedChannelIds?: string[] | null,
  filterConditions?: Prisma.ConversationWhereInput[],
  search?: string | null,
  collapseByContact = true,
  /** Sem chave (escopo sem hash), calcula a histórica sem cache. */
  histCacheKey?: string,
): Promise<Record<InboxTab, number>> {
  const extra = filterConditions ?? [];
  const searchWhere = await buildConversationSearchWhere(search);
  const [countAgentReply, assigneeIdsByType] = await Promise.all([
    countAgentReplyAsAnswered(),
    loadAssigneeIdsByType(),
  ]);
  const visibilityCollapsed =
    visibilityWhere && Object.keys(visibilityWhere).length > 0
      ? rewriteAssignedToType(visibilityWhere, assigneeIdsByType)
      : visibilityWhere;

  const scope: TabCountsScope = {
    visibilityCollapsed,
    todosMemberCategoryTabs,
    allowedChannelIds,
    extra,
    searchWhere,
    countAgentReply,
    collapseByContact,
    assigneeIdsByType,
  };

  const computeHist = async () =>
    (await tryComputeHistTabCountsOneSql(scope)) ??
    computeHistTabCountsFallback(scope);
  const computeActive = async () =>
    (await tryComputeActiveTabCountsOneSql(scope)) ??
    computeActiveTabCountsFallback(scope);

  const [hist, active] = await Promise.all([
    histCacheKey
      ? cache.wrapSwr(
          histCacheKey,
          {
            ttlSec: TAB_COUNTS_HIST_CACHE_TTL_SEC,
            staleSec: TAB_COUNTS_HIST_STALE_SEC,
          },
          computeHist,
        )
      : computeHist(),
    computeActive(),
  ]);

  return {
    entrada: active.entrada,
    esperando: active.esperando,
    respondidas: active.respondidas,
    agente_ia: active.agente_ia,
    automacao: active.automacao,
    resolvidos: hist.resolvidos,
    finalizados: hist.finalizados,
    erro: active.erro,
    todos: memberTodosTabs(scope)
      ? (hist.todos ?? 0)
      : active.abertas + hist.resolvidos + hist.finalizados,
    abertas: active.abertas,
    ligar: active.ligar,
  };
}

export async function linkContactToConversation(conversationId: string, contactId: string) {
  return prisma.conversation.update({
    where: { id: conversationId },
    data: { contactId },
    include: { contact: { select: { id: true, number: true, name: true, email: true, phone: true, avatarUrl: true } } },
  });
}

/** Dígitos → `number` da org; senão CUID/`id`. Null se o número for inválido. */
function conversationLookupWhere(idOrNumber: string, orgId: string) {
  if (/^\d+$/.test(idOrNumber)) {
    const n = Number(idOrNumber);
    if (!Number.isInteger(n) || n < 1 || n > PG_INT4_MAX) return null;
    return { organizationId_number: { organizationId: orgId, number: n } };
  }
  return { id: idOrNumber };
}

/**
 * Detalhe de uma conversa no shape da lista (deep-link / GET :id).
 * Usa `listSelect` (não `include` de todos os escalares) — mesmo padrão do
 * assign: evita 500 por drift de coluna e devolve department/tags/preview
 * iguais ao card da inbox.
 *
 * Deep-link `?c=`: dígitos resolvem pelo `number` da org; CUID legado por `id`.
 */
export async function getConversationById(idOrNumber: string) {
  const orgId = getOrgIdOrThrow();
  const where = conversationLookupWhere(idOrNumber, orgId);
  if (!where) return null;
  const row = await prisma.conversation.findUnique({
    where,
    select: {
      organizationId: true,
      ...listSelect,
    },
  });
  if (!row) return null;
  const convId = row.id;
  if (row.contact) {
    await enrichContactsWithUserAvatarFallback([row.contact]);
  }
  const lastInboundMap = new Map<string, Date>();
  if (row.lastInboundAt) lastInboundMap.set(convId, row.lastInboundAt);
  const [previewMap] = await Promise.all([
    lastMessagePreviewsBatch([convId]),
    fillMissingLastInboundFromSiblings(
      [
        {
          id: convId,
          contactId: row.contact?.id ?? null,
          lastInboundAt: row.lastInboundAt,
        },
      ],
      lastInboundMap,
    ),
  ]);
  await applyChannelSessionResetToInboundMap([convId], lastInboundMap);
  const tagMap = new Map<string, ConversationTag>();
  for (const t of row.contact?.tags ?? []) {
    if (t.tag) tagMap.set(t.tag.id, t.tag);
  }
  const automationQueueFlags = await loadAutomationQueueContactFlags(
    row.contact?.id ? [row.contact.id] : [],
  );
  return {
    ...row,
    lastInboundAt: lastInboundMap.get(convId) ?? null,
    lastMessagePreview: previewMap.get(convId)?.preview ?? null,
    lastInboundPreview: previewMap.get(convId)?.inbound ?? null,
    lastMessageAt: previewMap.get(convId)?.createdAt ?? null,
    tags: Array.from(tagMap.values()),
    hasActiveAutomation: rowInAutomationQueue(row, automationQueueFlags),
  };
}

/** Campos mínimos do assign/transfer — evita RETURNING de colunas novas
 *  (ex.: hasHumanReply) que ainda não existem em DBs com drift de migração. */
const ASSIGN_CONVERSATION_SELECT = {
  id: true,
  status: true,
  externalId: true,
  contactId: true,
  assignedToId: true,
  contact: {
    select: { id: true, number: true, name: true, email: true, phone: true, avatarUrl: true },
  },
  assignedTo: {
    select: { id: true, name: true, email: true, avatarUrl: true, type: true, aiAgentConfig: { select: { id: true, engine: true } } },
  },
} as const;

export type AssignConversationPayload = Prisma.ConversationGetPayload<{
  select: typeof ASSIGN_CONVERSATION_SELECT;
}>;

export type AssignConversationResult =
  | { ok: true; conversation: AssignConversationPayload }
  | { ok: false; code: "NOT_FOUND" | "FORBIDDEN" | "USER_NOT_FOUND" };

export async function assignConversationAssignedTo(
  conversationId: string,
  newAssigneeId: string | null,
  actor: {
    id: string;
    role: AppUserRole;
    canReassignOthers?: boolean;
    /** Pode transferir conversa própria/livre para outro agente (RBAC `conversation:transfer`). */
    canTransfer?: boolean;
  },
  opts?: {
    /**
     * "Manter dono do negócio": true/false vence o departamento; ausente =
     * `Department.keepDealOwner` do departamento abaixo.
     */
    keepDealOwner?: boolean | null;
    /** Departamento que decide a regra. Ausente = o da conversa. */
    departmentId?: string | null;
  },
): Promise<AssignConversationResult> {
  const conv = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { assignedToId: true, contactId: true, departmentId: true },
  });
  if (!conv) return { ok: false, code: "NOT_FOUND" };

  const isAdmin = actor.role === "ADMIN";
  const isManager = actor.role === "MANAGER";
  // `canReassignOthers` vem do RBAC efetivo na rota de assign. O fallback
  // por role preserva os demais callsites legados (ex.: transfer).
  const canReassignOthers =
    actor.canReassignOthers ?? (isAdmin || isManager);
  const canTransfer = actor.canTransfer ?? false;

  if (!canReassignOthers) {
    // Transferência: conversa própria OU livre → outro agente. Sem isso o
    // operador só conseguia se autoatribuir (`claim`), e o botão Transferir
    // da Inbox devolvia 403 em silêncio.
    const ownsOrUnassigned =
      !conv.assignedToId || conv.assignedToId === actor.id;
    if (
      canTransfer &&
      ownsOrUnassigned &&
      newAssigneeId !== null &&
      newAssigneeId !== actor.id
    ) {
      const u = await prisma.user.findUnique({
        where: { id: newAssigneeId },
        select: { id: true },
      });
      if (!u) return { ok: false, code: "USER_NOT_FOUND" };
      const ok = await userHasConversationAccess(actor, conversationId);
      if (!ok) return { ok: false, code: "FORBIDDEN" };
    } else {
      if (newAssigneeId === null) return { ok: false, code: "FORBIDDEN" };
      if (newAssigneeId !== actor.id) return { ok: false, code: "FORBIDDEN" };
      if (conv.assignedToId && conv.assignedToId !== actor.id) {
        return { ok: false, code: "FORBIDDEN" };
      }
      // Auto-atribuição requer permissão configurada pelo administrador.
      if (!conv.assignedToId) {
        const allowed = await canRoleSelfAssign(actor.role);
        if (!allowed) return { ok: false, code: "FORBIDDEN" };
        const ok = await userHasConversationAccess(actor, conversationId);
        if (!ok) return { ok: false, code: "FORBIDDEN" };
      }
    }
  } else {
    // Managers também respeitam o flag quando estão se auto-atribuindo.
    if (!isAdmin && newAssigneeId === actor.id && !conv.assignedToId) {
      const allowed = await canRoleSelfAssign(actor.role);
      if (!allowed) return { ok: false, code: "FORBIDDEN" };
    }
    if (!isAdmin) {
      const ok = await userHasConversationAccess(actor, conversationId);
      if (!ok) return { ok: false, code: "FORBIDDEN" };
    }
    if (newAssigneeId !== null) {
      const u = await prisma.user.findUnique({
        where: { id: newAssigneeId },
        select: { id: true },
      });
      if (!u) return { ok: false, code: "USER_NOT_FOUND" };
    }
  }

  // Reset do flag de saudação do agente IA quando há troca real de
  // assignedToId — garante que a próxima reatribuição a um agente IA
  // dispare saudação de novo.
  const shouldResetGreeted = (conv.assignedToId ?? null) !== (newAssigneeId ?? null);

  // "Manter dono do negócio" (departamento ou modal): troca só a conversa;
  // contato e negócios abertos ficam com o dono humano de antes.
  const { resolveKeepDealOwner } = await import(
    "@/services/distribution/deal-owner-scope"
  );
  const keepDealOwner = await resolveKeepDealOwner({
    conversationId,
    contactId: conv.contactId,
    departmentId:
      opts?.departmentId !== undefined ? opts.departmentId : conv.departmentId,
    override: opts?.keepDealOwner,
  });

  // Atribuir/remover pelo inbox SINCRONIZA tudo: conversa + contato +
  // negócios abertos do contato. Sem isso, "Remover responsável" limpava só
  // a conversa e o contato/negócio continuavam atribuídos (inconsistente) —
  // dava a impressão de que não removeu. Tudo numa transação (atômico).
  //
  // `select` explícito (não `include`): Prisma com include devolve TODOS os
  // escalares no RETURNING — incluindo hasHumanReply. Em DBs sem a coluna
  // (drift de migração), o assign/bulk-reassign quebrava mesmo sem tocar no
  // campo. O select lista só o que a rota de actions precisa.
  // Negócios abertos cujo dono mudou de fato: depois do commit o board
  // (cache + SSE) precisa saber — ver `syncBoardsAfterDealChanges`.
  let reassignedDeals: Array<{ id: string; pipelineId: string | null }> = [];
  const updated = await prisma.$transaction(async (tx) => {
    reassignedDeals = [];
    const conv = await tx.conversation.update({
      where: { id: conversationId },
      data: {
        assignedToId: newAssigneeId,
        // Atribuição/remoção pelo inbox é manual: zera a origem de motor
        // (assignedVia) e consome qualquer rota pendente (routeMode).
        assignedVia: null,
        routeMode: null,
        ...(shouldResetGreeted ? { aiGreetedAt: null } : {}),
      },
      select: ASSIGN_CONVERSATION_SELECT,
    });
    if (conv.contactId && !keepDealOwner) {
      await tx.contact.update({
        where: { id: conv.contactId },
        data: { assignedToId: newAssigneeId },
        // RETURNING * puxa utm_id etc. e quebra se a migration de
        // attribution ainda não rodou no DEV (SKIP_PRISMA_MIGRATE).
        select: { id: true, assignedToId: true },
      });
      const openDeals = await tx.deal.findMany({
        where: { contactId: conv.contactId, status: "OPEN" },
        select: { id: true, ownerId: true, stage: { select: { pipelineId: true } } },
      });
      await tx.deal.updateMany({
        where: { contactId: conv.contactId, status: "OPEN" },
        data: { ownerId: newAssigneeId, assignedVia: null },
      });
      reassignedDeals = openDeals
        .filter((d) => (d.ownerId ?? null) !== (newAssigneeId ?? null))
        .map((d) => ({ id: d.id, pipelineId: d.stage?.pipelineId ?? null }));
    }
    return conv;
  });

  if (reassignedDeals.length > 0) {
    // Regra inalterada (a transferência leva o dono dos negócios abertos);
    // só avisa o board: cache do funil invalidado + deal_moved com o card
    // novo (dono) quando são poucos negócios. Best-effort.
    try {
      const { syncBoardsAfterDealChanges } = await import("@/services/deals");
      await syncBoardsAfterDealChanges({
        changes: reassignedDeals.map((d) => ({ dealId: d.id })),
        extraPipelineIds: reassignedDeals.map((d) => d.pipelineId),
      });
    } catch (err) {
      log.warn(
        { err, conversationId },
        "[conversations] board dos negócios reatribuídos não atualizado",
      );
    }
  }

  return { ok: true, conversation: updated };
}

/**
 * Avisa o inbox, em tempo real, que o responsável e/ou o departamento da
 * conversa mudaram (atribuir, transferir, remover responsável).
 *
 * Sem isto só `conversation_timeline_updated` saía (chatter): a lista do
 * Inbox seguia com o responsável, o departamento e a aba antigos até o F5.
 * Publica `conversation_updated` — o mesmo evento do assign em lote e do
 * resto do inbox —, então o barramento anexa o `card` e cada conexão o passa
 * pelo gate de visibilidade dela: o responsável anterior (que pode ter
 * perdido a conversa) e o novo recebem o evento; quem não vê a conversa
 * recebe sem `card` (`cardOmitted: "hidden"`). O barramento também invalida
 * os contadores das abas.
 *
 * Lê o estado FINAL da conversa (a distribuição de um departamento pode ter
 * trocado o responsável depois da gravação). Best-effort: falha de leitura
 * ou de SSE nunca desfaz a atribuição nem falha o HTTP.
 */
export async function publishConversationAssignmentUpdate(args: {
  organizationId: string | null | undefined;
  conversationId: string;
  /** Responsável antes da troca (`null` = estava sem responsável). */
  previousAssignedToId: string | null;
}): Promise<void> {
  if (!args.organizationId) return;
  try {
    const row = await prisma.conversation.findUnique({
      where: { id: args.conversationId },
      select: {
        contactId: true,
        assignedToId: true,
        departmentId: true,
        unreadCount: true,
        lastMessageAt: true,
        assignedTo: { select: { id: true, name: true, type: true } },
      },
    });
    if (!row) return;
    publishConversationUpdated({
      organizationId: args.organizationId,
      conversationId: args.conversationId,
      contactId: row.contactId ?? null,
      assignedToId: row.assignedToId ?? null,
      assignedTo: row.assignedTo
        ? {
            id: row.assignedTo.id,
            name: row.assignedTo.name,
            type: row.assignedTo.type,
          }
        : null,
      departmentId: row.departmentId ?? null,
      previousAssignedToId: args.previousAssignedToId,
      unreadCount: row.unreadCount,
      lastMessageAt: row.lastMessageAt ? row.lastMessageAt.toISOString() : null,
    });
  } catch (err) {
    log.warn(
      { err, conversationId: args.conversationId },
      "[conversations] conversation_updated da atribuição não publicado",
    );
  }
}

/**
 * Lotes até este tamanho reatribuem na API (mesmo `assignConversationAssignedTo`
 * do kebab). Acima disso a rota enfileira o leads-worker e devolve 202 +
 * `operationId`; a tela mostra "Reatribuindo N…" e só dá o sucesso quando a
 * `BulkOperation` termina — nunca no 202.
 *
 * 100: cada conversa custa ~15–20 consultas + 2 eventos SSE com card, em
 * série. Em 16/12/2026 (comercialcruzeiro) ~2.000 conversas levaram ~5 min
 * dentro de um pedido (~150 ms cada) e derrubaram o inbound de todas as orgs.
 * 100 fica em ~15 s nesse ritmo ruim (segundos no normal) e ainda cobre a
 * seleção manual de 1–2 páginas do inbox (50 por página) com resposta na hora.
 */
export const BULK_ASSIGN_SYNC_LIMIT = 100;

/**
 * Reatribui / remove responsável conversa a conversa, com o mesmo RBAC e
 * sincronização contato+negócios do assign individual. O toast de sucesso
 * só deve sair depois desta persistência.
 */
export async function assignConversationsInline(params: {
  ids: string[];
  assignedToId: string | null;
  actor: {
    id: string;
    role: AppUserRole;
    canReassignOthers?: boolean;
    canTransfer?: boolean;
  };
  organizationId: string;
  source?: string;
  /** "Manter dono do negócio" escolhido no lote; ausente = departamento. */
  keepDealOwner?: boolean | null;
}): Promise<{ updated: number; skipped: string[] }> {
  const skipped: string[] = [];
  let updated = 0;
  const source = params.source ?? "bulk-sync";
  const actorId = params.actor.id;
  const { cancelAiReplyDebounce } = await import(
    "@/services/ai/inbound-debounce"
  );
  const { createDealEvent } = await import("@/services/deals");

  for (const conversationId of params.ids) {
    try {
      const prev = await prisma.conversation.findUnique({
        where: { id: conversationId },
        select: {
          assignedToId: true,
          contactId: true,
          externalId: true,
          assignedTo: { select: { id: true, name: true } },
        },
      });
      const result = await assignConversationAssignedTo(
        conversationId,
        params.assignedToId,
        params.actor,
        { keepDealOwner: params.keepDealOwner },
      );
      if (!result.ok) {
        skipped.push(conversationId);
        continue;
      }
      updated += 1;
      const nextId = result.conversation.assignedToId ?? null;
      if ((prev?.assignedToId ?? null) === nextId) continue;

      cancelAiReplyDebounce(conversationId, "assignee_changed");
      const fromName = prev?.assignedTo?.name ?? null;
      const toName = result.conversation.assignedTo?.name ?? null;
      if (prev?.contactId) {
        const deals = await prisma.deal.findMany({
          where: { contactId: prev.contactId, status: "OPEN" },
          select: { id: true },
        });
        await Promise.all(
          deals.map((d) =>
            createDealEvent(d.id, actorId, "ASSIGNEE_CHANGED", {
              conversationId,
              from: prev.assignedToId
                ? { id: prev.assignedToId, name: fromName }
                : null,
              to: nextId ? { id: nextId, name: toName } : null,
            }).catch(() => undefined),
          ),
        );
      }
      await logEvent({
        type: "ASSIGNEE_CHANGED",
        entityType: "CONVERSATION",
        entityId: conversationId,
        entityLabel: result.conversation.externalId ?? null,
        conversationId,
        contactId: result.conversation.contactId ?? null,
        field: "assignedTo",
        oldValue: fromName,
        newValue: toName,
        meta: {
          fromUserId: prev?.assignedToId ?? null,
          toUserId: nextId,
          source,
        },
      }).catch(() => undefined);
      try {
        publishConversationUpdated({
          organizationId: params.organizationId,
          conversationId,
          assignedToId: nextId,
          assignedTo: result.conversation.assignedTo
            ? {
                type: result.conversation.assignedTo.type,
                id: result.conversation.assignedTo.id,
                name: result.conversation.assignedTo.name,
              }
            : null,
          previousAssignedToId: prev?.assignedToId ?? null,
        });
        publishConversationTimelineUpdated({
          organizationId: params.organizationId,
          conversationId,
          type: "ASSIGNEE_CHANGED",
        });
      } catch {
        /* best-effort */
      }
    } catch {
      skipped.push(conversationId);
    }
  }

  if (updated > 0) {
    scheduleTabCountsInvalidation(params.organizationId);
  }

  return { updated, skipped };
}

/**
 * Versão em lote de `assignConversationsInline` para o job de reatribuição
 * (bloco de 50 conversas), com número fixo de comandos por bloco em vez de
 * ~15–20 por conversa. Mesmas regras de `assignConversationAssignedTo`:
 *   - conversa: `assignedToId`, `assignedVia: null`, `routeMode: null` e
 *     `aiGreetedAt: null` só onde o responsável muda;
 *   - "manter dono do negócio": escolha do lote (`keepDealOwner`) ou, sem
 *     ela, `Department.keepDealOwner` + negócio OPEN com dono humano;
 *   - sem manter: contato e negócios OPEN do contato com o novo dono
 *     (`assignedVia: null`), board avisado (`deal_moved` em grupos de até
 *     `DEAL_MOVED_BATCH_LIMIT`, como no singular).
 * Depois do commit, só para as conversas que trocaram de responsável: IA
 * deixa de responder, ASSIGNEE_CHANGED nos negócios OPEN do contato e na
 * conversa (com o texto no chat) e os mesmos dois avisos SSE de hoje.
 *
 * Só ADMIN com reatribuição liberada: nos demais o RBAC é por conversa
 * (acesso, autoatribuição, transferência) e segue `assignConversationsInline`.
 * Falha na transação também cai nele.
 */
export async function assignConversationsBatch(
  params: Parameters<typeof assignConversationsInline>[0],
): Promise<{ updated: number; skipped: string[] }> {
  const { actor } = params;
  const isAdmin = actor.role === "ADMIN";
  if (!isAdmin || (actor.canReassignOthers ?? true) === false || params.ids.length === 0) {
    return assignConversationsInline(params);
  }

  const newAssigneeId = params.assignedToId;
  const source = params.source ?? "bulk-sync";
  const ids = [...new Set(params.ids)];

  let assignee: { id: string; name: string | null; type: string } | null = null;
  if (newAssigneeId !== null) {
    assignee = await prisma.user.findUnique({
      where: { id: newAssigneeId },
      select: { id: true, name: true, type: true },
    });
    if (!assignee) return { updated: 0, skipped: [...params.ids] };
  }

  const prev = await prisma.conversation.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      assignedToId: true,
      contactId: true,
      departmentId: true,
      externalId: true,
      assignedTo: { select: { id: true, name: true } },
    },
  });
  const prevById = new Map(prev.map((c) => [c.id, c]));

  // "Manter dono do negócio" por conversa, com a regra de
  // `resolveKeepDealOwner`, lida de uma vez para o bloco.
  const keepByConversation = new Map<string, boolean>();
  if (typeof params.keepDealOwner === "boolean") {
    for (const c of prev) keepByConversation.set(c.id, params.keepDealOwner);
  } else {
    const deptIds = [
      ...new Set(prev.map((c) => c.departmentId).filter((id): id is string => !!id)),
    ];
    const keepDepts = new Set(
      deptIds.length > 0
        ? (
            await prisma.department.findMany({
              where: { id: { in: deptIds }, keepDealOwner: true },
              select: { id: true },
            })
          ).map((d) => d.id)
        : [],
    );
    const askContacts = [
      ...new Set(
        prev
          .filter((c) => c.departmentId && keepDepts.has(c.departmentId) && c.contactId)
          .map((c) => c.contactId as string),
      ),
    ];
    const humanOwned = new Set(
      askContacts.length > 0
        ? (
            await prisma.deal.findMany({
              where: {
                contactId: { in: askContacts },
                status: "OPEN",
                ownerId: { not: null },
                owner: { type: "HUMAN" },
              },
              select: { contactId: true },
              distinct: ["contactId"],
            })
          ).map((d) => d.contactId)
        : [],
    );
    for (const c of prev) {
      keepByConversation.set(
        c.id,
        !!c.departmentId &&
          keepDepts.has(c.departmentId) &&
          !!c.contactId &&
          humanOwned.has(c.contactId),
      );
    }
  }

  const changed = prev.filter((c) => (c.assignedToId ?? null) !== (newAssigneeId ?? null));
  const unchanged = prev.filter((c) => (c.assignedToId ?? null) === (newAssigneeId ?? null));
  const syncContactIds = [
    ...new Set(
      prev
        .filter((c) => c.contactId && !keepByConversation.get(c.id))
        .map((c) => c.contactId as string),
    ),
  ];

  let reassignedDeals: { id: string; pipelineId: string | null }[] = [];
  try {
    reassignedDeals = await prisma.$transaction(
      async (tx) => {
        if (changed.length > 0) {
          await tx.conversation.updateMany({
            where: { id: { in: changed.map((c) => c.id) } },
            data: { assignedToId: newAssigneeId, assignedVia: null, routeMode: null, aiGreetedAt: null },
          });
        }
        if (unchanged.length > 0) {
          await tx.conversation.updateMany({
            where: { id: { in: unchanged.map((c) => c.id) } },
            data: { assignedToId: newAssigneeId, assignedVia: null, routeMode: null },
          });
        }
        if (syncContactIds.length === 0) return [];
        await tx.contact.updateMany({
          where: { id: { in: syncContactIds } },
          data: { assignedToId: newAssigneeId },
        });
        const openDeals = await tx.deal.findMany({
          where: { contactId: { in: syncContactIds }, status: "OPEN" },
          select: { id: true, ownerId: true, stage: { select: { pipelineId: true } } },
        });
        await tx.deal.updateMany({
          where: { contactId: { in: syncContactIds }, status: "OPEN" },
          data: { ownerId: newAssigneeId, assignedVia: null },
        });
        return openDeals
          .filter((d) => (d.ownerId ?? null) !== (newAssigneeId ?? null))
          .map((d) => ({ id: d.id, pipelineId: d.stage?.pipelineId ?? null }));
      },
      { timeout: 15_000 },
    );
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err), conversations: ids.length },
      "[conversations] reatribuição em lote falhou — refazendo conversa a conversa",
    );
    return assignConversationsInline(params);
  }

  const deals = await import("@/services/deals");

  if (reassignedDeals.length > 0) {
    try {
      const rows = new Map<string, import("@/services/deals").ActiveDealMovedRow>();
      const read = await prisma.deal.findMany({
        where: { id: { in: reassignedDeals.map((d) => d.id) } },
        select: deals.activeDealMovedSelect,
      });
      for (const row of read as import("@/services/deals").ActiveDealMovedRow[]) {
        rows.set(row.id, row);
      }
      for (let i = 0; i < reassignedDeals.length; i += deals.DEAL_MOVED_BATCH_LIMIT) {
        const group = reassignedDeals.slice(i, i + deals.DEAL_MOVED_BATCH_LIMIT);
        await deals.syncBoardsAfterDealChanges({
          changes: group.map((d) => ({ dealId: d.id })),
          extraPipelineIds: group.map((d) => d.pipelineId),
          rows,
        });
      }
    } catch (err) {
      log.warn({ err }, "[conversations] board dos negócios reatribuídos não atualizado");
    }
  }

  if (changed.length > 0) {
    const { cancelAiReplyDebounceMany } = await import("@/services/ai/inbound-debounce");
    cancelAiReplyDebounceMany(
      changed.map((c) => c.id),
      "assignee_changed",
    );

    const toName = assignee?.name ?? null;
    const changedContactIds = [
      ...new Set(changed.map((c) => c.contactId).filter((id): id is string => !!id)),
    ];
    const openDeals =
      changedContactIds.length > 0
        ? await prisma.deal
            .findMany({
              where: { contactId: { in: changedContactIds }, status: "OPEN" },
              select: { id: true, contactId: true },
            })
            .catch(() => [])
        : [];
    const openByContact = new Map<string, string[]>();
    for (const d of openDeals) {
      if (!d.contactId) continue;
      const list = openByContact.get(d.contactId) ?? [];
      list.push(d.id);
      openByContact.set(d.contactId, list);
    }
    await deals
      .createDealEventsMany(
        changed.flatMap((c) =>
          (c.contactId ? openByContact.get(c.contactId) ?? [] : []).map((dealId) => ({
            dealId,
            userId: actor.id,
            type: "ASSIGNEE_CHANGED",
            meta: {
              conversationId: c.id,
              from: c.assignedToId ? { id: c.assignedToId, name: c.assignedTo?.name ?? null } : null,
              to: newAssigneeId ? { id: newAssigneeId, name: toName } : null,
            },
          })),
        ),
      )
      .catch(() => undefined);

    await logEventsMany(
      changed.map((c) => ({
        type: "ASSIGNEE_CHANGED",
        entityType: "CONVERSATION" as const,
        entityId: c.id,
        entityLabel: c.externalId ?? null,
        conversationId: c.id,
        contactId: c.contactId ?? null,
        field: "assignedTo",
        oldValue: c.assignedTo?.name ?? null,
        newValue: toName,
        meta: {
          fromUserId: c.assignedToId ?? null,
          toUserId: newAssigneeId,
          source,
        },
      })),
    );

    for (const c of changed) {
      try {
        publishConversationUpdated({
          organizationId: params.organizationId,
          conversationId: c.id,
          assignedToId: newAssigneeId,
          assignedTo: assignee
            ? { type: assignee.type, id: assignee.id, name: assignee.name }
            : null,
          previousAssignedToId: c.assignedToId ?? null,
        });
        publishConversationTimelineUpdated({
          organizationId: params.organizationId,
          conversationId: c.id,
          type: "ASSIGNEE_CHANGED",
        });
      } catch {
        /* best-effort */
      }
    }
  }

  // Contagem igual à do um por um: cada id encontrado conta, mesmo sem troca.
  let updated = 0;
  const skipped: string[] = [];
  for (const id of params.ids) {
    if (prevById.has(id)) updated += 1;
    else skipped.push(id);
  }
  if (updated > 0) scheduleTabCountsInvalidation(params.organizationId);
  return { updated, skipped };
}

/**
 * Reabre uma conversa RESOLVED como NOVO ticket (regra "reabrir = novo id").
 * Se ja existe um ticket ativo pro contato+canal (ex.: um inbound reabriu
 * antes), reusa; caso contrario cria um novo, tratando a corrida do indice
 * unico parcial. Herda canal/jid/inbox/responsavel da conversa origem.
 */
/** Departamento do ticket origem, ou o último do mesmo contato+canal. */
export async function resolveReopenDepartmentId(opts: {
  contactId: string;
  channel: string;
  preferred: string | null;
}): Promise<string | null> {
  if (opts.preferred) return opts.preferred;
  const sibling = await prisma.conversation.findFirst({
    where: {
      contactId: opts.contactId,
      channel: opts.channel,
      departmentId: { not: null },
    },
    orderBy: { updatedAt: "desc" },
    select: { departmentId: true },
  });
  return sibling?.departmentId ?? null;
}

export async function reopenResolvedAsNewTicket(sourceId: string): Promise<{
  id: string;
  created: boolean;
  contactId: string | null;
  channel: string;
}> {
  const src = await prisma.conversation.findUnique({
    where: { id: sourceId },
    select: {
      id: true, contactId: true, channel: true, channelId: true,
      waJid: true, inboxName: true, assignedToId: true, departmentId: true,
    },
  });
  if (!src || !src.contactId) {
    return { id: sourceId, created: false, contactId: src?.contactId ?? null, channel: src?.channel ?? "" };
  }

  const findActive = () =>
    prisma.conversation.findFirst({
      where: activeConversationOnAccountWhere({
        contactId: src.contactId!,
        channel: src.channel,
        channelId: src.channelId ?? null,
      }),
      select: { id: true },
    });

  const existing = await findActive();
  if (existing) {
    return { id: existing.id, created: false, contactId: src.contactId, channel: src.channel };
  }

  const departmentId = await resolveReopenDepartmentId({
    contactId: src.contactId,
    channel: src.channel,
    preferred: src.departmentId,
  });

  try {
    const created = await withConversationNumberRetry((number) =>
      prisma.conversation.create({
        data: withOrgFromCtx({
          number,
          contactId: src.contactId!,
          channel: src.channel,
          status: "OPEN" as const,
          ...(src.channelId ? { channelId: src.channelId } : {}),
          ...(src.waJid ? { waJid: src.waJid } : {}),
          ...(src.inboxName ? { inboxName: src.inboxName } : {}),
          ...(src.assignedToId ? { assignedToId: src.assignedToId } : {}),
          ...(departmentId ? { departmentId } : {}),
        }),
        select: { id: true },
      }),
    );
    return { id: created.id, created: true, contactId: src.contactId, channel: src.channel };
  } catch (err) {
    if (isActiveConversationUniqueViolation(err)) {
      const won = await findActive();
      if (won) return { id: won.id, created: false, contactId: src.contactId, channel: src.channel };
    }
    throw err;
  }
}

export async function getConversationLite(idOrNumber: string) {
  const id = await resolveConversationId(idOrNumber);
  if (!id) return null;
  return prisma.conversation.findUnique({
    where: { id },
    select: {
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
    },
  });
}

export async function updateConversationStatusInTx(
  _tx: ScopedTx,
  id: string,
  status: ConversationStatus,
  extra?: {
    tabulationId?: string | null;
    clearAssignedTo?: boolean;
    clearDepartment?: boolean;
    followUp?: boolean;
    closedBy?: ConversationClosedBy;
    closingAutomationId?: string | null;
  },
) {
  const row = await updateConversationStatusInDb(id, status, extra);
  return { row };
}

/** Quem encerrou a conversa, para o hook que termina as esperas de automação vinculadas a ela. */
export type ConversationClosedBy = "human" | "ai" | "automation" | "rule";

/**
 * Encerrou a conversa: termina as esperas de automação vinculadas a ela
 * (`automations.staleConversationPolicy: end`, #422). Com `consume`/`release`
 * não faz nada. Roda antes do gatilho "conversa tabulada" e nunca derruba o
 * encerramento: falha vira log.
 */
export async function endAutomationWaitsOnClose(args: {
  organizationId: string | null | undefined;
  conversationId: string;
  contactId: string | null | undefined;
  closedAt: Date | null | undefined;
  closedBy: ConversationClosedBy;
  closingAutomationId?: string | null;
}): Promise<void> {
  if (!args.organizationId || !args.contactId) return;
  try {
    const { endConversationWaitsOnClose } = await import("@/services/automation-context");
    await endConversationWaitsOnClose({
      organizationId: args.organizationId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      closedAt: args.closedAt ?? new Date(),
      closedBy: args.closedBy,
      closingAutomationId: args.closingAutomationId ?? null,
    });
  } catch (err) {
    log.warn(
      `fim das esperas da conversa ${args.conversationId} falhou: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Conversas do bloco com automação em andamento vinculada (mesmo filtro de
 * `endConversationWaitsOnClose`): só elas podem ter espera a terminar. Uma
 * leitura por bloco, no lugar de uma por conversa. Falhou: `null`, e a
 * checagem volta a ser por conversa.
 */
async function conversationsWithRunningAutomation(
  convs: { contactId: string }[],
): Promise<Set<unknown> | null> {
  try {
    const { WAIT_CONVERSATION_VAR } = await import("@/services/automation-context");
    const rows = await prisma.automationContext.findMany({
      where: {
        contactId: { in: [...new Set(convs.map((c) => c.contactId))] },
        status: "RUNNING",
        currentStepId: { not: null },
      },
      select: { variables: true },
    });
    return new Set(
      rows.flatMap((r) => {
        const vars = r.variables as Record<string, unknown> | null;
        return [vars?.conversationId, vars?.[WAIT_CONVERSATION_VAR]];
      }),
    );
  } catch {
    return null;
  }
}

export async function updateConversationStatusInDb(
  id: string,
  status: ConversationStatus,
  extra?: {
    tabulationId?: string | null;
    /** Ao encerrar (RESOLVED), desvincula o atendente (assignedToId=null). */
    clearAssignedTo?: boolean;
    /** Ao encerrar (RESOLVED), desvincula o departamento (departmentId=null). */
    clearDepartment?: boolean;
    /**
     * Acompanhar: aba Resolvendo. Ticket permanece OPEN, sem closedAt,
     * sem disparar encerramento. Pode gravar tabulationId sem fechar.
     */
    followUp?: boolean;
    /** Quem encerra (padrão "human"): alimenta o motivo do fim das esperas de automação. */
    closedBy?: ConversationClosedBy;
    /** Automação que encerra: a espera dela mesma não é tocada. */
    closingAutomationId?: string | null;
  },
) {
  const followUp = extra?.followUp === true;

  // closedAt: preencher quando encerra, limpar quando reabre. Fica em sync
  // com o status pra UI/relatorios sem consultar historico de eventos.
  // Acompanhar NÃO preenche closedAt. Outros (PENDING/SNOOZED) não mexem.
  const closedAtPatch: { closedAt: Date | null } | Record<string, never> =
    status === "RESOLVED" && !followUp
      ? { closedAt: new Date() }
      : status === "OPEN"
        ? { closedAt: null }
        : {};

  // Reabrir (OPEN sem follow-up) limpa a tabulacao — "novo ciclo".
  // Acompanhar pode persistir a folha sem encerrar.
  const tabulationPatch: { tabulationId: string | null } | Record<string, never> =
    followUp && extra && "tabulationId" in extra
      ? { tabulationId: extra.tabulationId ?? null }
      : status === "OPEN"
        ? { tabulationId: null }
        : extra && "tabulationId" in extra
          ? { tabulationId: extra.tabulationId ?? null }
          : {};

  // Ao ENCERRAR: respeita as configs "Manter atendente/departamento ao
  // finalizar". Quando desligadas, o caller passa clearAssignedTo/
  // clearDepartment=true e desvinculamos os campos aqui.
  const followUpPatch: { followUpAt: Date | null } | Record<string, never> =
    followUp
      ? { followUpAt: new Date() }
      : status === "RESOLVED" || status === "OPEN"
        ? { followUpAt: null }
        : {};

  const clearPatch: { assignedToId?: null; departmentId?: null } =
    status === "RESOLVED"
      ? {
          ...(extra?.clearAssignedTo && !followUp ? { assignedToId: null } : {}),
          ...(extra?.clearDepartment && !followUp ? { departmentId: null } : {}),
        }
      : {};

  // Snapshot ANTES do update: precisamos de quem era o atendente para
  // logar a remoção e limpar deal/contato (abaixo).
  let clearedAssignee: {
    id: string;
    name: string | null;
    archetype?: string | null;
    enabledTools?: string[] | null;
  } | null = null;
  let closeContactId: string | null = null;
  if (status === "RESOLVED" && extra?.clearAssignedTo) {
    const prev = await prisma.conversation.findUnique({
      where: { id },
      select: {
        assignedToId: true,
        contactId: true,
        assignedTo: {
          select: {
            name: true,
            aiAgentConfig: { select: { archetype: true, enabledTools: true } },
          },
        },
      },
    });
    if (prev?.assignedToId) {
      clearedAssignee = {
        id: prev.assignedToId,
        name: prev.assignedTo?.name ?? null,
        archetype: prev.assignedTo?.aiAgentConfig?.archetype ?? null,
        enabledTools: prev.assignedTo?.aiAgentConfig?.enabledTools ?? null,
      };
      closeContactId = prev.contactId ?? null;
    }
  }

  // Só a transição para RESOLVED termina esperas: regravar o encerramento
  // (retabular conversa já fechada) empurra o `closedAt` e não pode matar
  // espera armada depois do encerramento original. Falha na leitura = transição.
  let closingTransition = status === "RESOLVED" && !followUp;
  if (closingTransition) {
    try {
      const before = await prisma.conversation.findUnique({ where: { id }, select: { status: true } });
      if (before?.status === "RESOLVED") closingTransition = false;
    } catch {
      /* assume transição */
    }
  }

  const updated = await prisma.conversation.update({
    where: { id },
    data: {
      status,
      ...closedAtPatch,
      ...tabulationPatch,
      ...followUpPatch,
      ...clearPatch,
      // Encerrar remove da fila Erro — hasError sticky não é mais acionável.
      ...(status === "RESOLVED" ? { hasError: false } : {}),
    },
    include: { contact: { select: { id: true, number: true, name: true, email: true, phone: true, avatarUrl: true } } },
  });

  // Webchat v2 §9.6: callback "resolved" dos refs (em segundo plano; outro canal não consulta nada).
  if (status === "RESOLVED" && !followUp) {
    notifyWebchatConversationStatus({ organizationId: updated.organizationId, conversationIds: [id], status: "resolved", channel: updated.channel });
  }
  if (closingTransition) {
    // Esperas de automação vinculadas a esta conversa terminam com ela
    // (política `end`). Antes de qualquer gatilho de encerramento: esperas
    // que o gatilho armar nascem depois do `closedAt` e ficam de fora.
    await endAutomationWaitsOnClose({
      organizationId: updated.organizationId,
      conversationId: id,
      contactId: updated.contactId,
      closedAt: updated.closedAt,
      closedBy: extra?.closedBy ?? "human",
      closingAutomationId: extra?.closingAutomationId ?? null,
    });
  }

  // Encerrou / reabriu / acompanhou muda de aba — zera badges da org.
  // Coalescido na janela de 15 s (`scheduleTabCountsInvalidation`): o
  // `conversation_updated` publicado abaixo cai na mesma janela, então a
  // mudança de status não vira duas purgas (SCAN) no Redis.
  if (status === "RESOLVED" || status === "OPEN") {
    scheduleTabCountsInvalidation(getOrgIdOrNull());
  }

  if (followUp) {
    try {
      publishConversationUpdated({
        organizationId: updated.organizationId,
        conversationId: id,
        status: updated.status,
        closedAt: updated.closedAt?.toISOString() ?? null,
        followUpAt: updated.followUpAt?.toISOString() ?? null,
      });
    } catch {
      /* best-effort */
    }
  }

  // Encerrou atendimento → saiu de Entrada/Aguardando. Enfileira drain;
  // o worker confere o teto (queueLimit) antes de varrer a espera.
  if (status === "RESOLVED" && !followUp) {
    const capacityUserId = clearedAssignee?.id ?? updated.assignedToId ?? null;
    void import("@/services/distribution/pending")
      .then((m) =>
        m.scheduleProcessPendingDistributionQueue({
          trigger: "capacity_released",
          delayMs: 400,
          userId: capacityUserId,
        }),
      )
      .catch(() => {});
  }

  // Encerrou SEM manter atendente → registra a remoção (chat + timeline)
  // e limpa deal/contato que ainda apontavam para ela. Import dinâmico:
  // deals.ts é pesado e este arquivo é importado por webhooks quentes.
  if (clearedAssignee) {
    const orgId = getOrgIdOrNull();
    {
      await logEvent({
        type: "ASSIGNEE_CHANGED",
        entityType: "CONVERSATION",
        entityId: id,
        entityLabel: updated.externalId ?? null,
        conversationId: id,
        contactId: closeContactId,
        field: "assignedTo",
        oldValue: clearedAssignee.name,
        newValue: null,
        meta: {
          fromUserId: clearedAssignee.id,
          toUserId: null,
          reason: "conversation_closed",
        },
      });
      try {
        publishConversationTimelineUpdated({
          organizationId: orgId,
          conversationId: id,
          type: "ASSIGNEE_CHANGED",
        });
      } catch {
        /* best-effort */
      }
    }
    if (closeContactId) {
      const { clearContactOwnershipOnClose } = await import("@/services/deals");
      await clearContactOwnershipOnClose({
        contactId: closeContactId,
        clearedUserId: clearedAssignee.id,
        actorUserId: userIdForFk(getRequestContext()?.userId),
      }).catch(() => {});
    }
  }


  return updated;
}

/**
 * Retorna o proximo `number` sequencial de Conversation na org do
 * contexto atual.
 *
 * Delega no contador atomico compartilhado (`org_number_counters`) em vez de
 * fazer `MAX(number) + 1` aqui. Ter dois alocadores para o mesmo model era o
 * que sobrava de corrida depois do fix de custo: este caminho emitia MAX+1
 * enquanto a extension de scope emitia pelo contador, e os dois colidiam
 * entre si. Fonte unica de verdade -> a colisao deixa de existir por
 * construcao. Ver `allocateOrgNumber` em lib/prisma.ts.
 */
export async function nextConversationNumber(): Promise<number> {
  const orgId = getOrgIdOrThrow();
  return allocateOrgNumber("Conversation", orgId);
}

/**
 * Ticket ativo nesta conta do canal (WABA / página), não em outro número
 * da mesma plataforma. `channelId: null` = órfã sem conta.
 */
export function activeConversationOnAccountWhere(args: {
  contactId: string;
  channel: string;
  channelId: string | null;
}): Prisma.ConversationWhereInput {
  return {
    contactId: args.contactId,
    channel: args.channel,
    status: { not: "RESOLVED" },
    channelId: args.channelId,
  };
}

/**
 * Detecta P2002 do indice unico PARCIAL de conversa ativa:
 * (organizationId, contactId, channel, channelId) — ou o legado
 * (organizationId, contactId, channel) com channelId NULL.
 * Usado pelos pontos de criacao (baileys/meta/whatsapp-conversation)
 * para tratar corrida no MESMO número: em vez de criar um 2o ticket,
 * o caller relê e reusa o vencedor.
 */
export function isActiveConversationUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; meta?: { target?: string[] | string } };
  if (e.code !== "P2002") return false;
  const target = e.meta?.target;
  const hit = (s: string) =>
    s.includes("active_contact_channel") || s.includes("contactId");
  if (Array.isArray(target)) return target.some(hit);
  if (typeof target === "string") return hit(target);
  return false;
}

// Campanha Meta usa concurrency=10 no send worker: varios creates
// resolvem o mesmo max+1 e colidem no unique (organizationId, number).
// 5 retries bastam em inbox/webhook; em blast o stampede precisa de
// mais tentativas + jitter pra desincronizar os perdedores.
const CONVERSATION_NUMBER_MAX_RETRIES = 12;

/**
 * Detecta P2002 no unique (organizationId, number). Outros P2002
 * (externalId, active_contact_channel, etc) NAO devem ser retentados
 * aqui — deixamos borbulhar para o caller tratar.
 */
function isConversationNumberUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    code?: string;
    message?: string;
    meta?: { target?: string[] | string };
  };
  if (e.code !== "P2002") return false;
  const target = e.meta?.target;
  const targetHasNumber = (s: string) =>
    s === "number" || s.includes("number");
  if (Array.isArray(target)) return target.some((t) => targetHasNumber(String(t)));
  if (typeof target === "string") return targetHasNumber(target);
  // Prisma as vezes omite meta.target; mensagem tipica do engine:
  // Unique constraint failed on the fields: (`"organizationId"`,`number`)
  const msg = typeof e.message === "string" ? e.message : "";
  return /organizationId/i.test(msg) && /[`"']number[`"']/i.test(msg);
}

/**
 * Executa `run(number)` com retry se der P2002 no unique
 * (organizationId, number). Uso pra centralizar a logica de numero
 * sequencial de Conversation em todos os pontos de criacao — mesma
 * ideia do loop em `createContact` (services/contacts.ts). O caller
 * mantem o tipo retornado (generic T), sem gymnastics de Prisma types.
 */
export async function withConversationNumberRetry<T>(
  run: (number: number) => Promise<T>,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < CONVERSATION_NUMBER_MAX_RETRIES; attempt++) {
    const number = await nextConversationNumber();
    try {
      return await run(number);
    } catch (err) {
      if (isConversationNumberUniqueViolation(err)) {
        lastErr = err;
        // Jitter crescente: sem isso N workers que perderam o create
        // re-leem max e colidem de novo no mesmo instante.
        const delayMs = 5 + Math.floor(Math.random() * 15 * (attempt + 1));
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw (
    lastErr ??
    new Error(
      `withConversationNumberRetry: max ${CONVERSATION_NUMBER_MAX_RETRIES} retries exceeded`,
    )
  );
}

/**
 * Lotes até este tamanho fecham na API com updateMany. Acima disso a rota
 * enfileira o leads-worker e devolve 202 + `operationId`; a tela mostra
 * "Encerrando N…" e só dá o sucesso quando a `BulkOperation` termina.
 *
 * 200 (e não os 100 do assign): tudo é gravado por bloco de 50, então o
 * pedido fica curto. O que ainda cresce com o lote é o disparo do gatilho e o
 * card do `conversation_updated` (uma leitura por conversa no barramento
 * SSE); 200 limita isso e ainda fecha na hora a aba "Respondidas" típica (o
 * teto antigo de 100 mandava 107 para a fila quando a tela ainda não
 * acompanhava o 202).
 */
export const BULK_RESOLVE_SYNC_LIMIT = 200;
const BULK_RESOLVE_CHUNK = 50;
/** `conversation_tabulated` em voo quando quem chama não traz a própria fila. */
const RESOLVE_TRIGGER_CONCURRENCY = 3;

export type BulkResolveTabulation = {
  tabulationId: string;
  departmentId: string;
  name: string;
  number: number;
  ancestorIds: string[];
};

/** Negócio OPEN mais recente (por criação) de cada contato, numa consulta. */
async function latestOpenDealIdByContact(
  contactIds: string[],
): Promise<Map<string, string>> {
  const byContact = new Map<string, string>();
  if (contactIds.length === 0) return byContact;
  const rows = await prisma.deal.findMany({
    where: { contactId: { in: contactIds }, status: "OPEN" },
    orderBy: { createdAt: "desc" },
    distinct: ["contactId"],
    select: { id: true, contactId: true },
  });
  for (const r of rows) {
    if (r.contactId && !byContact.has(r.contactId)) byContact.set(r.contactId, r.id);
  }
  return byContact;
}

/**
 * Gatilhos `conversation_tabulated` de um bloco de conversas encerradas, um
 * por conversa, para a fila de quem chama. O negócio de cada contato sai de
 * uma consulta e a tabulação já gravada é lida uma vez por id.
 */
async function tabulatedTriggerTasks(
  convs: {
    id: string;
    contactId: string | null;
    departmentId: string | null;
    organizationId: string | null;
    tabulationId: string | null;
  }[],
  opts: {
    tabulation: BulkResolveTabulation | null;
    closedBy?: "user" | "ai";
    aiCloseFlowsEnabled?: boolean;
  },
): Promise<(() => Promise<unknown>)[]> {
  const { fireTrigger } = await import("@/services/automation-triggers");
  const tab = opts.tabulation;
  const contactIds = [
    ...new Set(convs.map((c) => c.contactId).filter((id): id is string => !!id)),
  ];
  // Consulta do bloco falhou: cada conversa busca o seu, como antes.
  const dealByContact = await latestOpenDealIdByContact(contactIds).catch(() => null);

  type FiredTab = { tabulationId: string; ancestorIds: string[] };
  const savedTabs = new Map<string, Promise<FiredTab>>();
  const savedTab = (organizationId: string, tabulationId: string) => {
    let p = savedTabs.get(tabulationId);
    if (!p) {
      p = import("@/services/tabulations")
        .then((m) => m.resolveTabulationForStep({ organizationId, tabulationId }))
        .catch(() => null)
        .then((saved) =>
          saved
            ? { tabulationId: saved.tabulationId, ancestorIds: saved.ancestorIds }
            : { tabulationId, ancestorIds: [] },
        );
      savedTabs.set(tabulationId, p);
    }
    return p;
  };

  return convs.map((conv) => async () => {
    const dealId = conv.contactId
      ? (dealByContact ?? (await latestOpenDealIdByContact([conv.contactId]))).get(conv.contactId)
      : undefined;
    // Sem tabulação no encerramento: vale a que já estava gravada (a IA
    // tabula antes de encerrar). Sem isso o fluxo filtrado por
    // tabulação nunca casava no encerramento pela IA.
    const firedTab: FiredTab | null = tab
      ? { tabulationId: tab.tabulationId, ancestorIds: tab.ancestorIds }
      : conv.tabulationId && conv.organizationId
        ? await savedTab(conv.organizationId, conv.tabulationId)
        : null;
    await fireTrigger("conversation_tabulated", {
      contactId: conv.contactId ?? undefined,
      dealId,
      data: {
        tabulationId: firedTab?.tabulationId ?? null,
        ancestorIds: firedTab?.ancestorIds ?? [],
        departmentId: conv.departmentId ?? tab?.departmentId ?? null,
        conversationId: conv.id,
        closedBy: opts.closedBy ?? "user",
        ...(opts.closedBy === "ai"
          ? { aiCloseFlowsEnabled: opts.aiCloseFlowsEnabled === true }
          : {}),
      },
    });
  });
}

/**
 * Encerra conversas com updateMany (status RESOLVED + closedAt).
 * O toast de sucesso só deve sair depois desta persistência.
 *
 * Tudo por bloco de 50, com número fixo de comandos: limpeza de dono
 * (`clearContactOwnershipOnCloseMany`), histórico e texto no chat
 * (`logEventsMany`) e o negócio/tabulação do gatilho. Por conversa só saem
 * os avisos SSE e o `fireTrigger`.
 */
export async function resolveConversationsInline(params: {
  ids: string[];
  keepAgent: boolean;
  keepDepartment: boolean;
  tabulation?: BulkResolveTabulation | null;
  skipAutomations?: boolean;
  /**
   * Quem encerrou, para o gatilho "Conversa encerrada" (`closedBy`).
   * "ai": só casa com fluxos que aceitam encerramento pela IA
   * (`includeAiCloses` ou `aiCloseFlowsEnabled`, chave da org).
   */
  closedBy?: "user" | "ai";
  /** Automação que encerra em massa: a espera dela mesma não é tocada. */
  closingAutomationId?: string | null;
  /** Chave da org `automations.runOnAiClose` (vale para todos os fluxos). */
  aiCloseFlowsEnabled?: boolean;
  /**
   * Worker: só volta depois de gravar o histórico e põe os gatilhos nesta
   * fila, que é do job inteiro, sem esperar por eles (automação lenta não
   * segura o próximo bloco). Sem isso (rota e motor de IA), histórico e
   * gatilhos seguem em segundo plano.
   */
  triggerQueue?: EffectQueue;
}): Promise<{ updated: number; missing: number }> {
  const tab = params.tabulation ?? null;
  const applyTab = Boolean(tab);
  const inWorker = params.triggerQueue !== undefined;
  const triggerQueue = params.triggerQueue ?? createEffectQueue(RESOLVE_TRIGGER_CONCURRENCY);
  let updated = 0;
  let missing = 0;
  const source = "bulk-sync";
  const closePatch = {
    status: "RESOLVED" as const,
    closedAt: new Date(),
    hasError: false,
    ...(params.keepAgent ? {} : { assignedToId: null }),
    ...(params.keepDepartment ? {} : { departmentId: null }),
    ...(applyTab && tab ? { tabulationId: tab.tabulationId } : {}),
  };

  for (let i = 0; i < params.ids.length; i += BULK_RESOLVE_CHUNK) {
    const chunkIds = params.ids.slice(i, i + BULK_RESOLVE_CHUNK);
    const convs = await prisma.conversation.findMany({
      where: { id: { in: chunkIds } },
      select: {
        id: true,
        status: true,
        contactId: true,
        departmentId: true,
        organizationId: true,
        externalId: true,
        assignedToId: true,
        tabulationId: true,
        assignedTo: { select: { name: true } },
        contact: { select: { name: true } },
      },
    });
    const found = new Set(convs.map((c) => c.id));
    missing += chunkIds.filter((id) => !found.has(id)).length;
    const toResolve = convs.filter((c) => c.status !== "RESOLVED");
    if (toResolve.length === 0) continue;

    await prisma.conversation.updateMany({
      where: {
        id: { in: toResolve.map((c) => c.id) },
        status: { not: "RESOLVED" },
      },
      data: closePatch,
    });
    updated += toResolve.length;
    // Webchat v2 §9.6: callback "resolved" dos refs (em segundo plano).
    notifyWebchatConversationStatus({ organizationId: toResolve[0]?.organizationId, conversationIds: toResolve.map((c) => c.id), status: "resolved" });

    // Esperas de automação vinculadas terminam com a conversa (política `end`),
    // antes dos gatilhos de encerramento disparados abaixo.
    const withAutomation =
      toResolve.length > 1 ? await conversationsWithRunningAutomation(toResolve) : null;
    for (const conv of toResolve) {
      if (withAutomation && !withAutomation.has(conv.id)) continue;
      await endAutomationWaitsOnClose({
        organizationId: conv.organizationId,
        conversationId: conv.id,
        contactId: conv.contactId,
        closedAt: closePatch.closedAt,
        closedBy: params.closedBy === "ai" ? "ai" : "human",
        closingAutomationId: params.closingAutomationId ?? null,
      });
    }

    if (!params.keepAgent) {
      const pairs = new Map<string, { contactId: string; clearedUserId: string }>();
      for (const conv of toResolve) {
        if (conv.contactId && conv.assignedToId) {
          pairs.set(`${conv.contactId}:${conv.assignedToId}`, {
            contactId: conv.contactId,
            clearedUserId: conv.assignedToId,
          });
        }
      }
      if (pairs.size > 0) {
        const { clearContactOwnershipOnCloseMany } = await import("@/services/deals");
        await clearContactOwnershipOnCloseMany({
          pairs: [...pairs.values()],
          actorUserId: userIdForFk(getRequestContext()?.userId),
          awaitDealLog: inWorker,
        }).catch(() => {});
      }
    }

    const { tabulationLogMeta } = applyTab
      ? await import("@/services/tabulations")
      : { tabulationLogMeta: null };

    const history: LogEventInput[] = [];
    for (const conv of toResolve) {
      const subject = {
        entityType: "CONVERSATION" as const,
        entityId: conv.id,
        entityLabel: conv.contact?.name ?? conv.externalId ?? null,
        conversationId: conv.id,
        contactId: conv.contactId,
      };
      if (!params.keepAgent && conv.assignedToId) {
        history.push({
          type: "ASSIGNEE_CHANGED",
          ...subject,
          field: "assignedTo",
          oldValue: conv.assignedTo?.name ?? null,
          newValue: null,
          meta: {
            fromUserId: conv.assignedToId,
            toUserId: null,
            reason: "conversation_closed",
            source,
          },
        });
      }
      if (applyTab && tab && tabulationLogMeta) {
        history.push({
          type: "CONVERSATION_TABULATED",
          ...subject,
          meta: tabulationLogMeta(
            {
              tabulationId: tab.tabulationId,
              ancestorIds: tab.ancestorIds,
              departmentId: tab.departmentId,
              name: tab.name,
              number: tab.number,
            },
            { source },
          ),
        });
      }
      history.push({
        type: "CONVERSATION_CLOSED",
        ...subject,
        field: "status",
        oldValue: conv.status,
        newValue: "RESOLVED",
        meta: {
          from: conv.status,
          to: "RESOLVED",
          source,
          ...(applyTab && tab ? { tabulationId: tab.tabulationId } : {}),
          ...(params.skipAutomations ? { skipAutomations: true } : {}),
        },
      });
    }
    const logged = logEventsMany(history).catch(() => {});
    if (inWorker) await logged;

    for (const conv of toResolve) {
      try {
        publishConversationUpdated({
          organizationId: conv.organizationId,
          conversationId: conv.id,
          status: "RESOLVED",
          closedAt: new Date().toISOString(),
        });
        publishConversationTimelineUpdated({
          organizationId: conv.organizationId,
          conversationId: conv.id,
          type: "CONVERSATION_CLOSED",
        });
      } catch {
        /* best-effort */
      }
    }

    if (!params.skipAutomations) {
      const queued = tabulatedTriggerTasks(toResolve, {
        tabulation: tab,
        closedBy: params.closedBy,
        aiCloseFlowsEnabled: params.aiCloseFlowsEnabled,
      })
        .then((tasks) => triggerQueue.push(tasks))
        .catch(() => {});
      if (inWorker) await queued;
    }
  }

  if (updated > 0) {
    const orgId = getOrgIdOrNull();
    scheduleTabCountsInvalidation(orgId);
    void import("@/services/distribution/pending")
      .then((m) =>
        m.scheduleProcessPendingDistributionQueue({
          trigger: "capacity_released",
          delayMs: 400,
        }),
      )
      .catch(() => {});
  }

  return { updated, missing };
}
