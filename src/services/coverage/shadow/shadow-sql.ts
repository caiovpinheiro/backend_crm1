/**
 * Cobertura de espera humana (PR 2, modo SOMBRA): consultas da varredura.
 *
 * SÓ LEITURA nas tabelas do produto (conversas, mensagens, usuários, estados
 * da IA, contextos de automação). A única escrita da varredura é na tabela
 * `conversation_coverage_episodes` (feita em `shadow-scan.ts`). Nenhum módulo
 * de envio é importado aqui.
 *
 * Texto de mensagem: a única coluna de texto lida é `messages.content` das
 * mensagens PENDENTES do cliente (as que chegaram depois da última saída
 * humana), no máximo `PENDING_MESSAGES_PER_CONVERSATION` por conversa, para
 * classificar cortesia e opt-out em memória. O texto nunca é gravado, logado
 * nem devolvido: `shadow-scan.ts` o reduz a um rótulo e o descarta.
 */

import { prismaBase } from "@/lib/prisma-base";

export const EPISODES_TABLE = "conversation_coverage_episodes";
export const PENDING_MESSAGES_PER_CONVERSATION = 30;

export type RawDb = {
  $queryRawUnsafe: <T = unknown>(q: string, ...v: unknown[]) => Promise<T>;
  $executeRawUnsafe: (q: string, ...v: unknown[]) => Promise<number>;
};

export function defaultRawDb(): RawDb {
  return prismaBase as unknown as RawDb;
}

/** Saída humana: mensagem de pessoa, não privada, não nota, não falha. */
const HUMAN_OUT = (alias: string) =>
  `${alias}."direction" = 'out' AND ${alias}."authorType" = 'human' AND ${alias}."isPrivate" = false ` +
  `AND ${alias}."messageType" <> 'note' AND ${alias}."sendStatus" <> 'failed'`;

export type DiscoveryScope = {
  organizationId: string;
  /** Menor espera (min) entre as regras da org. */
  minWaitMinutes: number;
  lookbackHours: number;
  person: boolean;
  queueAfterTransfer: boolean;
  /** `null` = sem restrição (alguma regra cobre todos). */
  departmentIds: string[] | null;
  channelIds: string[] | null;
  limit: number;
};

/**
 * Conversas ainda SEM episódio aberto, cuja ÂNCORA (1ª mensagem do cliente
 * depois da última saída humana) já tem pelo menos a menor espera. O critério
 * é a âncora, NÃO a última mensagem do cliente: quem insiste com intervalos
 * menores que X (a última mensagem sempre "nova") entra X minutos depois da
 * primeira, como a regra pura (`coverageClockStart`) calcula.
 * Índices: `conversations_open_lastInboundAt_idx` (org, lastInboundAt) parcial
 * em OPEN, para o recorte de retrospecto; `messages (conversationId,
 * authorType, createdAt)` para a última saída humana (lateral `lh`);
 * `messages (conversationId, createdAt)` para a âncora (lateral `an`, 1ª
 * entrada depois de `lh`); `coverage_episodes_conv_anchor_cycle_key` (prefixo
 * conversationId) para o anti-join. `lastInboundAt` só limita o retrospecto.
 */
