import type { Job } from "bullmq";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BulkResolveConversationsPayload } from "@/lib/queue";

const mocks = vi.hoisted(() => ({
  resolveConversationsInline: vi.fn(),
  invalidateInboxTabCounts: vi.fn(),
  incrementOperationProgress: vi.fn(),
  isOperationCancelled: vi.fn(),
  markOperationFailed: vi.fn(),
  markOperationFinished: vi.fn(),
  markOperationStarted: vi.fn(),
}));

vi.mock("@/services/conversations", () => ({
  resolveConversationsInline: mocks.resolveConversationsInline,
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
  BULK_RESOLVE_CHUNK_PAUSE_MS,
  BULK_RESOLVE_CHUNK_SIZE,
  processBulkResolveConversations,
} from "./bulk-resolve-conversations.job";

const ids = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);

function run(conversationIds: string[], extra?: Partial<BulkResolveConversationsPayload>) {
  const payload: BulkResolveConversationsPayload = {
    operationId: "op1",
    organizationId: "org1",
    initiatedByUserId: "u1",
    conversationIds,
    keepAgent: false,
    keepDepartment: true,
    ...extra,
  };
  return processBulkResolveConversations(payload, {
    id: "j1",
    attemptsMade: 0,
  } as Job<BulkResolveConversationsPayload>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mocks.isOperationCancelled.mockResolvedValue(false);
  // c0: já encerrada; c1: não existe; o resto encerra.
  mocks.resolveConversationsInline.mockImplementation(
    async ({ ids: chunk }: { ids: string[] }) => {
      const alreadyResolved = chunk.includes("c0") ? 1 : 0;
      const missing = chunk.includes("c1") ? 1 : 0;
      return { updated: chunk.length - alreadyResolved - missing, missing };
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
});

describe("processBulkResolveConversations", () => {
  it("anda em blocos, grava progresso a cada bloco e pausa entre eles", async () => {
    const total = BULK_RESOLVE_CHUNK_SIZE * 2 + 3;
    const done = run(ids(total), {
      tabulationId: "t1",
      tabulationDepartmentId: "d1",
      tabulationName: "Venda",
      tabulationNumber: 4,
      skipAutomations: true,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.resolveConversationsInline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BULK_RESOLVE_CHUNK_PAUSE_MS - 1);
    expect(mocks.resolveConversationsInline).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.resolveConversationsInline).toHaveBeenCalledTimes(2);

    await vi.runAllTimersAsync();
    await done;

    const chunks = mocks.resolveConversationsInline.mock.calls.map(
      ([arg]) => (arg as { ids: string[] }).ids.length,
    );
    expect(chunks).toEqual([BULK_RESOLVE_CHUNK_SIZE, BULK_RESOLVE_CHUNK_SIZE, 3]);
    expect(mocks.resolveConversationsInline.mock.calls[0][0]).toMatchObject({
      keepAgent: false,
      keepDepartment: true,
      skipAutomations: true,
      // Histórico e gatilhos terminam antes da pausa entre blocos.
      awaitSideEffects: true,
      tabulation: {
        tabulationId: "t1",
        departmentId: "d1",
        name: "Venda",
        number: 4,
        ancestorIds: [],
      },
    });
    // Já encerrada conta como sucesso; inexistente como falha.
    expect(mocks.incrementOperationProgress.mock.calls.map((c) => c[2])).toEqual([
      { processed: BULK_RESOLVE_CHUNK_SIZE, succeeded: BULK_RESOLVE_CHUNK_SIZE - 1, failed: 1 },
      { processed: BULK_RESOLVE_CHUNK_SIZE, succeeded: BULK_RESOLVE_CHUNK_SIZE, failed: 0 },
      { processed: 3, succeeded: 3, failed: 0 },
    ]);
    expect(mocks.markOperationFinished).toHaveBeenCalledWith("op1", "org1");
    expect(mocks.invalidateInboxTabCounts).toHaveBeenCalledWith("org1");
  });

  it("para nos blocos restantes quando a operação é cancelada", async () => {
    mocks.isOperationCancelled
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const done = run(ids(BULK_RESOLVE_CHUNK_SIZE * 3));
    await vi.runAllTimersAsync();
    await done;

    expect(mocks.resolveConversationsInline).toHaveBeenCalledTimes(1);
    expect(mocks.incrementOperationProgress).toHaveBeenCalledTimes(1);
    expect(mocks.markOperationFinished).not.toHaveBeenCalled();
  });

  it("lista vazia marca falha sem encerrar", async () => {
    await run([]);
    expect(mocks.markOperationFailed).toHaveBeenCalledWith(
      "op1",
      "org1",
      "conversationIds vazio",
    );
    expect(mocks.resolveConversationsInline).not.toHaveBeenCalled();
  });
});
