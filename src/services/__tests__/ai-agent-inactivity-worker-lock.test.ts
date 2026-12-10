import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  held: false,
  processIdleV2: vi.fn(async (_n: Date) => ({ nudged: 0, closed: 0 })),
  tryClaim: vi.fn(async (_k: string, _t: number, _v?: string) => true),
  del: vi.fn(async (..._k: string[]) => undefined),
}));

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/background-timers", () => ({ scheduleBackgroundInterval: vi.fn(), scheduleBackgroundTimeout: vi.fn() }));
vi.mock("@/lib/distribution-execute-queue", () => ({ enqueueDistributionStuckInbound: async () => true }));
vi.mock("@/services/ai/stuck-inbound-distribution", () => ({ STUCK_INBOUND_MS: 1 }));
vi.mock("@/services/ai-v2/inactivity", () => ({ processIdleV2: mocks.processIdleV2 }));
vi.mock("@/services/ai-v2/agenda-worker", () => ({ processAgendaV2: async () => undefined }));
vi.mock("@/services/coverage/shadow/shadow-scan", () => ({ processHumanWaitCoverage: async () => undefined }));
vi.mock("@/lib/cache", () => ({ tryClaim: mocks.tryClaim, del: mocks.del }));

import { runGuardedTick } from "../ai-agent-inactivity-worker";

describe("passada única do worker de inatividade", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tryClaim.mockResolvedValue(true);
    mocks.processIdleV2.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 30)); return { nudged: 0, closed: 0 }; });
  });

  it("5 ticks sobrepostos no mesmo processo: roda 1", async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => runGuardedTick()));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(mocks.processIdleV2).toHaveBeenCalledTimes(1);
    expect(mocks.del).toHaveBeenCalledTimes(1);
  });

  it("lock de outra réplica não obtido: tick pulado, nada enviado, trava alheia intacta", async () => {
    mocks.tryClaim.mockResolvedValue(false);
    expect(await runGuardedTick()).toBe(false);
    expect(mocks.processIdleV2).not.toHaveBeenCalled();
    expect(mocks.del).not.toHaveBeenCalled();
    // E a flag em memória foi solta: o tick seguinte, com a trava livre, roda.
    mocks.tryClaim.mockResolvedValue(true);
    expect(await runGuardedTick()).toBe(true);
    expect(mocks.processIdleV2).toHaveBeenCalledTimes(1);
  });

  it("solta a trava e a flag mesmo se a passada lança", async () => {
    mocks.tryClaim.mockResolvedValue(true);
    mocks.processIdleV2.mockRejectedValueOnce(new Error("x"));
    await runGuardedTick().catch(() => undefined);
    expect(mocks.del).toHaveBeenCalledTimes(1);
    expect(await runGuardedTick()).toBe(true);
  });
});
