/**
 * Bloqueio por contato no envio de produto do negócio (decisão central, a mesma
 * da última etapa): vale para token e para pessoa na tela; resposta a mensagem
 * do cliente na janela sai; prévia não é envio.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    deal: { findUnique: vi.fn() },
    dealProduct: { findFirst: vi.fn() },
    conversation: { findMany: vi.fn() },
    channel: { findFirst: vi.fn() },
  },
  render: vi.fn(),
  send: vi.fn(),
  mark: vi.fn(),
  ensure: vi.fn(),
  getConversationLite: vi.fn(),
  getConversationSession: vi.fn(),
  getContactChannelSession: vi.fn(),
  pick: vi.fn(),
  resolveDefault: vi.fn(),
  viaToken: false,
}));

vi.mock("@/lib/api-auth", () => ({
  authenticateApiRequest: async () => ({
    ok: true,
    viaToken: m.viaToken,
    user: { id: "u1", name: "U", email: "u@x", role: "ADMIN", organizationId: "o1", isSuperAdmin: false },
  }),
  runWithApiUserContext: async (_u: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/rate-limit", () => ({
  withRateLimit: async () => ({ ok: true }),
}));
vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());
vi.mock("@/lib/prisma", () => ({ prisma: m.prisma }));
vi.mock("@/lib/deal-send-conversation", () => ({
  pickDealSendConversation: m.pick,
}));
vi.mock("@/services/whatsapp-conversation", () => ({
  ensureWhatsAppConversationForContact: m.ensure,
  resolveDefaultWhatsAppChannel: m.resolveDefault,
}));
vi.mock("@/services/conversations", () => ({ getConversationLite: m.getConversationLite }));
vi.mock("@/lib/channel-session", () => ({
  getConversationSession: m.getConversationSession,
  getContactChannelSession: m.getContactChannelSession,
}));
vi.mock("@/services/product-messages", () => ({ renderProductMessageForProduct: m.render }));
vi.mock("@/services/product-sent-trigger", () => ({ markMessageProductSent: m.mark }));
vi.mock("@/services/outbound-messaging", () => ({
  sendInteractiveButtonsToConversation: m.send,
}));

import { POST } from "../route";
import { installWorld, uninstallWorld } from "@/test-setup/outbound-harness";
import type { OutboundWorld } from "@/test-setup/outbound-world";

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

let world: OutboundWorld;
afterEach(() => uninstallWorld());

beforeEach(() => {
  vi.clearAllMocks();
  m.viaToken = false;
  world = installWorld();
  world.contact({ id: "ct1", organizationId: "o1" });
  m.prisma.deal.findUnique.mockResolvedValue({ id: "d1", contactId: "ct1" });
  m.prisma.dealProduct.findFirst.mockResolvedValue({ id: "dp1" });
  m.prisma.conversation.findMany.mockResolvedValue([]);
  m.prisma.channel.findFirst.mockImplementation(async (a: { where: { id: string } }) => ({ id: a.where.id }));
  m.getConversationLite.mockResolvedValue({
    id: "c1",
    channelRef: { provider: "META_CLOUD_API" },
  });
  m.getConversationSession.mockResolvedValue({ active: true });
  m.getContactChannelSession.mockResolvedValue({ active: true });
  m.pick.mockReturnValue({ action: "reuse", conversationId: "c1" });
  m.resolveDefault.mockResolvedValue({ id: "ch-default", name: "Default" });
  m.ensure.mockResolvedValue({ status: "created", conversationId: "c1" });
  m.render.mockResolvedValue(rendered());
  m.send.mockResolvedValue({ ok: true, conversationId: "c1", message: { id: "msg1" } });
});

describe("POST /api/deals/:id/product-message — bloqueio por contato (decisão central)", () => {
  const record = (org = "o1") => world.block("ct1", { organizationId: org });

  it("token, contato bloqueado: 409 CONTACT_OPTED_OUT e nada enviado nem aberto", async () => {
    m.viaToken = true;
    record();
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONTACT_OPTED_OUT" });
    expect(m.send).not.toHaveBeenCalled();
    expect(m.ensure).not.toHaveBeenCalled();
  });

  it("falha ao ler o registro: 423 (retém), como o kill switch", async () => {
    m.viaToken = true;
    record();
    world.w.fail.add("lookup");
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(423);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("contato sem registro ou bloqueado em outra organização: envia", async () => {
    m.viaToken = true;
    expect((await POST(req({ productId: "p1" }), ctx)).status).toBe(200);
    record("o-outra");
    expect((await POST(req({ productId: "p1" }), ctx)).status).toBe(200);
  });

  it("pessoa na tela (sem token), contato bloqueado e sem mensagem recente do cliente: 409 (envio manual não é exceção)", async () => {
    record();
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(409);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("pessoa na tela respondendo ao cliente que escreveu há 1 h na conversa ativa: envia", async () => {
    record();
    world.inbound(world.conversation({ id: "c1", organizationId: "o1", contactId: "ct1", channelId: "ch-default" }).id, { organizationId: "o1", hoursAgo: 1, channelId: "ch-default" });
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(200);
  });

  it("prévia: não é envio e não é barrada", async () => {
    m.viaToken = true;
    record();
    const res = await POST(req({ productId: "p1", preview: true }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ preview: true });
  });
});
