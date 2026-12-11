/**
 * Inatividade do cliente no agente v2 ("Começo e fim › Cliente sem
 * responder"): depois da última mensagem do agente, até três lembretes e o
 * encerramento. O worker de inatividade do v1 ignora agentes v2 de
 * propósito; sem isto a config existia e nada acontecia — "encerro em 30
 * minutos" e o atendimento seguia aberto.
 * Nenhum domínio de cliente.
 */

import { firstNameOf, greetingFirstNameOnly, isPlaceholderContactName } from "@/lib/ai-v2/contact-privacy";
import { prismaBase } from "@/lib/prisma-base";
import { normalizeV2Config } from "@/lib/ai-v2/config";
import { buildVariableMap, defaultFormatter, renderMessage } from "@/lib/ai-v2/message-render";
import type { V2AgentConfig, V2FollowUpStep, V2InactivityConfig, V2Theme } from "@/lib/ai-v2/types";
import { getLogger } from "@/lib/logger";
import { isOptOut } from "./agenda";
import { evaluateObjective, gateReason } from "./objective-gate";
import { findObjective } from "./objective-facts";
import { recordCompletionObserved, recordObjectiveDecision } from "./objective-decisions";
import { VOICE_UNCERTAIN_FINAL_MS } from "./voice-delivery-state";
import { asksClient, classifyReply, replyEndingPhrases, withoutReplyEndings } from "./reply-ending";

const log = getLogger("ai-v2.inactivity");

export const NUDGE_MESSAGE_DEFAULT = "Ainda está por aí? Se precisar de algo, é só me responder.";
/** Lembrete depois de um passo a passo. */
export const FOLLOWUP_PROCEDURE_DEFAULT = "Conseguiu fazer? Se travou em algum passo, me conta qual que eu te ajudo.";
/** Lembrete depois de uma pergunta do agente. */
export const FOLLOWUP_QUESTION_DEFAULT = "Ainda está por aí? Fico no aguardo da sua resposta para continuar.";

const MINUTE = 60 * 1000;

/**
 * Depois da mensagem de encerramento: etapa de perdido + motivo, se a config
 * deste agente pedir. Falha aqui não impede o encerramento da conversa.
 */
async function loseIdleDeal(
  config: V2AgentConfig,
  dealId: string | null,
  contactId: string | null,
): Promise<{ stageId: string; lostReason?: string } | null> {
  const cfg = config.inactivity?.lostDeal;
  if (!cfg?.enabled || !cfg.stageId || !dealId) return null;
  try {
    const { prisma } = await import("@/lib/prisma");
    const { updateDeal } = await import("@/services/deals");
    const stage = await prisma.stage.findUnique({
      where: { id: cfg.stageId },
      select: { isLost: true },
    });
    if (!stage?.isLost) return null;
    let lostReason: string | undefined;
    if (cfg.reasonId) {
      const reason = await prisma.lossReason.findFirst({
        where: { id: cfg.reasonId, isActive: true },
        select: { label: true },
      });
      const label = reason?.label?.trim();
      if (label) lostReason = label;
    }
    const before = await prisma.deal.findUnique({
      where: { id: dealId },
      select: { stageId: true, contactId: true },
    });
    await updateDeal(dealId, { stageId: cfg.stageId, ...(lostReason ? { lostReason } : {}) });
    if (before?.stageId !== cfg.stageId) {
      const { notifyDealStageChanged } = await import("@/services/automation-triggers");
      void notifyDealStageChanged(dealId, before?.stageId, cfg.stageId, {
        contactId: contactId ?? before?.contactId,
        depth: 0,
      });
    }
    return { stageId: cfg.stageId, ...(lostReason ? { lostReason } : {}) };
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : err, dealId },
      "[ai-v2 inatividade] não moveu o negócio para perdido",
    );
    return null;
  }
}
const WINDOW_24H = 24 * 60 * MINUTE;

export type V2IdleKind = "procedure" | "question" | "other";

/**
 * Lembretes valendo, em ordem de prazo, até 3, só os que saem antes do
 * encerramento. Sem lista, o aviso único antigo (`nudgeAfter`) é o lembrete.
 */
/**
 * Regra de "cliente sem responder" que vale na conversa: a do assunto (se ele
 * tiver lembretes ou prazo próprios) por cima da do agente. Lembretes do
 * assunto substituem os do agente, inclusive o aviso único antigo.
 */
export function effectiveInactivity(
  base: V2InactivityConfig | undefined,
  theme: Pick<V2Theme, "idle"> | null | undefined,
): V2InactivityConfig | undefined {
  const idle = theme?.idle;
  if (!base || !idle) return base;
  const steps = (idle.followUps ?? []).filter((st) => st && st.after > 0);
  if (steps.length === 0 && !idle.closeAfter) return base;
  return {
    ...base,
    ...(steps.length > 0 ? { followUps: steps, nudgeAfter: 0 } : {}),
    ...(idle.closeAfter ? { closeAfter: idle.closeAfter } : {}),
  };
}

export function followUpSteps(cfg: V2InactivityConfig | undefined): V2FollowUpStep[] {
  if (!cfg) return [];
  const closeAfter = Math.max(0, cfg.closeAfter ?? 0);
  const list = (cfg.followUps ?? []).filter((s) => s && s.after > 0);
  const steps = list.length > 0
    ? list
    : (cfg.nudgeAfter ?? 0) > 0
      ? [{ after: cfg.nudgeAfter as number, mode: "fixed" as const, ...(cfg.nudgeMessage ? { message: cfg.nudgeMessage } : {}) }]
      : [];
  return [...steps]
    .sort((a, b) => a.after - b.after)
    .filter((s) => closeAfter === 0 || s.after < closeAfter)
    .slice(0, 3);
}

/** De que tipo foi a última mensagem do agente (sem a frase de fecho). */
export function idleKindOf(text: string | null | undefined, config: Pick<V2AgentConfig, "replyEnding" | "themes">): V2IdleKind {
  const t = (text ?? "").trim();
  if (!t) return "other";
  if (classifyReply(t) === "procedure") return "procedure";
  const core = withoutReplyEndings(t, replyEndingPhrases(config));
  return core && asksClient(core) ? "question" : "other";
}

export type V2IdleDecision = { action: "followup"; index: number } | { action: "close" } | { action: "none" };

/**
 * O que fazer com a conversa parada. Prazos em minutos desde `anchorAt` (a
 * última mensagem do agente que não é lembrete). Depois de um lembrete, o
 * encerramento ainda dá ao cliente o intervalo que faltava entre ele e o
 * encerramento. Fora da janela de 24h do WhatsApp não há lembrete (a Meta
 * não entrega), só o encerramento.
 */
