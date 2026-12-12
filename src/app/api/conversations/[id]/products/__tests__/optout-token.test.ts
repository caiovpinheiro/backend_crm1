/**
 * Opt-out gravado no contato no envio de produtos por token (api_external):
 * 409 com código próprio e nada enviado; 423 se a leitura falhar. Sessão humana
 * não lê o registro; registro de outra organização não bloqueia.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  viaToken: true,
  send: vi.fn(),
  mark: vi.fn(),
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

// Carrega o mock acima mesmo se a rota deixar de importar o banco (o registro de teste depende dele).
import "@/lib/prisma-base";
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
  m.send.mockResolvedValue({ ok: true, used: "legacy", fallback: true, conversationId: "c1" });
});

describe("POST /api/conversations/:id/products — opt-out no envio por token", () => {
  it("token, contato bloqueado: 409 CONTACT_OPTED_OUT e nada enviado", async () => {
    record();
    const res = await POST(req({ productIds: ["p1"] }), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONTACT_OPTED_OUT" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("falha ao ler o registro: 423 e nada enviado (retém)", async () => {
    record();
    getOptOutFake().state.failReads = true;
    const res = await POST(req({ productIds: ["p1"] }), ctx);
    expect(res.status).toBe(423);
    expect(await res.json()).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("sem registro: envia como hoje", async () => {
    const res = await POST(req({ productIds: ["p1"] }), ctx);
    expect(res.status).toBe(200);
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("registro de outra organização não bloqueia", async () => {
    record("o-outra");
    const res = await POST(req({ productIds: ["p1"] }), ctx);
    expect(res.status).toBe(200);
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("sessão humana: envia e não lê o registro", async () => {
    record();
    m.viaToken = false;
    const res = await POST(req({ productIds: ["p1"] }), ctx);
    expect(res.status).toBe(200);
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(getOptOutFake().state.reads).toBe(0);
  });
});
