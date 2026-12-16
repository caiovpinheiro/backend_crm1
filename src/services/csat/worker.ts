/**
 * CSAT igual para IA e pessoa: passada do worker (um passo no tick de 60 s do
 * `ai-agent-inactivity-worker`).
 *
 * DESLIGADO POR PADRÃO. A chave de org `csat.config` nasce ausente: sem
 * nenhuma org com `enabled=true` a passada faz UMA leitura (as chaves de
 * configuração) e sai: nenhuma consulta de conversa, de mensagem ou da tabela
 * `conversation_csat`, e nenhum envio.
 *
 * Por org ligada: conversas encerradas (RESOLVED) na faixa [agora − atraso −
 * 15 min, agora − atraso], sorteadas por `sha256(conversationId) mod 100`
 * (a mesma taxa para todas as classes), checadas na ordem do desenho
 * (opt-out, frequência, janela de 24 h, reaberta, kill switch) e enviadas NA
 * conversa encerrada, sem reabrir. O envio é PROATIVO: `checkProactiveSend` na
 * origem e `withProactiveSendScope("csat")` em volta do envio (a guarda de
 * última milha e o kill switch relêem a chave antes do provedor).
 *
 * Nunca usa `outbound-messaging` (reabre a conversa como ticket novo) nem
 * `sendV2TextMessage` (sai com a assinatura do agente). A mensagem sai com
 * `authorType='bot'`, `aiAgentUserId=null` e `triggeredByName='Pesquisa de
 * satisfação'`; não marca `hasAgentReply` nem `hasHumanReply`.
 *
 * Nada de texto de cliente é gravado: a tabela guarda ids, códigos, a nota e
 * horários.
 */

import { CSAT_SCAN_WINDOW_MS, parseCsatConfigOrDisabled, type CsatConfig } from "@/lib/csat/config";
import { getLogger } from "@/lib/logger";
import { checkProactiveSend, isProactiveSendHeldError, withProactiveSendScope } from "@/lib/proactive-send-guard";

import {
  CSAT_STATUS,
  closedAtRange,
  decideCsat,
  isSampled,
  sampleBucketOf,
  type CsatStatus,
} from "./eligibility";
import { prismaCsatStore, type CsatConversationFacts, type CsatReservation, type CsatStore } from "./store";

const log = getLogger("csat");

/** Teto de candidatas lidas por org por tick; o resto fica para o próximo. */
export const CSAT_CANDIDATE_BATCH = 300;

export type CsatSendResult = { ok: true; messageId: string } | { ok: false; held: boolean; error: string };

export type CsatDeps = {
  store: CsatStore;
  send: (facts: CsatConversationFacts, text: string) => Promise<CsatSendResult>;
  checkProactive: typeof checkProactiveSend;
};

export type CsatPassResult = {
  orgs: number;
  candidates: number;
  sampled: number;
  sent: number;
  skipped: number;
  failed: number;
};

/** Envio padrão: mensagem de bot na conversa encerrada + provedor, dentro do escopo proativo "csat". */
async function defaultSend(facts: CsatConversationFacts, text: string): Promise<CsatSendResult> {
  const { withSystemContext } = await import("@/lib/webhook-context");
  const { prisma } = await import("@/lib/prisma");
  const { withOrgFromCtx } = await import("@/lib/prisma-helpers");
  const { sendWhatsAppText } = await import("@/lib/send-whatsapp");
  const { noteMessageChange } = await import("@/lib/cache/message-versions");
  const orgId = facts.organizationId;

  return withSystemContext(orgId, () =>
    withProactiveSendScope(
      "csat",
      async (): Promise<CsatSendResult> => {
        const channelRef = facts.channelId
          ? await prisma.channel.findUnique({ where: { id: facts.channelId }, select: { id: true, provider: true } })
          : null;
        const saved = await prisma.message.create({
          data: withOrgFromCtx({
            conversationId: facts.id,
            content: text,
            direction: "out",
            messageType: "text",
            authorType: "bot",
            aiAgentUserId: null,
            triggeredByName: "Pesquisa de satisfação",
            ...(facts.channelId ? { channelId: facts.channelId } : {}),
          }),
        });
        void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
        const fail = async (error: string, held: boolean): Promise<CsatSendResult> => {
          await prisma.message
            .update({ where: { id: saved.id }, data: { sendStatus: "failed", sendError: error } })
            .catch(() => undefined);
          void noteMessageChange(saved.organizationId, saved.conversationId, "upd", saved.id);
          return { ok: false, held, error };
        };
        try {
          const r = await sendWhatsAppText({
            conversationId: facts.id,
            contactId: facts.contactId,
            channelRef: channelRef ? { id: channelRef.id, provider: channelRef.provider } : null,
            content: text,
            messageId: saved.id,
            waJid: facts.waJid,
          });
          if (r.failed) return fail(r.error ?? "send failed", false);
          return { ok: true, messageId: saved.id };
        } catch (err) {
          if (isProactiveSendHeldError(err)) return fail("retida pelo kill switch de envio proativo", true);
          return fail(err instanceof Error ? err.message : String(err), false);
        }
      },
      orgId,
      facts.contactId,
    ),
  );
}

export function defaultCsatDeps(): CsatDeps {
  return { store: prismaCsatStore, send: defaultSend, checkProactive: checkProactiveSend };
}

/** Org ligada: JSON válido com `enabled=true`. Ilegível ou desligado = fora. */
export function pickCsatOrgs(rows: Array<{ organizationId: string; value: string }>): Array<{ organizationId: string; config: CsatConfig }> {
  const out: Array<{ organizationId: string; config: CsatConfig }> = [];
  for (const r of rows) {
    const config = parseCsatConfigOrDisabled(r.value);
    if (config) out.push({ organizationId: r.organizationId, config });
  }
  return out;
}

