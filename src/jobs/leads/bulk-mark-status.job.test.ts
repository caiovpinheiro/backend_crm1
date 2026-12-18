import type { Job } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BulkMarkStatusPayload } from "@/lib/queue";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  markDealWon: vi.fn(),
  markDealLost: vi.fn(),
  markDealsTerminalBatch: vi.fn(),
  invalidateBoardsForPipelines: vi.fn(),
  createDealEventsMany: vi.fn(),
  fireTrigger: vi.fn(),
  notifyDealStageChanged: vi.fn(),
  incrementOperationProgress: vi.fn(),
  markOperationFinished: vi.fn(),
  markOperationStarted: vi.fn(),
  markOperationFailed: vi.fn(),
  isOperationCancelled: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { deal: { findMany: mocks.findMany } },
}));
vi.mock("@/services/deals", () => ({
  markDealWon: mocks.markDealWon,
  markDealLost: mocks.markDealLost,
  markDealsTerminalBatch: mocks.markDealsTerminalBatch,
  invalidateBoardsForPipelines: mocks.invalidateBoardsForPipelines,
  createDealEventsMany: mocks.createDealEventsMany,
}));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: mocks.fireTrigger,
  notifyDealStageChanged: mocks.notifyDealStageChanged,
}));
vi.mock("./_update-progress", () => ({
  incrementOperationProgress: mocks.incrementOperationProgress,
  markOperationFinished: mocks.markOperationFinished,
  markOperationStarted: mocks.markOperationStarted,
  markOperationFailed: mocks.markOperationFailed,
  isOperationCancelled: mocks.isOperationCancelled,
  truncateErrorMessage: (err: unknown) =>
    err instanceof Error ? err.message : String(err),
}));

import {
  BULK_MARK_STATUS_CHUNK_PAUSE_MS,
  BULK_MARK_STATUS_CHUNK_SIZE,
  processBulkMarkStatus,
} from "./bulk-mark-status.job";

function run(payload: Partial<BulkMarkStatusPayload>) {
  const full: BulkMarkStatusPayload = {
    operationId: "op1",
    organizationId: "org1",
    initiatedByUserId: "u1",
    dealIds: [],
    status: "LOST",
    ...payload,
  };
  return processBulkMarkStatus(full, { id: "j1", attemptsMade: 0 } as Job<BulkMarkStatusPayload>);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isOperationCancelled.mockResolvedValue(false);
  mocks.createDealEventsMany.mockResolvedValue(undefined);
  mocks.fireTrigger.mockResolvedValue(undefined);
  mocks.notifyDealStageChanged.mockResolvedValue(undefined);
  mocks.invalidateBoardsForPipelines.mockResolvedValue(undefined);
  mocks.markDealsTerminalBatch.mockImplementation(async (ids: string[], status: string) => batch(ids, status));
});
afterEach(() => {
  vi.useRealTimers();
});

/** Resultado do lote com todos gravados na etapa final. */
function batch(ids: string[], status: string, extra?: Record<string, unknown>) {
  return {
    updated: ids.map((dealId) => ({ dealId, stageId: status.toLowerCase() })),
    rejected: [],
    skipped: [],
    pipelineIds: ["p1"],
    effects: [],
    ...extra,
  };
}

