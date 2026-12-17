import type { Job } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BulkAssignConversationsPayload } from "@/lib/queue";

const mocks = vi.hoisted(() => ({
  assignConversationsInline: vi.fn(),
  invalidateInboxTabCounts: vi.fn(),
  incrementOperationProgress: vi.fn(),
  isOperationCancelled: vi.fn(),
  markOperationFailed: vi.fn(),
  markOperationFinished: vi.fn(),
  markOperationStarted: vi.fn(),
}));

vi.mock("@/services/conversations", () => ({
  assignConversationsInline: mocks.assignConversationsInline,
}));
vi.mock("@/lib/cache/keys", () => ({
  invalidateInboxTabCounts: mocks.invalidateInboxTabCounts,
}));
vi.mock("./_update-progress", () => ({
  incrementOperationProgress: mocks.incrementOperationProgress,
  isOperationCancelled: mocks.isOperationCancelled,
  markOperationFailed: mocks.markOperationFailed,
  markOperationFinished: mocks.markOperationFinished,
  markOperationStarted: mocks.markOperationStarted,
}));

import {
  BULK_ASSIGN_CHUNK_PAUSE_MS,
  BULK_ASSIGN_CHUNK_SIZE,
  processBulkAssignConversations,
} from "./bulk-assign-conversations.job";

const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);

function run(conversationIds: string[]) {
  const payload: BulkAssignConversationsPayload = {
    operationId: "op1",
    organizationId: "org1",
    initiatedByUserId: "u1",
    conversationIds,
    assignedToId: "u2",
    actorRole: "ADMIN",
    canReassignOthers: true,
    canTransfer: true,
    keepDealOwner: null,
  };
  return processBulkAssignConversations(payload, {
    id: "j1",
    attemptsMade: 0,
  } as Job<BulkAssignConversationsPayload>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mocks.isOperationCancelled.mockResolvedValue(false);
  mocks.assignConversationsInline.mockImplementation(
    async ({ ids: chunk }: { ids: string[] }) => ({
      updated: chunk.length - (chunk.includes("c3") ? 1 : 0),
      skipped: chunk.includes("c3") ? ["c3"] : [],
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("processBulkAssignConversations", () => {
  it("anda em blocos, grava progresso a cada bloco e pausa entre eles", async () => {
    const total = BULK_ASSIGN_CHUNK_SIZE * 2 + 7;
    const done = run(ids(total));

    // Primeiro bloco sai sem pausa; o segundo espera a pausa.
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.assignConversationsInline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BULK_ASSIGN_CHUNK_PAUSE_MS - 1);
    expect(mocks.assignConversationsInline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.assignConversationsInline).toHaveBeenCalledTimes(2);

    await vi.runAllTimersAsync();
    await done;

    const chunks = mocks.assignConversationsInline.mock.calls.map(
      ([arg]) => (arg as { ids: string[] }).ids.length,
    );
    expect(chunks).toEqual([BULK_ASSIGN_CHUNK_SIZE, BULK_ASSIGN_CHUNK_SIZE, 7]);
    expect(mocks.assignConversationsInline.mock.calls[0][0]).toMatchObject({
      assignedToId: "u2",
      organizationId: "org1",
      source: "bulk-async",
      actor: { id: "u1", role: "ADMIN" },
    });
    expect(mocks.incrementOperationProgress.mock.calls.map((c) => c[2])).toEqual([
      { processed: BULK_ASSIGN_CHUNK_SIZE, succeeded: BULK_ASSIGN_CHUNK_SIZE - 1, failed: 1 },
      { processed: BULK_ASSIGN_CHUNK_SIZE, succeeded: BULK_ASSIGN_CHUNK_SIZE, failed: 0 },
      { processed: 7, succeeded: 7, failed: 0 },
    ]);
    expect(mocks.markOperationStarted).toHaveBeenCalledTimes(1);
    expect(mocks.markOperationFinished).toHaveBeenCalledWith("op1", "org1");
    expect(mocks.invalidateInboxTabCounts).toHaveBeenCalledWith("org1");
  });

  it("para nos blocos restantes quando a operação é cancelada", async () => {
    mocks.isOperationCancelled
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const done = run(ids(BULK_ASSIGN_CHUNK_SIZE * 3));
    await vi.runAllTimersAsync();
    await done;

    expect(mocks.assignConversationsInline).toHaveBeenCalledTimes(1);
    expect(mocks.incrementOperationProgress).toHaveBeenCalledTimes(1);
    expect(mocks.markOperationFinished).not.toHaveBeenCalled();
  });

  it("lista vazia marca falha sem reatribuir", async () => {
    await run([]);
    expect(mocks.markOperationFailed).toHaveBeenCalledWith(
      "op1",
      "org1",
      "conversationIds vazio",
    );
    expect(mocks.assignConversationsInline).not.toHaveBeenCalled();
  });
});
