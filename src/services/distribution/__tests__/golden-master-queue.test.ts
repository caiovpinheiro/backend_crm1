/**
 * GOLDEN MASTER das filas: com o modo de propriedade ausente (coluna nula) a
 * fila inteligente e a fila antiga de leads se comportam como no legado.
 * Escrito contra o `origin/main` acaf2558; roda sem alteração na branch do
 * modo por destino.
 *
 *  (a) ninguém elegível → a pendência é gravada exatamente com os campos de sempre;
 *  (b) pendência já aberta → só as tentativas e a origem são atualizadas;
 *  (c) a drenagem pede ao motor exatamente o que sempre pediu;
 *  (d) a fila antiga de leads (linhas PENDING com recorte) é drenada como sempre.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const CONV = "conv_1";
const DEPT = "dept_1";

const h = vi.hoisted(() => ({
  pendingFindFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
  pendingCreate: vi.fn(async (..._a: unknown[]) => ({})),
  pendingUpdate: vi.fn(async (..._a: unknown[]) => ({})),
  convFindUnique: vi.fn(),
  getDistributionResponsibles: vi.fn(),
  leadsPendingFindFirst: vi.fn(),
  leadsPendingUpdate: vi.fn(async (..._a: unknown[]) => ({})),
  leadsPendingUpdateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
  leadsExecute: vi.fn(async (..._a: unknown[]) => ({ success: true, reason: "ASSIGNED", selectedUserId: "u-1", selectedUserName: "Ana" })),
  executeDistribution: vi.fn(async (..._a: unknown[]) => ({ success: true, reason: "ASSIGNED", selectedUserId: "u-1", selectedUserName: "Ana" })),
}));

describe("golden master: fila inteligente (entrada)", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    h.pendingFindFirst.mockResolvedValue(null);
    h.getDistributionResponsibles.mockResolvedValue([{ userId: "x", name: "X", eligible: false, blockedReasons: ["OFFLINE"], queueCount: 0, volume: 1 }]);
    h.convFindUnique.mockImplementation(async (args: { select?: Record<string, unknown> }) => {
      const keys = Object.keys(args.select ?? {}).sort().join(",");
      if (keys === "channelRef") return { channelRef: null };
      if (keys === "lastInboundAt") return { lastInboundAt: new Date() };
      return { assignedToId: null, departmentId: DEPT, contactId: "ct_1", assignedTo: null };
    });
    vi.doMock("@/lib/prisma", () => ({
      prisma: {
        conversation: { findUnique: (...a: unknown[]) => h.convFindUnique(...a), findFirst: vi.fn(async () => null), update: vi.fn(async () => ({ id: CONV })) },
        department: { findUnique: vi.fn(async () => ({ id: DEPT, distributionEnabled: true, distributionMode: "smart", keepDealOwner: false })), findMany: vi.fn(async () => [{ id: DEPT, distributionMode: "smart" }]) },
        deal: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => [{ id: "deal_1" }]), findUnique: vi.fn(async () => ({ contactId: "ct_1" })), updateMany: vi.fn(async () => ({ count: 0 })) },
        distributionLog: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({ id: "log" })), update: vi.fn(async () => ({})) },
        distributionPending: { findFirst: (...a: unknown[]) => h.pendingFindFirst(...a), create: (...a: unknown[]) => h.pendingCreate(...a), update: (...a: unknown[]) => h.pendingUpdate(...a), updateMany: vi.fn(async () => ({ count: 0 })) },
        activityEvent: { findFirst: vi.fn(async () => null) },
        user: { findUnique: vi.fn(async () => ({ type: "HUMAN" })) },
        distributionResponsible: { upsert: vi.fn(async () => ({})) },
        contact: { findUnique: vi.fn(async () => ({ assignedTo: { type: "HUMAN" } })), update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 0 })) },
        $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({ conversation: { update: vi.fn(async () => ({})) }, contact: { update: vi.fn(async () => ({})) }, deal: { updateMany: vi.fn(async () => ({ count: 0 })) } })),
      },
    }));
    vi.doMock("@/lib/org-settings", () => ({ getOrgSettingBool: async () => false, getOrgSetting: async () => null }));
    vi.doMock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org_teste", getRequestContext: () => undefined }));
    vi.doMock("@/services/organization-widgets", () => ({ hasOrganizationWidget: async () => true }));
    vi.doMock("../enabled", () => ({ isDistributionEnabled: async () => true }));
    vi.doMock("../responsibles", () => ({ getDistributionResponsibles: (...a: unknown[]) => h.getDistributionResponsibles(...a) }));
    vi.doMock("@/services/activity-log", () => ({ logEvent: async () => undefined }));
    vi.doMock("@/services/ai/replay-sandbox", () => ({ isReplaySandboxActive: () => false, recordBlockedEffect: () => undefined }));
    vi.doMock("@/lib/channels/retired-whatsapp", () => ({ isRetiredWhatsAppChannel: () => false }));
    vi.doMock("@/services/deals", () => ({ assignDealOwner: vi.fn(), propagateOwnerToContactAndChat: vi.fn(), syncOwnershipForContact: async () => null, assignOwnerToContactClusterTx: async () => ({ dealIds: [], pipelineIds: [] }), invalidateBoardsForPipelines: async () => undefined }));
    vi.doMock("@/lib/channel-session", () => ({ getConversationSession: async () => ({ active: false }) }));
    vi.doMock("../deal-owner-scope", () => ({ resolveKeepDealOwner: async () => false, assignConversationOnly: vi.fn() }));
    vi.doMock("@/services/attendance-guards", () => ({ getHumanAttendanceForConversation: async () => null }));
  });

  const input = { conversationId: CONV, contactId: "ct_1", dealId: "deal_1", departmentIds: [DEPT], reassign: true, allowOrgWideFallback: false, triggerSource: "AI_AGENT" as const };

  it("(a) ninguém elegível: grava a pendência com os campos de sempre, sem coluna de modo", async () => {
    const { executeDistribution } = await import("../engine");
    const r = await executeDistribution(input);
    expect(r.reason).toBe("NO_ELIGIBLE_RESPONSIBLE");
    expect(h.pendingCreate).toHaveBeenCalledTimes(1);
    expect((h.pendingCreate.mock.calls[0][0] as { data: unknown }).data).toStrictEqual({
      organizationId: "org_teste",
      dealId: "deal_1",
      contactId: "ct_1",
      conversationId: CONV,
      distributionType: null,
      triggerSource: "AI_AGENT",
      status: "PENDING",
      attempts: 1,
      lastAttemptAt: expect.any(Date),
    });
  });

  it("(b) pendência já aberta: só tentativas, última tentativa, origem e conversa mudam", async () => {
    h.pendingFindFirst.mockResolvedValue({ id: "p-1", attempts: 2, triggerSource: "AUTOMATION" });
    const { executeDistribution } = await import("../engine");
    await executeDistribution(input);
    expect(h.pendingCreate).not.toHaveBeenCalled();
    expect((h.pendingUpdate.mock.calls[0][0] as { data: unknown }).data).toStrictEqual({
      attempts: 3,
      lastAttemptAt: expect.any(Date),
      triggerSource: expect.any(String),
      conversationId: CONV,
    });
  });
});

describe("golden master: fila inteligente (drenagem)", () => {
  it("(c) pendência com coluna nula: o motor é chamado exatamente como sempre", async () => {
    vi.resetModules();
    vi.doMock("@/lib/prisma", () => ({
      prisma: {
        distributionPending: { findMany: vi.fn(async () => []) },
        conversation: {
          findMany: vi.fn(async (a: { take?: number }) => (a.take ? [{ id: CONV, contactId: "ct_1", departmentId: DEPT }] : [])),
          count: vi.fn(async () => 1),
        },
      },
    }));
    vi.doMock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org_1", runWithContext: async (_c: unknown, fn: () => unknown) => fn() }));
    vi.doMock("@/lib/distribution-drain-queue", () => ({ allowInlineDistributionFallback: () => false, enqueueDistributionDrain: vi.fn(async () => null), isFreshDrainEnqueue: () => false }));
    vi.doMock("@/lib/metrics", () => ({ metrics: { increment: vi.fn(), observe: vi.fn() } }));
    vi.doMock("@/lib/debug-log", () => ({ debugInfo: vi.fn(), debugWarn: vi.fn() }));
    vi.doMock("@/lib/inbox-queue-membership", () => ({ activeInboxQueueGuardWhere: () => ({}) }));
    vi.doMock("@/services/organization-widgets", () => ({ hasOrganizationWidget: async () => true }));
    vi.doMock("../engine", () => ({ executeDistribution: (...a: unknown[]) => h.executeDistribution(...a) }));
    vi.doMock("../enabled", () => ({ isDistributionEnabled: async () => true }));
    vi.doMock("../capacity-released-gate", () => ({ evaluateCapacityReleasedDrain: async () => ({ proceed: true }) }));
    vi.doMock("../pending-drain-store", () => ({ peekPublishedFruitlessCooldown: async () => ({ armed: false }) }));
    vi.doMock("../responsibles", () => ({ getDistributionResponsibles: async () => [{ userId: "u1", eligible: true, departments: [{ id: DEPT }] }] }));
    vi.doMock("../pending-inbound", () => ({ cancelStalePendingOrphans: async () => 0 }));
    vi.doMock("../pending-shared", () => ({
      armFruitlessCooldown: vi.fn(),
      bypassFruitlessIfUserHasSlot: async () => false,
      clearFruitlessCooldown: vi.fn(),
      eligibleInDeptScope: (e: Array<{ departments: Array<{ id: string }> }>, d: string | null) => e.filter((r) => (d === null ? true : r.departments.some((x) => x.id === d))),
      explainEmptyDrain: async () => ({ skipReason: null, skipMessage: null }),
      getDrainState: () => ({ running: false, queuedTrigger: null, queuedUserId: null, timer: null, cooldownUntil: 0, cooldownReason: null, coalesceLogged: false }),
      getWaitingQueueWhere: async () => ({ assignedToId: null }),
      listRequestedPendingConversationIds: async () => [],
      listRequestedPendingSources: async () => new Map([[CONV, "AI_AGENT"]]),
      // Coluna nula = sem entrada.
      listPendingOwnershipModes: async () => new Map(),
      hasRemainingCapacityInScope: () => true,
      liveFreeCapacityForUser: () => 1,
      logCooldownSkip: vi.fn(),
      takeLimitForDept: () => 5,
    }));
    const { processPendingDistributionQueue } = await import("../pending-drain");
    await processPendingDistributionQueue({ trigger: "manual" });
    expect(h.executeDistribution.mock.calls.length).toBeGreaterThan(0);
    expect(h.executeDistribution.mock.calls[0][0]).toStrictEqual({
      dealId: null,
      contactId: "ct_1",
      conversationId: CONV,
      distributionType: null,
      triggerSource: "AI_AGENT",
      departmentId: DEPT,
      reassign: true,
      allowOrgWideFallback: false,
    });
  });
});

describe("golden master: fila antiga de leads", () => {
  it("(d) linha PENDING com recorte: o motor de leads é chamado como sempre e a linha vira RESOLVED", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    let served = false;
    h.leadsPendingFindFirst.mockImplementation(async () => {
      if (served) return null;
      served = true;
      return { id: "lp-1", contactId: "ct_1", dealId: "deal_1", conversationId: CONV, scope: { departmentId: DEPT, roleIds: ["r-1"], userIds: ["u-9"] } };
    });
    vi.doMock("@/lib/prisma", () => ({
      prisma: {
        distributionLeadsPending: { findFirst: (...a: unknown[]) => h.leadsPendingFindFirst(...a), update: (...a: unknown[]) => h.leadsPendingUpdate(...a), updateMany: (...a: unknown[]) => h.leadsPendingUpdateMany(...a) },
        conversation: { findUnique: vi.fn(async () => ({ assignedToId: null, assignedTo: null })) },
        deal: { findUnique: vi.fn(async () => ({ ownerId: null, owner: null })) },
        contact: { findUnique: vi.fn(async () => ({ assignedToId: null, assignedTo: null })) },
      },
    }));
    vi.doMock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org_1" }));
    vi.doMock("@/services/ai-v2/leads-handoff", () => ({
      readLeadsScope: (raw: { departmentId?: string; roleIds?: string[]; userIds?: string[] }) => (raw?.departmentId ? { departmentId: raw.departmentId, roleIds: raw.roleIds ?? [], userIds: raw.userIds ?? [] } : null),
      eligibleUserIdsForScope: async () => ["u-9"],
    }));
    vi.doMock("../leads/engine", () => ({ executeLeadsDistribution: (...a: unknown[]) => h.leadsExecute(...a) }));
    const { drainLeadsPending } = await import("../leads/pending");
    const n = await drainLeadsPending();
    expect(n).toBe(1);
    expect(h.leadsExecute.mock.calls[0][0]).toStrictEqual({
      dealId: "deal_1",
      contactId: "ct_1",
      conversationId: CONV,
      triggerSource: "SYSTEM",
      onlyUserIds: ["u-9"],
      pendingScope: { departmentId: DEPT, roleIds: ["r-1"], userIds: ["u-9"] },
    });
    expect(h.leadsPendingUpdateMany).toHaveBeenCalledWith({
      where: { id: "lp-1", status: "PENDING" },
      data: { status: "RESOLVED", resolvedUserId: "u-1", resolvedAt: expect.any(Date) },
    });
  });
});
