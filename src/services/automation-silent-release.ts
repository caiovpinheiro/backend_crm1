/**
 * Mensagem consumida em silêncio por automação não deixa a conversa órfã.
 *
 * O webhook grava `automation_consumed_silent` (`ai_inbound_skips`) quando uma
 * automação usa a mensagem do cliente (passo de espera, menu, coleta de
 * variável, fim de ramo) e não fala nada: a IA cede e a distribuição não roda.
 * Se o fluxo termina ali, a conversa fica aberta, sem dono, sem departamento e
 * sem saída — o cliente espera para sempre (Cruzeiro EaD, 11/12/2026).
 *
 * Passados `automation.silentReleaseMinutes` (padrão 10; 0 desliga) sem saída
 * pública, sem dono, fora da fila e sem a espera com prazo DAQUELE contexto
 * (automationId/contextId gravados no skip; espera de outra automação do
 * contato não adia, exceto contexto criado depois do skip, p.ex. por
 * transfer_automation), a conversa é liberada: o agente de IA v2 do canal responde ao último
 * inbound; sem agente, ela entra na fila humana com origem AUTOMATION.
 * Se a mensagem do cliente é mais velha que `automation.silentReleaseMaxAiAgeMinutes`
 * (padrão 60; 0 desliga o limite), a IA não responde com atraso: a conversa vai
 * para a fila humana e o motivo fica no evento.
 * Conversa que o fluxo já roteou (departamento preenchido) ou que já teve
 * resposta de pessoa nunca vai para a IA: segue para a fila da equipe.
 * Nunca envia mensagem ao cliente por conta própria.
 *
 * O limite de idade da IA nunca fica abaixo de `silentReleaseMinutes` + folga
 * (AI_AGE_SLACK_MINUTES): senão toda soltura já nasceria "velha". Se a fila não
 * pode agir (motor desligado, outro modo), a mensagem velha cai para a IA em vez
 * de ficar sem resposta.
 *
 * Idempotente e seguro com duas réplicas: a reserva é um UPDATE atômico em SQL
 * cru por linha de skip da conversa (`consumed_silent` → `releasing`, só se
 * `handledAtMs` ainda é nulo); quem não reserva nenhuma linha não age.
 * Falha na soltura devolve as linhas ao estado original para a próxima rodada.
 * O motivo original `automation_consumed_silent` nunca é sobrescrito (a métrica
 * diária do incidente não cai): a linha ganha só `handledAtMs`/`via`, e a soltura
 * grava uma linha própria `automation_silent_released` com {skipId, via, minutes,
 * releasedAtMs} (só ids e números; sem texto).
 * Fila só onde o motor age (widget, distribuição ligada, org e conversa fora do
 * modo leads); senão a linha é marcada `unreleasable_*` e não é repetida.
 *
 * Só vira `released` o que teve efeito conferido depois da ação (dono IA ou
 * turno aberto; dono humano ou pendência na fila). Sem efeito, a linha volta.
 * A reserva grava `claimedAtMs`; reserva com mais de 5 min (processo caiu no
 * meio, devolução que falhou) é retomada na rodada seguinte, como no #399.
 */

import { Prisma } from "@prisma/client";
import { getLogger } from "@/lib/logger";
import { getOrgSettingOrDefault } from "@/lib/org-settings";
import { prismaBase } from "@/lib/prisma-base";
import { executeRawForOrg } from "@/lib/raw-sql/org-scoped";
import { withSystemContext } from "@/lib/webhook-context";
import { resolveV2AgentForConversation } from "@/services/ai-v2/agent-resolver";
import { onInboundMessageForAi, turnChannelOf } from "@/services/ai/turn-manager";
import { createConversationEvent } from "@/services/conversation-events";
import { canEngineAct } from "@/services/ai/stuck-inbound-distribution";
import { executeDistribution } from "@/services/distribution/engine";
import { getOrgDistributionModeFresh } from "@/services/distribution/mode";
import { ensureConversationInWaitingQueue } from "@/services/distribution/pending-shared";

const log = getLogger("automation.silent-release");

export const SILENT_RELEASE_MINUTES_KEY = "automation.silentReleaseMinutes";
/**
 * Padrão 10 min: não é preferência de produto, é correção de corretude contra
 * conversa órfã (cliente sem resposta para sempre). Desligado por padrão a
 * correção não valeria para ninguém. 10 min cobre com folga a execução inline
 * de um fluxo e o ciclo do sweeper de timeouts (30 s); org que não quer a
 * soltura grava "0".
 */
