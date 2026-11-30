import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    deal: { findUnique: vi.fn() },
    dealProduct: { findFirst: vi.fn() },
    conversation: { findMany: vi.fn() },
  },
  render: vi.fn(),
  send: vi.fn(),
  ensure: vi.fn(),
  getConversationLite: vi.fn(),
  getConversationSession: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: async () => ({
    ok: true,
    viaToken: false,
    user: { id: "u1", name: "U", email: "u@x", role: "ADMIN", organizationId: "o1", isSuperAdmin: false },
  }),
  runWithApiUserContext: async (_u: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: async () => ({ ok: true }),
}));
vi.mock("@/lib/prisma", () => ({ prisma: m.prisma }));
vi.mock("@/lib/deal-send-conversation", () => ({
  pickDealSendConversation: () => ({ action: "reuse", conversationId: "c1" }),
}));
vi.mock("@/services/whatsapp-conversation", () => ({
  ensureWhatsAppConversationForContact: m.ensure,
}));
vi.mock("@/services/conversations", () => ({ getConversationLite: m.getConversationLite }));
vi.mock("@/lib/channel-session", () => ({
  getConversationSession: m.getConversationSession,
  getContactChannelSession: vi.fn(),
}));
vi.mock("@/services/product-messages", () => ({ renderProductMessageForProduct: m.render }));
vi.mock("@/services/outbound-messaging", () => ({
  sendInteractiveButtonsToConversation: m.send,
}));

import { POST } from "../route";

const ctx = { params: Promise.resolve({ id: "d1" }) };
const req = (body: unknown) =>
  new Request("http://x", { method: "POST", body: JSON.stringify(body) });

const rendered = (over: Record<string, unknown> = {}) => ({
  templateId: "t1",
  templateName: "T",
  text: "Texto do curso",
  gradeUrl: "https://g/x.pdf",
  gradeFileName: "x.pdf",
  gradeMime: "application/pdf",
  buttons: [
    { id: "grade", label: "Ver grade curricular" },
    { id: "b2", label: "Quero me inscrever" },
  ],
  imageUrl: "https://img/p.png",
  imageMime: "image/png",
  imageName: "p.png",
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.prisma.deal.findUnique.mockResolvedValue({ id: "d1", contactId: "ct1" });
  m.prisma.dealProduct.findFirst.mockResolvedValue({ id: "dp1" });
  m.prisma.conversation.findMany.mockResolvedValue([]);
  m.getConversationLite.mockResolvedValue({
    id: "c1",
    channelRef: { provider: "META_CLOUD_API" },
  });
  m.getConversationSession.mockResolvedValue({ active: true });
  m.render.mockResolvedValue(rendered());
  m.send.mockResolvedValue({ ok: true, conversationId: "c1", message: { id: "msg1" } });
});

describe("POST /api/deals/:id/product-message", () => {
  it("envia texto com botões [grade, custom] e imagem no header", async () => {
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true, messageId: "msg1" });
    const arg = m.send.mock.calls[0][0];
    expect(arg.conversationId).toBe("c1");
    expect(arg.body).toBe("Texto do curso");
    expect(arg.headerImageUrl).toBe("https://img/p.png");
    expect(arg.buttons).toEqual([
      { id: "pm:grade:p1:d1", title: "Ver grade curricular" },
      { id: "pm:b2:p1:d1", title: "Quero me inscrever" },
    ]);
  });

  it("omite grade e cai para composer quando não sobra botão", async () => {
    m.render.mockResolvedValue(rendered({ buttons: [], gradeUrl: null }));
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sent: false,
      reason: "NO_BUTTONS",
      text: "Texto do curso",
      imageUrl: "https://img/p.png",
    });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("sessão de 24h fechada: 409 SESSION_CLOSED e nada enviado", async () => {
    m.getConversationSession.mockResolvedValue({ active: false });
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SESSION_CLOSED");
    expect(m.send).not.toHaveBeenCalled();
  });

  it("canal Baileys: sent:false CHANNEL_UNSUPPORTED", async () => {
    m.getConversationLite.mockResolvedValue({ id: "c1", channelRef: { provider: "BAILEYS_MD" } });
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(await res.json()).toMatchObject({ sent: false, reason: "CHANNEL_UNSUPPORTED", text: "Texto do curso" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("produto fora do negócio: 404", async () => {
    m.prisma.dealProduct.findFirst.mockResolvedValue(null);
    const res = await POST(req({ productId: "p9" }), ctx);
    expect(res.status).toBe(404);
    expect(m.send).not.toHaveBeenCalled();
  });
});
