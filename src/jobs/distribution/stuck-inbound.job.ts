import { getLogger } from "@/lib/logger";
import type { DistributionStuckInboundPayload } from "@/lib/distribution-execute-queue";
import { distributeStuckInbound } from "@/services/ai/stuck-inbound-distribution";
import { releaseSilentAiConversations } from "@/services/ai/silence-safety-net";

const log = getLogger("jobs.distribution.stuck-inbound");

/**
 * Consome `distribution-execute` / `stuck-inbound`.
 * `distributeStuckInbound` já faz `withSystemContext` por org.
 */
export async function processDistributionStuckInboundJob(
  payload: DistributionStuckInboundPayload,
): Promise<void> {
  const ctx = log.child({
    organizationId: payload.organizationId ?? null,
    stuckMs: payload.stuckMs ?? null,
  });
  ctx.info("stuck-inbound job start");
  const result = await distributeStuckInbound({
    apply: payload.apply ?? true,
    stuckMs: payload.stuckMs,
    sinceMs: payload.sinceMs,
    limit: payload.limit,
    organizationId: payload.organizationId ?? null,
  });
  // Rede do silêncio: só age em agente que ligou a opção (padrão desligada).
  try {
    const net = await releaseSilentAiConversations({
      apply: payload.apply ?? true,
      organizationId: payload.organizationId ?? null,
    });
    if (net.released > 0 || net.failed > 0) ctx.info(net, "silence-net done");
  } catch (err) {
    ctx.warn({ err: err instanceof Error ? err.message : err }, "silence-net falhou");
  }
  ctx.info(
    {
      candidates: result.candidates,
      distributed: result.distributed,
      queued: result.queued,
      failed: result.failed,
    },
    "stuck-inbound job done",
  );
}