export const DEFAULT_SILENT_RELEASE_MINUTES = 10;
export const MAX_SILENT_RELEASE_MINUTES = 24 * 60;

export const SILENT_RELEASE_MAX_AI_AGE_KEY = "automation.silentReleaseMaxAiAgeMinutes";
/**
 * Padrão 60 min: resposta de IA horas depois da pergunta soa errada ao cliente;
 * acima disso a conversa vai para pessoas. "0" desliga o limite. Teto = janela
 * de consulta (48 h).
 */
export const DEFAULT_SILENT_RELEASE_MAX_AI_AGE_MINUTES = 60;
export const MAX_SILENT_RELEASE_MAX_AI_AGE_MINUTES = 48 * 60;
/** Folga entre `silentReleaseMinutes` e o limite de idade da IA (a soltura roda em ciclos). */
export const AI_AGE_SLACK_MINUTES = 30;

/** Limite efetivo: nunca abaixo de `minutes` + folga; 0 (sem limite) continua 0. */
export function effectiveMaxAiAgeMinutes(configured: number, minutes: number): number {
  if (configured <= 0) return 0;
  return Math.max(configured, minutes + AI_AGE_SLACK_MINUTES);
}

export const SILENT_REASON = "automation_consumed_silent";
export const RELEASING_REASON = "automation_silent_releasing";
/** Evento auditável: linha própria gravada quando a soltura conclui. */
export const RELEASED_REASON = "automation_silent_released";
/** Marca na linha original (sem mudar o motivo) de que a soltura já a tratou. */
const HANDLED_KEY = "handledAtMs";

/** Só olha skips das últimas 48 h: o que é mais velho já não é "agora" para o cliente. */
const LOOKBACK_MS = 48 * 60 * 60 * 1000;
/** Folga depois do `timeoutAt`: o sweeper de timeouts (30 s) ainda pode agir. */
const TIMEOUT_GRACE_MS = 5 * 60 * 1000;
const BATCH_PER_ORG = 50;
/** Reserva mais velha que isto é de processo que caiu: volta ao estado original. */
export const CLAIM_EXPIRY_MS = 5 * 60 * 1000;

export type SilentReleaseResult = { orgs: number; released: number; skipped: number; failed: number };
export type SilentReleaseVia = "ai" | "queue";

/** "0" desliga; ausente ou inválido cai no padrão; teto de 24 h. */
export function parseSilentReleaseMinutes(raw: unknown): number {
  if (raw === null || raw === undefined) return DEFAULT_SILENT_RELEASE_MINUTES;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return DEFAULT_SILENT_RELEASE_MINUTES;
  return Math.min(Number(text), MAX_SILENT_RELEASE_MINUTES);
}

/** "0" desliga o limite; ausente ou inválido cai no padrão; teto de 48 h. */
export function parseSilentReleaseMaxAiAgeMinutes(raw: unknown): number {
  if (raw === null || raw === undefined) return DEFAULT_SILENT_RELEASE_MAX_AI_AGE_MINUTES;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return DEFAULT_SILENT_RELEASE_MAX_AI_AGE_MINUTES;
  return Math.min(Number(text), MAX_SILENT_RELEASE_MAX_AI_AGE_MINUTES);
}

type Candidate = {
  skip_id: string;
  conversation_id: string;
  contact_id: string;
  message_id: string | null;
  skip_at: Date;
  inbound_at: Date;
  /** Contexto da automação que consumiu a mensagem (null em linha antiga, sem o dado). */
  context_id?: string | null;
  automation_id?: string | null;
};

async function readMinutes(organizationId: string): Promise<number> {
  try {
    return await withSystemContext(organizationId, async () =>
      parseSilentReleaseMinutes(await getOrgSettingOrDefault(SILENT_RELEASE_MINUTES_KEY, "")),
    );
  } catch (err) {
    log.warn(
      { organizationId, err: err instanceof Error ? err.message : String(err) },
      "[silent-release] configuração não lida; usa o padrão",
    );
    return DEFAULT_SILENT_RELEASE_MINUTES;
  }
}

