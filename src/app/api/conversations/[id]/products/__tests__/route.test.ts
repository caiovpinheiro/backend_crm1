import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  send: vi.fn(),
  mark: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: async () => ({
    ok: true,
    viaToken: true,
    user: { id: "u1", name: "U", email: "u@x", role: "ADMIN", organizationId: "o1", isSuperAdmin: false },
  }),
  runWithApiUserContext: async (_u: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/conversation-access", () => ({ requireConversationAccess: async () => null }));
vi.mock("@/lib/channel-session", () => ({
  getConversationSession: async () => ({ active: true }),
  getContactChannelSession: async () => ({ active: true }),
}));
vi.mock("@/services/conversations", () => ({
  getConversationLite: async () => ({ id: "c1", contactId: "ct1", channelRef: null }),
}));
vi.mock("@/services/conversation-products", () => ({ sendProductsToConversation: m.send }));
vi.mock("@/services/product-sent-trigger", () => ({ markMessageProductSent: m.mark }));

import { POST } from "../route";

const ctx = { params: Promise.resolve({ id: "c1" }) };
const req = (body: unknown) =>
  new Request("http://x", { method: "POST", body: JSON.stringify(body) });

beforeEach(() => vi.clearAllMocks());

describe("POST /api/conversations/:id/products — marca de produto", () => {
  it("catálogo: um helper por produto, com o mesmo messageId e dealId do body", async () => {
    m.send.mockResolvedValue({
      ok: true,
      used: "catalog",
      sentProductIds: ["p1", "p2"],
      conversationId: "c1",
      message: { id: "msg1" },
    });
    const res = await POST(req({ productIds: ["p1", "p2"], dealId: "d1" }), ctx);
    expect(res.status).toBe(201);
    await vi.waitFor(() => expect(m.mark).toHaveBeenCalledTimes(2));
    expect(m.mark.mock.calls.map(([a]) => a)).toEqual([
      { messageId: "msg1", productId: "p1", dealId: "d1", conversationId: "c1", contactId: "ct1" },
      { messageId: "msg1", productId: "p2", dealId: "d1", conversationId: "c1", contactId: "ct1" },
    ]);
  });

  it("marca só os produtos que o serviço diz ter enviado (não os pedidos)", async () => {
    m.send.mockResolvedValue({
      ok: true,
      used: "catalog",
      sentProductIds: ["p1"],
      conversationId: "c1",
      message: { id: "msg1" },
    });
    await POST(req({ productIds: ["p1", "p2", "p1"] }), ctx);
    await vi.waitFor(() => expect(m.mark).toHaveBeenCalledTimes(1));
    expect(m.mark.mock.calls[0][0]).toMatchObject({ productId: "p1" });
  });

  it("fallback legacy (nenhuma mensagem criada): não marca", async () => {
    m.send.mockResolvedValue({ ok: true, used: "legacy", fallback: true, conversationId: "c1" });
    await POST(req({ productIds: ["p1"] }), ctx);
    expect(m.mark).not.toHaveBeenCalled();
  });
});