/** Texto da consulta de descoberta (exportado para o teste de EXPLAIN). */
export const DISCOVERY_SQL = `SELECT c."id"
       FROM "conversations" c
       LEFT JOIN "users" u ON u."id" = c."assignedToId"
       LEFT JOIN "ai_simple_conversation_states" st ON st."conversationId" = c."id"
       LEFT JOIN LATERAL (
         SELECT h."createdAt" FROM "messages" h
          WHERE h."conversationId" = c."id" AND ${HUMAN_OUT("h")}
          ORDER BY h."createdAt" DESC LIMIT 1
       ) lh ON true
       JOIN LATERAL (
         SELECT m."createdAt" FROM "messages" m
          WHERE m."conversationId" = c."id" AND m."direction" = 'in'
            AND (lh."createdAt" IS NULL OR m."createdAt" > lh."createdAt")
          ORDER BY m."createdAt" ASC LIMIT 1
       ) an ON true
      WHERE c."organizationId" = $1
        AND c."status" = 'OPEN'
        AND an."createdAt" <= ($2::timestamp - make_interval(mins => $3::int))
        AND c."lastInboundAt" >= ($2::timestamp - make_interval(hours => $4::int))
        AND ( ($5::boolean AND u."type" = 'HUMAN')
           OR ($6::boolean AND c."assignedToId" IS NULL AND st."owner" = 'pessoa') )
        AND ($7::text[] IS NULL OR c."departmentId" = ANY($7::text[]))
        AND ($8::text[] IS NULL OR c."channelId" = ANY($8::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM "${EPISODES_TABLE}" e
           WHERE e."conversationId" = c."id"
             AND (e."endedAt" IS NULL OR e."lastInboundSeenAt" >= c."lastInboundAt"))
      ORDER BY an."createdAt" ASC
      LIMIT $9::int`;

export function discoveryParams(now: Date, s: DiscoveryScope): unknown[] {
  return [
    s.organizationId,
    now.toISOString(),
    s.minWaitMinutes,
    s.lookbackHours,
    s.person,
    s.queueAfterTransfer,
    s.departmentIds,
    s.channelIds,
    s.limit,
  ];
}

export async function listDiscoveryCandidates(db: RawDb, now: Date, s: DiscoveryScope): Promise<string[]> {
  // raw-sql-revisado: varredura do worker, uma org por vez ($1 = organizationId do laço); só leitura, devolve ids.
  const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(DISCOVERY_SQL, ...discoveryParams(now, s));
  return rows.map((r) => r.id);
}

export type OpenEpisodeRow = {
  id: string;
  conversationId: string;
  anchorMessageId: string;
  anchorAt: Date;
  departmentId: string | null;
  channelId: string | null;
  ownerKind: string;
  ruleId: string | null;
  configRevision: number;
  mode: string;
  arm: string;
  holdoutBucket: number | null;
  outcome: string;
  blockReason: string | null;
  plannedActions: string[];
  droppedActions: string[];
  priorOutboundOrigin: string | null;
  pendingInboundCount: number;
  waitMinutes: number | null;
  dueAt: Date | null;
  lastInboundSeenAt: Date;
  firstActAt: Date | null;
  evaluations: number;
};

/** Episódios abertos cuja revisão venceu (índice parcial por org + nextReviewAt). */
export async function listEpisodesDueForReview(
  db: RawDb,
  now: Date,
  organizationId: string,
  limit: number,
): Promise<OpenEpisodeRow[]> {
  // raw-sql-revisado: episódios abertos da org do laço ($1 = organizationId); só leitura da tabela de episódios.
  return db.$queryRawUnsafe<OpenEpisodeRow[]>(
    `SELECT e."id", e."conversationId", e."anchorMessageId", e."anchorAt", e."departmentId", e."channelId",
            e."ownerKind", e."ruleId", e."configRevision", e."mode", e."arm", e."holdoutBucket", e."outcome",
            e."blockReason", e."plannedActions", e."droppedActions", e."priorOutboundOrigin",
            e."pendingInboundCount", e."waitMinutes", e."dueAt", e."lastInboundSeenAt", e."firstActAt", e."evaluations"
       FROM "${EPISODES_TABLE}" e
      WHERE e."organizationId" = $1 AND e."endedAt" IS NULL AND e."nextReviewAt" <= $2::timestamp
      ORDER BY e."nextReviewAt" ASC
      LIMIT $3::int`,
    organizationId,
    now.toISOString(),
    limit,
  );
}

