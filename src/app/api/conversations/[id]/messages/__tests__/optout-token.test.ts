/**
 * Opt-out gravado no contato na API por token (api_external) da rota de
 * conversas: 409 com código próprio, 423 se a leitura falhar. Sessão humana e
 * nota privada não são barradas; contato de outra organização também não.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  viaToken: true,
  conv: {} as Record<string, unknown>,
  enqueue: vi.fn(),
  prisma: {
    note: { create: vi.fn(() => Promise.resolve({})) },
    message: { create: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    conversation: { update: vi.fn() },
    deal: { findFirst: vi.fn() },
  },
}));

vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: {
    contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(),
    organizationSetting: { findFirst: vi.fn(async () => null) },
  },
}));
vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: async () => ({
    ok: true,
    viaToken: m.viaToken,
    user: { id: "u1", name: "U", email: "u@x", role: "ADMIN", organizationId: "o1", isSuperAdmin: false },
  }),
  runWithApiUserContext: async (_u: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/rate-limit", () => ({ withRateLimit: async () => ({ ok: true }) }));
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
  resolveOutboundChannel: async () => ({ ok: true, channelRef: m.conv.channelRef, channelId: m.conv.channelId }),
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
vi.mock("@/lib/wait-message-send-status", () => ({ waitForMessageSendStatus: vi.fn() }));
vi.mock("@/services/product-sent-trigger", () => ({ markMessageProductSent: vi.fn() }));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: async () => undefined,
  buildMessageTriggerData: () => ({}),
}));
vi.mock("@/services/automation-context", () => ({ cancelActiveContextsForContactIfAny: async () => undefined }));
vi.mock("@/services/scheduled-messages", () => ({ cancelPendingForConversation: async () => undefined }));
vi.mock("@/services/activity-log", () => ({ logEvent: vi.fn() }));
vi.mock("@/lib/realtime-events", () => ({ publishNewMessage: vi.fn() }));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: async () => undefined }));
vi.mock("@/lib/webchat/s2s/callback", () => ({ notifyWebchatConversationStatus: vi.fn() }));
vi.mock("@/lib/cache/message-versions", async (orig) => ({ ...(await orig<object>()), noteMessageChange: vi.fn() }));
vi.mock("@/services/distribution/pending", () => ({ scheduleProcessPendingDistributionQueue: vi.fn() }));

import { POST } from "../route";
import { getOptOutFake, resetOptOutFake } from "@/test-setup/contact-optout-fake";

const ctx = { params: Promise.resolve({ id: "c1" }) };
const req = (body: unknown) => new Request("http://x", { method: "POST", body: JSON.stringify(body) });

const record = (org = "o1") =>
  getOptOutFake().rows.push({
    id: "oo-1", organizationId: org, contactId: "ct1", active: true, optedOutAt: new Date("2026-12-01T00:00:00Z"),
    source: "human", channel: null, originConversationId: null, actorUserId: null, aiAgentId: null, automationId: null,
    revokedAt: null, revokedSource: null, revokedByUserId: null,
  });

beforeEach(() => {
  vi.clearAllMocks();
  resetOptOutFake();
  m.viaToken = true;
  m.conv = {
    id: "c1", organizationId: "o1", contactId: "ct1", status: "OPEN", channelId: "ch1", assignedToId: "u1", waJid: null,
    channel: "webchat", channelRef: { id: "ch1", provider: "WEBCHAT", config: {} },
  };
  m.prisma.message.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "msg1", organizationId: "o1", conversationId: "c1", externalId: null, createdAt: new Date(), ...data,
  }));
  m.prisma.conversation.update.mockResolvedValue({});
  m.prisma.deal.findFirst.mockResolvedValue(null);
});

describe("POST /api/conversations/:id/messages — opt-out no envio por token", () => {
  it("token, contato bloqueado: 409 CONTACT_OPTED_OUT e nenhuma mensagem criada", async () => {
    record();
    const res = await POST(req({ content: "oi" }), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONTACT_OPTED_OUT" });
    expect(m.prisma.message.create).not.toHaveBeenCalled();
  });

  it("falha ao ler o registro: 423 (retém)", async () => {
    record();
    getOptOutFake().state.failReads = true;
    const res = await POST(req({ content: "oi" }), ctx);
    expect(res.status).toBe(423);
    expect(m.prisma.message.create).not.toHaveBeenCalled();
  });

  it("sessão humana, nota privada e outra organização não são barradas; sem registro, inalterado", async () => {
    record();
    m.viaToken = false;
    expect((await POST(req({ content: "oi" }), ctx)).status).not.toBe(409);
    m.viaToken = true;
    expect((await POST(req({ content: "anotação", private: true }), ctx)).status).not.toBe(409);
    resetOptOutFake();
    record("o-outra");
    expect((await POST(req({ content: "oi" }), ctx)).status).toBe(201);
    resetOptOutFake();
    expect((await POST(req({ content: "oi" }), ctx)).status).toBe(201);
  });
});
