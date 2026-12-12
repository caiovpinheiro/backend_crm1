/**
 * Kill switch de envio proativo na saída das filas (E0.1).
 *
 * O enfileiramento carimba `proactive` no payload quando roda dentro de um
 * escopo proativo, e `guardVersion` em todo job novo. O consumidor chama
 * `guardQueueJob` antes do provedor:
 * - job proativo (carimbado): relê a chave da organização dona do recurso
 *   (canal/conversa persistido); org do carimbo divergente da canônica →
 *   retido (falha fechada);
 * - job legado (sem `guardVersion`, de produtor anterior ao deploy ou de
 *   réplica antiga durante o rolling deploy): a origem é desconhecida, então
 *   relê a chave da org dona e, se parada, retém o job — inclusive o de
 *   atendente/resposta do agente dessa org, só enquanto durar a transição;
 * - job novo não proativo (reativo/humano): passa sem ler nada.
 * Retido = o job volta para a fila com atraso, sem gastar tentativa, e sai
 * sozinho depois que o acionamento for retirado. Nada é descartado.
 */
import { DelayedError, type Job } from "bullmq";

import { getLogger } from "@/lib/logger";
import { gateReleasedItem, holdRequeueDelayMs, readHoldBackoffMaxMs } from "@/lib/proactive-release";
import { CONTACT_OPTED_OUT_MESSAGE } from "@/lib/contact-optout-config";
import {
  checkContactProactiveOptOut,
  checkProactiveSend,
  isProactiveSendHeldError,
  noteProactiveHoldExpired,
  proactiveHoldExpired,
  readProactiveHoldLimitMs,
  withProactiveSendScope,
  type ProactiveHoldReason,
  type ProactiveOrigin,
  type ProactivePayloadMark,
  type ProactiveSendDecision,
} from "@/lib/proactive-send-guard";

const log = getLogger("proactive-send-queue");

/** Motivo gravado na mensagem descartada por validade. */
export const PROACTIVE_HOLD_EXPIRED_MESSAGE =
  "Não enviada: ficou retida pelo kill switch de envio proativo além da validade.";

/** Intervalo da nova leitura de um job retido. */
export const PROACTIVE_HOLD_REQUEUE_MS = 5 * 60_000;

export type ProactiveQueueName = "meta-outbound" | "meta-attach" | "baileys-outbound";

type HoldableJob = Pick<Job, "id" | "moveToDelayed"> & {
  timestamp?: number;
  updateData?: (data: never) => Promise<void>;
  data?: unknown;
};

export type QueueGuardInput = {
  queue: ProactiveQueueName;
  payload:
    | {
        proactive?: ProactivePayloadMark | null;
        guardVersion?: number;
        proactiveHeldSince?: number;
        /** Horário (ms) reservado para sair no ritmo de soltura da org. */
        proactiveReleaseSlot?: number;
      }
    | null
    | undefined;
  /**
   * Org dona do recurso, lida do registro persistido (conversa ou canal),
   * nunca de parâmetro externo. `null` = não resolvida (retém se precisar ler).
   */
  resolveOrganizationId: () => Promise<string | null>;
  /**
   * Item retido além da validade: o consumidor registra o descarte (marca a
   * mensagem como não enviada). O job conclui sem chamar o provedor.
   */
  onExpired?: (info: { origin: ProactiveOrigin; reason: ProactiveHoldReason }) => Promise<void>;
  /**
   * O contato pediu para não receber proativas depois do enfileiramento: o job
   * é descartado sem nova tentativa e o consumidor marca a mensagem com o motivo.
   */
  onOptedOut?: (info: { origin: ProactiveOrigin; message: string }) => Promise<void>;
};

/** Resultado da guarda: segue (com ou sem escopo) ou foi descartado por validade. */
export type QueueGuardResult =
  | { action: "proceed"; mark: ProactivePayloadMark | null }
  | { action: "discard" };

/** Job retido venceu? Conta do enfileiramento (`job.timestamp`). */
async function expireOrHold(
  job: HoldableJob,
  token: string | undefined,
  input: QueueGuardInput,
  origin: ProactiveOrigin,
  organizationId: string | null,
  d: Extract<ProactiveSendDecision, { allowed: false }>,
  now: () => number,
): Promise<QueueGuardResult> {
  const since = input.payload?.proactiveHeldSince ?? job.timestamp ?? null;
  if (proactiveHoldExpired(d, since, now())) {
    noteProactiveHoldExpired(origin, d.reason, organizationId);
    log.warn({ jobId: job.id, queue: input.queue, origin, reason: d.reason }, "[proactive-guard] job retido venceu: descartado");
    await input.onExpired?.({ origin, reason: d.reason }).catch((err) =>
      log.warn({ jobId: job.id, err: err instanceof Error ? err.message : err }, "[proactive-guard] registro do descarte falhou"),
    );
    return { action: "discard" };
  }
  // 1ª retenção: grava no job quando começou, para a validade valer também
  // na primeira leitura depois da retirada da chave.
  if (input.payload && input.payload.proactiveHeldSince === undefined && job.updateData && job.data && typeof job.data === "object") {
    await job
      .updateData({ ...(job.data as Record<string, unknown>), proactiveHeldSince: now() } as never)
      .catch(() => undefined);
  }
  if (input.payload?.proactiveReleaseSlot !== undefined && job.updateData && job.data && typeof job.data === "object") {
    // Voltou a ser retido: o horário reservado na soltura anterior não vale mais.
    const { proactiveReleaseSlot: _drop, ...rest } = job.data as Record<string, unknown>;
    void _drop;
    await job.updateData(rest as never).catch(() => undefined);
  }
  const backoffCap = await readHoldBackoffMaxMs(organizationId);
  return hold(job, token, now, holdRequeueDelayMs({ sinceMs: input.payload?.proactiveHeldSince ?? null, nowMs: now(), capMs: backoffCap, deadlineMs: since == null ? null : since + d.maxHoldMs }));
}

