import { describe, expect, it, vi } from "vitest";

/** A drenagem devolve ao motor o modo e o negócio em escopo que a fila guardou. */
const CONV = "conv_1";
const DEPT = "dept_1";
const exec = vi.fn(async (..._a: unknown[]) => ({ success: true, reason: "ASSIGNED", selectedUserId: "u-1", selectedUserName: "Ana" }));

describe("drenagem da fila inteligente com modo guardado", () => {
  it("passa ownershipMode e o dealId da pendência; sem modo, o pedido é o de sempre", async () => {
    for (const stored of [{ mode: "take_over_unless_human", dealId: "deal_9" }, null] as const) {
      vi.resetModules();
      exec.mockClear();
      vi.doMock("@/lib/prisma", () => ({ prisma: { distributionPending: { findMany: async () => [] }, conversation: { findMany: async (a: { take?: number }) => (a.take ? [{ id: CONV, contactId: "ct_1", departmentId: DEPT }] : []), count: async () => 1 } } }));
      vi.doMock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org_1", runWithContext: async (_c: unknown, fn: () => unknown) => fn() }));
      vi.doMock("@/lib/distribution-drain-queue", () => ({ allowInlineDistributionFallback: () => false, enqueueDistributionDrain: async () => null, isFreshDrainEnqueue: () => false }));
      vi.doMock("@/lib/metrics", () => ({ metrics: { increment: vi.fn(), observe: vi.fn() } }));
      vi.doMock("@/lib/debug-log", () => ({ debugInfo: vi.fn(), debugWarn: vi.fn() }));
      vi.doMock("@/lib/inbox-queue-membership", () => ({ activeInboxQueueGuardWhere: () => ({}) }));
      vi.doMock("@/services/organization-widgets", () => ({ hasOrganizationWidget: async () => true }));
      vi.doMock("../engine", () => ({ executeDistribution: (...a: unknown[]) => exec(...a) }));
      vi.doMock("../enabled", () => ({ isDistributionEnabled: async () => true }));
      vi.doMock("../capacity-released-gate", () => ({ evaluateCapacityReleasedDrain: async () => ({ proceed: true }) }));
      vi.doMock("../pending-drain-store", () => ({ peekPublishedFruitlessCooldown: async () => ({ armed: false }) }));
      vi.doMock("../responsibles", () => ({ getDistributionResponsibles: async () => [{ userId: "u1", eligible: true, departments: [{ id: DEPT }] }] }));
      vi.doMock("../pending-inbound", () => ({ cancelStalePendingOrphans: async () => 0 }));
      vi.doMock("../pending-shared", () => ({
        armFruitlessCooldown: vi.fn(), bypassFruitlessIfUserHasSlot: async () => false, clearFruitlessCooldown: vi.fn(),
        eligibleInDeptScope: (e: Array<{ departments: Array<{ id: string }> }>, d: string | null) => e.filter((r) => (d === null ? true : r.departments.some((x) => x.id === d))),
        explainEmptyDrain: async () => ({ skipReason: null, skipMessage: null }),
        getDrainState: () => ({ running: false, queuedTrigger: null, queuedUserId: null, timer: null, cooldownUntil: 0, cooldownReason: null, coalesceLogged: false }),
        getWaitingQueueWhere: async () => ({ assignedToId: null }), listRequestedPendingConversationIds: async () => [],
        listRequestedPendingSources: async () => new Map([[CONV, "AI_AGENT"]]),
        listPendingOwnershipModes: async () => (stored ? new Map([[CONV, stored]]) : new Map()),
        hasRemainingCapacityInScope: () => true, liveFreeCapacityForUser: () => 1, logCooldownSkip: vi.fn(), takeLimitForDept: () => 5,
      }));
      const { processPendingDistributionQueue } = await import("../pending-drain");
      await processPendingDistributionQueue({ trigger: "manual" });
      const call = exec.mock.calls[0][0] as Record<string, unknown>;
      if (stored) expect(call).toMatchObject({ ownershipMode: "take_over_unless_human", dealId: "deal_9", reassign: true, conversationId: CONV });
      else expect(call).toStrictEqual({ dealId: null, contactId: "ct_1", conversationId: CONV, distributionType: null, triggerSource: "AI_AGENT", departmentId: DEPT, reassign: true, allowOrgWideFallback: false });
    }
  });
});

describe("listPendingOwnershipModes", () => {
  it("lê o modo por conversa; valor desconhecido é ignorado", async () => {
    vi.resetModules();
    vi.doUnmock("../pending-shared");
    vi.doMock("@/lib/prisma", () => ({ prisma: { distributionPending: { findMany: async () => [
      { conversationId: "c1", ownershipMode: "take_over", dealId: "d1" },
      { conversationId: "c2", ownershipMode: "lixo", dealId: null },
      { conversationId: null, ownershipMode: "take_over", dealId: null },
    ] } } }));
    vi.doMock("./../engine", () => ({ executeDistribution: vi.fn() }));
    const { listPendingOwnershipModes } = await import("../pending-shared");
    expect([...(await listPendingOwnershipModes())]).toEqual([["c1", { mode: "take_over", dealId: "d1" }]]);
  });
});