async function readMaxAiAgeMinutes(organizationId: string): Promise<number> {
  try {
    return await withSystemContext(organizationId, async () =>
      parseSilentReleaseMaxAiAgeMinutes(await getOrgSettingOrDefault(SILENT_RELEASE_MAX_AI_AGE_KEY, "")),
    );
  } catch (err) {
    log.warn(
      { organizationId, err: err instanceof Error ? err.message : String(err) },
      "[silent-release] limite de idade da IA não lido; usa o padrão",
    );
    return DEFAULT_SILENT_RELEASE_MAX_AI_AGE_MINUTES;
  }
}

async function listOrgsWithRecentSilence(since: Date, organizationId?: string | null): Promise<string[]> {
  const rows = await prismaBase.aiInboundSkip.findMany({
    where: {
      // Reserva presa também conta: a org precisa ser visitada para retomá-la.
      reason: { in: [SILENT_REASON, RELEASING_REASON] },
      createdAt: { gt: since },
      ...(organizationId ? { organizationId } : {}),
    },
    distinct: ["organizationId"],
    select: { organizationId: true },
  });
  return rows.map((r) => r.organizationId);
}

async function listCandidates(organizationId: string, cutoff: Date, since: Date, now: Date): Promise<Candidate[]> {
  const graceCutoff = new Date(now.getTime() - TIMEOUT_GRACE_MS);
  // raw-sql-revisado: filtra por organizationId em todas as tabelas; compara colunas entre tabelas, o que o ORM não faz.
  return prismaBase.$queryRaw<Candidate[]>`
    SELECT s.id AS skip_id,
           c.id AS conversation_id,
           c."contactId" AS contact_id,
           s."messageId" AS message_id,
           s."createdAt" AS skip_at,
           COALESCE(mi."createdAt", s."createdAt") AS inbound_at,
           s.detail->>'contextId' AS context_id,
           s.detail->>'automationId' AS automation_id
    FROM ai_inbound_skips s
    JOIN conversations c ON c.id = s."conversationId" AND c."organizationId" = s."organizationId"
    LEFT JOIN messages mi ON mi.id = s."messageId" AND mi."conversationId" = c.id
    WHERE s."organizationId" = ${organizationId}::text
      AND s.reason = ${SILENT_REASON}::text
      AND s."createdAt" < ${cutoff}::timestamptz
      AND s."createdAt" > ${since}::timestamptz
      AND s.detail->>'handledAtMs' IS NULL
      AND c.status = 'OPEN'
      AND c."assignedToId" IS NULL
      AND c."contactId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM ai_inbound_skips s2
        WHERE s2."conversationId" = s."conversationId"
          AND s2.reason = ${SILENT_REASON}::text
          AND s2."createdAt" > s."createdAt"
      )
      AND NOT EXISTS (
        SELECT 1 FROM messages m
        WHERE m."conversationId" = c.id
          AND m.direction = 'out'
          AND COALESCE(m."isPrivate", false) = false
          AND m."messageType" <> 'note'
          AND m."createdAt" > COALESCE(mi."createdAt", s."createdAt")
      )
      AND NOT EXISTS (
        SELECT 1 FROM distribution_pending dp
        WHERE dp."organizationId" = c."organizationId"
          AND dp.status = 'PENDING'
          AND (dp."conversationId" = c.id OR dp."contactId" = c."contactId")
      )
      AND NOT EXISTS (
        SELECT 1 FROM automation_contexts ac
        WHERE ac."organizationId" = c."organizationId"
          AND ac."contactId" = c."contactId"
          AND ac.status IN ('RUNNING', 'PAUSED')
          AND ac."timeoutAt" IS NOT NULL
          AND ac."timeoutAt" > ${graceCutoff}::timestamptz
          AND (
            s.detail->>'contextId' IS NULL
            OR ac.id = s.detail->>'contextId'
            -- Contexto criado depois do inbound (transfer_automation): o skip é gravado
            -- depois do salesbot, então o contexto novo pode nascer antes do skip.
            OR ac."createdAt" >= COALESCE(mi."createdAt", s."createdAt")
          )
      )
    ORDER BY s."createdAt" ASC, s.id ASC
    LIMIT ${BATCH_PER_ORG};
  `;
}

/**
 * Reconfere logo antes de agir (a lista é uma foto): conversa ainda aberta,
 * sem dono, sem saída depois do inbound consumido, sem espera com prazo e
 * fora da fila.
 */
