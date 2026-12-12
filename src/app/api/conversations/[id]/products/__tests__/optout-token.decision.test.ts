/**
 * Bloqueio por contato no envio de produtos (decisão central, a mesma da última
 * etapa): 409 com código próprio e nada enviado; 423 se a leitura falhar. Vale
 * para token e para pessoa na tela (regra 2 do dono); resposta a mensagem do
 * cliente na janela sai; registro de outra organização não bloqueia.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  viaToken: true,
  channelId: null as string | null,
  send: vi.fn(),
  mark: vi.fn(),
}));

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());
vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: async () => ({
    ok: true,
    viaToken: m.viaToken,
    user: { id: "u1", name: "U", email: "u@x", role: "ADMIN", organizationId: "o1", isSuperAdmin: false },
  }),
  // Como o real: o token abre o escopo `api_external` (proativo por padrão).
  runWithApiUserContext: async (_u: unknown, fn: () => unknown) => {
    if (!m.viaToken) return fn();
    const { withProactiveSendScope } = await import("@/lib/proactive-send-guard");
    return withProactiveSendScope("api_external", fn as () => Promise<unknown>, "o1");
  },
}));
vi.mock("@/lib/conversation-access", () => ({ requireConversationAccess: async () => null }));
vi.mock("@/lib/channel-session", () => ({
  getConversationSession: async () => ({ active: true }),
  getContactChannelSession: async () => ({ active: true }),
}));
vi.mock("@/services/conversations", () => ({
  getConversationLite: async () => ({ id: "c1", contactId: "ct1", channelId: m.channelId, channelRef: null }),
}));
vi.mock("@/services/conversation-products", () => ({ sendProductsToConversation: m.send }));
vi.mock("@/services/product-sent-trigger", () => ({ markMessageProductSent: m.mark }));

// Carrega o mock acima mesmo se a rota deixar de importar o banco (o registro de teste depende dele).
import "@/lib/prisma-base";
import { POST } from "../route";
import { installWorld, uninstallWorld } from "@/test-setup/outbound-harness";
import type { OutboundWorld } from "@/test-setup/outbound-world";

const ctx = { params: Promise.resolve({ id: "c1" }) };
const req = (body: unknown) => new Request("http://x", { method: "POST", body: JSON.stringify(body) });

let world: OutboundWorld;
const record = (org = "o1") => world.block("ct1", { organizationId: org });

afterEach(() => uninstallWorld());

beforeEach(() => {
  vi.clearAllMocks();
  world = installWorld();
  world.contact({ id: "ct1", organizationId: "o1" });
  m.viaToken = true;
  m.channelId = null;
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
    world.w.fail.add("lookup");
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

  it("B1c: token respondendo ao cliente que escreveu há 1 h NESTA conversa ativa: envia; em outra conversa: 409", async () => {
    record();
    m.channelId = "ch1";
    world.channel({ id: "ch1", organizationId: "o1" });
    world.inbound(world.conversation({ id: "c1", organizationId: "o1", contactId: "ct1", channelId: "ch1" }).id, { organizationId: "o1", hoursAgo: 1, channelId: "ch1" });
    expect((await POST(req({ productIds: ["p1"] }), ctx)).status).toBe(200);
    expect(m.send).toHaveBeenCalledTimes(1);
    world.w.conversations.length = 0;
    world.w.messages.length = 0;
    world.inbound(world.conversation({ id: "c-outra", organizationId: "o1", contactId: "ct1", channelId: "ch1" }).id, { organizationId: "o1", hoursAgo: 1, channelId: "ch1" });
    expect((await POST(req({ productIds: ["p1"] }), ctx)).status).toBe(409);
    expect(m.send).toHaveBeenCalledTimes(1);
  });

  it("pessoa na tela com o contato bloqueado e sem mensagem recente do cliente: 409 (o envio manual não é exceção)", async () => {
    record();
    m.viaToken = false;
    const res = await POST(req({ productIds: ["p1"] }), ctx);
    expect(res.status).toBe(409);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("pessoa na tela respondendo ao cliente que escreveu há 1 h na conversa ativa: envia", async () => {
    record();
    m.viaToken = false;
    world.inbound(world.conversation({ id: "c1", organizationId: "o1", contactId: "ct1", channelId: null }).id, { organizationId: "o1", hoursAgo: 1, channelId: null });
    const res = await POST(req({ productIds: ["p1"] }), ctx);
    expect(res.status).toBe(200);
    expect(m.send).toHaveBeenCalledTimes(1);
  });
});