export type StateRow = {
  conversationId: string;
  organizationId: string;
  status: string;
  departmentId: string | null;
  channelId: string | null;
  channelType: string;
  contactId: string;
  waJid: string | null;
  lastInboundAt: Date | null;
  assignedToId: string | null;
  assigneeType: string | null;
  stateOwner: string | null;
  lastHumanOutAt: Date | null;
  /** Âncora calculada agora: 1ª mensagem do cliente depois da última saída humana. */
  anchorMessageId: string | null;
  anchorAt: Date | null;
  /** Só com âncora de episódio informada: 1ª saída humana depois dela. */
  humanOutAfterEpisodeAnchorAt: Date | null;
  nonHumanOutAfterAnchor: boolean;
  priorAuthorType: string | null;
  priorHasAiAgent: boolean | null;
  automationWait: boolean;
};

/**
 * Estado de cada conversa (uma ida ao banco por lote). `episodeAnchors[i]`
 * é o instante da âncora do episódio aberto da conversa `ids[i]` (ou null).
 */
export async function loadConversationStates(
  db: RawDb,
  now: Date,
  ids: string[],
  episodeAnchors: Array<Date | null>,
): Promise<StateRow[]> {
  if (ids.length === 0) return [];
  // raw-sql-revisado: estado das conversas já escolhidas por consulta com org; só leitura, sem texto de mensagem.
  return db.$queryRawUnsafe<StateRow[]>(
    `SELECT c."id" AS "conversationId", c."organizationId", c."status"::text AS "status",
            c."departmentId", c."channelId", c."contactId", c."waJid", c."lastInboundAt", c."assignedToId",
            u."type"::text AS "assigneeType", st."owner" AS "stateOwner",
            CASE
              WHEN ch."id" IS NOT NULL AND ch."type" = 'WHATSAPP' AND ch."provider" = 'META_CLOUD_API' THEN 'whatsapp_meta'
              WHEN ch."id" IS NOT NULL AND ch."type" = 'WHATSAPP' AND ch."provider" = 'BAILEYS_MD' THEN 'baileys'
              WHEN ch."id" IS NOT NULL THEN lower(ch."type"::text)
              WHEN lower(c."channel") = 'meta_whatsapp' THEN 'whatsapp_meta'
              ELSE lower(c."channel")
            END AS "channelType",
            lh."createdAt" AS "lastHumanOutAt",
            an."id" AS "anchorMessageId", an."createdAt" AS "anchorAt",
            hx."createdAt" AS "humanOutAfterEpisodeAnchorAt",
            (an."createdAt" IS NOT NULL AND EXISTS (
               SELECT 1 FROM "messages" b
                WHERE b."conversationId" = c."id" AND b."direction" = 'out' AND b."authorType" = 'bot'
                  AND b."isPrivate" = false AND b."messageType" <> 'note' AND b."createdAt" > an."createdAt"
            )) AS "nonHumanOutAfterAnchor",
            prior."authorType"::text AS "priorAuthorType",
            (prior."aiAgentUserId" IS NOT NULL) AS "priorHasAiAgent",
            EXISTS (
              SELECT 1 FROM "automation_contexts" ac
               WHERE ac."contactId" = c."contactId" AND ac."status" = 'PAUSED'
                 AND (ac."timeoutAt" IS NULL OR ac."timeoutAt" > $2::timestamp)
            ) AS "automationWait"
       FROM unnest($1::text[], $3::text[]) AS i(cid, ep_anchor)
       JOIN "conversations" c ON c."id" = i.cid
       LEFT JOIN "users" u ON u."id" = c."assignedToId"
       LEFT JOIN "ai_simple_conversation_states" st ON st."conversationId" = c."id"
       LEFT JOIN "channels" ch ON ch."id" = c."channelId"
       LEFT JOIN LATERAL (
         SELECT m."createdAt" FROM "messages" m
          WHERE m."conversationId" = c."id" AND ${HUMAN_OUT("m")}
          ORDER BY m."createdAt" DESC LIMIT 1
       ) lh ON true
       LEFT JOIN LATERAL (
         SELECT m."id", m."createdAt" FROM "messages" m
          WHERE m."conversationId" = c."id" AND m."direction" = 'in'
            AND (lh."createdAt" IS NULL OR m."createdAt" > lh."createdAt")
          ORDER BY m."createdAt" ASC LIMIT 1
       ) an ON true
       LEFT JOIN LATERAL (
         SELECT m."createdAt" FROM "messages" m
          WHERE NULLIF(i.ep_anchor, '') IS NOT NULL
            AND m."conversationId" = c."id" AND ${HUMAN_OUT("m")}
            AND m."createdAt" > NULLIF(i.ep_anchor, '')::timestamp
          ORDER BY m."createdAt" ASC LIMIT 1
       ) hx ON true
       LEFT JOIN LATERAL (
         SELECT m."authorType", m."aiAgentUserId" FROM "messages" m
          WHERE an."createdAt" IS NOT NULL AND m."conversationId" = c."id" AND m."direction" = 'out'
            AND m."isPrivate" = false AND m."messageType" <> 'note' AND m."createdAt" < an."createdAt"
          ORDER BY m."createdAt" DESC LIMIT 1
       ) prior ON true`,
    ids,
    now.toISOString(),
    episodeAnchors.map((d) => (d ? d.toISOString() : "")),
  );
}

