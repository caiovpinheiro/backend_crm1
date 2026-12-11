/**
 * Reconciliador da entrega de voz.
 *
 * Quando o áudio segue "pending" depois da espera de 30 s, o motor NÃO manda
 * o texto de contingência nem a linha escrita (o áudio pode ainda chegar:
 * áudio + texto seriam duas respostas) e grava
 * `counters.voiceDelivery = { state: "delivery_uncertain", ... }` (sem texto:
 * o texto de contingência é o `content` da própria linha do áudio).
 *
 * Aqui, no tick da inatividade, o desfecho é decidido:
 * - áudio entregue (mesmo tarde): só a linha escrita, uma vez;
 * - falha DEFINITIVA (recusa clara da Meta, ou cancelamento confirmado pelo job; retida
 *   pela trava ou erro ambíguo = incerta, sem texto): o texto de
 *   contingência, UMA vez, depois de reconferir (cliente não escreveu, a IA
 *   ainda é dona, sem pedido de parar, objetivo não cumprido, até 15 min);
 * - cliente escreveu depois: nada sai (o turno seguinte responde a tudo);
 * - sem confirmação até o limite: nada sai (como no #404: na dúvida, não duplica).
 *
 * "Uma vez só", em dois níveis: troca de estado por CAS no banco
 * (`delivery_uncertain` → `fallback_claimed`) e reserva entre réplicas
 * (`claimOnce`, chave `vf:{org}:{idDoÁudio}`). Nenhum domínio de cliente.
 */

import { normalizeV2Config } from "@/lib/ai-v2/config";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { claimOnce } from "@/lib/outbound-guard";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import { isOptOut } from "./agenda";
import { findObjective, resolveObjectiveFact } from "./objective-facts";
import { recordObjectiveDecision, type ObjectiveReason } from "./objective-decisions";
import { stripAudioTags, voiceCompanionLine } from "./voice";
import { isDefinitiveVoiceFailure, VOICE_UNCERTAIN_CANCEL_MS, VOICE_UNCERTAIN_FINAL_MS, type VoiceDeliveryState } from "./voice-delivery-state";
import { getV2ThemeById } from "./themes";

const log = getLogger("ai-v2.voice-reconcile");

const db = prismaBase as unknown as {
  $queryRawUnsafe: <T = unknown>(q: string, ...v: unknown[]) => Promise<T>;
  $executeRawUnsafe: (q: string, ...v: unknown[]) => Promise<number>;
};

/** Reserva entre réplicas dura o suficiente para cobrir o limite final e um pouco mais. */
const CLAIM_TTL_SEC = 24 * 60 * 60;

type Row = {
  conversation_id: string;
  organization_id: string;
  agent_config_id: string;
  agent_user_id: string;
  contact_id: string;
  assigned_to_id: string | null;
  conv_status: string;
  owner: string | null;
  theme_id: string | null;
  selected_deal_id: string | null;
  channel_kind: "meta" | "baileys";
  simple_config: unknown;
  voice_delivery: VoiceDeliveryState;
  send_status: string | null;
  send_error: string | null;
  external_id: string | null;
  audio_content: string | null;
  audio_at: Date;
};

