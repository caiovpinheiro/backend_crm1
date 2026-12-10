/**
 * O worker de inatividade chama a passada de cobertura (sombra) e o interruptor
 * `AI_HUMAN_WAIT_COVERAGE_WORKER=0` a desliga. Falha da passada não derruba o tick.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const w = vi.hoisted(() => ({
  cover: vi.fn(async (..._a: unknown[]) => ({})),
  idle: vi.fn(async (..._a: unknown[]) => undefined),
  agenda: vi.fn(async (..._a: unknown[]) => undefined),
  stuck: vi.fn(async (..._a: unknown[]) => true),
}));

vi.mock("@/services/coverage/shadow/shadow-scan", () => ({ processHumanWaitCoverage: w.cover }));
vi.mock("@/services/ai-v2/inactivity", () => ({ processIdleV2: w.idle }));
vi.mock("@/services/ai-v2/agenda-worker", () => ({ processAgendaV2: w.agenda }));
vi.mock("@/lib/distribution-execute-queue", () => ({ enqueueDistributionStuckInbound: w.stuck }));
vi.mock("@/lib/background-timers", () => ({ scheduleBackgroundInterval: vi.fn(), scheduleBackgroundTimeout: vi.fn() }));

import { tickOnce } from "@/services/ai-agent-inactivity-worker";

const NOW = new Date("2026-12-10T15:00:00.000Z");

describe("tickOnce x cobertura (sombra)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AI_HUMAN_WAIT_COVERAGE_WORKER;
  });

  it("padrão: roda a passada com o relógio do tick, sem mexer nas outras", async () => {
    await tickOnce(NOW);
    expect(w.cover).toHaveBeenCalledTimes(1);
    expect(w.cover).toHaveBeenCalledWith(NOW);
    expect(w.idle).toHaveBeenCalledTimes(1);
    expect(w.agenda).toHaveBeenCalledTimes(1);
    expect(w.stuck).toHaveBeenCalledTimes(1);
    // A cobertura roda DEPOIS da rede de segurança: um atraso dela não atrasa a distribuição.
    expect(w.stuck.mock.invocationCallOrder[0]!).toBeLessThan(w.cover.mock.invocationCallOrder[0]!);
  });

  it("AI_HUMAN_WAIT_COVERAGE_WORKER=0 desliga só a cobertura", async () => {
    process.env.AI_HUMAN_WAIT_COVERAGE_WORKER = "0";
    await tickOnce(NOW);
    expect(w.cover).not.toHaveBeenCalled();
    expect(w.idle).toHaveBeenCalledTimes(1);
    expect(w.stuck).toHaveBeenCalledTimes(1);
  });

  it("falha da passada não derruba o tick nem as passadas seguintes", async () => {
    w.cover.mockRejectedValueOnce(new Error("falha sintetica"));
    await expect(tickOnce(NOW)).resolves.toBeUndefined();
    expect(w.stuck).toHaveBeenCalledTimes(1);
  });
});