async function stillOrphan(organizationId: string, row: Candidate): Promise<boolean> {
  const hit = await prismaBase.conversation.findFirst({
    where: {
      id: row.conversation_id,
      organizationId,
      status: "OPEN",
      assignedToId: null,
      messages: {
        none: {
          direction: "out",
          messageType: { not: "note" },
          isPrivate: false,
          createdAt: { gt: row.inbound_at },
        },
      },
    },
    select: { id: true },
  });
  if (!hit) return false;
  const waiting = await prismaBase.automationContext.findFirst({
    where: {
      organizationId,
      contactId: row.contact_id,
      status: { in: ["RUNNING", "PAUSED"] },
      timeoutAt: { gt: new Date(Date.now() - TIMEOUT_GRACE_MS) },
      // Só a espera do contexto que consumiu a mensagem ou de contexto criado depois do inbound (o skip é gravado depois do salesbot); espera antiga alheia não adia.
      ...(row.context_id ? { OR: [{ id: row.context_id }, { createdAt: { gte: row.inbound_at } }] } : {}),
    },
    select: { id: true },
  });
  if (waiting) return false;
  const queued = await prismaBase.distributionPending.findFirst({
    where: {
      organizationId,
      status: "PENDING",
      OR: [{ conversationId: row.conversation_id }, { contactId: row.contact_id }],
    },
    select: { id: true },
  });
  return queued === null;
}

/** Devolve ao estado original as reservas vencidas (processo caiu ou devolução falhou). */
async function resumeStaleClaims(organizationId: string, since: Date, now: Date): Promise<number> {
  try {
    const res = await prismaBase.aiInboundSkip.updateMany({
      where: {
        organizationId,
        reason: RELEASING_REASON,
        createdAt: { gt: since },
        detail: { path: ["claimedAtMs"], lt: now.getTime() - CLAIM_EXPIRY_MS },
      },
      data: { reason: SILENT_REASON },
    });
    if (res.count > 0) {
      log.warn({ organizationId, lines: res.count }, "[silent-release] reservas vencidas retomadas");
    }
    return res.count;
  } catch (err) {
    log.warn(
      { organizationId, err: err instanceof Error ? err.message : String(err) },
      "[silent-release] não retomou reservas vencidas",
    );
    return 0;
  }
}

/** A IA assumiu de fato: dono é o agente, ou há turno aberto/rodado desde a soltura. */
async function aiTookOver(conversationId: string, organizationId: string, agentUserId: string, startedAt: Date) {
  const owned = await prismaBase.conversation.findFirst({
    where: { id: conversationId, organizationId, assignedToId: agentUserId },
    select: { id: true },
  });
  if (owned) return true;
  const turn = await prismaBase.conversationTurn.findFirst({
    where: {
      organizationId,
      conversationId,
      status: { in: ["RECEIVING", "STABILIZING", "READY", "PROCESSING", "COMPLETED"] },
      OR: [{ createdAt: { gte: startedAt } }, { lastMessageAt: { gte: startedAt } }],
    },
    select: { id: true },
  });
  return turn !== null;
}

/** A fila tem efeito: alguém virou dono ou há pendência aberta da conversa/contato. */
async function queueTookEffect(row: Candidate, organizationId: string): Promise<boolean> {
  const owned = await prismaBase.conversation.findFirst({
    where: { id: row.conversation_id, organizationId, assignedToId: { not: null } },
    select: { id: true },
  });
  if (owned) return true;
  const pending = await prismaBase.distributionPending.findFirst({
    where: {
      organizationId,
      status: "PENDING",
      OR: [{ conversationId: row.conversation_id }, { contactId: row.contact_id }],
    },
    select: { id: true },
  });
  return pending !== null;
}

/**
 * A fila só vale onde o motor age: widget e distribuição ligados, org fora do
 * modo leads e conversa/departamento fora do modo leads. Devolve o motivo do
 * bloqueio, ou `null` se pode enfileirar. Mesmas travas do inbound normal.
 */