async function listUncertain(): Promise<Row[]> {
  // raw-sql-revisado: lê só estados de entrega de voz incertos (ids, status, datas) e o texto da própria linha do áudio, que só é reenviado ao mesmo cliente; nada é registrado.
  return db.$queryRawUnsafe<Row[]>(
    `SELECT s."conversationId" AS conversation_id, s."organizationId" AS organization_id, s."agentId" AS agent_config_id,
            a."userId" AS agent_user_id, c."contactId" AS contact_id, c."assignedToId" AS assigned_to_id, c."status"::text AS conv_status,
            s."owner", s."themeId" AS theme_id, s."selectedDealId" AS selected_deal_id,
            CASE WHEN ch."provider" = 'BAILEYS_MD' THEN 'baileys' ELSE 'meta' END AS channel_kind,
            a."simpleConfig" AS simple_config, s."counters"->'voiceDelivery' AS voice_delivery,
            m."sendStatus" AS send_status, m."sendError" AS send_error, m."externalId" AS external_id,
            m."content" AS audio_content, m."createdAt" AS audio_at
       FROM "ai_simple_conversation_states" s
       JOIN "conversations" c ON c."id" = s."conversationId"
       JOIN "ai_agent_configs" a ON a."id" = s."agentId"
       JOIN "messages" m ON m."id" = s."counters"->'voiceDelivery'->>'messageId'
       LEFT JOIN "channels" ch ON ch."id" = c."channelId"
      WHERE s."counters"->'voiceDelivery'->>'state' = 'delivery_uncertain'
      ORDER BY s."updatedAt" ASC
      LIMIT 100`,
  );
}

/** Troca de estado atômica: só vence quem ainda vê o estado lido. */
async function casState(row: Row, next: VoiceDeliveryState): Promise<boolean> {
  try {
    // raw-sql-revisado: UPDATE por conversationId (id da linha lida) só em counters.voiceDelivery, só se o estado ainda for o lido; params ligados.
    const n = await db.$executeRawUnsafe(
      `UPDATE "ai_simple_conversation_states"
          SET "counters" = jsonb_set(COALESCE("counters", '{}'::jsonb), '{voiceDelivery}', $3::jsonb, true)
        WHERE "conversationId" = $1 AND "organizationId" = $4
          AND NULLIF("counters"->'voiceDelivery', 'null'::jsonb) IS NOT DISTINCT FROM $2::jsonb`,
      row.conversation_id,
      JSON.stringify(row.voice_delivery),
      JSON.stringify(next),
      row.organization_id,
    );
    if (n === 1) row.voice_delivery = next;
    return n === 1;
  } catch (err) {
    log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : String(err) }, "[ai-v2 voz] não trocou o estado da entrega");
    return false;
  }
}

async function recordVoice(row: Row, config: V2AgentConfig, reason: ObjectiveReason, decision: "send" | "cancel", fact?: { state: "pending" | "concluded" | "unknown"; sources: string[] }): Promise<void> {
  const objective = findObjective(config, getV2ThemeById(config, row.theme_id ?? undefined)?.objectiveId ?? config.inactivity?.objectiveId);
  if (!objective) return;
  await recordObjectiveDecision({
    objective, organizationId: row.organization_id, conversationId: row.conversation_id, agentId: row.agent_config_id,
    messageId: row.voice_delivery.messageId, rawConfig: row.simple_config, entryPoint: "voice_reconcile",
    channel: decision === "send" ? "text" : "voice", decision, reason,
    factState: fact?.state ?? "not_evaluated", factSources: fact?.sources ?? [], attempt: row.voice_delivery.messageId,
  });
}

export type VoiceReconcileSummary = { checked: number; companions: number; fallbacks: number; dropped: number; finals: number; cancelRequests: number };

/** Uma passada. Nunca lança. */
export async function reconcileVoiceDeliveries(now: Date = new Date()): Promise<VoiceReconcileSummary> {
  const sum: VoiceReconcileSummary = { checked: 0, companions: 0, fallbacks: 0, dropped: 0, finals: 0, cancelRequests: 0 };
  let rows: Row[] = [];
  try {
    rows = await listUncertain();
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "[ai-v2 voz] leitura dos áudios incertos falhou");
    return sum;
  }
  if (rows.length === 0) return sum;
  const { withSystemContext } = await import("@/lib/webhook-context");
  for (const row of rows) {
    sum.checked++;
    try {
      await withSystemContext(row.organization_id, () => reconcileOne(row, now, sum));
    } catch (err) {
      log.warn({ conv: row.conversation_id, err: err instanceof Error ? err.message : String(err) }, "[ai-v2 voz] reconciliação falhou");
    }
  }
  return sum;
}

