/**
 * Bloqueio por contato na rota de mensagens (decisão central, a mesma da última
 * etapa): 409 com código próprio, 423 se a leitura falhar. Vale para token e para
 * pessoa na tela; resposta a mensagem do cliente na janela sai; nota privada e
 * contato de outra organização não são barrados.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    world.w.fail.add("lookup");
    const res = await POST(req({ content: "oi" }), ctx);
    expect(res.status).toBe(423);
    expect(m.prisma.message.create).not.toHaveBeenCalled();
  });

  describe("B1c: resposta individual por token (a rota declara a conversa; a decisão confere no banco)", () => {
    it("token respondendo ao cliente que escreveu há 1 h NESTA conversa ativa do canal: sai, como pessoa e IA", async () => {
      record();
      world.inbound(world.conversation({ id: "c1", organizationId: "o1", contactId: "ct1", channelId: "ch1" }).id, { organizationId: "o1", hoursAgo: 1, channelId: "ch1" });
      expect((await POST(req({ content: "oi" }), ctx)).status).toBe(201);
    });
    it("a mensagem do cliente está em OUTRA conversa do mesmo contato: 409", async () => {
      record();
      world.conversation({ id: "c1", organizationId: "o1", contactId: "ct1", channelId: "ch1" });
      world.inbound(world.conversation({ id: "c-outra", organizationId: "o1", contactId: "ct1", channelId: "ch2" }).id, { organizationId: "o1", hoursAgo: 1, channelId: "ch2" });
      expect((await POST(req({ content: "oi" }), ctx)).status).toBe(409);
      expect(m.prisma.message.create).not.toHaveBeenCalled();
    });
    it("fora da janela (25 h): 409", async () => {
      record();
      world.inbound(world.conversation({ id: "c1", organizationId: "o1", contactId: "ct1", channelId: "ch1" }).id, { organizationId: "o1", hoursAgo: 25, channelId: "ch1" });
      expect((await POST(req({ content: "oi" }), ctx)).status).toBe(409);
    });
    it("leitura do contexto falhando: 423, nada criado", async () => {
      record();
      world.inbound(world.conversation({ id: "c1", organizationId: "o1", contactId: "ct1", channelId: "ch1" }).id, { organizationId: "o1", hoursAgo: 1, channelId: "ch1" });
      world.w.fail.add("context");
      expect((await POST(req({ content: "oi" }), ctx)).status).toBe(423);
      expect(m.prisma.message.create).not.toHaveBeenCalled();
    });
  });

  it("pessoa na tela sem mensagem recente do cliente: 409 (o envio manual não é exceção geral)", async () => {
    record();
    m.viaToken = false;
    const res = await POST(req({ content: "oi" }), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONTACT_OPTED_OUT" });
    expect(m.prisma.message.create).not.toHaveBeenCalled();
  });

  it("pessoa na tela respondendo ao cliente que escreveu há 1 h na conversa ativa do canal: sai", async () => {
    record();
    m.viaToken = false;
    world.inbound(world.conversation({ organizationId: "o1", contactId: "ct1", channelId: "ch1" }).id, { organizationId: "o1", hoursAgo: 1, channelId: "ch1" });
    expect((await POST(req({ content: "oi" }), ctx)).status).toBe(201);
  });

  it("mensagem do cliente antiga (25 h) não torna o envio uma resposta", async () => {
    record();
    m.viaToken = false;
    world.inbound(world.conversation({ organizationId: "o1", contactId: "ct1", channelId: "ch1" }).id, { organizationId: "o1", hoursAgo: 25, channelId: "ch1" });
    expect((await POST(req({ content: "oi" }), ctx)).status).toBe(409);
  });

  it("nota privada e outra organização não são barradas; sem registro, inalterado", async () => {
    record();
    expect((await POST(req({ content: "anotação", private: true }), ctx)).status).not.toBe(409);
    world.w.optouts.length = 0;
    record("o-outra");
    expect((await POST(req({ content: "oi" }), ctx)).status).toBe(201);
    world.w.optouts.length = 0;
    expect((await POST(req({ content: "oi" }), ctx)).status).toBe(201);
  });
});
