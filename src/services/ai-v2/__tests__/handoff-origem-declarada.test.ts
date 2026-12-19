import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A transferência pedida pelo próprio agente declara a origem ("ai_agent"), em todos os caminhos de distribuição
 * de `handoff.ts`, e com a proteção da organização ligada ela passa pelo guarda REAL; a mesma chamada sem origem
 * declarada e vinda de automação/sistema continua barrada. Dados sintéticos.
 */
const mocks = vi.hoisted(() => ({
  executeDistribution: vi.fn(async (_a: Record<string, unknown>): Promise<Record<string, unknown>> => ({ success: true, selectedUserId: "u-1", selectedUserName: "Pessoa A" })),
  leadsExecute: vi.fn(async (_a: Record<string, unknown>) => ({ success: true, selectedUserId: "u-9", selectedUserName: "Pessoa B" })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { updateMany: vi.fn(async () => ({ count: 1 })), update: vi.fn(async () => ({})), findUnique: vi.fn(async () => ({ departmentId: null, assignedToId: "ai-user", contactId: "ct-1", externalId: "e" })) },
    department: { findFirst: vi.fn(async () => ({ id: "dep-1" })) },
    aIAgentConfig: { findUnique: vi.fn() }, distributionRule: { findUnique: vi.fn(), update: vi.fn() }, deal: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/prisma-base", async () => ({ prismaBase: (await import("@/services/ai/__tests__/ownership-protection.fixture")).fakePrismaBase }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org_sint", getOrgIdOrNull: () => "org_sint" }));
vi.mock("@/services/distribution", () => ({ executeDistribution: mocks.executeDistribution }));
vi.mock("@/services/distribution/leads/engine", () => ({ executeLeadsDistribution: mocks.leadsExecute }));
vi.mock("../leads-handoff", () => ({ eligibleUserIdsForScope: vi.fn(async () => ["u-9"]) }));
vi.mock("@/services/conversation-department-event", () => ({ logConversationDepartmentChange: vi.fn() }));
vi.mock("@/services/lead-distribution", () => ({ isAgentAvailable: vi.fn(async () => true) }));
vi.mock("@/services/ai/turn-manager", () => ({ requeueTurnForAssignee: vi.fn() }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("../trace", () => ({ traceStep: vi.fn() }));

import { simpleHandoff } from "../handoff";
import { guardAutomaticOwnershipChange, resetOwnershipProtectionCache, type OwnershipOrigin } from "@/services/ai/ownership-protection";
import { CONV, resetDb } from "@/services/ai/__tests__/ownership-protection.fixture";

beforeEach(() => { vi.clearAllMocks(); resetOwnershipProtectionCache(); resetDb({ protection: "on" }); });
const base = { conversationId: "conv-1", contactId: "ct-1", dealId: "deal-1" };

describe("origem declarada nas transferências do agente", () => {
  it("departamento, regra sem ninguém/destino desconhecido e leads: todas declaram ai_agent", async () => {
    await simpleHandoff({ ...base, destination: { type: "department", id: "dep-1" } } as never);
    await simpleHandoff({ ...base, destination: { type: "automation", id: "x" } } as never);
    await simpleHandoff({ ...base, destination: { type: "department", id: "dep-1" }, leads: { enabled: true, roleIds: ["r"], userIds: ["u-9"] } } as never);
    const calls = [...mocks.executeDistribution.mock.calls, ...mocks.leadsExecute.mock.calls].map((c) => c[0] as { ownershipOrigin?: OwnershipOrigin });
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.map((c) => c.ownershipOrigin)).toEqual(calls.map(() => "ai_agent"));
  });

  it("com a proteção ligada e o agente conduzindo: a origem declarada passa no guarda real; automação/sistema seguem barrados", async () => {
    await simpleHandoff({ ...base, destination: { type: "department", id: "dep-1" } } as never);
    const origin = (mocks.executeDistribution.mock.calls[0][0] as { ownershipOrigin: OwnershipOrigin }).ownershipOrigin;
    expect(await guardAutomaticOwnershipChange({ origin, conversationId: CONV })).toEqual({ blocked: false });
    for (const o of ["automation", "system"] as const) expect((await guardAutomaticOwnershipChange({ origin: o, conversationId: CONV })).blocked).toBe(true);
  });
});