async function reconcileOne(row: Row, now: Date, sum: VoiceReconcileSummary): Promise<void> {
  let config: V2AgentConfig;
  try {
    config = normalizeV2Config(row.simple_config);
  } catch {
    return;
  }
  const vd = row.voice_delivery;
  const age = now.getTime() - new Date(vd.since).getTime();
  const status = (row.send_status ?? "").toLowerCase();
  const err = row.send_error ?? "";
  const audioId = vd.messageId;
  const next = (state: VoiceDeliveryState["state"]): VoiceDeliveryState => ({ ...vd, state });

  // Entregue (mesmo tarde): só a linha escrita, uma vez.
  if (row.external_id || status === "sent" || status === "delivered" || status === "read") {
    if (!(await casState(row, next("delivered_late")))) return;
    await recordVoice(row, config, "delivered_late", "cancel");
    const line = vd.companion ? voiceCompanionLine(config, row.audio_content ?? "") : null;
    // Só a linha escrita, e só se ninguém falou depois (a conversa seguiu).
    if (line && (await claimOnce(`vf:${row.organization_id}:${audioId}:companion`, CLAIM_TTL_SEC))) {
      const newer = await newerInboundWithTexts(row);
      if (!newer.real && (await aiStillOwns(row))) {
        const res = await sendText(row, config, line, [], true);
        if (res.sent) sum.companions++;
      }
    }
    return;
  }

  // Superado por mensagem nova: nada sai (o turno seguinte responde a tudo).
  if (status === "failed" && err.startsWith("cancelled:superseded")) {
    if (await casState(row, next("dropped"))) {
      sum.dropped++;
      await recordVoice(row, config, "superseded_by_inbound", "cancel");
    }
    return;
  }

  // Cancelamento pedido e ainda sem confirmação do job: espera o "ack" (até o limite final).
  const awaitingAck = status === "failed" && err === "cancelled:request";
  // Só falha DEFINITIVA libera o texto (a trava de envio e o erro ambíguo contam como incertos).
  const failedConfirmed = status === "failed" && !awaitingAck && isDefinitiveVoiceFailure(err);

  if (!failedConfirmed) {
    if (age >= VOICE_UNCERTAIN_FINAL_MS) {
      // Sem confirmação até o limite: nada sai.
      if (await casState(row, next("uncertain_final"))) {
        sum.finals++;
        await recordVoice(row, config, "uncertain_final", "cancel");
      }
      return;
    }
    if (status === "pending" && age >= VOICE_UNCERTAIN_CANCEL_MS && !vd.cancelRequestedAt) {
      // Pede cancelamento: o job que pegar a linha responde "ack" sem chamar a Meta.
      // raw-sql-revisado: marca como cancelamento pedido só a linha do áudio (id gravado no estado) que ainda está pending.
      const n = await db.$executeRawUnsafe(
        `UPDATE "messages" SET "sendStatus" = 'failed', "sendError" = 'cancelled:request'
          WHERE "id" = $1 AND "conversationId" = $2 AND "sendStatus" = 'pending'`,
        audioId,
        row.conversation_id,
      );
      if (n === 1) {
        sum.cancelRequests++;
        await casState(row, { ...vd, cancelRequestedAt: now.toISOString() });
      }
    }
    return;
  }

  // Falha confirmada (ou cancelamento confirmado pelo job): texto de contingência, UMA vez, depois de reconferir.
  const drop = async (reason: ObjectiveReason, fact?: { state: "pending" | "concluded" | "unknown"; sources: string[] }) => {
    if (await casState(row, next("dropped"))) {
      sum.dropped++;
      await recordVoice(row, config, reason, "cancel", fact);
    }
  };
  if (age > VOICE_UNCERTAIN_FINAL_MS) return drop("uncertain_final");
  const newer = await newerInboundWithTexts(row);
  if (newer.real) return drop(newer.texts.some((t) => isOptOut(t, config.autoSend?.optOutTerms)) ? "opt_out" : "superseded_by_inbound");
  if (!(await aiStillOwns(row))) return drop("human");
  const objective = findObjective(config, getV2ThemeById(config, row.theme_id ?? undefined)?.objectiveId ?? config.inactivity?.objectiveId);
  if (objective) {
    const r = await resolveObjectiveFact({
      organizationId: row.organization_id, conversationId: row.conversation_id, contactId: row.contact_id, dealId: row.selected_deal_id,
      objective, anchorAt: null, rowCreatedAt: null, now, timeZone: config.businessHours?.timezone || "America/Sao_Paulo",
    });
    if (r.fact.state === "concluded") return drop("objective_met", r.fact);
  }
  const text = stripAudioTags(row.audio_content ?? "").trim();
  if (!text) return drop("other");
  // Uma vez só: estado por CAS e reserva entre réplicas.
  if (!(await casState(row, next("fallback_claimed")))) return;
  if (!(await claimOnce(`vf:${row.organization_id}:${audioId}`, CLAIM_TTL_SEC))) return;
  const res = await sendText(row, config, text, [audioId], false);
  await casState(row, { ...row.voice_delivery, state: res.sent ? "failed_confirmed" : "dropped" });
  if (res.sent) {
    sum.fallbacks++;
    await recordVoice(row, config, "fallback_sent", "send");
  } else {
    sum.dropped++;
  }
}