export function decideV2Idle(args: {
  inactivity: V2InactivityConfig | undefined;
  anchorAt: Date;
  /** Lembretes já mandados desde `anchorAt`. */
  sent: number;
  lastFollowUpAt: Date | null;
  lastInboundAt: Date | null;
  now: Date;
}): V2IdleDecision {
  const cfg = args.inactivity;
  if (!cfg?.enabled) return { action: "none" };
  const steps = followUpSteps(cfg);
  const closeAfter = Math.max(0, cfg.closeAfter ?? 0);
  const age = (args.now.getTime() - args.anchorAt.getTime()) / MINUTE;
  const sent = Math.min(args.sent, steps.length);
  if (closeAfter > 0 && age >= closeAfter) {
    if (!args.lastFollowUpAt || sent === 0) return { action: "close" };
    const sinceLast = (args.now.getTime() - args.lastFollowUpAt.getTime()) / MINUTE;
    const gap = Math.max(1, closeAfter - steps[sent - 1].after);
    if (sinceLast >= gap) return { action: "close" };
  }
  const canText = !!args.lastInboundAt && args.now.getTime() - args.lastInboundAt.getTime() < WINDOW_24H;
  const next = steps[sent];
  if (next && age >= next.after && canText) return { action: "followup", index: sent };
  return { action: "none" };
}

/** Texto fixo do lembrete (modos "fixo" e "conforme a última mensagem"). */
export function followUpFixedText(step: V2FollowUpStep, kind: V2IdleKind): string {
  if (step.mode === "by_reply" || step.mode === "generated") {
    if (kind === "procedure") return step.procedureMessage?.trim() || FOLLOWUP_PROCEDURE_DEFAULT;
    if (kind === "question") return step.questionMessage?.trim() || FOLLOWUP_QUESTION_DEFAULT;
  }
  return step.message?.trim() || NUDGE_MESSAGE_DEFAULT;
}

/**
 * Lembrete escrito pelo agente vale só se for curto e sem dado: número, data,
 * valor ou link seriam afirmação sem conferência.
 */
export function acceptableGeneratedFollowUp(text: string | null | undefined): string | null {
  const t = (text ?? "").trim().replace(/^["“]|["”]$/g, "").trim();
  if (!t || t.length > 280) return null;
  if (/\d|https?:\/\/|www\./i.test(t)) return null;
  // "@" = e-mail do histórico (privacidade): cai no texto fixo, que usa só o primeiro nome.
  if (t.includes("@")) return null;
  return t;
}

const FOLLOWUP_WRITER_SYSTEM = [
  "Você escreve UMA mensagem curta de acompanhamento para um cliente que parou de responder num atendimento por mensagem.",
  "Até 2 frases, no tom do atendente. Retome o ponto em que a conversa parou: se o atendente mandou passos, pergunte se o cliente conseguiu; se fez uma pergunta, retome a pergunta; se respondeu uma dúvida, pergunte se ficou claro.",
  "Não traga informação nova, não cite números, datas, valores, prazos ou links, não prometa nada e não se despeça.",
  "Responda só com o texto da mensagem.",
].join(" ");

type IdleRow = {
  conversation_id: string;
  organization_id: string;
  contact_id: string;
  contact_name: string | null;
  assigned_to_id: string;
  agent_config_id: string;
  simple_config: unknown;
  channel_kind: "meta" | "baileys";
  theme_id: string | null;
  deal_id: string | null;
  /** Negócio escolhido na conversa (`selectedDealId`): o objetivo só lê este, nunca o "mais recente". */
  selected_deal_id?: string | null;
  /** Estado da entrega de voz (incerta enquanto o áudio não tem desfecho): sem lembrete nesse tempo. */
  voice_delivery?: { state?: string; since?: string } | null;
  last_out_content: string | null;
  last_out_at: Date;
  last_inbound_at: Date | null;
  /** Texto da última mensagem do cliente (não privada): pedido para parar não recebe lembrete. */
  last_in_content?: string | null;
  idle_follow_up?: { anchorAt?: string; sent?: number; lastAt?: string; kind?: V2IdleKind; text?: string; claim?: IdleClaim } | null;
  /**
   * Primeira mensagem do agente depois da última do cliente. Se o agente está
   * falando sozinho há mais que o prazo do primeiro lembrete, a última
   * mensagem só pode ser lembrete — mesmo que o texto não seja reconhecido.
   */
  first_out_since_inbound?: Date | null;
  has_state?: boolean;
  /** Ticket novo depois de um encerramento: o agente perguntou se é algo novo e espera. */
  post_close_asked?: boolean;
  /** Agenda do v2: há retomada/passo de régua aberto para a conversa. */
  agenda_open?: boolean;
  /** Agenda do v2: a última mensagem saiu da agenda (pelo id gravado). */
  last_out_is_agenda?: boolean;
};

/**
 * Reserva da conversa gravada ANTES de enviar (incidente 10/12): quem não
 * consegue gravá-la não envia. Fica dentro de `idleFollowUp`, sem mexer nos
 * campos que `idleProgress` lê; `saveProgress` a apaga quando o envio dá certo.
 */
type IdleClaim = {
  at: string;
  token: string;
  step: string;
  /** Quantas vezes esta etapa foi reservada (1 = envio original; 2 = a única nova tentativa). */
  attempts?: number;
  /** O texto desta etapa já saiu: a nova tentativa só conclui (encerra/transfere), sem reenviar. */
  textSent?: boolean;
};

/** Envio original + no máximo uma nova tentativa. */
const MAX_SEND_ATTEMPTS = 2;

/** Reserva sem desfecho (envio falhou ou ainda em andamento): só reabre depois disto. */
const CLAIM_RETRY_MS = 5 * MINUTE;
// Sem estado no banco não há contador de tentativas: a reserva dura o dia todo (sem nova tentativa).
const NO_STATE_CLAIM_TTL_SEC = 24 * 60 * 60;

/** Conversas com envio em andamento neste processo (cobre conversa sem estado gravado). */
const inFlightConversations = new Set<string>();

const db = prismaBase as unknown as {
  $queryRawUnsafe: <T = unknown>(q: string, ...v: unknown[]) => Promise<T>;
  $executeRawUnsafe?: (q: string, ...v: unknown[]) => Promise<number>;
};

/**
 * Conversas de agentes v2 com inatividade ligada, abertas, sem resposta de
 * pessoa, com o agente como último a falar e já no prazo mínimo (o menor
 * entre o primeiro lembrete e o encerramento). Fica de fora quem está na fila
 * ou encerrado.
 */