/**
 * Job retido antes e liberado agora: se a retenção passou da validade da
 * org, descarta em vez de enviar atrasado (sem lote de vencidas).
 */
async function expiredAfterRelease(
  job: HoldableJob,
  input: QueueGuardInput,
  origin: ProactiveOrigin,
  organizationId: string | null,
  now: () => number,
): Promise<boolean> {
  const since = input.payload?.proactiveHeldSince;
  if (since === undefined) return false;
  const maxHold = await readProactiveHoldLimitMs(organizationId);
  if (now() - since <= maxHold) return false;
  noteProactiveHoldExpired(origin, "stopped", organizationId);
  log.warn({ jobId: job.id, queue: input.queue, origin, event: "expired_on_hold" }, "[proactive-guard] liberado depois da validade: descartado");
  await input.onExpired?.({ origin, reason: "stopped" }).catch(() => undefined);
  return true;
}

async function hold(
  job: HoldableJob,
  token: string | undefined,
  now: () => number,
  delayMs: number = PROACTIVE_HOLD_REQUEUE_MS,
): Promise<never> {
  await job.moveToDelayed(now() + delayMs, token);
  throw new DelayedError();
}

/**
 * Job que ficou retido e foi liberado: sai no ritmo de soltura da org
 * (`proactive.release.ratePerMinute`). Sem ritmo configurado, segue na hora
 * (padrão). Sem horário agora, o job volta para a fila no horário reservado,
 * sem gastar tentativa, e ao chegar nele sai sem reservar de novo.
 */
async function paceReleasedJob(
  job: HoldableJob,
  token: string | undefined,
  input: QueueGuardInput,
  origin: ProactiveOrigin,
  organizationId: string | null,
  now: () => number,
): Promise<boolean> {
  const since = input.payload?.proactiveHeldSince;
  if (since === undefined) return false;
  const gate = await gateReleasedItem({
    organizationId,
    now: now(),
    reservedSlot: input.payload?.proactiveReleaseSlot ?? null,
    resolveDeadline: async () => since + (await readProactiveHoldLimitMs(organizationId)),
  });
  if (gate.go) return false;
  if (gate.expired) {
    // O próximo horário livre passa do prazo: descarta já, sem reservar horário.
    noteProactiveHoldExpired(origin, "stopped", organizationId);
    log.warn({ jobId: job.id, queue: input.queue, origin, event: "expired_on_hold" }, "[proactive-guard] sem horário de soltura dentro da validade: descartado");
    await input.onExpired?.({ origin, reason: "stopped" }).catch(() => undefined);
    return true;
  }
  log.info(
    { jobId: job.id, queue: input.queue, origin, org: organizationId, at: gate.at, ratePerMinute: gate.ratePerMinute },
    "[proactive-guard] liberado em ritmo controlado: job adiado até o horário reservado",
  );
  if (gate.slot !== null && job.updateData && job.data && typeof job.data === "object") {
    await job
      .updateData({ ...(job.data as Record<string, unknown>), proactiveReleaseSlot: gate.slot } as never)
      .catch(() => undefined);
  }
  return hold(job, token, now, Math.max(1, gate.at - now()));
}

function countMetric(scope: string, kind: string): void {
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope, kind }))
    .catch(() => undefined);
}

/** Job sem `guardVersion`: veio de produtor anterior ao deploy (ou réplica antiga). */
export function isLegacyUnstampedJob(payload: QueueGuardInput["payload"]): boolean {
  return !!payload && payload.guardVersion === undefined && !payload.proactive;
}

/**
 * Decide o job antes do provedor. `proceed` devolve o carimbo proativo (com a
 * org canônica) para o chamador abrir o escopo, ou `null` se não é proativo.
 * Retido: `moveToDelayed` + `DelayedError` (o BullMQ não conta tentativa).
 * Retido além da validade (24 h padrão; 1 h sem organização): `discard`.
 */