async function newerInboundWithTexts(row: Row): Promise<{ real: boolean; texts: string[] }> {
  // raw-sql-revisado: mensagens de entrada da própria conversa depois do áudio (texto só para reconhecer cortesia e pedido de parar; não é registrado).
  const rows = await db.$queryRawUnsafe<Array<{ content: string | null; messageType: string | null }>>(
    `SELECT m."content", m."messageType" FROM "messages" m
      WHERE m."conversationId" = $1 AND m."direction" = 'in' AND m."createdAt" > $2
      ORDER BY m."createdAt" ASC LIMIT 5`,
    row.conversation_id,
    new Date(row.audio_at),
  );
  const { isCourtesyOnlyInbound } = await import("@/services/post-close-return");
  const real = rows.filter((m) => !isCourtesyOnlyInbound(m.content, m.messageType));
  return { real: real.length > 0, texts: real.map((m) => m.content ?? "") };
}

/** A conversa segue com o agente, aberta, com a IA como dona. */
async function aiStillOwns(row: Row): Promise<boolean> {
  // raw-sql-revisado: relê só responsável, status e dono da conversa (ids e códigos) pelo id da própria linha.
  const [r] = await db.$queryRawUnsafe<Array<{ assigned: string | null; status: string; owner: string | null }>>(
    `SELECT c."assignedToId" AS assigned, c."status"::text AS status, s."owner" AS owner
       FROM "conversations" c LEFT JOIN "ai_simple_conversation_states" s ON s."conversationId" = c."id"
      WHERE c."id" = $1 AND c."organizationId" = $2`,
    row.conversation_id,
    row.organization_id,
  );
  return !!r && r.assigned === row.agent_user_id && r.status === "OPEN" && (r.owner ?? "agente") === "agente";
}

async function sendText(row: Row, config: V2AgentConfig, text: string, excludeIds: string[], bypassDuplicateGuard: boolean): Promise<{ sent: boolean; reason?: string }> {
  const { sendV2TextMessage, v2HumanBehavior } = await import("./actions");
  return sendV2TextMessage({
    conversationId: row.conversation_id,
    contactId: row.contact_id,
    agentUserId: row.agent_user_id,
    text,
    channel: row.channel_kind,
    autonomyMode: config.autonomyMode === "auto" ? "AUTONOMOUS" : "DRAFT",
    humanBehavior: v2HumanBehavior(config),
    ...(bypassDuplicateGuard ? { bypassDuplicateGuard: true } : {}),
    ...(excludeIds.length > 0 ? { dedupeExcludeMessageIds: excludeIds } : {}),
  });
}