async function listIdleV2(now: Date, withAgenda = false): Promise<IdleRow[]> {
  // Colunas da agenda só com a tabela no banco (código no ar antes da migration).
  const agendaCols = withAgenda
    ? `EXISTS (SELECT 1 FROM "ai_v2_scheduled_sends" x
                WHERE x."conversationId" = c."id" AND x."status" IN ('PENDING','SENDING')) AS agenda_open,
       EXISTS (SELECT 1 FROM "ai_v2_scheduled_sends" x
                WHERE x."conversationId" = c."id" AND x."sentMessageId" = last_out."id") AS last_out_is_agenda,`
    : "";
  return db.$queryRawUnsafe<IdleRow[]>(
    `SELECT c."id" AS conversation_id, c."organizationId" AS organization_id, c."contactId" AS contact_id,
            ct."name" AS contact_name, c."assignedToId" AS assigned_to_id, a."id" AS agent_config_id,
            a."simpleConfig" AS simple_config,
            CASE WHEN ch."provider" = 'BAILEYS_MD' THEN 'baileys' ELSE 'meta' END AS channel_kind,
            s."themeId" AS theme_id,
            s."selectedDealId" AS selected_deal_id,
            COALESCE(s."selectedDealId", (
              SELECT d."id" FROM "deals" d
               WHERE d."contactId" = c."contactId" AND d."status" <> 'LOST'
               ORDER BY d."updatedAt" DESC LIMIT 1
            )) AS deal_id,
            last_out."content" AS last_out_content, last_out."createdAt" AS last_out_at,
            c."lastInboundAt" AS last_inbound_at,
            (SELECT m3."content" FROM "messages" m3
              WHERE m3."conversationId" = c."id" AND m3."direction" = 'in'
                AND COALESCE(m3."isPrivate", false) = false
              ORDER BY m3."createdAt" DESC LIMIT 1) AS last_in_content,
            (SELECT MIN(m2."createdAt") FROM "messages" m2
              WHERE m2."conversationId" = c."id" AND m2."direction" = 'out'
                AND COALESCE(m2."isPrivate", false) = false AND m2."messageType" <> 'note'
                AND m2."aiAgentUserId" = c."assignedToId"
                AND c."lastInboundAt" IS NOT NULL AND m2."createdAt" > c."lastInboundAt") AS first_out_since_inbound,
            s."counters"->'idleFollowUp' AS idle_follow_up,
            s."counters"->'voiceDelivery' AS voice_delivery,
            ${agendaCols}
            (s."id" IS NOT NULL) AS has_state,
            (s."stage" = 'closed' AND s."counters"->>'postCloseAsked' = 'true') AS post_close_asked
       FROM "conversations" c
       JOIN "users" u ON u."id" = c."assignedToId" AND u."type" = 'AI'
       JOIN "ai_agent_configs" a ON a."userId" = u."id" AND a."active" = true AND a."engine" = 'simple'
       LEFT JOIN "contacts" ct ON ct."id" = c."contactId"
       LEFT JOIN "channels" ch ON ch."id" = c."channelId"
       LEFT JOIN "ai_simple_conversation_states" s ON s."conversationId" = c."id"
       JOIN LATERAL (
         SELECT m."id", m."content", m."createdAt", m."aiAgentUserId" FROM "messages" m
          WHERE m."conversationId" = c."id" AND m."direction" = 'out'
            AND COALESCE(m."isPrivate", false) = false AND m."messageType" <> 'note'
          ORDER BY m."createdAt" DESC LIMIT 1
       ) last_out ON true
      WHERE c."status" = 'OPEN'
        -- A última mensagem enviada é do próprio agente: o timer dele vale.
        -- Pessoa que falou antes no ticket (hasHumanReply) não segura o
        -- encerramento quando a IA voltou a atender e prometeu encerrar; se a
        -- última foi de uma pessoa ou de um fluxo, não encerra.
        AND last_out."aiAgentUserId" = c."assignedToId"
        AND (a."simpleConfig"->'inactivity'->>'enabled') = 'true'
        -- Encerrado fica de fora, menos o ticket novo em que o agente perguntou
        -- "é algo novo?" e o cliente não respondeu: ele ficava aberto para sempre.
        AND (s."id" IS NULL OR (s."owner" <> 'pessoa' AND (s."stage" <> 'closed' OR s."counters"->>'postCloseAsked' = 'true')))
        AND (c."lastInboundAt" IS NULL OR c."lastInboundAt" <= last_out."createdAt")
        AND last_out."createdAt" < $1::timestamptz - make_interval(mins => LEAST(
              COALESCE(NULLIF((a."simpleConfig"->'inactivity'->'followUps'->0->>'after')::int, 0), 1000000),
              COALESCE(NULLIF((a."simpleConfig"->'inactivity'->>'nudgeAfter')::int, 0), 1000000),
              COALESCE(NULLIF((a."simpleConfig"->'inactivity'->>'closeAfter')::int, 0), 1000000),
              -- Assunto com lembretes ou prazo próprios (menor de todos).
              COALESCE((SELECT MIN(NULLIF((f->>'after')::int, 0))
                          FROM jsonb_array_elements(COALESCE(a."simpleConfig"->'themes', '[]'::jsonb)) t,
                               jsonb_array_elements(COALESCE(t->'idle'->'followUps', '[]'::jsonb)) f), 1000000),
              COALESCE((SELECT MIN(NULLIF((t->'idle'->>'closeAfter')::int, 0))
                          FROM jsonb_array_elements(COALESCE(a."simpleConfig"->'themes', '[]'::jsonb)) t), 1000000)))
      ORDER BY last_out."createdAt" ASC
      LIMIT 300`,
    now,
  );
}

function autonomy(config: V2AgentConfig): "AUTONOMOUS" | "DRAFT" {
  return config.autonomyMode === "auto" ? "AUTONOMOUS" : "DRAFT";
}

