/**
 * Kill switch de envio proativo na saída das filas (E0.1).
 *
 * O enfileiramento carimba `proactive` no payload quando roda dentro de um
 * escopo proativo. O consumidor chama `holdProactiveJobIfStopped` antes do
 * provedor: com a chave acionada (ou ilegível), o job volta para a fila com
 * atraso, sem gastar tentativa, e sai sozinho depois que o acionamento for
 * retirado. Nada é descartado; nada sai enquanto acionado.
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

/**
 * Retorna sem fazer nada se o job não é proativo ou se a org liberou.
 * Retido: move o job para "delayed" e lança `DelayedError` (o BullMQ não
 * conta como falha nem como tentativa).
 */
export async function holdProactiveJobIfStopped(
  job: Pick<Job, "id" | "moveToDelayed">,
  token: string | undefined,
  mark: ProactivePayloadMark | null | undefined,
  now: () => number = Date.now,
): Promise<void> {
  if (!mark?.origin) return;
  const d = await checkProactiveSend({ organizationId: mark.organizationId, origin: mark.origin });
  if (d.allowed) return;
  log.info(
    { jobId: job.id, origin: mark.origin, org: mark.organizationId, reason: d.reason },
    "[proactive-guard] job proativo retido na fila",
  );
  await job.moveToDelayed(now() + PROACTIVE_HOLD_REQUEUE_MS, token);
  throw new DelayedError();
}

/**
 * Consumidor de fila com kill switch: confere antes, roda `fn` no escopo da
 * origem carimbada (o ponto de estrangulamento relê a chave a cada tentativa
 * no provedor) e, se o acionamento chegar no meio, retém o job em vez de
 * marcar falha.
 */
/**
 * Job sem `guardVersion` veio de produtor anterior ao deploy da E0.1: não
 * sabemos se é proativo, então ele passa (reter também o humano seria pior),
 * mas é contado. Zero jobs legados por algumas janelas = transição drenada.
 */
export function noteLegacyJobIfUnstamped(
  queue: "meta-outbound" | "meta-attach" | "baileys-outbound",
  payload: { guardVersion?: number; proactive?: unknown } | null | undefined,
): boolean {
  if (!payload || payload.guardVersion !== undefined || payload.proactive) return false;
  log.warn({ queue }, "[proactive-guard] job sem carimbo (produtor anterior ao kill switch) processado sem releitura");
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope: "proactive.legacy_unstamped_job", kind: queue }))
    .catch(() => undefined);
  return true;
}

export async function runProactiveAwareJob<T>(
  job: Pick<Job, "id" | "moveToDelayed">,
  token: string | undefined,
  mark: ProactivePayloadMark | null | undefined,
  fn: () => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  await holdProactiveJobIfStopped(job, token, mark, now);
  if (!mark?.origin) return fn();
  try {
    return await withProactiveSendScope(mark.origin, fn);
  } catch (err) {
    if (!isProactiveSendHeldError(err)) throw err;
    log.info({ jobId: job.id, origin: mark.origin }, "[proactive-guard] acionado durante o envio: job retido");
    await job.moveToDelayed(now() + PROACTIVE_HOLD_REQUEUE_MS, token);
    throw new DelayedError();
  }
}