export type PendingMessageRow = {
  conversationId: string;
  messageType: string;
  createdAt: Date;
  /** Texto transitório: só para classificar em memória; NUNCA gravar nem logar. */
  content: string | null;
};

/** Mensagens do cliente a partir da âncora (as mais novas primeiro, com teto por conversa). */
export async function loadPendingInbound(
  db: RawDb,
  ids: string[],
  anchors: Array<Date>,
): Promise<PendingMessageRow[]> {
  if (ids.length === 0) return [];
  // raw-sql-revisado: mensagens do cliente das conversas já escolhidas (org do laço); texto só em memória, nunca gravado nem logado.
  return db.$queryRawUnsafe<PendingMessageRow[]>(
    `SELECT a.cid AS "conversationId", m."messageType", m."createdAt", m."content"
       FROM unnest($1::text[], $2::text[]) AS a(cid, at)
       JOIN LATERAL (
         SELECT x."messageType", x."createdAt", x."content" FROM "messages" x
          WHERE x."conversationId" = a.cid AND x."direction" = 'in' AND x."createdAt" >= a.at::timestamp
          ORDER BY x."createdAt" DESC LIMIT ${PENDING_MESSAGES_PER_CONVERSATION}
       ) m ON true`,
    ids,
    anchors.map((d) => d.toISOString()),
  );
}

/** Episódios que já contam para o teto do dia (rolling 24 h), por conversa; ignora os do próprio lote. */
export async function countEpisodesTodayByConversation(
  db: RawDb,
  now: Date,
  conversationIds: string[],
  ownEpisodeIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (conversationIds.length === 0) return out;
  // raw-sql-revisado: conta episódios por conversa do lote já filtrado por org; só leitura da tabela de episódios.
  const rows = await db.$queryRawUnsafe<Array<{ conversationId: string; n: number }>>(
    `SELECT e."conversationId", count(*)::int AS n
       FROM "${EPISODES_TABLE}" e
      WHERE e."conversationId" = ANY($1::text[])
        AND e."firstActAt" >= ($2::timestamp - interval '24 hours')
        AND e."id" <> ALL($3::text[])
      GROUP BY e."conversationId"`,
    conversationIds,
    now.toISOString(),
    ownEpisodeIds,
  );
  for (const r of rows) out.set(r.conversationId, Number(r.n));
  return out;
}