/** Texto comparável: sem diferença de espaço, quebra de linha ou maiúscula. */
function normText(t: string | null | undefined): string {
  return (t ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * A última mensagem enviada é este lembrete? Vale o texto inteiro ou o fim
 * dele (lembrete que saiu em balões: a última mensagem é o último balão).
 */
function isSameFollowUp(followUp: string | null | undefined, lastOut: string | null | undefined): boolean {
  const a = normText(followUp);
  const b = normText(lastOut);
  if (!a || !b) return false;
  return a === b || (b.length >= 12 && a.endsWith(b));
}

/** Todos os textos fixos que um lembrete pode ter (qualquer modo e tipo). */
function fixedTextsOf(step: V2FollowUpStep): string[] {
  return [...new Set((["other", "question", "procedure"] as const).map((k) => followUpFixedText(step, k)))];
}

/**
 * De onde contam os prazos. A última mensagem enviada é lembrete quando:
 * 1. bate com o registro gravado na passada que o mandou (pela hora ou pelo
 *    texto — a mensagem pode ser gravada segundos depois do registro);
 * 2. o texto é um dos lembretes configurados (conversa sem estado gravado);
 * 3. o agente já fala sozinho, sem resposta do cliente, há mais que o prazo
 *    do primeiro lembrete (lembrete escrito pelo agente, com variável ou em
 *    balões — texto que não dá para reconhecer).
 * Sem nada disso, a última mensagem é nova e a contagem recomeça dela. Antes
 * só valiam a hora exata do registro e o texto do lembrete "fixo": o
 * lembrete "depois de uma pergunta" sem registro recomeçava a contagem a cada
 * envio e virava um loop (10–12/11).
 */
export function idleProgress(
  row: Pick<IdleRow, "idle_follow_up" | "last_out_at" | "last_out_content"> &
    Partial<Pick<IdleRow, "last_inbound_at" | "first_out_since_inbound">>,
  config: V2AgentConfig,
): {
  anchorAt: Date;
  sent: number;
  lastFollowUpAt: Date | null;
  kind: V2IdleKind;
} {
  const lastOutAt = new Date(row.last_out_at);
  const lastInboundAt = row.last_inbound_at ? new Date(row.last_inbound_at) : null;
  const f = row.idle_follow_up;
  if (f?.anchorAt && f.lastAt) {
    const savedAt = new Date(f.lastAt);
    const sameTime = Math.abs(savedAt.getTime() - lastOutAt.getTime()) < 5000;
    // Registro de um atendimento anterior (cliente escreveu depois) não vale,
    // mesmo com o mesmo texto de lembrete.
    const current = !lastInboundAt || savedAt.getTime() >= lastInboundAt.getTime() - 5000;
    const sameText = current && !!f.text && isSameFollowUp(f.text, row.last_out_content)
      && lastOutAt.getTime() >= new Date(f.anchorAt).getTime();
    if (sameTime || sameText) {
      return {
        anchorAt: new Date(f.anchorAt),
        sent: Math.max(0, f.sent ?? 0),
        lastFollowUpAt: sameTime ? savedAt : lastOutAt,
        kind: f.kind ?? "other",
      };
    }
  }
  const steps = followUpSteps(config.inactivity);
  const lastText = (row.last_out_content ?? "").trim();
  const idx = lastText ? steps.findIndex((s) => fixedTextsOf(s).some((t) => isSameFollowUp(t, lastText))) : -1;
  if (idx >= 0) {
    const anchorAt = new Date(lastOutAt.getTime() - steps[idx].after * MINUTE);
    return { anchorAt, sent: idx + 1, lastFollowUpAt: lastOutAt, kind: "other" };
  }
  const firstOut = row.first_out_since_inbound ? new Date(row.first_out_since_inbound) : null;
  if (firstOut && steps.length > 0) {
    const talkingAlone = (lastOutAt.getTime() - firstOut.getTime()) / MINUTE;
    if (talkingAlone >= steps[0].after - 1) {
      const sent = Math.min(steps.length, Math.max(1, steps.filter((s) => s.after <= talkingAlone + 1).length));
      return { anchorAt: firstOut, sent, lastFollowUpAt: lastOutAt, kind: "other" };
    }
  }
  return { anchorAt: lastOutAt, sent: 0, lastFollowUpAt: null, kind: idleKindOf(row.last_out_content, config) };
}

/** Lembrete escrito pelo agente a partir das últimas mensagens; null = usa o texto fixo. */
async function writeFollowUp(config: V2AgentConfig, agentConfigId: string, conversationId: string): Promise<string | null> {
  try {
    const { tryGetAgentApiKey } = await import("@/services/ai/agent-key");
    const apiKey = await tryGetAgentApiKey(agentConfigId).catch(() => null);
    if (!apiKey) return null;
    const rows = await db.$queryRawUnsafe<Array<{ direction: string; content: string | null }>>(
      `SELECT m."direction", m."content" FROM "messages" m
        WHERE m."conversationId" = $1 AND COALESCE(m."isPrivate", false) = false AND m."messageType" <> 'note'
        ORDER BY m."createdAt" DESC LIMIT 8`,
      conversationId,
    );
    const history = rows.reverse().filter((r) => r.content?.trim())
      .map((r) => `${r.direction === "out" ? "Atendente" : "Cliente"}: ${String(r.content).slice(0, 500)}`).join("\n");
    if (!history) return null;
    const { generateWithTools } = await import("@/services/ai/provider");
    const { v2FastAuxModel } = await import("@/lib/ai-v2/models");
    const res = await generateWithTools({
      model: v2FastAuxModel(config.model),
      apiKey,
      system: `${FOLLOWUP_WRITER_SYSTEM}${config.tone ? ` Tom do atendente: ${config.tone}.` : ""}`,
      messages: [{ role: "user", content: `Conversa:\n${history}` }] as never,
      temperature: 0.3,
      maxOutputTokens: 120,
      maxSteps: 1,
    });
    return acceptableGeneratedFollowUp(res.text);
  } catch {
    return null;
  }
}

/** Uma régua de follow-up do agente vale para a etapa do negócio desta conversa? */
async function followUpSequenceCovers(config: V2AgentConfig, dealId: string | null): Promise<boolean> {
  if (!dealId || (config.followUpSequences ?? []).length === 0) return false;
  try {
    const [deal] = await db.$queryRawUnsafe<Array<{ stage_id: string | null; stage_name: string | null; pipeline_name: string | null; status: string | null }>>(
      `SELECT d."stageId" AS stage_id, st."name" AS stage_name, p."name" AS pipeline_name, d."status"::text AS status
         FROM "deals" d
         LEFT JOIN "stages" st ON st."id" = d."stageId"
         LEFT JOIN "pipelines" p ON p."id" = st."pipelineId"
        WHERE d."id" = $1`,
      dealId,
    );
    if (!deal || deal.status !== "OPEN") return false;
    const { matchSequence } = await import("./agenda");
    return matchSequence(config, { stageId: deal.stage_id, stageName: deal.stage_name, pipelineName: deal.pipeline_name }) != null;
  } catch {
    return false;
  }
}

/**
 * Reconferência logo antes do lembrete (o texto escrito pelo modelo leva
 * segundos): o cliente escreveu depois do retrato? pediu para parar? O
 * objetivo mudou? `null` = pode enviar.
 */
async function idlePresendChanged(row: IdleRow, config: V2AgentConfig): Promise<"client_replied" | "opt_out" | null> {
  // raw-sql-revisado: relê só a data e o texto da última entrada da própria conversa (id da linha) para decidir; o texto não é registrado.
  const [cur] = await db.$queryRawUnsafe<Array<{ last_inbound_at: Date | null; last_in_content: string | null }>>(
    `SELECT c."lastInboundAt" AS last_inbound_at,
            (SELECT m3."content" FROM "messages" m3
              WHERE m3."conversationId" = c."id" AND m3."direction" = 'in' AND COALESCE(m3."isPrivate", false) = false
              ORDER BY m3."createdAt" DESC LIMIT 1) AS last_in_content
       FROM "conversations" c WHERE c."id" = $1 AND c."organizationId" = $2`,
    row.conversation_id,
    row.organization_id,
  );
  if (!cur) return null;
  const was = row.last_inbound_at ? new Date(row.last_inbound_at).getTime() : 0;
  const now = cur.last_inbound_at ? new Date(cur.last_inbound_at).getTime() : 0;
  if (now <= was) return null;
  return isOptOut(cur.last_in_content, config.autoSend?.optOutTerms) ? "opt_out" : "client_replied";
}

/** Silêncio depois de mensagem de automação (régua de inscrição) antes do lembrete da IA, igual ao da agenda. */
const IDLE_AUTOMATION_QUIET_MS = 60 * 60_000;

/** Data da última mensagem de automação (robô sem agente) da conversa depois de `since`; só a data. */
async function lastAutomationSince(row: IdleRow, since: Date): Promise<Date | null> {
  // raw-sql-revisado: última mensagem de automação (robô sem agente) da conversa da linha, só a data; sem conteúdo.
  const [r] = await db.$queryRawUnsafe<Array<{ at: Date | null }>>(
    `SELECT MAX(m."createdAt") AS "at" FROM "messages" m
      WHERE m."conversationId" = $1 AND m."organizationId" = $3 AND m."direction" = 'out' AND m."authorType" = 'bot' AND m."aiAgentUserId" IS NULL
        AND COALESCE(m."isPrivate", false) = false AND m."messageType" <> 'note' AND m."createdAt" > $2`,
    row.conversation_id,
    since,
    row.organization_id,
  );
  return r?.at ? new Date(r.at) : null;
}

/** Lembretes vencidos já registrados (evita repetir a métrica a cada passada). */
const expiredIdleNoted = new Set<string>();

/** Uma passada: manda lembretes e encerra o que venceu. */
export async function processIdleV2(now: Date = new Date()): Promise<{ nudged: number; closed: number }> {
  const withAgenda = await import("./agenda-worker").then((m) => m.agendaTableReady()).catch(() => false);
  const rows = await listIdleV2(now, withAgenda);
  let nudged = 0;
  let closed = 0;
  let transferred = 0;
  if (rows.length === 0) return { nudged, closed };
  const { withSystemContext } = await import("@/lib/webhook-context");
  const { sendV2TextMessage, v2HumanBehavior } = await import("./actions");
  const { closeState } = await import("./engine");
  const { logV2Turn } = await import("./log");
  const { runWithV2Trace, traceStep } = await import("./trace");
  const { getV2ThemeById } = await import("./themes");
  const { checkProactiveSend, isProactiveSendHeldError, noteProactiveHoldExpired, readProactiveHoldLimitMs, withProactiveSendScope } =
    await import("@/lib/proactive-send-guard");

  for (const row of rows) {
    let config: V2AgentConfig;
    try {
      config = normalizeV2Config(row.simple_config);
    } catch {
      continue;
    }
    // Assunto da conversa com regra própria de "cliente sem responder".
    const theme = getV2ThemeById(config, row.theme_id ?? undefined);
    const baseInactivity = effectiveInactivity(config.inactivity, theme);
    // Agenda do v2 cuida desta conversa (retomada combinada, régua da etapa,
    // ou a última mensagem saiu dela): sem lembrete; o encerramento segue no
    // prazo, sem mensagem e sem mexer no negócio.
    const agendaHold = withAgenda && !row.post_close_asked && !!baseInactivity?.enabled
      && (row.agenda_open === true || row.last_out_is_agenda === true || (await followUpSequenceCovers(config, row.deal_id)));
    const inactivity = agendaHold && baseInactivity ? { ...baseInactivity, followUps: [], nudgeAfter: 0 } : baseInactivity;
    const idleConfig: V2AgentConfig = inactivity === config.inactivity ? config : { ...config, inactivity };
    // Cliente pediu para parar ("não quero mais", "para de mandar"): não manda
    // lembrete nem mensagem de encerramento (seria insistir depois do pedido).
    // Segue o mesmo caminho da pergunta pós-encerramento: no prazo de
    // encerramento, fecha em silêncio — assim a conversa não fica aberta e
    // repetida a cada passada (o LIMIT da listagem ordena pelas mais antigas).
    const optedOut = isOptOut(row.last_in_content, config.autoSend?.optOutTerms);
    // Pergunta pós-encerramento sem resposta: o atendimento anterior já foi
    // encerrado (com despedida); no prazo de encerramento, só fecha o ticket
    // novo — sem lembrete, sem mensagem, sem mexer no negócio.
    if (row.post_close_asked || optedOut) {
      if (optedOut) log.debug({ conv: row.conversation_id }, "[ai-v2 inatividade] cliente pediu para parar: sem lembrete nem mensagem de encerramento");
      const closeAfter = inactivity?.closeAfter ?? 0;
      if (!closeAfter || now.getTime() - new Date(row.last_out_at).getTime() < closeAfter * MINUTE) continue;
      try {
        await withSystemContext(row.organization_id, () =>
          runWithV2Trace(async () => {
            traceStep(
              "inatividade",
              optedOut
                ? `Cliente pediu para parar; sem resposta há ${closeAfter} min → fecha sem lembrete nem mensagem`
                : `Pergunta pós-encerramento sem resposta há ${closeAfter} min → fecha o ticket sem mensagem`,
            );
            await closeState(
              row.organization_id, row.conversation_id, row.agent_config_id, row.deal_id ?? undefined, config, undefined,
              "inactivity", row.contact_id, {}, getV2ThemeById(config, row.theme_id ?? undefined),
            );
            closed++;
            await logV2Turn({
              organizationId: row.organization_id,
              conversationId: row.conversation_id,
              agentId: row.agent_config_id,
              inboundText: "",
              crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
              prompt: "inactivity",
              executedActions: [],
              discardedActions: [],
              handoff: false,
              closed: true,
              latencyMs: 0,
              inputTokens: 0,
              outputTokens: 0,
              owner: "agente",
              stage: "closed",
            });
          }),
        );
      } catch (err) {
        log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 inatividade] falhou");
      }
      continue;
    }
    // Rótulo de cadastro da org não é pessoa; primeiro nome pela regra da saudação.
    const idleName = isPlaceholderContactName(row.contact_name, config.privacy?.contactPlaceholderNames ?? []) ? "" : (row.contact_name ?? "");
    const idleFirst = greetingFirstNameOnly(config) ? firstNameOf(idleName) : (idleName.trim().split(/\s+/)[0] ?? "");
    const vars = buildVariableMap(config.variables, null, null, { id: row.contact_id, name: idleName, firstName: idleFirst }, undefined, undefined, config.privacy);
    const progress = idleProgress(row, idleConfig);
    const decision = decideV2Idle({
      inactivity,
      anchorAt: progress.anchorAt,
      sent: progress.sent,
      lastFollowUpAt: progress.lastFollowUpAt,
      lastInboundAt: row.last_inbound_at ? new Date(row.last_inbound_at) : null,
      now,
    });
    if (decision.action === "none") continue;
    // Áudio com entrega incerta (pode ainda chegar): sem lembrete nem texto até o reconciliador decidir.
    if (decision.action === "followup" && row.voice_delivery?.state === "delivery_uncertain" && row.voice_delivery.since
      && now.getTime() - new Date(row.voice_delivery.since).getTime() < VOICE_UNCERTAIN_FINAL_MS) continue;
    // Kill switch de envio proativo (E0.1): lembrete, encerramento com
    // mensagem e transferência por prazo ficam retidos — nada muda nesta
    // passada e a próxima relê a chave. Sem envio, sem progresso gravado.
    const gate = await checkProactiveSend({ organizationId: row.organization_id, origin: "inactivity" });
    if (!gate.allowed) continue;
    // Validade (E0.1): lembrete cujo horário passou da validade (ficou retido
    // pelo kill switch, ou o worker parou) não sai atrasado na liberação.
    if (decision.action === "followup") {
      const step = followUpSteps(inactivity)[decision.index];
      const dueAt = progress.anchorAt.getTime() + (step?.after ?? 0) * MINUTE;
      if (now.getTime() - dueAt > (await readProactiveHoldLimitMs(row.organization_id))) {
        const key = `${row.conversation_id}:${progress.anchorAt.toISOString()}:${decision.index}`;
        if (!expiredIdleNoted.has(key)) {
          expiredIdleNoted.add(key);
          if (expiredIdleNoted.size > 10_000) expiredIdleNoted.clear();
          noteProactiveHoldExpired("inactivity", "stopped", row.organization_id);
        }
        continue;
      }
    }
    // Objetivo da missão: o lembrete só sai enquanto o objetivo está pendente.
    // Roda depois de todas as travas atuais e antes da reserva (nada reservado
    // quando a porta não deixa sair).
    let objectiveRun: { objective: NonNullable<ReturnType<typeof findObjective>>; fact: { state: "pending" | "concluded" | "unknown"; sources: string[] } } | null = null;
    if (decision.action === "followup") {
      const objective = findObjective(config, theme?.objectiveId ?? config.inactivity?.objectiveId);
      if (objective) {
        const step = followUpSteps(inactivity)[decision.index];
        const dueAt = new Date(progress.anchorAt.getTime() + (step?.after ?? 0) * MINUTE);
        const ev = await evaluateObjective({
          objective,
          organizationId: row.organization_id,
          conversationId: row.conversation_id,
          contactId: row.contact_id,
          dealId: row.selected_deal_id ?? null,
          anchorAt: progress.anchorAt,
          rowCreatedAt: progress.anchorAt,
          now,
          timeZone: config.businessHours?.timezone || "America/Sao_Paulo",
          heldSince: dueAt,
          firstPendingAt: progress.anchorAt,
          sentForObjective: progress.sent,
        }).catch((err) => {
          log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 inatividade] objetivo falhou: lembrete não sai");
          return null;
        });
        // Erro ao conferir o objetivo: na dúvida, não envia (como "segura").
        if (!ev) continue;
        const rec = {
          objective, organizationId: row.organization_id, conversationId: row.conversation_id, agentId: row.agent_config_id,
          rawConfig: row.simple_config, entryPoint: "inactivity" as const, channel: "none" as const,
          factState: ev.fact.state, factSources: ev.fact.sources, completionEventId: ev.fact.completionEventId ?? null,
          attempt: `${decision.index}-${progress.anchorAt.getTime()}`,
        };
        if (ev.fact.state === "concluded") await recordCompletionObserved(rec);
        if (ev.gate.action === "hold" && ev.gate.until !== null) {
          // Fato desconhecido: reconfere na próxima passada (sem reserva, sem progresso).
          traceStep("inatividade", `Objetivo "${objective.id}" com fato desconhecido → lembrete segurado`);
          continue;
        }
        if (ev.gate.action === "cancel" || ev.gate.action === "hold") {
          // Concluído, fora da janela/teto ou envio desligado: a etapa conta como cumprida, sem mensagem.
          traceStep("inatividade", `Objetivo "${objective.id}": lembrete não sai (${gateReason(ev.gate)})`);
          await recordObjectiveDecision({
            ...rec, decision: ev.gate.action === "cancel" ? "cancel" : "hold", reason: gateReason(ev.gate),
            shadowDecision: ev.gate.action === "hold" ? (ev.gate.shadow ?? null) : null,
          });
          await saveProgress(row, { anchorAt: progress.anchorAt.toISOString(), sent: decision.index + 1, kind: progress.kind, text: "" }, now);
          continue;
        }
        // Automação (régua de inscrição) falou há pouco: o lembrete da IA espera (sem reserva, sem progresso).
        if (await lastAutomationSince(row, new Date(now.getTime() - IDLE_AUTOMATION_QUIET_MS)).catch(() => new Date(now))) {
          traceStep("inatividade", `Objetivo "${objective.id}": automação falou com o cliente há pouco → lembrete espera`);
          continue;
        }
        objectiveRun = { objective, fact: ev.fact };
      }
    }
    // Reserva sem desfecho recente (envio em andamento em outra passada, ou que
    // falhou): não repete em rajada; no máximo UMA nova tentativa, depois de
    // 5 min. O envio pode ter lançado erro depois de entregue, então o limite
    // vale mesmo sem saber se saiu; o texto já enviado (textSent) não se repete.
    // O teto e a espera valem POR ETAPA: lembrete que falhou não bloqueia o
    // encerramento/transferência (outra etapa) no prazo dele.
    const stepKey = decision.action === "followup" ? `followup:${decision.index}` : decision.action;
    const pendingClaim = row.idle_follow_up?.claim;
    const sameStepClaim = pendingClaim?.step === stepKey ? pendingClaim : undefined;
    if (sameStepClaim?.at && Date.now() - new Date(sameStepClaim.at).getTime() < CLAIM_RETRY_MS) continue;
    if (sameStepClaim && (sameStepClaim.attempts ?? 1) >= MAX_SEND_ATTEMPTS) continue;
    // Uma conversa por vez neste processo e reserva atômica no banco ANTES de
    // enviar: só quem ganhou envia (lembrete, transferência e encerramento).
    if (inFlightConversations.has(row.conversation_id)) continue;
    inFlightConversations.add(row.conversation_id);
    const reservation = await reserveIdleSend(row, stepKey, now)
      .catch(() => ({ ok: false, prev: null as unknown, claimed: null as unknown, textSent: false }));
    if (!reservation.ok) {
      inFlightConversations.delete(row.conversation_id);
      continue;
    }
    try {
      await withSystemContext(row.organization_id, () =>
        withProactiveSendScope("inactivity", () => runWithV2Trace(async () => {
          const send = (text: string) =>
            sendV2TextMessage({
              conversationId: row.conversation_id,
              contactId: row.contact_id,
              agentUserId: row.assigned_to_id,
              text,
              channel: row.channel_kind,
              autonomyMode: autonomy(config),
              humanBehavior: v2HumanBehavior(config),
            });
          let reply: string | undefined;
          let lostMove: { stageId: string; lostReason?: string } | null = null;
          if (decision.action === "followup") {
            const step = followUpSteps(inactivity)[decision.index];
            const minutes = Math.round((now.getTime() - progress.anchorAt.getTime()) / MINUTE);
            const mode = step.mode ?? "fixed";
            let text = renderMessage(followUpFixedText(step, progress.kind), vars, defaultFormatter());
            if (mode === "generated") {
              const written = await writeFollowUp(config, row.agent_config_id, row.conversation_id);
              if (written) text = written;
              else traceStep("inatividade", "Lembrete escrito pelo agente indisponível ou com dado → texto padrão");
            }
            traceStep("inatividade", `Cliente sem responder há ${minutes} min → lembrete ${decision.index + 1} (${mode === "fixed" ? "texto fixo" : mode === "by_reply" ? "conforme a última mensagem" : "escrito pelo agente"})`);
            // Reconferência: mensagem nova ou pedido de parar durante a escrita, e o objetivo de novo.
            if (objectiveRun || config.autoSend?.presendRecheck === true) {
              // Erro na reconferência NÃO libera o envio: desconhecido = não envia. O lembrete fica retido
              // (reserva devolvida) e a próxima passada reconfere; nada é gravado além do motivo.
              const changed: Awaited<ReturnType<typeof idlePresendChanged>> | "recheck_failed" = await idlePresendChanged(row, config).catch((err) => {
                log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 inatividade] reconferência falhou: lembrete retido");
                return "recheck_failed" as const;
              });
              let objectiveChanged = false;
              if (!changed && objectiveRun && await lastAutomationSince(row, new Date(now.getTime() - IDLE_AUTOMATION_QUIET_MS)).catch(() => new Date())) {
                objectiveChanged = true;
              }
              if (!changed && objectiveRun && !objectiveChanged) {
                const again = await evaluateObjective({
                  objective: objectiveRun.objective, organizationId: row.organization_id, conversationId: row.conversation_id,
                  contactId: row.contact_id, dealId: row.selected_deal_id ?? null, anchorAt: progress.anchorAt, rowCreatedAt: progress.anchorAt,
                  now: new Date(), timeZone: config.businessHours?.timezone || "America/Sao_Paulo",
                  heldSince: new Date(progress.anchorAt.getTime() + (step?.after ?? 0) * MINUTE), firstPendingAt: progress.anchorAt, sentForObjective: progress.sent,
                }).catch(() => null);
                objectiveChanged = !again || again.gate.action !== "send";
              }
              if (changed || objectiveChanged) {
                traceStep("inatividade", `Lembrete não enviado na reconferência: ${changed ?? "objetivo mudou"}`);
                if (objectiveRun) {
                  await recordObjectiveDecision({
                    objective: objectiveRun.objective, organizationId: row.organization_id, conversationId: row.conversation_id, agentId: row.agent_config_id,
                    rawConfig: row.simple_config, entryPoint: "inactivity", channel: "text",
                    decision: changed === "recheck_failed" ? "hold" : "cancel",
                    reason: changed === "recheck_failed" ? "other" : changed === "opt_out" ? "opt_out" : changed === "client_replied" ? "client_replied" : "presend_changed",
                    factState: objectiveRun.fact.state, factSources: objectiveRun.fact.sources, attempt: `presend-${decision.index}-${progress.anchorAt.getTime()}`,
                  });
                }
                await releaseIdleReservation(row, reservation);
                return;
              }
            }
            if ((await send(text)).sent) {
              if (objectiveRun) {
                await recordObjectiveDecision({
                  objective: objectiveRun.objective, organizationId: row.organization_id, conversationId: row.conversation_id, agentId: row.agent_config_id,
                  rawConfig: row.simple_config, entryPoint: "inactivity", channel: "text", decision: "send",
                  reason: objectiveRun.fact.state === "unknown" ? "objective_unknown" : "objective_pending",
                  factState: objectiveRun.fact.state, factSources: objectiveRun.fact.sources, attempt: `send-${decision.index}-${progress.anchorAt.getTime()}`,
                });
              }
              reply = text;
              nudged++;
              await saveProgress(row, {
                anchorAt: progress.anchorAt.toISOString(),
                sent: decision.index + 1,
                kind: progress.kind,
                text,
              }, now);
            }
          } else if (theme?.idle?.onTimeout === "handoff") {
            // Fim do prazo neste assunto: transfere para o destino dele (ou o
            // padrão do agente), com a mensagem configurada, tabulação e resumo.
            const [{ applyV2Tabulation }, { writeV2Summary }, { simpleHandoff }, { handoffRoutingOptions }, { upsertV2ConversationState }, { outsideHoursNote }, { handoffTurnRecord, handoffSlaMinutes, HANDOFF_FAILED }] = await Promise.all([
              import("./tabulation"), import("./summary"), import("./handoff"), import("./handoff-options"), import("./state"), import("./rules"), import("./handoff-outcome"),
            ]);
            const destination = theme.handoffDestination?.type ? theme.handoffDestination : config.handoff.defaultDestination;
            traceStep("inatividade", `Cliente sem responder há ${inactivity?.closeAfter} min no assunto "${theme.name}" → transfere (${destination.type}${destination.id ? ` ${destination.id}` : ""})`);
            const baseText = theme.idle.timeoutMessage?.trim() || destination.message?.trim() || config.handoff.message?.trim() || "";
            let text = baseText ? renderMessage(baseText, vars, defaultFormatter()) : "";
            if (text && destination.type !== "ai_agent") {
              const note = outsideHoursNote(config);
              if (note && !text.includes(note)) text = `${text.trim()}\n\n${note}`;
            }
            const canText = !!row.last_inbound_at && now.getTime() - new Date(row.last_inbound_at).getTime() < WINDOW_24H;
            if (text && canText && !reservation.textSent && (await send(text)).sent) {
              reply = text;
              await markTextSent(row, reservation);
            }
            const tabulation = await applyV2Tabulation({
              config, theme, moment: "transfer", organizationId: row.organization_id,
              conversationId: row.conversation_id, contactId: row.contact_id, agentId: row.agent_config_id,
              destinationType: destination.type,
            });
            await writeV2Summary({
              organizationId: row.organization_id, conversationId: row.conversation_id, contactId: row.contact_id,
              agentId: row.agent_config_id, config, moment: "transfer", reason: "inactivity", tabulation,
            });
            const outcome = await simpleHandoff({
              conversationId: row.conversation_id, contactId: row.contact_id, dealId: row.deal_id ?? undefined,
              destination, ...handoffRoutingOptions(config, destination), moveToStageId: config.handoff?.moveToStageId,
            });
            const rec = handoffTurnRecord(outcome);
            const slaMinutes = handoffSlaMinutes(config, destination, outcome);
            await upsertV2ConversationState({
              organizationId: row.organization_id, conversationId: row.conversation_id, agentId: row.agent_config_id,
              owner: rec.owner, ...(row.theme_id ? { themeId: row.theme_id } : {}),
              ...(slaMinutes ? { handoffSla: { minutes: slaMinutes } } : {}),
            });
            transferred++;
            await logV2Turn({
              organizationId: row.organization_id,
              conversationId: row.conversation_id,
              agentId: row.agent_config_id,
              inboundText: "",
              crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
              prompt: "inactivity",
              ...(reply ? { reply } : {}),
              executedActions: [rec.ok ? { action: { type: "handoff", destination }, ok: true } : { action: { type: "handoff", destination }, ok: false, error: HANDOFF_FAILED }],
              discardedActions: [],
              handoff: rec.handoff,
              ...(rec.error ? { error: rec.error } : {}),
              latencyMs: 0,
              inputTokens: 0,
              outputTokens: 0,
              owner: rec.owner,
              stage: "active",
            });
            return;
          } else {
            traceStep("inatividade", `Cliente sem responder há ${inactivity?.closeAfter} min → encerramento${agendaHold ? " sem mensagem (envio automático agendado ou régua de follow-up da etapa)" : ""}`);
            const closeText = !agendaHold && inactivity?.closeMessage?.trim() ? renderMessage(inactivity.closeMessage, vars, defaultFormatter()) : "";
            const canText = !!row.last_inbound_at && now.getTime() - new Date(row.last_inbound_at).getTime() < WINDOW_24H;
            if (closeText && canText && !reservation.textSent && (await send(closeText)).sent) {
              reply = closeText;
              await markTextSent(row, reservation);
            }
            lostMove = agendaHold ? null : await loseIdleDeal(config, row.deal_id, row.contact_id);
            if (lostMove) {
              traceStep("inatividade", `Negócio movido para perdido${lostMove.lostReason ? ` · motivo ${lostMove.lostReason}` : ""}`);
            }
            await closeState(
              row.organization_id, row.conversation_id, row.agent_config_id, row.deal_id ?? undefined, config, undefined,
              "inactivity", row.contact_id, {}, getV2ThemeById(config, row.theme_id ?? undefined),
            );
            closed++;
          }
          // Aparece no relatório de ações e nas conversas de teste.
          await logV2Turn({
            organizationId: row.organization_id,
            conversationId: row.conversation_id,
            agentId: row.agent_config_id,
            inboundText: "",
            crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } },
            prompt: "inactivity",
            ...(reply ? { reply } : {}),
            executedActions: lostMove
              ? [{ action: { type: "move_stage", stageId: lostMove.stageId, ...(lostMove.lostReason ? { lostReason: lostMove.lostReason } : {}) }, ok: true }]
              : [],
            discardedActions: [],
            handoff: false,
            ...(decision.action === "close" ? { closed: true } : {}),
            latencyMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            owner: "agente",
            stage: decision.action === "close" ? "closed" : "active",
          });
        }), row.organization_id),
      );
    } catch (err) {
      // Acionado durante o envio: nada sai; a próxima passada relê a chave.
      if (isProactiveSendHeldError(err)) {
        await releaseIdleReservation(row, reservation);
        continue;
      }
      log.warn(
        { conv: row.conversation_id, err: err instanceof Error ? err.message : err },
        "[ai-v2 inatividade] falhou",
      );
    } finally {
      inFlightConversations.delete(row.conversation_id);
    }
  }
  if (nudged + closed + transferred > 0) log.info({ lembretes: nudged, encerradas: closed, transferidas: transferred }, "[ai-v2 inatividade] resumo");
  return { nudged, closed };
}

