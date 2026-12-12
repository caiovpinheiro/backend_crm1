/**
 * Setup global do vitest: a última etapa de envio (`assertOutboundAllowed`)
 * vira, por padrão, só o kill switch (comportamento anterior à decisão central).
 *
 * Motivo: a decisão central lê várias tabelas e, sem organização no contexto,
 * RETÉM o envio proativo (falha segura). Os testes dos outros módulos
 * (cliente da Meta, filas, origens) não montam esse banco; eles continuam
 * testando o que sempre testaram.
 *
 * Os testes DA decisão usam o módulo real: arquivo `*.decision.test.ts` ou
 * `*.integration.test.ts`. O resto do módulo (classificador, `precheckOutbound`
 * por dentro, `decideOutbound`) é sempre o real.
 */
import { expect, vi } from "vitest";

function currentTestPath(): string {
  try {
    const fromState = expect.getState().testPath;
    if (typeof fromState === "string") return fromState;
  } catch {
    /* fora de um teste */
  }
  const worker = (globalThis as { __vitest_worker__?: { filepath?: unknown } }).__vitest_worker__;
  return typeof worker?.filepath === "string" ? worker.filepath : "";
}

export function usesRealOutboundDecision(path: string): boolean {
  return /\.(decision|integration)\.test\.[cm]?[jt]sx?$/.test(path.replace(/\\/g, "/"));
}

vi.mock("@/lib/outbound-decision", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/outbound-decision")>();
  if (usesRealOutboundDecision(currentTestPath())) return actual;
  return {
    ...actual,
    assertOutboundAllowed: async () => {
      // Só o kill switch, como antes da decisão central (resolvido sob demanda:
      // alguns testes mockam esses módulos de forma parcial).
      const guard = await import("@/lib/proactive-send-guard");
      const scope = guard.currentProactiveSendScope();
      if (!scope) return;
      const ctx = await import("@/lib/request-context");
      const d = await guard.checkProactiveSend({ organizationId: scope.organizationId ?? ctx.getOrgIdOrNull(), origin: scope.origin });
      if (!d.allowed) throw new guard.ProactiveSendHeldError(scope.origin, d.reason);
    },
    // Rotas: a pré-checagem só é real nos testes da decisão.
    precheckOutbound: async () => ({ ok: true as const }),
  };
});
