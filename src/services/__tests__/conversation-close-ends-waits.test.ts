/**
 * Encerramento da conversa chama o hook que termina as esperas de automação
 * vinculadas (#422). Sem Postgres. T16: acompanhar (followUp), reabrir e
 * regravar o encerramento de conversa já fechada não chamam o hook. O hook roda
 * antes do gatilho "conversa tabulada" e nunca derruba o encerramento.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    order: [] as string[],
    conversation: {
      findMany: vi.fn().mockResolvedValue([] as unknown[]),
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    deal: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
    automationContext: { findMany: vi.fn() },
    endWaits: vi.fn(),
    fireTrigger: vi.fn(),
    logEvent: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: vi.fn().mockResolvedValue([]),
    conversation: h.conversation,
    deal: h.deal,
    automationContext: h.automationContext,
    contact: { count: vi.fn() },
    user: { findMany: vi.fn().mockResolvedValue([]) },
  },
  allocateOrgNumber: vi.fn(),
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/services/activity-log", () => ({
  logEvent: h.logEvent,
  logEventsMany: vi.fn().mockResolvedValue(undefined),
  userIdForFk: (v: unknown) => v ?? null,
}));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingFor: vi.fn().mockResolvedValue(null),
  getOrgSetting: vi.fn().mockResolvedValue(null),
  getOrgSettingBool: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/cache/keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache/keys")>()),
  scheduleTabCountsInvalidation: vi.fn(),
}));
vi.mock("@/services/channels", () => ({
  parseInboxFilterChannelIds: (ids: string[]) => ({ ids, missing: [], deleted: false }),
}));
vi.mock("@/services/kanban-filters", () => ({
  SOURCE_NONE: "__none__",
  findContactIdsByPhoneDigits: vi.fn().mockResolvedValue([]),
  resolveConversationSearchCandidates: vi.fn(async () => ({ contactIds: [], assignedToIds: [] })),
}));
vi.mock("@/lib/contact-avatar-fallback", () => ({
  enrichContactsWithUserAvatarFallback: vi.fn(async (c: unknown[]) => c),
}));
vi.mock("@/services/distribution/pending", () => ({
  scheduleProcessPendingDistributionQueue: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/deals", () => ({
  clearContactOwnershipOnClose: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/automation-context", () => ({
  WAIT_CONVERSATION_VAR: "__waitConversationId",
  endConversationWaitsOnClose: h.endWaits,
}));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: h.fireTrigger }));

import { runWithContext } from "@/lib/request-context";
import { resolveConversationsInline, updateConversationStatusInDb } from "@/services/conversations";

const ORG = "org-a";
const CLOSED_AT = new Date("2026-12-10T10:30:00Z");
const CONV = {
  id: "conv-1",
  organizationId: ORG,
  status: "RESOLVED",
  contactId: "contact-1",
  contact: { id: "contact-1" },
  assignedToId: null,
  closedAt: CLOSED_AT,
  followUpAt: null,
  externalId: null,
};

function withOrg<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext({ organizationId: ORG, userId: "u", isSuperAdmin: false }, fn) as Promise<T>;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.order.length = 0;
  h.conversation.update.mockImplementation(async (a: { data: Record<string, unknown> }) => ({ ...CONV, ...a.data, closedAt: CLOSED_AT }));
  h.conversation.findUnique.mockResolvedValue({ status: "OPEN" });
  h.endWaits.mockImplementation(async () => {
    h.order.push("hook");
    return { ended: 1, kept: 0 };
  });
  h.fireTrigger.mockImplementation(async () => {
    h.order.push("trigger");
  });
});

describe("updateConversationStatusInDb", () => {
  it("encerrar: chama o hook com org, conversa, contato, closedAt e quem encerrou", async () => {
    await withOrg(() => updateConversationStatusInDb("conv-1", "RESOLVED"));
    expect(h.endWaits).toHaveBeenCalledTimes(1);
    expect(h.endWaits).toHaveBeenCalledWith({
      organizationId: ORG,
      conversationId: "conv-1",
      contactId: "contact-1",
      closedAt: CLOSED_AT,
      closedBy: "human",
      closingAutomationId: null,
    });
  });

  it("encerramento por automação passa closedBy e a automação que encerra; IA passa ai", async () => {
    await withOrg(() =>
      updateConversationStatusInDb("conv-1", "RESOLVED", { closedBy: "automation", closingAutomationId: "auto-B" }),
    );
    expect(h.endWaits).toHaveBeenLastCalledWith(
      expect.objectContaining({ closedBy: "automation", closingAutomationId: "auto-B" }),
    );
    await withOrg(() => updateConversationStatusInDb("conv-1", "RESOLVED", { closedBy: "ai" }));
    expect(h.endWaits).toHaveBeenLastCalledWith(expect.objectContaining({ closedBy: "ai" }));
  });

  it("T16: acompanhar (followUp) não chama o hook", async () => {
    await withOrg(() => updateConversationStatusInDb("conv-1", "RESOLVED", { followUp: true }));
    expect(h.endWaits).not.toHaveBeenCalled();
  });

  it("T16: reabrir e outros status não chamam o hook", async () => {
    await withOrg(() => updateConversationStatusInDb("conv-1", "OPEN"));
    await withOrg(() => updateConversationStatusInDb("conv-1", "PENDING"));
    expect(h.endWaits).not.toHaveBeenCalled();
  });

  it("regravar o encerramento de conversa já encerrada (retabular) não chama o hook", async () => {
    h.conversation.findUnique.mockResolvedValue({ status: "RESOLVED" });
    await withOrg(() => updateConversationStatusInDb("conv-1", "RESOLVED", { tabulationId: "tab-2" }));
    expect(h.endWaits).not.toHaveBeenCalled();
  });

  it("o hook falhando não derruba o encerramento", async () => {
    h.endWaits.mockRejectedValueOnce(new Error("db down"));
    const row = await withOrg(() => updateConversationStatusInDb("conv-1", "RESOLVED"));
    expect(row.status).toBe("RESOLVED");
  });
});

describe("resolveConversationsInline", () => {
  const found = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    status: "OPEN",
    contactId: `contact-${id}`,
    departmentId: null,
    organizationId: ORG,
    externalId: null,
    assignedToId: null,
    tabulationId: null,
    assignedTo: null,
    contact: { name: null },
    ...over,
  });

  beforeEach(() => {
    h.conversation.findMany.mockResolvedValue([found("c1"), found("c2"), found("c3", { status: "RESOLVED" })]);
    h.conversation.updateMany.mockResolvedValue({ count: 2 });
    h.automationContext.findMany.mockResolvedValue([
      { variables: { conversationId: "c1" } },
      { variables: { __waitConversationId: "c2" } },
    ]);
  });

  it("em bloco, uma leitura decide quais têm automação vinculada em andamento; se ela falha, checa todas", async () => {
    const resolve = () =>
      withOrg(() =>
        resolveConversationsInline({ ids: ["c1", "c2", "c3"], keepAgent: true, keepDepartment: true, skipAutomations: true }),
      );
    const hooked = () => h.endWaits.mock.calls.map((c) => (c[0] as { conversationId: string }).conversationId);

    h.automationContext.findMany.mockResolvedValue([
      { variables: { conversationId: "outra-do-c1" } },
      { variables: { __waitConversationId: "c2", conversationId: "outra-do-c2" } },
    ]);
    await resolve();
    expect(h.automationContext.findMany).toHaveBeenCalledTimes(1);
    expect(hooked()).toEqual(["c2"]);

    h.endWaits.mockClear();
    h.automationContext.findMany.mockRejectedValue(new Error("db"));
    await resolve();
    expect(hooked()).toEqual(["c1", "c2"]);
  });

  it("chama o hook por conversa realmente encerrada (a já encerrada fica de fora)", async () => {
    await withOrg(() =>
      resolveConversationsInline({
        ids: ["c1", "c2", "c3"],
        keepAgent: true,
        keepDepartment: true,
        closedBy: "ai",
        skipAutomations: true,
      }),
    );
    expect(h.endWaits.mock.calls.map((c) => (c[0] as { conversationId: string }).conversationId)).toEqual(["c1", "c2"]);
    expect(h.endWaits).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, contactId: "contact-c1", closedBy: "ai" }),
    );
  });

  it("o hook roda antes do gatilho de encerramento", async () => {
    h.conversation.findMany.mockResolvedValue([found("c1")]);
    await withOrg(() =>
      resolveConversationsInline({ ids: ["c1"], keepAgent: true, keepDepartment: true, closedBy: "ai" }),
    );
    await vi.waitFor(() => expect(h.order).toContain("trigger"));
    expect(h.order.indexOf("hook")).toBeGreaterThanOrEqual(0);
    expect(h.order.indexOf("hook")).toBeLessThan(h.order.indexOf("trigger"));
  });

  it("encerramento do usuário vira closedBy human", async () => {
    await withOrg(() =>
      resolveConversationsInline({ ids: ["c1"], keepAgent: true, keepDepartment: true, closedBy: "user", skipAutomations: true }),
    );
    expect(h.endWaits).toHaveBeenCalledWith(expect.objectContaining({ closedBy: "human" }));
  });

  it("encerramento em massa feito por automação não toca a espera dela", async () => {
    await withOrg(() =>
      resolveConversationsInline({
        ids: ["c1"],
        keepAgent: true,
        keepDepartment: true,
        skipAutomations: true,
        closingAutomationId: "auto-B",
      }),
    );
    expect(h.endWaits).toHaveBeenCalledWith(expect.objectContaining({ closingAutomationId: "auto-B" }));
  });
});