/**
 * Reserva atômica (compare-and-set): grava a reserva só se `idleFollowUp`
 * ainda é o que a passada leu. Retorna true só para quem ganhou (1 linha).
 * Conversa sem estado gravado reserva no cache compartilhado (SET NX) por
 * conversa + última mensagem de saída + etapa.
 */
type IdleReservation = { ok: boolean; prev: unknown; claimed: unknown; textSent: boolean };

async function reserveIdleSend(row: IdleRow, step: string, now: Date): Promise<IdleReservation> {
  const prev = row.idle_follow_up ?? null;
  if (!row.has_state) {
    // Sem estado gravado não há onde reservar no banco: reserva por conversa e
    // pela última mensagem de saída no cache compartilhado (SET NX), valendo
    // entre processos/réplicas. Sem Redis cai na memória do processo.
    const { tryClaim } = await import("@/lib/cache");
    const key = `ai-v2:idle-send:${row.conversation_id}:${new Date(row.last_out_at).toISOString()}:${step}`;
    return { ok: await tryClaim(key, NO_STATE_CLAIM_TTL_SEC, "1"), prev, claimed: null, textSent: false };
  }
  if (!db.$executeRawUnsafe) return { ok: false, prev, claimed: null, textSent: false };
  const old = (prev as { claim?: IdleClaim } | null)?.claim;
  const sameStep = old?.step === step;
  const attempts = (sameStep ? (old?.attempts ?? 1) : 0) + 1;
  if (attempts > MAX_SEND_ATTEMPTS) return { ok: false, prev, claimed: null, textSent: false };
  const textSent = sameStep && old?.textSent === true;
  const claimed = {
    ...(prev ?? {}),
    claim: { at: new Date().toISOString(), token: `${now.getTime()}-${Math.random().toString(36).slice(2)}`, step, attempts, ...(textSent ? { textSent } : {}) },
  };
  try {
    // raw-sql-revisado: UPDATE por conversationId (id único da conversa, vem do retrato da própria passada) só em counters.idleFollowUp; params ligados.
    const n = await db.$executeRawUnsafe(
      `UPDATE "ai_simple_conversation_states"
          SET "counters" = jsonb_set(COALESCE("counters", '{}'::jsonb), '{idleFollowUp}', $3::jsonb, true)
        WHERE "conversationId" = $1
          AND NULLIF("counters"->'idleFollowUp', 'null'::jsonb) IS NOT DISTINCT FROM $2::jsonb`,
      row.conversation_id,
      prev === null ? null : JSON.stringify(prev),
      JSON.stringify(claimed),
    );
    return { ok: n === 1, prev, claimed, textSent };
  } catch (err) {
    log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 inatividade] não reservou");
    return { ok: false, prev, claimed, textSent: false };
  }
}

