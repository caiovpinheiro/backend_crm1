/**
 * Modo por leads, aplicação de posse e fila por leads x conversa conduzida por
 * agente de IA (`ai.ownershipProtection`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT, CONTACT, CONV, db, resetDb } from "@/services/ai/__tests__/ownership-protection.fixture";
import { resetOwnershipProtectionCache } from "@/services/ai/ownership-protection";

const HUMAN = "pessoa_sorteada";
const convUpdate = vi.fn(async (..._a: unknown[]) => ({}));
const transaction = vi.fn(async (_fn: unknown) => ({ kind: "NO_ELIGIBLE_PARTICIPANT" }));
const claimTx = {
  user: { findUnique: vi.fn(async () => ({ id: HUMAN, name: "Pessoa", type: "HUMAN" })) },
  conversation: {
    findUnique: vi.fn(async () => ({ id: CONV, contactId: CONTACT, externalId: null, assignedToId: AGENT, assignedTo: { id: AGENT, name: "Agente", type: "AI" } })),
    updateMany: vi.fn(async () => ({ count: 1 })),
  },
};
const applyTransaction = vi.fn(async (fn: (t: unknown) => unknown) => fn(claimTx));

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/prisma-base", async () => ({ prismaBase: (await import("@/services/ai/__tests__/ownership-protection.fixture")).fakePrismaBase }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: {
      findUnique: vi.fn(async () => ({ id: CONV, contactId: CONTACT, assignedToId: AGENT, assignedTo: { type: "AI", name: "Agente" } })),
      update: (...a: unknown[]) => convUpdate(...a),
    },
    deal: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
    contact: { findUnique: vi.fn(async () => ({ id: CONTACT, assignedToId: AGENT, assignedTo: { type: "AI", name: "Agente" } })) },
    distributionLeadsExecution: { findUnique: vi.fn(async () => null) },
    $transaction: (fn: (t: unknown) => unknown) => (fn === undefined ? undefined : currentTransaction(fn)),
  },
}));
let currentTransaction: (fn: (t: unknown) => unknown) => unknown = (fn) => transaction(fn);

vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org_sint", getOrgIdOrNull: () => "org_sint" }));
vi.mock("@/services/organization-widgets", () => ({ hasOrganizationWidget: async () => true }));
vi.mock("@/services/distribution/leads/enabled", () => ({ isLeadsDistributionEnabled: async () => true }));
vi.mock("@/lib/channel-session", () => ({ getConversationSession: async () => ({ active: false }) }));
vi.mock("@/services/activity-log", () => ({ logEvent: async () => undefined, runLogEvent: async () => undefined }));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: async () => undefined }));
vi.mock("@/services/deals", () => ({
  assignOwnerToContactClusterTx: async () => ({ contactId: null, dealIds: [], fromOwnerId: null, pipelineIds: [], agentChangedDeals: [] }),
  invalidateBoardsForPipelines: async () => undefined,
  logConversationAssigneeChanges: async () => undefined,
}));
vi.mock("@/services/distribution/leads/department-rules", () => ({
  isLeadsDepartmentRulesEnabled: async () => false,
  eligibleUserIdsByDepartmentRulesTx: async () => [],
}));
vi.mock("@/services/ai/replay-sandbox", () => ({ isReplaySandboxActive: () => false, recordBlockedEffect: () => undefined }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrg: (d: unknown) => d }));
vi.mock("../mode", () => ({ orgSwitchAppliesTo: async () => false, getOrgDistributionMode: async () => "leads" }));
vi.mock("../deal-owner-scope", () => ({ resolveKeepDealOwner: async () => false }));
vi.mock("../ownership-mode", () => ({ resolveOwnershipPlan: async () => "conversation_only" }));

const { executeLeadsDistribution } = await import("../leads/engine");
const { assignWithOwnership } = await import("../ownership-apply");

const target = { conversationId: CONV, contactId: CONTACT };

beforeEach(() => {
  vi.clearAllMocks();
  currentTransaction = (fn) => transaction(fn);
  resetOwnershipProtectionCache();
  resetDb();
});

describe("modo por leads", () => {
  it("chave ligada: origem automação ou sistema não sorteia, não marca rota e não abre transação", async () => {
    for (const triggerSource of ["AUTOMATION", "SYSTEM"] as const) {
      const r = await executeLeadsDistribution({ ...target, triggerSource });
      expect(r).toMatchObject({ success: false, reason: "AI_ATTENDING_PROTECTED", selectedUserId: null });
    }
    expect(convUpdate).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("origem de pessoa, repasse do agente (recorte) e passo com take passam", async () => {
    for (const input of [
      { triggerSource: "MANUAL" as const },
      { triggerSource: "SYSTEM" as const, onlyUserIds: [HUMAN], pendingScope: { departmentId: "d", roleIds: [], userIds: [HUMAN] } },
      { triggerSource: "AUTOMATION" as const, ifAiAttending: "take" as const },
      { triggerSource: "AUTOMATION" as const, ownershipOrigin: "ai_agent" as const },
    ]) {
      transaction.mockClear();
      const r = await executeLeadsDistribution({ ...target, ...input });
      expect(r.reason).not.toBe("AI_ATTENDING_PROTECTED");
      expect(transaction).toHaveBeenCalledTimes(1);
    }
  });

  it("chave desligada: sorteia como sempre (marca a rota e entra na transação)", async () => {
    resetDb({ protection: "off" });
    const r = await executeLeadsDistribution({ ...target, triggerSource: "AUTOMATION" });
    expect(r.reason).toBe("NO_ELIGIBLE_PARTICIPANT");
    expect(convUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { routeMode: "leads" } }));
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("agente em silêncio não protege", async () => {
    db.messages = [];
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 3_600_000);
    const r = await executeLeadsDistribution({ ...target, triggerSource: "AUTOMATION" });
    expect(r.reason).toBe("NO_ELIGIBLE_PARTICIPANT");
  });

  it("passo idempotente: o resultado barrado é gravado para a ocorrência do passo", async () => {
    const create = vi.fn(async () => ({}));
    const { prisma } = await import("@/lib/prisma");
    (prisma as unknown as Record<string, unknown>).distributionLeadsExecution = { findUnique: vi.fn(async () => null), create, upsert: create };
    const r = await executeLeadsDistribution({ ...target, triggerSource: "AUTOMATION", automationContextId: "ctx", stepId: "st", occurrence: 1 });
    expect(r.reason).toBe("AI_ATTENDING_PROTECTED");
    expect(create).toHaveBeenCalled();
  });
});

describe("aplicação de posse (assignWithOwnership)", () => {
  const args = { plan: "conversation_only" as const, mode: "conversation_only" as never, conversationId: CONV, userId: HUMAN, origin: "distribution" };

  beforeEach(() => {
    currentTransaction = (fn) => applyTransaction(fn);
  });

  it("chave ligada: origem automática não aplica (segunda checagem, no ponto da troca)", async () => {
    const r = await assignWithOwnership(args);
    expect(r).toEqual({ status: "kept_ai", agentUserId: AGENT });
    expect(applyTransaction).not.toHaveBeenCalled();
  });

  it("repasse do próprio agente (origem ai_handoff) aplica", async () => {
    const r = await assignWithOwnership({ ...args, origin: "ai_handoff" });
    expect(r.status).toBe("assigned");
    expect(applyTransaction).toHaveBeenCalledTimes(1);
  });

  it("origem de pessoa explícita e passo com take aplicam; chave desligada aplica", async () => {
    expect((await assignWithOwnership({ ...args, ownershipOrigin: "person" })).status).toBe("assigned");
    expect((await assignWithOwnership({ ...args, ifAiAttending: "take" })).status).toBe("assigned");
    resetOwnershipProtectionCache();
    resetDb({ protection: "off" });
    expect((await assignWithOwnership(args)).status).toBe("assigned");
  });
});