export async function countEpisodesTodayForOrg(db: RawDb, now: Date, organizationId: string): Promise<number> {
  // raw-sql-revisado: conta episódios da org do laço ($1 = organizationId); só leitura da tabela de episódios.
  const rows = await db.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM "${EPISODES_TABLE}" e
      WHERE e."organizationId" = $1
        AND e."createdAt" >= ($2::timestamp - interval '72 hours')
        AND e."firstActAt" >= ($2::timestamp - interval '24 hours')`,
    organizationId,
    now.toISOString(),
  );
  return Number(rows[0]?.n ?? 0);
}

export async function episodesTableReady(db: RawDb): Promise<boolean> {
  try {
    // raw-sql-revisado: catálogo do Postgres (to_regclass), sem dado de tenant.
    const rows = await db.$queryRawUnsafe<Array<{ ok: boolean }>>(
      `SELECT to_regclass('public.${EPISODES_TABLE}') IS NOT NULL AS ok`,
    );
    return rows[0]?.ok === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Escrita: ÚNICA tabela tocada é `conversation_coverage_episodes`.
// ---------------------------------------------------------------------------

/** Campos que a varredura recalcula a cada avaliação (tudo é id, código, contador ou horário). */
export type EpisodeFields = {
  departmentId: string | null;
  channelId: string | null;
  ownerKind: string;
  ruleId: string | null;
  configRevision: number;
  mode: string;
  arm: "treatment" | "control" | "none";
  holdoutBucket: number | null;
  outcome: "would_act" | "control" | "blocked";
  blockReason: string | null;
  plannedActions: string[];
  droppedActions: string[];
  priorOutboundOrigin: string | null;
  pendingInboundCount: number;
  waitMinutes: number | null;
  dueAt: Date | null;
  lastInboundSeenAt: Date;
  firstActAt: Date | null;
  humanRepliedAt: Date | null;
  endedAt: Date | null;
  endReason: string | null;
  nextReviewAt: Date | null;
};

const FIELD_COLUMNS: ReadonlyArray<keyof EpisodeFields> = [
  "departmentId", "channelId", "ownerKind", "ruleId", "configRevision", "mode", "arm", "holdoutBucket",
  "outcome", "blockReason", "plannedActions", "droppedActions", "priorOutboundOrigin", "pendingInboundCount",
  "waitMinutes", "dueAt", "lastInboundSeenAt", "firstActAt", "humanRepliedAt", "endedAt", "endReason", "nextReviewAt",
];
const ARRAY_COLUMNS = new Set<string>(["plannedActions", "droppedActions"]);
const DATE_COLUMNS = new Set<string>(["dueAt", "lastInboundSeenAt", "firstActAt", "humanRepliedAt", "endedAt", "nextReviewAt"]);

function fieldParam(col: string, value: unknown): unknown {
  if (DATE_COLUMNS.has(col)) return value instanceof Date ? value.toISOString() : null;
  return value ?? null;
}
function fieldPlaceholder(col: string, n: number): string {
  if (ARRAY_COLUMNS.has(col)) return `$${n}::text[]`;
  if (DATE_COLUMNS.has(col)) return `$${n}::timestamp`;
  return `$${n}`;
}

const INT_COLUMNS = new Set<string>(["configRevision", "holdoutBucket", "pendingInboundCount", "waitMinutes"]);

/**
 * Insere o episódio; `false` se já há episódio ativo para a conversa+âncora
 * (corrida entre réplicas) ou se o encerrado já viu a última mensagem do
 * cliente. Se o episódio anterior da mesma âncora acabou (`expired`) e o
 * cliente escreveu de novo, entra um novo com `cycle` + 1.
 */
export async function insertEpisode(
  db: RawDb,
  now: Date,
  key: { id: string; organizationId: string; conversationId: string; anchorMessageId: string; anchorAt: Date },
  f: EpisodeFields,
): Promise<boolean> {
  const cols = ["id", "organizationId", "conversationId", "anchorMessageId", "anchorAt", ...FIELD_COLUMNS, "updatedAt"];
  const params: unknown[] = [
    key.id, key.organizationId, key.conversationId, key.anchorMessageId, key.anchorAt.toISOString(),
    ...FIELD_COLUMNS.map((c) => fieldParam(c, f[c])),
    now.toISOString(),
  ];
  const ph = cols.map((c, i) => {
    if (c === "anchorAt" || c === "updatedAt") return `$${i + 1}::timestamp`;
    if (INT_COLUMNS.has(c)) return `$${i + 1}::int`;
    if (ARRAY_COLUMNS.has(c) || DATE_COLUMNS.has(c)) return fieldPlaceholder(c, i + 1);
    return `$${i + 1}::text`;
  });
  const seenIdx = cols.indexOf("lastInboundSeenAt") + 1;
  // raw-sql-revisado: INSERT só na tabela de episódios; organizationId vem do laço da org habilitada.
  const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
    `INSERT INTO "${EPISODES_TABLE}" (${cols.map((c) => `"${c}"`).join(", ")}, "cycle")
     SELECT ${ph.join(", ")},
            COALESCE((SELECT max(x."cycle") + 1 FROM "${EPISODES_TABLE}" x
                       WHERE x."conversationId" = $3::text AND x."anchorMessageId" = $4::text), 0)
      WHERE NOT EXISTS (
        SELECT 1 FROM "${EPISODES_TABLE}" y
         WHERE y."conversationId" = $3::text AND y."anchorMessageId" = $4::text
           AND (y."endedAt" IS NULL OR y."lastInboundSeenAt" >= $${seenIdx}::timestamp))
     ON CONFLICT ("conversationId", "anchorMessageId", "cycle") DO NOTHING
     RETURNING "id"`,
    ...params,
  );
  return rows.length > 0;
}

/** Adia a próxima revisão de um episódio aberto (item que falhou). */
export async function deferEpisodeReview(db: RawDb, id: string, at: Date): Promise<number> {
  // raw-sql-revisado: UPDATE só da tabela de episódios, por id do episódio já lido da org do laço.
  return db.$executeRawUnsafe(
    `UPDATE "${EPISODES_TABLE}" SET "nextReviewAt" = $2::timestamp WHERE "id" = $1 AND "endedAt" IS NULL`,
    id,
    at.toISOString(),
  );
}

/** Atualiza só episódio ainda aberto (nunca reabre um encerrado). */
export async function updateOpenEpisode(db: RawDb, now: Date, id: string, f: EpisodeFields): Promise<number> {
  const sets = FIELD_COLUMNS.map((c, i) => `"${c}" = ${fieldPlaceholder(c, i + 2)}`);
  // raw-sql-revisado: UPDATE só da tabela de episódios, por id do próprio episódio já lido da org do laço.
  return db.$executeRawUnsafe(
    `UPDATE "${EPISODES_TABLE}"
        SET ${sets.join(", ")}, "evaluations" = "evaluations" + 1, "updatedAt" = $${FIELD_COLUMNS.length + 2}::timestamp
      WHERE "id" = $1 AND "endedAt" IS NULL`,
    id,
    ...FIELD_COLUMNS.map((c) => fieldParam(c, f[c])),
    now.toISOString(),
  );
}

/** Episódio já encerrado para esta conversa+âncora: só avança o "visto", sem reabrir. */
export async function bumpEndedEpisodeSeen(
  db: RawDb,
  conversationId: string,
  anchorMessageId: string,
  seenAt: Date,
): Promise<number> {
  // raw-sql-revisado: UPDATE só da tabela de episódios, por conversa+âncora do próprio lote da org do laço.
  return db.$executeRawUnsafe(
    `UPDATE "${EPISODES_TABLE}"
        SET "lastInboundSeenAt" = GREATEST("lastInboundSeenAt", $3::timestamp)
      WHERE "conversationId" = $1 AND "anchorMessageId" = $2 AND "endedAt" IS NOT NULL`,
    conversationId,
    anchorMessageId,
    seenAt.toISOString(),
  );
}
