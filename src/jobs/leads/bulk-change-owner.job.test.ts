import type { Job } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BulkChangeOwnerPayload } from "@/lib/queue";

const mocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  dealFindMany: vi.fn(),
  assignDealOwner: vi.fn(),
  assignDealOwnersBatch: vi.fn(),
  createDealEventsMany: vi.fn(),
  invalidateBoardsForPipelines: vi.fn(),
  logConversationAssigneeChangesMany: vi.fn(),
  fireTrigger: vi.fn(),
  incrementOperationProgress: vi.fn(),
  isOperationCancelled: vi.fn(),
  markOperationFinished: vi.fn(),
  markOperationStarted: vi.fn(),
  markOperationFailed: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: mocks.userFindUnique },
    deal: { findMany: mocks.dealFindMany },
  },
}));
vi.mock("@/services/deals", () => ({
  assignDealOwner: mocks.assignDealOwner,
  assignDealOwnersBatch: mocks.assignDealOwnersBatch,
  createDealEventsMany: mocks.createDealEventsMany,
  invalidateBoardsForPipelines: mocks.invalidateBoardsForPipelines,
  logConversationAssigneeChangesMany: mocks.logConversationAssigneeChangesMany,
}));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: mocks.fireTrigger }));
vi.mock("./_update-progress", () => ({
  incrementOperationProgress: mocks.incrementOperationProgress,
  isOperationCancelled: mocks.isOperationCancelled,
  markOperationFinished: mocks.markOperationFinished,
  markOperationStarted: mocks.markOperationStarted,
  markOperationFailed: mocks.markOperationFailed,
  truncateErrorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

import {
  BULK_CHANGE_OWNER_CHUNK_PAUSE_MS,
  BULK_CHANGE_OWNER_CHUNK_SIZE,
  processBulkChangeOwner,
} from "./bulk-change-owner.job";

function run(payload: Partial<BulkChangeOwnerPayload>) {
  const full: BulkChangeOwnerPayload = {
    operationId: "op1",
    organizationId: "org1",
    initiatedByUserId: "u1",
    dealIds: [],
    ownerId: "admin",
    ...payload,
  };
  return processBulkChangeOwner(full, { id: "j1", attemptsMade: 0 } as Job<BulkChangeOwnerPayload>);
}

/** Todo negócio pedido existe, com dono "old" (salvo os listados em `owned`). */
function seedDeals(owned: string[] = []) {
  mocks.dealFindMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) =>
    args.where.id.in.map((id) => ({
      id,
      ownerId: owned.includes(id) ? "admin" : "old",
      owner: { name: owned.includes(id) ? "Admin Sistema" : "Ana" },
    })),
  );
}

function batchResult(ids: string[]) {
  return {
    missingDealIds: [],
    pipelineIds: ["p1", "p2"],
    conversationChanges: ids.map((id) => ({ conversationId: `v-${id}` })),
    agentChanged: ids.map((id) => ({ dealId: id, contactId: `c-${id}`, fromOwnerId: "old" })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.userFindUnique.mockResolvedValue({ type: "HUMAN", name: "Admin Sistema" });
  mocks.isOperationCancelled.mockResolvedValue(false);
  mocks.assignDealOwnersBatch.mockImplementation(async (ids: string[]) => batchResult(ids));
  mocks.createDealEventsMany.mockResolvedValue(undefined);
  mocks.invalidateBoardsForPipelines.mockResolvedValue(undefined);
  mocks.logConversationAssigneeChangesMany.mockResolvedValue(undefined);
  mocks.fireTrigger.mockResolvedValue(undefined);
  mocks.assignDealOwner.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("processBulkChangeOwner — bloco gravado em lote", () => {
  it("um lote por bloco: só quem muda de dono, histórico, board e gatilhos", async () => {
    seedDeals(["d2"]);
    mocks.dealFindMany.mockImplementationOnce(async () => [
      { id: "d1", ownerId: "old", owner: { name: "Ana" } },
      { id: "d2", ownerId: "admin", owner: { name: "Admin Sistema" } },
      { id: "d3", ownerId: null, owner: null },
    ]);

    await run({ dealIds: ["d1", "d2", "d3", "sumiu"] });

    expect(mocks.assignDealOwnersBatch).toHaveBeenCalledTimes(1);
    expect(mocks.assignDealOwnersBatch).toHaveBeenCalledWith(["d1", "d3"], "admin", {
      owner: { type: "HUMAN", name: "Admin Sistema" },
    });
    expect(mocks.assignDealOwner).not.toHaveBeenCalled();

    expect(mocks.createDealEventsMany).toHaveBeenCalledTimes(1);
    expect(mocks.createDealEventsMany.mock.calls[0]![0]).toEqual([
      {
        dealId: "d1",
        userId: "u1",
        type: "OWNER_CHANGED",
        meta: { from: { id: "old", name: "Ana" }, to: { id: "admin", name: "Admin Sistema" } },
      },
      {
        dealId: "d3",
        userId: "u1",
        type: "OWNER_CHANGED",
        meta: { from: null, to: { id: "admin", name: "Admin Sistema" } },
      },
    ]);

    expect(mocks.logConversationAssigneeChangesMany).toHaveBeenCalledTimes(1);
    expect(mocks.logConversationAssigneeChangesMany).toHaveBeenCalledWith([
      { conversationId: "v-d1" },
      { conversationId: "v-d3" },
    ]);
    expect(mocks.invalidateBoardsForPipelines).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateBoardsForPipelines).toHaveBeenCalledWith(["p1", "p2"]);

    expect(mocks.fireTrigger.mock.calls).toEqual([
      ["agent_changed", { dealId: "d1", contactId: "c-d1", data: { fromOwnerId: "old", toOwnerId: "admin" } }],
      ["agent_changed", { dealId: "d3", contactId: "c-d3", data: { fromOwnerId: "old", toOwnerId: "admin" } }],
    ]);

    // d2 já era do Admin: sucesso sem evento; "sumiu" não existe.
    expect(mocks.incrementOperationProgress).toHaveBeenCalledWith(
      "op1",
      "org1",
      { processed: 4, succeeded: 3, failed: 1 },
      [expect.objectContaining({ itemId: "sumiu" })],
    );
    expect(mocks.markOperationFinished).toHaveBeenCalledTimes(1);
  });

  it("negócio que sumiu entre a leitura e a transação vira erro, sem evento", async () => {
    seedDeals();
    mocks.assignDealOwnersBatch.mockImplementationOnce(async (ids: string[]) => ({
      ...batchResult(ids.filter((id) => id !== "d2")),
      missingDealIds: ["d2"],
    }));

    await run({ dealIds: ["d1", "d2"] });

    const events = mocks.createDealEventsMany.mock.calls[0]![0] as { dealId: string }[];
    expect(events.map((e) => e.dealId)).toEqual(["d1"]);
    expect(mocks.incrementOperationProgress).toHaveBeenCalledWith(
      "op1",
      "org1",
      { processed: 2, succeeded: 1, failed: 1 },
      [expect.objectContaining({ itemId: "d2" })],
    );
  });

  it("chamadas por bloco não crescem com o bloco; pausa entre blocos", async () => {
    vi.useFakeTimers();
    seedDeals();
    const ids = Array.from({ length: BULK_CHANGE_OWNER_CHUNK_SIZE * 2 + 10 }, (_, i) => `d${i}`);

    const done = run({ dealIds: ids });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.assignDealOwnersBatch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BULK_CHANGE_OWNER_CHUNK_PAUSE_MS - 1);
    expect(mocks.assignDealOwnersBatch).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    await done;

    // 3 blocos (50 + 50 + 10): os mesmos comandos em cada um.
    for (const m of [
      mocks.dealFindMany,
      mocks.assignDealOwnersBatch,
      mocks.createDealEventsMany,
      mocks.logConversationAssigneeChangesMany,
      mocks.invalidateBoardsForPipelines,
      mocks.incrementOperationProgress,
    ]) {
      expect(m).toHaveBeenCalledTimes(3);
    }
    expect(mocks.userFindUnique).toHaveBeenCalledTimes(1);
    expect(mocks.assignDealOwnersBatch.mock.calls.map((c) => (c[0] as string[]).length)).toEqual([
      50, 50, 10,
    ]);
  });

  it("gatilhos agent_changed: no máximo 3 em voo e todos aguardados antes do progresso", async () => {
    seedDeals();
    let inFlight = 0;
    let peak = 0;
    mocks.fireTrigger.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
    });
    mocks.incrementOperationProgress.mockImplementation(async () => {
      expect(inFlight).toBe(0);
    });

    await run({ dealIds: Array.from({ length: 10 }, (_, i) => `d${i}`) });

    expect(mocks.fireTrigger).toHaveBeenCalledTimes(10);
    expect(peak).toBe(3);
  });

  it("transação do bloco falhou: refaz negócio a negócio com assignDealOwner", async () => {
    seedDeals();
    mocks.assignDealOwnersBatch.mockRejectedValueOnce(new Error("deadlock"));
    mocks.assignDealOwner.mockImplementation(async (id: string) => {
      if (id === "d2") throw new Error("falhou d2");
    });

    await run({ dealIds: ["d1", "d2", "d3"] });

    expect(mocks.assignDealOwner.mock.calls.map((c) => c[0])).toEqual(["d1", "d2", "d3"]);
    expect(mocks.assignDealOwner).toHaveBeenCalledWith("d1", "admin");
    // assignDealOwner já loga, invalida e dispara por conta própria.
    expect(mocks.logConversationAssigneeChangesMany).not.toHaveBeenCalled();
    expect(mocks.fireTrigger).not.toHaveBeenCalled();
    const events = mocks.createDealEventsMany.mock.calls[0]![0] as { dealId: string }[];
    expect(events.map((e) => e.dealId)).toEqual(["d1", "d3"]);
    expect(mocks.incrementOperationProgress).toHaveBeenCalledWith(
      "op1",
      "org1",
      { processed: 3, succeeded: 2, failed: 1 },
      [expect.objectContaining({ itemId: "d2", message: "falhou d2" })],
    );
  });

  it("cancelada entre blocos: para sem gravar o resto", async () => {
    vi.useFakeTimers();
    seedDeals();
    mocks.isOperationCancelled.mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const done = run({ dealIds: Array.from({ length: 60 }, (_, i) => `d${i}`) });
    await vi.runAllTimersAsync();
    await done;

    expect(mocks.assignDealOwnersBatch).toHaveBeenCalledTimes(1);
    expect(mocks.markOperationFinished).not.toHaveBeenCalled();
  });
});
