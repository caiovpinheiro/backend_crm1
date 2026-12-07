import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  mark: vi.fn(),
  conv: {} as Record<string, unknown>,
  prisma: {
    note: { create: vi.fn(() => Promise.resolve({})) },
    message: { create: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    conversation: { update: vi.fn() },
    deal: { findFirst: vi.fn() },
  },
  enqueue: vi.fn(),
  waitStatus: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: async () => ({
    ok: true,
    viaToken: false,
    user: { id: "u1", name: "U", email: "u@x", role: "ADMIN", organizationId: "o1", isSuperAdmin: false },
  }),
  runWithApiUserContext: async (_u: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/auth-helpers", () => ({ userOrgFilter: () => ({}) }));
vi.mock("@/lib/prisma", () => ({ prisma: m.prisma }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/conversation-access", () => ({
  CONVERSATION_ACCESS_SELECT: {},
  requireConversationAccess: async () => null,
  requireConversationAccessAndLoad: async () => null,
}));
vi.mock("@/services/conversations", () => ({
  getConversationLite: async () => m.conv,
  reopenResolvedAsNewTicket: vi.fn(),
}));
vi.mock("@/lib/authz/resource-policy", () => ({
  canDoChannelAction: async () => true,
  listAllowedChannelIds: async () => null,
  requireChannelScope: async () => null,
}));
vi.mock("@/lib/outbound-channel", () => ({
  resolveOutboundChannel: async () => ({
    ok: true,
    channelRef: m.conv.channelRef,
    channelId: m.conv.channelId,
  }),
}));
vi.mock("@/lib/channel-session", () => ({
  getConversationSession: async () => ({ active: true }),
  getContactChannelSession: async () => ({ active: true }),
}));
vi.mock("@/lib/contact-whatsapp-target", () => ({
  getContactWhatsAppTargets: async () => ({ to: "5511", recipient: undefined }),
}));
vi.mock("@/lib/meta-whatsapp/client", () => ({
  metaWhatsApp: { configured: false },
  metaClientFromConfig: () => ({ configured: true }),
}));
vi.mock("@/lib/queue", () => ({ enqueueMetaOutbound: m.enqueue }));
vi.mock("@/lib/wait-message-send-status", () => ({ waitForMessageSendStatus: m.waitStatus }));
vi.mock("@/services/product-sent-trigger", () => ({ markMessageProductSent: m.mark }));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: async () => undefined,
  buildMessageTriggerData: () => ({}),
}));
vi.mock("@/services/automation-context", () => ({
  cancelActiveContextsForContactIfAny: (...a: unknown[]) => m.cancel(...a),
}));
vi.mock("@/services/scheduled-messages", () => ({
  cancelPendingForConversation: async () => undefined,
}));
vi.mock("@/services/activity-log", () => ({ logEvent: vi.fn() }));
vi.mock("@/lib/realtime-events", () => ({ publishNewMessage: vi.fn() }));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: async () => undefined }));
vi.mock("@/lib/webchat/s2s/callback", () => ({ notifyWebchatConversationStatus: vi.fn() }));
vi.mock("@/lib/cache/message-versions", async (orig) => ({
  ...(await orig<object>()),
  noteMessageChange: vi.fn(),
}));
vi.mock("@/services/distribution/pending", () => ({
  scheduleProcessPendingDistributionQueue: vi.fn(),
}));

import { POST } from "../route";

const ctx = { params: Promise.resolve({ id: "c1" }) };
const req = (body: unknown) =>
  new Request("http://x", { method: "POST", body: JSON.stringify(body) });

const baseConv = {
  id: "c1",
  organizationId: "o1",
  contactId: "ct1",
  status: "OPEN",
  channelId: "ch1",
  assignedToId: "u1",
  waJid: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  m.cancel.mockResolvedValue(undefined);
  m.prisma.note.create.mockImplementation(() => Promise.resolve({}));
  m.conv = {
    ...baseConv,
    channel: "webchat",
    channelRef: { id: "ch1", provider: "WEBCHAT", config: {} },
  };
  m.prisma.message.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "msg1",
    organizationId: "o1",
    conversationId: "c1",
    externalId: null,
    createdAt: new Date(),
    ...data,
  }));
  m.prisma.conversation.update.mockResolvedValue({});
  m.prisma.deal.findFirst.mockResolvedValue(null);
});

describe("POST /api/conversations/:id/messages — marca de produto", () => {
  it("webchat com productId/dealId marca a mensagem criada, sem failed", async () => {
    const res = await POST(req({ content: "oi", productId: "p1", dealId: "d1" }), ctx);
    expect(res.status).toBe(201);
    await vi.waitFor(() => expect(m.mark).toHaveBeenCalledTimes(1));
    expect(m.mark).toHaveBeenCalledWith({
      messageId: "msg1",
      productId: "p1",
      dealId: "d1",
      conversationId: "c1",
      contactId: "ct1",
    });
  });

  it("webchat sem productId chama o helper com productId indefinido (no-op)", async () => {
    await POST(req({ content: "oi" }), ctx);
    for (const [arg] of m.mark.mock.calls) expect(arg.productId).toBeUndefined();
  });

  it("só marca depois que o cancelamento de automações por resposta humana termina", async () => {
    let release!: () => void;
    m.cancel.mockReturnValue(new Promise<void>((r) => (release = r)));
    await POST(req({ content: "oi", productId: "p1" }), ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(m.cancel).toHaveBeenCalled();
    expect(m.mark).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(m.mark).toHaveBeenCalledTimes(1));
  });

  it("Meta enfileirado: também espera o cancelamento", async () => {
    m.conv = {
      ...baseConv,
      channel: "whatsapp",
      channelRef: { id: "ch1", provider: "META_CLOUD_API", config: {} },
    };
    m.enqueue.mockResolvedValue({ id: "job1" });
    let release!: () => void;
    m.cancel.mockReturnValue(new Promise<void>((r) => (release = r)));
    await POST(req({ content: "oi", productId: "p1" }), ctx);
    await new Promise((r) => setTimeout(r, 20));
    expect(m.mark).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(m.mark).toHaveBeenCalledTimes(1));
  });

  it("nota interna nunca é marcada", async () => {
    await POST(req({ content: "nota", private: true, productId: "p1" }), ctx);
    expect(m.mark).not.toHaveBeenCalled();
  });

  it("Meta enfileirado: failed=false com envio aceito", async () => {
    m.conv = {
      ...baseConv,
      channel: "whatsapp",
      channelRef: { id: "ch1", provider: "META_CLOUD_API", config: {} },
    };
    m.enqueue.mockResolvedValue({ id: "job1" });
    const res = await POST(req({ content: "oi", productId: "p1" }), ctx);
    expect(res.status).toBe(201);
    await vi.waitFor(() => expect(m.mark).toHaveBeenCalledTimes(1));
    expect(m.mark.mock.calls[0][0]).toMatchObject({
      messageId: "msg1",
      productId: "p1",
      failed: false,
    });
  });

  it("Meta com fila indisponível: failed=true", async () => {
    m.conv = {
      ...baseConv,
      channel: "whatsapp",
      channelRef: { id: "ch1", provider: "META_CLOUD_API", config: {} },
    };
    m.enqueue.mockResolvedValue(null);
    m.prisma.message.updateMany.mockResolvedValue({});
    await POST(req({ content: "oi", productId: "p1" }), ctx);
    await vi.waitFor(() => expect(m.mark).toHaveBeenCalled());
    expect(m.mark.mock.calls[0][0]).toMatchObject({ failed: true });
  });
});
