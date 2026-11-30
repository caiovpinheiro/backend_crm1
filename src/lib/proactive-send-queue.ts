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
import {
  checkProactiveSend,
  isProactiveSendHeldError,
  withProactiveSendScope,
  type ProactivePayloadMark,
} from "@/lib/proactive-send-guard";

const log = getLogger("proactive-send-queue");

/** Intervalo da nova leitura de um job retido. */
export const PROACTIVE_HOLD_REQUEUE_MS = 5 * 60_000;

export type ProactiveQueueName = "meta-outbound" | "meta-attach" | "baileys-outbound";

type HoldableJob = Pick<Job, "id" | "moveToDelayed">;

export type QueueGuardInput = {
  queue: ProactiveQueueName;
  payload: { proactive?: ProactivePayloadMark | null; guardVersion?: number } | null | undefined;
  /**
   * Org dona do recurso, lida do registro persistido (conversa ou canal),
   * nunca de parâmetro externo. `null` = não resolvida (retém se precisar ler).
   */
  resolveOrganizationId: () => Promise<string | null>;
};

async function hold(job: HoldableJob, token: string | undefined, now: () => number): Promise<never> {
  await job.moveToDelayed(now() + PROACTIVE_HOLD_REQUEUE_MS, token);
  throw new DelayedError();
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
 * Decide o job antes do provedor. Devolve o carimbo proativo (com a org
 * canônica) para o chamador abrir o escopo, ou `null` se não é proativo.
 * Retido: `moveToDelayed` + `DelayedError` (o BullMQ não conta tentativa).
 */
export async function guardQueueJob(
  job: HoldableJob,
  token: string | undefined,
  input: QueueGuardInput,
  now: () => number = Date.now,
): Promise<ProactivePayloadMark | null> {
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
      return hold(job, token, now);
    }
    const organizationId = canonical ?? mark.organizationId;
    const d = await checkProactiveSend({ organizationId, origin: mark.origin });
    if (!d.allowed) {
      log.info(
        { jobId: job.id, queue: input.queue, origin: mark.origin, org: organizationId, reason: d.reason },
        "[proactive-guard] job proativo retido na fila",
      );
      return hold(job, token, now);
    }
    return { origin: mark.origin, organizationId };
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
      return hold(job, token, now);
    }
    return null;
  }

  return null;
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
): Promise<T> {
  const mark = await guardQueueJob(job, token, input, now);
  if (!mark) return fn();
  try {
    return await withProactiveSendScope(mark.origin, fn, mark.organizationId);
  } catch (err) {
    if (!isProactiveSendHeldError(err)) throw err;
    log.info({ jobId: job.id, origin: mark.origin }, "[proactive-guard] acionado durante o envio: job retido");
    return hold(job, token, now);
  }
}
