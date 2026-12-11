/** ensureConversationInWaitingQueue promove pendência SYSTEM para a origem pedida. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  existing: null as { id: string; triggerSource: string } | null,
  update: vi.fn(async (..._a: unknown[]) => ({})),
  create: vi.fn(async (..._a: unknown[]) => ({})),
}));

vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org1", runWithContext: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: vi.fn(async () => ({ routeMode: null, department: null })) },
    distributionPending: {
      findFirst: vi.fn(async () => h.existing),
      update: (...a: unknown[]) => h.update(...a),
      create: (...a: unknown[]) => h.create(...a),
    },
  },
}));

import { ensureConversationInWaitingQueue } from "../pending-shared";

const args = { conversationId: "c1", contactId: "ct1" };

describe("ensureConversationInWaitingQueue", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.existing = null;
  });

  it("SYSTEM existente + AUTOMATION: promove a origem", async () => {
    h.existing = { id: "p1", triggerSource: "SYSTEM" };
    await ensureConversationInWaitingQueue({ ...args, triggerSource: "AUTOMATION" });
    const data = (h.update.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ conversationId: "c1", triggerSource: "AUTOMATION" });
  });

  it("origem pedida existente não é rebaixada para SYSTEM", async () => {
    h.existing = { id: "p1", triggerSource: "AUTOMATION" };
    await ensureConversationInWaitingQueue({ ...args, triggerSource: "SYSTEM" });
    const data = (h.update.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data).not.toHaveProperty("triggerSource");
  });

  it("sem pendência: cria com a origem pedida", async () => {
    await ensureConversationInWaitingQueue({ ...args, triggerSource: "AUTOMATION" });
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ triggerSource: "AUTOMATION" }) }));
  });
});