async function queueBlockedReason(row: Candidate, organizationId: string): Promise<string | null> {
  if (!(await canEngineAct(organizationId))) return "engine_off";
  // Só o motor padrão ("smart") usa a fila de espera; qualquer outro modo tem distribuição própria.
  if ((await getOrgDistributionModeFresh()) !== "smart") return "org_other_mode";
  const route = await prismaBase.conversation.findUnique({
    where: { id: row.conversation_id },
    select: { routeMode: true, department: { select: { distributionMode: true } } },
  });
  if ((route?.routeMode ?? "smart") !== "smart" || (route?.department?.distributionMode ?? "smart") !== "smart") {
    return "conversation_other_mode";
  }
  return null;
}

async function releaseToQueue(row: Candidate, organizationId: string, departmentId: string | null): Promise<boolean> {
  const distribution = await executeDistribution({
    contactId: row.contact_id,
    conversationId: row.conversation_id,
    triggerSource: "AUTOMATION",
    departmentId,
  }).catch((err) => {
    log.warn(
      { conv: row.conversation_id, err: err instanceof Error ? err.message : String(err) },
      "[silent-release] distribuição falhou; vai para a fila de espera",
    );
    return null;
  });
  if (!distribution?.success) {
    await ensureConversationInWaitingQueue({
      conversationId: row.conversation_id,
      contactId: row.contact_id,
      triggerSource: "AUTOMATION",
    });
  }
  return queueTookEffect(row, organizationId);
}

type ReleaseResult = { via: SilentReleaseVia; aiSkipped?: "message_too_old" } | { blocked: string } | null;

/**
 * Solta a conversa (dentro do contexto da org): IA v2 do canal ou fila humana.
 * Devolve a via só se a ação teve efeito; `blocked` = o motor não pode agir
 * (não repete); `null` = nada mudou (a linha volta para nova tentativa).
 */
async function releaseConversation(
  row: Candidate,
  organizationId: string,
  opts: { now: Date; maxAiAgeMinutes: number },
): Promise<ReleaseResult> {
  const startedAt = new Date();
  const conv = await prismaBase.conversation.findUnique({
    where: { id: row.conversation_id },
    select: { departmentId: true, hasHumanReply: true, channelRef: { select: { type: true, provider: true } } },
  });
  // Fluxo roteou para um departamento, ou pessoa já respondeu: é da equipe, não da IA.
  const teamOwned = Boolean(conv?.departmentId) || conv?.hasHumanReply === true;
  // Mensagem velha demais: a IA responderia com horas de atraso; vai para pessoas.
  let tooOldForAi =
    opts.maxAiAgeMinutes > 0 && opts.now.getTime() - row.inbound_at.getTime() > opts.maxAiAgeMinutes * 60_000;
  let blocked: string | null | undefined;

  let lastInbound: { id: string; content: string | null } | null = null;
  let agent: Awaited<ReturnType<typeof resolveV2AgentForConversation>> = null;
  if (!teamOwned) {
    lastInbound = row.message_id
      ? await prismaBase.message.findFirst({
          where: { id: row.message_id, conversationId: row.conversation_id },
          select: { id: true, content: true },
        })
      : await prismaBase.message.findFirst({
          where: { conversationId: row.conversation_id, direction: "in" },
          orderBy: { createdAt: "desc" },
          select: { id: true, content: true },
        });
    agent = lastInbound ? await resolveV2AgentForConversation(row.conversation_id, { dryRun: true }) : null;
  }
  // `queueOnly`: conversa já passada para pessoas; a IA só mandaria o aviso de fila.
  const aiAvailable = Boolean(agent && !agent.queueOnly && lastInbound);
  // Mensagem velha, mas a fila não pode agir: deixar órfã é pior que responder com atraso.
  if (aiAvailable && tooOldForAi) {
    blocked = await queueBlockedReason(row, organizationId);
    if (blocked) {
      tooOldForAi = false;
      log.warn(
        { conv: row.conversation_id, why: blocked },
        "[silent-release] mensagem velha e fila bloqueada; IA responde com atraso",
      );
    }
  }

  if (aiAvailable && !tooOldForAi && agent && lastInbound) {
    try {
      await onInboundMessageForAi({
        organizationId,
        conversationId: row.conversation_id,
        contactId: row.contact_id,
        messageId: lastInbound.id,
        userMessage: lastInbound.content ?? "",
        channel: turnChannelOf(conv?.channelRef),
      });
    } catch (err) {
      log.warn(
        { conv: row.conversation_id, err: err instanceof Error ? err.message : String(err) },
        "[silent-release] IA falhou; cai para a fila",
      );
    }
    if (await aiTookOver(row.conversation_id, organizationId, agent.userId, startedAt)) return { via: "ai" };
    log.warn({ conv: row.conversation_id }, "[silent-release] IA não assumiu; cai para a fila");
  }

  if (blocked === undefined) blocked = await queueBlockedReason(row, organizationId);
  if (blocked) return { blocked };
  if (!(await releaseToQueue(row, organizationId, conv?.departmentId ?? null))) return null;
  // `aiSkipped` só quando havia IA para responder e a idade a impediu.
  return tooOldForAi && aiAvailable ? { via: "queue", aiSkipped: "message_too_old" } : { via: "queue" };
}

