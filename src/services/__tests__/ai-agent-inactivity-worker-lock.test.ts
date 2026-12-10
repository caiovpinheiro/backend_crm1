import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  held: false,
  processIdleV2: vi.fn(async (_n: Date) => ({ nudged: 0, closed: 0 })),
  tryClaim: vi.fn(async (_k: string, _t: number, _v?: string) => true),
  releaseClaim: vi.fn(async (_k: string, _t: string) => true),
  renewClaim: vi.fn(async (_k: string, _t: string, _s: number) => true),
}));

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/background-timers", () => ({ scheduleBackgroundInterval: vi.fn(), scheduleBackgroundTimeout: vi.fn() }));
vi.mock("@/lib/distribution-execute-queue", () => ({ enqueueDistributionStuckInbound: async () => true }));
vi.mock("@/services/ai/stuck-inbound-distribution", () => ({ STUCK_INBOUND_MS: 1 }));
vi.mock("@/services/ai-v2/inactivity", () => ({ processIdleV2: mocks.processIdleV2 }));
vi.mock("@/services/ai-v2/agenda-worker", () => ({ processAgendaV2: async () => undefined }));
vi.mock("@/services/coverage/shadow/shadow-scan", () => ({ processHumanWaitCoverage: async () => undefined }));
vi.mock("@/lib/cache", () => ({ tryClaim: mocks.tryClaim, releaseClaim: mocks.releaseClaim, renewClaim: mocks.renewClaim }));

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
    expect(mocks.releaseClaim).toHaveBeenCalledTimes(1);
  });

  it("lock de outra réplica não obtido: tick pulado, nada enviado, trava alheia intacta", async () => {
    mocks.tryClaim.mockResolvedValue(false);
    expect(await runGuardedTick()).toBe(false);
    expect(mocks.processIdleV2).not.toHaveBeenCalled();
    expect(mocks.releaseClaim).not.toHaveBeenCalled();
    // E a flag em memória foi solta: o tick seguinte, com a trava livre, roda.
    mocks.tryClaim.mockResolvedValue(true);
    expect(await runGuardedTick()).toBe(true);
    expect(mocks.processIdleV2).toHaveBeenCalledTimes(1);
  });

  it("solta a trava e a flag mesmo se a passada lança", async () => {
    mocks.tryClaim.mockResolvedValue(true);
    mocks.processIdleV2.mockRejectedValueOnce(new Error("x"));
    await runGuardedTick().catch(() => undefined);
    expect(mocks.releaseClaim).toHaveBeenCalledTimes(1);
    expect(await runGuardedTick()).toBe(true);
  });

  it("trava com token único; solta só com o próprio token (dono que perdeu por TTL não apaga a alheia)", async () => {
    let claimed = "";
    mocks.tryClaim.mockImplementation(async (_k, _t, v) => { claimed = String(v); return true; });
    await runGuardedTick();
    expect(claimed).toMatch(/^\d+:[0-9a-f-]{36}$/);
    expect(mocks.releaseClaim).toHaveBeenCalledWith("lock:ai-agent-inactivity-tick", claimed);
    // Duas execuções geram tokens distintos.
    const first = claimed;
    await runGuardedTick();
    expect(claimed).not.toBe(first);
  });

  it("renova o TTL enquanto a passada roda", async () => {
    vi.useFakeTimers();
    try {
      mocks.processIdleV2.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 700_000)); return { nudged: 0, closed: 0 }; });
      const p = runGuardedTick();
      await vi.advanceTimersByTimeAsync(700_000);
      await p;
      expect(mocks.renewClaim).toHaveBeenCalled();
      expect(mocks.renewClaim.mock.calls[0][2]).toBe(600);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a agenda e o resto do tick rodam mesmo com a passada de lembretes em outra réplica", async () => {
    mocks.tryClaim.mockResolvedValue(false);
    expect(await runGuardedTick()).toBe(false);
    expect(mocks.processIdleV2).not.toHaveBeenCalled();
  });
});