describe("processBulkMarkStatus", () => {
  it("marca perdido, pula quem já está no status e registra deal inexistente como falha", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "d1", status: "OPEN", stageId: "s1" },
      { id: "d2", status: "LOST", stageId: "lost" },
    ]);

    await run({ dealIds: ["d1", "d2", "d3"], lostReason: "Sem interesse" });

    expect(mocks.markDealsTerminalBatch).toHaveBeenCalledTimes(1);
    expect(mocks.markDealsTerminalBatch).toHaveBeenCalledWith(["d1"], "LOST", "Sem interesse");
    expect(mocks.markDealLost).not.toHaveBeenCalled();
    expect(mocks.invalidateBoardsForPipelines).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateBoardsForPipelines).toHaveBeenCalledWith(["p1"]);
    expect(mocks.createDealEventsMany).toHaveBeenCalledWith([
      expect.objectContaining({ dealId: "d1", type: "STATUS_CHANGED" }),
    ]);
    expect(mocks.fireTrigger).toHaveBeenCalledWith(
      "deal_lost",
      expect.objectContaining({ dealId: "d1" }),
    );
    expect(mocks.notifyDealStageChanged).toHaveBeenCalledWith("d1", "s1", "lost");
    expect(mocks.incrementOperationProgress).toHaveBeenCalledWith(
      "op1",
      "org1",
      { processed: 3, succeeded: 2, failed: 1 },
      [expect.objectContaining({ itemId: "d3" })],
    );
    expect(mocks.markOperationFinished).toHaveBeenCalledWith("op1", "org1");
  });

  it("transação do bloco falhou: refaz um a um, e um com erro não derruba os outros", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "d1", status: "OPEN", stageId: "s1" },
      { id: "d2", status: "OPEN", stageId: "s1" },
    ]);
    mocks.markDealsTerminalBatch.mockRejectedValue(new Error("deadlock"));
    mocks.markDealWon
      .mockRejectedValueOnce(new Error("NOT_FOUND"))
      .mockResolvedValueOnce({ stageId: "won" });

    await run({ dealIds: ["d1", "d2"], status: "WON" });

    expect(mocks.markDealWon.mock.calls).toEqual([["d1"], ["d2"]]);
    expect(mocks.createDealEventsMany).toHaveBeenCalledWith([
      expect.objectContaining({ dealId: "d2", outcomeSource: "bulk" }),
    ]);
    expect(mocks.notifyDealStageChanged.mock.calls).toEqual([["d2", "s1", "won"]]);
    expect(mocks.incrementOperationProgress).toHaveBeenCalledWith(
      "op1",
      "org1",
      { processed: 2, succeeded: 1, failed: 1 },
      [expect.objectContaining({ itemId: "d1", message: "NOT_FOUND" })],
    );
  });

  it("recusado pelo motivo vira erro do negócio; o que mudou no meio é refeito sozinho", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "ok", status: "OPEN", stageId: "s1" },
      { id: "recusado", status: "OPEN", stageId: "s1" },
      { id: "mudou", status: "OPEN", stageId: "s1" },
    ]);
    mocks.markDealsTerminalBatch.mockResolvedValue(
      batch(["ok"], "LOST", {
        rejected: [{ dealId: "recusado", error: new Error("LOST_REASON_REQUIRED") }],
        skipped: ["mudou"],
      }),
    );
    mocks.markDealLost.mockResolvedValue({ stageId: "lost-2" });

    await run({ dealIds: ["ok", "recusado", "mudou"] });

    expect(mocks.markDealLost.mock.calls).toEqual([["mudou", null]]);
    expect(mocks.fireTrigger.mock.calls.map((c) => c[1].dealId)).toEqual(["ok", "mudou"]);
    expect(mocks.incrementOperationProgress).toHaveBeenCalledWith(
      "op1",
      "org1",
      { processed: 3, succeeded: 2, failed: 1 },
      [expect.objectContaining({ itemId: "recusado", message: "LOST_REASON_REQUIRED" })],
    );
  });

  it("efeitos do lote terminam logo após a gravação, antes do quadro e do histórico", async () => {
    mocks.findMany.mockResolvedValue([{ id: "d1", status: "OPEN", stageId: "s1" }]);
    const order: string[] = [];
    const step = (name: string) => async () => {
      await new Promise((r) => setTimeout(r, 1));
      order.push(name);
    };
    mocks.markDealsTerminalBatch.mockResolvedValue(batch(["d1"], "WON", { effects: [step("estoque")] }));
    mocks.invalidateBoardsForPipelines.mockImplementation(step("quadro"));
    mocks.createDealEventsMany.mockImplementation(step("histórico"));
    mocks.fireTrigger.mockImplementation(step("gatilho"));

    await run({ dealIds: ["d1"], status: "WON" });
    expect(order).toEqual(["estoque", "quadro", "histórico", "gatilho"]);
  });

  it("efeitos do lote: no máximo 3 em voo, aguardados antes do progresso", async () => {
    const ids = ["d1", "d2", "d3", "d4"];
    mocks.findMany.mockResolvedValue(ids.map((id) => ({ id, status: "OPEN", stageId: "s1" })));
    let inFlight = 0;
    let peak = 0;
    let ended = 0;
    const effects = ids.map(() => async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      ended++;
    });
    mocks.markDealsTerminalBatch.mockResolvedValue(batch(ids, "WON", { effects }));
    mocks.incrementOperationProgress.mockImplementationOnce(async () => {
      expect(ended).toBe(4);
    });

    await run({ dealIds: ids, status: "WON" });
    expect(mocks.incrementOperationProgress).toHaveBeenCalledTimes(1);
    expect(peak).toBe(3);
  });

  describe("gatilhos lentos", () => {
    const SLOW = 30_000;
    const total = BULK_MARK_STATUS_CHUNK_SIZE * 3;
    const dealIds = Array.from({ length: total }, (_, i) => `d${i}`);
    let inFlight = 0;
    let peak = 0;
    let fired = 0;
    beforeEach(() => {
      inFlight = peak = fired = 0;
      vi.useFakeTimers();
      mocks.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id, status: "OPEN", stageId: "s1" })),
      );
      const slow = async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((r) => setTimeout(r, SLOW));
        inFlight--;
        fired++;
      };
      mocks.fireTrigger.mockImplementation(slow);
      mocks.notifyDealStageChanged.mockImplementation(slow);
    });

    it("não seguram os blocos seguintes; o job conclui a operação e só então espera a fila", async () => {
      let ended = false;
      const done = run({ dealIds, status: "WON" }).then(() => (ended = true));

      await vi.advanceTimersByTimeAsync(BULK_MARK_STATUS_CHUNK_PAUSE_MS * 2);
      expect(mocks.markDealsTerminalBatch).toHaveBeenCalledTimes(3);
      expect(mocks.markOperationFinished).toHaveBeenCalledTimes(1);
      expect(fired).toBe(0);
      expect(ended).toBe(false);

      await vi.runAllTimersAsync();
      await done;
      // Dois por negócio: ganho/perdido e mudança de etapa.
      expect(fired).toBe(total * 2);
      expect(peak).toBe(3);
    });

    it("cancelada: para de gravar e ainda espera os gatilhos do que já gravou", async () => {
      mocks.isOperationCancelled.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await Promise.all([run({ dealIds, status: "WON" }), vi.runAllTimersAsync()]);
      expect(mocks.markDealsTerminalBatch).toHaveBeenCalledTimes(1);
      expect(fired).toBe(BULK_MARK_STATUS_CHUNK_SIZE * 2);
      expect(mocks.markOperationFinished).not.toHaveBeenCalled();
    });
  });

  it("anda em blocos e pausa entre eles", async () => {
    vi.useFakeTimers();
    mocks.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({ id, status: "OPEN", stageId: "s1" })),
    );
    const dealIds = Array.from({ length: BULK_MARK_STATUS_CHUNK_SIZE + 2 }, (_, i) => `d${i}`);
    const done = run({ dealIds, status: "WON" });

    await vi.advanceTimersByTimeAsync(BULK_MARK_STATUS_CHUNK_PAUSE_MS - 1);
    expect(mocks.markDealsTerminalBatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(mocks.markDealsTerminalBatch.mock.calls.map((c) => c[0].length)).toEqual([
      BULK_MARK_STATUS_CHUNK_SIZE,
      2,
    ]);
    expect(mocks.markOperationFinished).toHaveBeenCalledWith("op1", "org1");
  });

  it("para quando a operação é cancelada", async () => {
    mocks.isOperationCancelled.mockResolvedValue(true);

    await run({ dealIds: ["d1"] });

    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.markOperationFinished).not.toHaveBeenCalled();
  });
});