/** Marca na reserva (só se ainda for esta) que o texto da etapa já saiu. */
async function markTextSent(row: IdleRow, r: IdleReservation): Promise<void> {
  const cur = r.claimed as { claim?: IdleClaim } | null;
  if (!row.has_state || !db.$executeRawUnsafe || !cur?.claim) return;
  const next = { ...cur, claim: { ...cur.claim, textSent: true } };
  try {
    // raw-sql-revisado: marca textSent em counters.idleFollowUp por conversationId (id único da conversa), só se a reserva ainda for esta; params ligados.
    const n = await db.$executeRawUnsafe(
      `UPDATE "ai_simple_conversation_states"
          SET "counters" = jsonb_set(COALESCE("counters", '{}'::jsonb), '{idleFollowUp}', $3::jsonb, true)
        WHERE "conversationId" = $1
          AND NULLIF("counters"->'idleFollowUp', 'null'::jsonb) IS NOT DISTINCT FROM $2::jsonb`,
      row.conversation_id,
      JSON.stringify(cur),
      JSON.stringify(next),
    );
    if (n === 1) r.claimed = next;
  } catch (err) {
    log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 inatividade] não marcou o texto enviado");
  }
}

/** Devolve a conversa ao estado lido, só se a reserva ainda for esta (envio retido pelo kill switch). */
async function releaseIdleReservation(row: IdleRow, r: IdleReservation): Promise<void> {
  if (!row.has_state || !db.$executeRawUnsafe || !r.claimed) return;
  try {
    // raw-sql-revisado: devolve counters.idleFollowUp por conversationId (id único da conversa), só se a reserva ainda for esta; params ligados.
    await db.$executeRawUnsafe(
      `UPDATE "ai_simple_conversation_states"
          SET "counters" = CASE WHEN $3::jsonb IS NULL THEN COALESCE("counters", '{}'::jsonb) - 'idleFollowUp'
                                ELSE jsonb_set(COALESCE("counters", '{}'::jsonb), '{idleFollowUp}', $3::jsonb, true) END
        WHERE "conversationId" = $1 AND NULLIF("counters"->'idleFollowUp', 'null'::jsonb) IS NOT DISTINCT FROM $2::jsonb`,
      row.conversation_id,
      JSON.stringify(r.claimed),
      r.prev === null ? null : JSON.stringify(r.prev),
    );
  } catch (err) {
    log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 inatividade] não devolveu a reserva");
  }
}

