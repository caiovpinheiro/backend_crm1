import { getLogger } from "@/lib/logger";
import type { DistributionStuckInboundPayload } from "@/lib/distribution-execute-queue";
import { distributeStuckInbound } from "@/services/ai/stuck-inbound-distribution";
import { releaseSilentAiConversations } from "@/services/ai/silence-safety-net";
import { releaseSilentAutomationConversations } from "@/services/automation-silent-release";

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
  // Sem try, uma exceção aqui pularia as duas redes abaixo (silêncio da IA e da automação).
  let result: Awaited<ReturnType<typeof distributeStuckInbound>> | null = null;
  let stuckError: unknown = null;
  try {
    result = await distributeStuckInbound({
      apply: payload.apply ?? true,
      stuckMs: payload.stuckMs,
      sinceMs: payload.sinceMs,
      limit: payload.limit,
      organizationId: payload.organizationId ?? null,
    });
  } catch (err) {
    stuckError = err;
    ctx.error({ err: err instanceof Error ? err.message : err }, "stuck-inbound falhou; segue para as redes do silêncio");
  }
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
  // Mensagem consumida em silêncio por automação: conversa órfã volta para a IA
  // ou a fila (`automation.silentReleaseMinutes`, padrão 10; "0" desliga).
  try {
    const silent = await releaseSilentAutomationConversations({
      apply: payload.apply ?? true,
      organizationId: payload.organizationId ?? null,
    });
    // Sempre loga: prova que a rede rodou, inclusive com zero soltas.
    ctx.info(silent, "automation-silent-release done");
  } catch (err) {
    ctx.warn({ err: err instanceof Error ? err.message : err }, "automation-silent-release falhou");
  }
  // Propaga a falha depois das redes: a fila registra o job como falho e tenta de novo.
  if (stuckError) throw stuckError;
  ctx.info(
    {
      candidates: result?.candidates ?? 0,
      distributed: result?.distributed ?? 0,
      queued: result?.queued ?? 0,
      failed: result?.failed ?? 0,
    },
    "stuck-inbound job done",
  );
}
