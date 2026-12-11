import { beforeEach, describe, expect, it, vi } from "vitest";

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
vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: {
    contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(),
    organizationSetting: { findFirst: vi.fn(async () => null) },
  },
}));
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
import { getOptOutFake, resetOptOutFake } from "@/test-setup/contact-optout-fake";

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
  m.viaToken = false;
  resetOptOutFake();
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

  it("envio aceito marca a mensagem com produto e negócio da rota", async () => {
    await POST(req({ productId: "p1" }), ctx);
    expect(m.mark).toHaveBeenCalledTimes(1);
    expect(m.mark).toHaveBeenCalledWith({
      messageId: "msg1",
      productId: "p1",
      dealId: "d1",
      conversationId: "c1",
      contactId: "ct1",
      failed: false,
    });
  });

  it("envio recusado não marca", async () => {
    m.send.mockResolvedValue({ ok: false, status: 502, message: "x" });
    await POST(req({ productId: "p1" }), ctx);
    expect(m.mark).not.toHaveBeenCalled();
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

  it("dois tickets abertos: usa o da janela de 24h aberta, não o atualizado por último", async () => {
    // Comercial Cruzeiro #105680: o ticket do Comercial 2 (cliente calado desde
    // 10/11) foi atualizado depois do ticket do Comercial, onde ela respondeu hoje.
    m.prisma.conversation.findMany.mockResolvedValue([
      { id: "c-comercial2", channelId: "ch-c2" },
      { id: "c-comercial", channelId: "ch-c1" },
    ]);
    m.getContactChannelSession.mockImplementation(async (_ct: string, ch: string) =>
      ch === "ch-c1"
        ? { active: true, lastInboundAt: new Date(Date.now() - 60_000) }
        : { active: false, lastInboundAt: new Date("2026-11-10T14:48:53Z") },
    );
    await POST(req({ productId: "p1" }), ctx);
    expect(m.pick).toHaveBeenCalledWith({
      channelId: null,
      active: [
        { id: "c-comercial", channelId: "ch-c1" },
        { id: "c-comercial2", channelId: "ch-c2" },
      ],
    });
  });

  it("dois tickets abertos e nenhuma janela aberta: mantém a ordem por atualização", async () => {
    const active = [
      { id: "c-a", channelId: "ch-a" },
      { id: "c-b", channelId: "ch-b" },
    ];
    m.prisma.conversation.findMany.mockResolvedValue(active);
    m.getContactChannelSession.mockResolvedValue({ active: false, lastInboundAt: null });
    await POST(req({ productId: "p1" }), ctx);
    expect(m.pick).toHaveBeenCalledWith({ channelId: null, active });
  });

  it("canal Baileys: sent:false CHANNEL_UNSUPPORTED", async () => {
    m.getConversationLite.mockResolvedValue({ id: "c1", channelRef: { provider: "BAILEYS_MD" } });
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(await res.json()).toMatchObject({ sent: false, reason: "CHANNEL_UNSUPPORTED", text: "Texto do curso" });
    expect(m.send).not.toHaveBeenCalled();
  });

  it("sem conversa aberta e sessão fechada: 409 antes de abrir ticket", async () => {
    m.pick.mockReturnValue({ action: "ensure", channelId: null });
    m.getContactChannelSession.mockResolvedValue({ active: false });
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SESSION_CLOSED");
    expect(m.getContactChannelSession).toHaveBeenCalledWith("ct1", "ch-default");
    expect(m.ensure).not.toHaveBeenCalled();
    expect(m.send).not.toHaveBeenCalled();
  });

  it("sem conversa aberta, canal pedido e sessão aberta: abre ticket e envia", async () => {
    m.pick.mockReturnValue({ action: "ensure", channelId: "ch9" });
    const res = await POST(req({ productId: "p1", channelId: "ch9" }), ctx);
    expect(res.status).toBe(200);
    expect(m.getContactChannelSession).toHaveBeenCalledWith("ct1", "ch9");
    expect(m.ensure).toHaveBeenCalledWith("ct1", { channelId: "ch9" });
    expect(m.send).toHaveBeenCalled();
  });

  it("corpo renderizado com mais de 1024 caracteres: sent:false BODY_TOO_LONG, nada enviado", async () => {
    const long = "a".repeat(1025);
    m.render.mockResolvedValue(rendered({ text: long }));
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sent: false,
      reason: "BODY_TOO_LONG",
      text: long,
      imageUrl: "https://img/p.png",
      imageMime: "image/png",
      imageName: "p.png",
    });
    expect(m.send).not.toHaveBeenCalled();
    expect(m.ensure).not.toHaveBeenCalled();
  });

  it("produto fora do negócio: 404", async () => {
    m.prisma.dealProduct.findFirst.mockResolvedValue(null);
    const res = await POST(req({ productId: "p9" }), ctx);
    expect(res.status).toBe(404);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("prévia: devolve texto, imagem e botões sem enviar nem abrir conversa", async () => {
    const res = await POST(req({ productId: "p1", preview: true }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      preview: true,
      text: "Texto do curso",
      imageUrl: "https://img/p.png",
      imageMime: "image/png",
      imageName: "p.png",
      buttons: [{ label: "Ver grade curricular" }, { label: "Quero me inscrever" }],
    });
    expect(m.send).not.toHaveBeenCalled();
    expect(m.ensure).not.toHaveBeenCalled();
    expect(m.getConversationSession).not.toHaveBeenCalled();
  });

  it("texto editado pelo consultor vai no corpo; botões continuam os do template", async () => {
    const res = await POST(
      req({
        productId: "p1",
        text: "  Texto ajustado pelo consultor  ",
        buttons: [{ id: "x", title: "Botão inventado" }],
      }),
      ctx,
    );
    expect(await res.json()).toEqual({ sent: true, messageId: "msg1" });
    const arg = m.send.mock.calls[0][0];
    expect(arg.body).toBe("Texto ajustado pelo consultor");
    expect(arg.buttons).toEqual([
      { id: "pm:grade:p1:d1", title: "Ver grade curricular" },
      { id: "pm:b2:p1:d1", title: "Quero me inscrever" },
    ]);
  });

  it("texto editado vazio: 400 e nada enviado", async () => {
    const res = await POST(req({ productId: "p1", text: "   " }), ctx);
    expect(res.status).toBe(400);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("texto editado acima de 1024: 400 BODY_TOO_LONG e nada enviado", async () => {
    const res = await POST(req({ productId: "p1", text: "a".repeat(1025) }), ctx);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("BODY_TOO_LONG");
    expect(m.send).not.toHaveBeenCalled();
  });
});

describe("POST /api/deals/:id/product-message — opt-out gravado no contato (token)", () => {
  const record = (org = "o1") =>
    getOptOutFake().rows.push({
      id: "oo-1", organizationId: org, contactId: "ct1", active: true, optedOutAt: new Date("2026-12-01T00:00:00Z"),
      source: "human", channel: null, originConversationId: null, actorUserId: null, aiAgentId: null, automationId: null,
      revokedAt: null, revokedSource: null, revokedByUserId: null,
    });

  it("token, contato bloqueado: 409 CONTACT_OPTED_OUT e nada enviado nem aberto", async () => {
    m.viaToken = true;
    record();
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONTACT_OPTED_OUT" });
    expect(m.send).not.toHaveBeenCalled();
    expect(m.ensure).not.toHaveBeenCalled();
  });

  it("token, falha ao ler o registro: 423 (retém), como o kill switch", async () => {
    m.viaToken = true;
    record();
    getOptOutFake().state.failReads = true;
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(423);
    expect(m.send).not.toHaveBeenCalled();
  });

  it("token, contato sem registro ou bloqueado em outra organização: envia", async () => {
    m.viaToken = true;
    expect((await POST(req({ productId: "p1" }), ctx)).status).toBe(200);
    record("o-outra");
    expect((await POST(req({ productId: "p1" }), ctx)).status).toBe(200);
  });

  it("sessão humana (sem token): não consulta o bloqueio e envia", async () => {
    record();
    const res = await POST(req({ productId: "p1" }), ctx);
    expect(res.status).toBe(200);
    expect(getOptOutFake().state.reads).toBe(0);
  });

  it("token, prévia: não é envio e não é barrada", async () => {
    m.viaToken = true;
    record();
    const res = await POST(req({ productId: "p1", preview: true }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ preview: true });
  });
});