export async function guardQueueJob(
  job: HoldableJob,
  token: string | undefined,
  input: QueueGuardInput,
  now: () => number = Date.now,
): Promise<QueueGuardResult> {
  const payload = input.payload;
  const mark = payload?.proactive ?? null;

  if (mark?.origin) {
    let canonical: string | null;
    try {
      canonical = await input.resolveOrganizationId();
    } catch {
      canonical = null;
    }
    if (canonical && mark.organizationId && canonical !== mark.organizationId) {
      log.warn(
        { jobId: job.id, queue: input.queue, origin: mark.origin },
        "[proactive-guard] org do carimbo diverge da dona do recurso: job retido",
      );
      countMetric("proactive.held.org_mismatch", input.queue);
      const d = await checkProactiveSend({ organizationId: null, origin: mark.origin });
      if (d.allowed) return hold(job, token, now);
      return expireOrHold(job, token, input, mark.origin, null, d, now);
    }
    const organizationId = canonical ?? mark.organizationId;
    const d = await checkProactiveSend({ organizationId, origin: mark.origin });
    if (!d.allowed) {
      log.info(
        { jobId: job.id, queue: input.queue, origin: mark.origin, org: organizationId, reason: d.reason },
        "[proactive-guard] job proativo retido na fila",
      );
      return expireOrHold(job, token, input, mark.origin, organizationId, d, now);
    }
    // Opt-out do contato (carimbado no enfileiramento): relê o registro agora,
    // pega o que entrou na fila antes do pedido. Falha de leitura retém.
    // Envio em massa é descartado aqui; o resto segue e a última etapa (o
    // consumidor passa de novo por `assertOutboundAllowed`) classifica por destino.
    if (mark.contactId) {
      const c = await checkContactProactiveOptOut({
        organizationId,
        contactId: mark.contactId,
        origin: mark.massa ? "campaign" : mark.origin,
        deferToLastStep: !mark.massa,
      });
      if (!c.allowed && c.reason === "read_failed") return hold(job, token, now);
      if (!c.allowed) {
        log.info({ jobId: job.id, queue: input.queue, origin: mark.origin }, "[proactive-guard] contato pediu para não receber proativas: job descartado");
        await input.onOptedOut?.({ origin: mark.origin, message: CONTACT_OPTED_OUT_MESSAGE }).catch(() => undefined);
        return { action: "discard" };
      }
    }
    if (await expiredAfterRelease(job, input, mark.origin, organizationId, now)) return { action: "discard" };
    if (await paceReleasedJob(job, token, input, mark.origin, organizationId, now)) return { action: "discard" };
    return {
      action: "proceed",
      mark: {
        origin: mark.origin,
        organizationId,
        ...(mark.contactId ? { contactId: mark.contactId } : {}),
        ...(mark.massa ? { massa: true } : {}),
        ...(mark.requestRef ? { requestRef: mark.requestRef } : {}),
        ...(mark.floor ? { floor: mark.floor } : {}),
        ...(mark.apiReply ? { apiReply: mark.apiReply } : {}),
      },
    };
  }

  if (isLegacyUnstampedJob(payload)) {
    countMetric("proactive.legacy_unstamped_job", input.queue);
    let organizationId: string | null;
    try {
      organizationId = await input.resolveOrganizationId();
    } catch {
      organizationId = null;
    }
    const d = await checkProactiveSend({ organizationId, origin: "legacy_queue_job" });
    if (!d.allowed) {
      log.warn(
        { jobId: job.id, queue: input.queue, org: organizationId, reason: d.reason },
        "[proactive-guard] job sem carimbo (anterior ao deploy) de org parada: retido",
      );
      return expireOrHold(job, token, input, "legacy_queue_job", organizationId, d, now);
    }
    if (await expiredAfterRelease(job, input, "legacy_queue_job", organizationId, now)) return { action: "discard" };
    if (await paceReleasedJob(job, token, input, "legacy_queue_job", organizationId, now)) return { action: "discard" };
    return { action: "proceed", mark: null };
  }

  return { action: "proceed", mark: null };
}

/**
 * Consumidor de fila com kill switch: decide antes, roda `fn` no escopo da
 * origem carimbada (o ponto de estrangulamento relê a chave a cada tentativa
 * no provedor) e, se o acionamento chegar no meio, retém o job em vez de
 * marcar falha.
 */
export async function runProactiveAwareJob<T>(
  job: HoldableJob,
  token: string | undefined,
  input: QueueGuardInput,
  fn: () => Promise<T>,
  now: () => number = Date.now,
): Promise<T | undefined> {
  const g = await guardQueueJob(job, token, input, now);
  if (g.action === "discard") return undefined;
  const mark = g.mark;
  if (!mark) return fn();
  try {
    return await withProactiveSendScope(mark.origin, fn, mark.organizationId, mark.contactId, {
      ...(mark.massa ? { massa: true } : {}),
      ...(mark.requestRef ? { requestRef: mark.requestRef } : {}),
      ...(mark.floor ? { floor: mark.floor } : {}),
      ...(mark.apiReply ? { apiReply: mark.apiReply } : {}),
    });
  } catch (err) {
    if (!isProactiveSendHeldError(err)) throw err;
    log.info({ jobId: job.id, origin: mark.origin }, "[proactive-guard] acionado durante o envio: job retido");
    return hold(job, token, now);
  }
}