/** Orçamento de tempo da passada (como a cobertura em sombra): estourou, o resto fica para o próximo tick. */
export const CSAT_PASS_BUDGET_MS = 15_000;

export async function processCsat(
  now: Date = new Date(),
  deps: CsatDeps = defaultCsatDeps(),
  budgetMs: number = CSAT_PASS_BUDGET_MS,
  clock: () => number = Date.now,
): Promise<CsatPassResult> {
  const deadline = clock() + budgetMs;
  const result: CsatPassResult = { orgs: 0, candidates: 0, sampled: 0, sent: 0, skipped: 0, failed: 0 };
  const rows = await deps.store.listConfigRows();
  const orgs = pickCsatOrgs(rows);
  if (orgs.length === 0) return result;

  for (const { organizationId, config } of orgs) {
    if (clock() >= deadline) {
      log.info({ ...result }, "[csat] orçamento de tempo esgotado; o resto fica para o próximo tick");
      break;
    }
    result.orgs += 1;
    try {
      await processOrg(organizationId, config, now, deps, result, deadline, clock);
    } catch (err) {
      log.warn({ org: organizationId, err: err instanceof Error ? err.message : err }, "[csat] passada da org falhou");
    }
  }
  if (result.sent > 0 || result.failed > 0) log.info({ ...result }, "[csat] passada concluída");
  return result;
}

async function processOrg(
  organizationId: string,
  config: CsatConfig,
  now: Date,
  deps: CsatDeps,
  result: CsatPassResult,
  deadline: number,
  clock: () => number,
): Promise<void> {
  await deps.store.sweep(organizationId, now, config.answerWindowHours);

  const { from, to } = closedAtRange(now, config.delayMinutes, CSAT_SCAN_WINDOW_MS);
  const candidates = await deps.store.listCandidates({ organizationId, config, from, to, now, limit: CSAT_CANDIDATE_BATCH });
  result.candidates += candidates.length;

  for (const cand of candidates) {
    if (clock() >= deadline) return;
    // 1) Amostra: determinística, igual para toda classe; fora dela não gera linha.
    const bucket = sampleBucketOf(cand.id);
    if (!isSampled(bucket, config.sampleRate)) continue;
    result.sampled += 1;
    try {
      await processConversation(organizationId, config, cand.id, bucket, now, deps, result);
    } catch (err) {
      result.failed += 1;
      log.warn({ org: organizationId, err: err instanceof Error ? err.message : err }, "[csat] conversa falhou");
    }
  }
}

async function processConversation(
  organizationId: string,
  config: CsatConfig,
  conversationId: string,
  bucket: number,
  now: Date,
  deps: CsatDeps,
  result: CsatPassResult,
): Promise<void> {
  const facts = await deps.store.loadFacts(organizationId, conversationId);
  // Sem entrada do cliente ou sem atendente (só automação): não pesquisa e não grava.
  if (!facts || !facts.hasInbound || facts.attendedBy === "nenhum") return;
  if (!config.channels.includes(facts.channel as "whatsapp")) return;

  const reservation = (status: CsatStatus): CsatReservation => ({
    organizationId,
    conversationId: facts.id,
    contactId: facts.contactId,
    channelId: facts.channelId,
    departmentId: facts.departmentId,
    tabulationId: facts.tabulationId,
    themeId: facts.themeId,
    closedAt: facts.closedAt,
    closedBySource: facts.closedBySource,
    attendedBy: facts.attendedBy as string,
    aiAgentId: facts.aiAgentId,
    humanUserId: facts.humanUserId,
    hadHandoff: facts.attendedBy === "ia_pessoa" || facts.attendedBy === "pessoa_ia",
    sampleBucket: bucket,
    sampleRate: config.sampleRate,
    questionVersion: config.questionVersion,
    status,
  });

  const [optedOut, lastSentAt] = await Promise.all([
    deps.store.contactOptedOut(organizationId, facts.contactId),
    deps.store.lastSentAt(organizationId, facts.contactId),
  ]);
  const decision = decideCsat({
    now,
    config,
    contactOptedOut: optedOut,
    lastInboundText: facts.lastInboundText,
    lastInboundAt: facts.lastInboundAt,
    lastSentAt,
    status: facts.status,
  });
  if (decision.action === "skip") {
    if (await deps.store.reserve(reservation(decision.status))) result.skipped += 1;
    return;
  }

  // 6) Kill switch de envio proativo: parado = retido (fica gravado, nunca sai atrasado).
  const gate = await deps.checkProactive({ organizationId, origin: "csat" });
  if (!gate.allowed) {
    if (await deps.store.reserve(reservation(CSAT_STATUS.skippedProactiveStop))) result.skipped += 1;
    return;
  }

  // Reserva idempotente: com várias réplicas, só uma envia.
  if (!(await deps.store.reserve(reservation(CSAT_STATUS.reserved)))) return;

  const sent = await deps.send(facts, config.question);
  if (sent.ok) {
    await deps.store.markSent(organizationId, facts.id, sent.messageId, new Date());
    result.sent += 1;
    return;
  }
  await deps.store.markFinal(organizationId, facts.id, sent.held ? CSAT_STATUS.skippedProactiveStop : CSAT_STATUS.failed);
  if (sent.held) result.skipped += 1;
  else {
    result.failed += 1;
    log.warn({ org: organizationId, conversa: facts.id.slice(0, 8), erro: sent.error }, "[csat] envio falhou");
  }
}