type SkipLine = { id: string; detail: Record<string, unknown> };

function asDetail(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

/** Reescreve cada linha reservada (detalhe original preservado) e devolve o estado/marca pedidos. */
async function settleLines(
  lines: SkipLine[],
  patch: Record<string, unknown> | null,
): Promise<void> {
  for (const line of lines) {
    const detail = { ...line.detail };
    delete detail.claimedAtMs;
    await prismaBase.aiInboundSkip
      .updateMany({
        where: { id: { in: [line.id] }, reason: RELEASING_REASON },
        data: { reason: SILENT_REASON, detail: { ...detail, ...(patch ?? {}) } as Prisma.InputJsonObject },
      })
      .catch((err) => {
        // A reserva vence sozinha (CLAIM_EXPIRY_MS) e é retomada na rodada seguinte.
        log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "[silent-release] devolução da reserva falhou; vence sozinha",
        );
        return null;
      });
  }
}

type Outcome = "released" | "skipped" | "failed";

async function processCandidate(
  organizationId: string,
  row: Candidate,
  minutes: number,
  opts: { now: Date; maxAiAgeMinutes: number },
): Promise<Outcome> {
  // Reserva atômica, linha a linha, das linhas de silêncio da conversa até a mais nova.
  // Duas réplicas na mesma conversa: só uma enxerga as linhas ainda no estado original.
  const siblings = await prismaBase.aiInboundSkip.findMany({
    where: {
      organizationId,
      conversationId: row.conversation_id,
      reason: SILENT_REASON,
      createdAt: { lte: row.skip_at },
    },
    select: { id: true, detail: true },
  });
  const claimed: SkipLine[] = [];
  for (const sib of siblings) {
    const detail = asDetail(sib.detail);
    if (detail[HANDLED_KEY] !== undefined) continue; // já tratada por uma rodada anterior
    // Atômico e condicionado ao estado ATUAL: a leitura acima pode estar velha (réplica
    // atrasada); linha já liquidada por outra réplica (`handledAtMs` gravado) não é reservada,
    // nem tem a marca de auditoria apagada.
    // raw-sql-revisado: filtra por organizationId e id; `handledAtMs` nulo no JSON não é expressável no ORM (path ausente vira NULL).
    const count = await executeRawForOrg(
      prismaBase,
      organizationId,
      Prisma.sql`
        UPDATE ai_inbound_skips
        SET reason = ${RELEASING_REASON}::text,
            detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('claimedAtMs', ${Date.now()}::bigint)
        WHERE id = ${sib.id}::text
          AND "organizationId" = ${organizationId}::text
          AND reason = ${SILENT_REASON}::text
          AND detail->>'handledAtMs' IS NULL
      `,
    );
    if (count > 0) claimed.push({ id: sib.id, detail });
  }
  if (claimed.length === 0) return "skipped";

  try {
    const result = await withSystemContext(organizationId, async () => {
      if (!(await stillOrphan(organizationId, row))) return null;
      return releaseConversation(row, organizationId, opts);
    });
    if (result === null) {
      await settleLines(claimed, null);
      return "skipped";
    }
    const nowMs = Date.now();
    if ("blocked" in result) {
      // Motor parado ou modo leads: não é fila de verdade. Marca o motivo e não repete.
      await settleLines(claimed, { [HANDLED_KEY]: nowMs, handled: `unreleasable_${result.blocked}` });
      log.warn(
        { event: "automation_silent_unreleasable", organizationId, conversationId: row.conversation_id, why: result.blocked },
        "[silent-release] motor não pode agir; conversa segue sem soltura",
      );
      return "skipped";
    }
    // Backlog: o silêncio pode ter horas; o texto diz o tempo real, não o limite configurado.
    const silentFor = Math.max(minutes, Math.round((opts.now.getTime() - row.skip_at.getTime()) / 60_000));
    await withSystemContext(organizationId, () =>
      createConversationEvent({
        conversationId: row.conversation_id,
        action: "transferencia",
        text:
          result.via === "ai"
            ? `Automação consumiu a mensagem em silêncio há ${silentFor} min: conversa devolvida ao agente de IA`
            : result.aiSkipped === "message_too_old"
              ? `Automação consumiu a mensagem em silêncio há ${silentFor} min: conversa enviada para a fila da equipe (mensagem do cliente com mais de ${opts.maxAiAgeMinutes} min, a IA não responde)`
              : `Automação consumiu a mensagem em silêncio há ${silentFor} min: conversa enviada para a fila da equipe`,
        actor: "Automação",
        authorType: "bot",
        dedupeStartsWith: ["Automação consumiu a mensagem em silêncio"],
        dedupeWindowMs: 10 * 60 * 1000,
      }),
    ).catch(() => null);
    // O sinal original (motivo e detalhe) fica intacto: só ganha a marca da soltura.
    await settleLines(claimed, {
      [HANDLED_KEY]: nowMs,
      handled: "released",
      via: result.via,
      minutes,
      ...(result.aiSkipped ? { aiSkipped: result.aiSkipped } : {}),
    });
    // Evento auditável próprio, com a hora da soltura (a tabela não tem updatedAt).
    await prismaBase.aiInboundSkip
      .create({
        data: {
          organizationId,
          conversationId: row.conversation_id,
          contactId: row.contact_id,
          messageId: row.message_id,
          reason: RELEASED_REASON,
          detail: {
            skipId: row.skip_id,
            via: result.via,
            minutes,
            releasedAtMs: nowMs,
            ...(result.aiSkipped ? { aiSkipped: result.aiSkipped, maxAiAgeMinutes: opts.maxAiAgeMinutes } : {}),
          },
        },
      })
      .catch(() => null);
    log.warn(
      { event: RELEASED_REASON, organizationId, conversationId: row.conversation_id, via: result.via, minutes },
      `[silent-release] ${RELEASED_REASON}`,
    );
    return "released";
  } catch (err) {
    await settleLines(claimed, null);
    log.error(
      { conv: row.conversation_id, err: err instanceof Error ? err.message : String(err) },
      "[silent-release] falha ao soltar a conversa",
    );
    return "failed";
  }
}