/**
 * Grava quantos lembretes saíram e quando (a hora da mensagem enviada, para
 * a próxima passada reconhecer que a última mensagem é o lembrete).
 */
async function saveProgress(row: IdleRow, progress: { anchorAt: string; sent: number; kind: V2IdleKind; text: string }, now: Date): Promise<void> {
  if (!row.has_state || !db.$executeRawUnsafe) return;
  try {
    const last = await db.$queryRawUnsafe<Array<{ createdAt: Date }>>(
      `SELECT m."createdAt" FROM "messages" m WHERE m."conversationId" = $1 AND m."direction" = 'out' ORDER BY m."createdAt" DESC LIMIT 1`,
      row.conversation_id,
    );
    const lastAt = last?.[0]?.createdAt ? new Date(last[0].createdAt) : now;
    await db.$executeRawUnsafe(
      `UPDATE "ai_simple_conversation_states"
          SET "counters" = jsonb_set(COALESCE("counters", '{}'::jsonb), '{idleFollowUp}', $2::jsonb, true)
        WHERE "conversationId" = $1`,
      row.conversation_id,
      JSON.stringify({ ...progress, lastAt: lastAt.toISOString() }),
    );
  } catch (err) {
    log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : err }, "[ai-v2 inatividade] não gravou o lembrete");
  }
}