export async function releaseSilentAutomationConversations(
  opts: { now?: Date; organizationId?: string | null; apply?: boolean } = {},
): Promise<SilentReleaseResult> {
  const now = opts.now ?? new Date();
  const apply = opts.apply ?? true;
  const out: SilentReleaseResult = { orgs: 0, released: 0, skipped: 0, failed: 0 };
  const since = new Date(now.getTime() - LOOKBACK_MS);

  for (const organizationId of await listOrgsWithRecentSilence(since, opts.organizationId)) {
    const minutes = await readMinutes(organizationId);
    if (minutes <= 0) continue;
    out.orgs++;
    const configuredMaxAge = await readMaxAiAgeMinutes(organizationId);
    const maxAiAgeMinutes = effectiveMaxAiAgeMinutes(configuredMaxAge, minutes);
    if (maxAiAgeMinutes !== configuredMaxAge) {
      log.warn(
        { organizationId, configured: configuredMaxAge, effective: maxAiAgeMinutes, silentReleaseMinutes: minutes },
        "[silent-release] limite de idade da IA abaixo de silentReleaseMinutes + folga; usa o efetivo",
      );
    }
    const cutoff = new Date(now.getTime() - minutes * 60_000);
    if (apply) await resumeStaleClaims(organizationId, since, now);
    const rows = await listCandidates(organizationId, cutoff, since, now);
    if (!apply) {
      out.released += rows.length;
      continue;
    }
    for (const row of rows) {
      const outcome = await processCandidate(organizationId, row, minutes, { now, maxAiAgeMinutes });
      out[outcome]++;
    }
  }
  if (apply && (out.released > 0 || out.failed > 0)) log.info(out, "[silent-release] resumo");
  return out;
}
