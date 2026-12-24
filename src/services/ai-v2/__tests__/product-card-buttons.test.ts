/**
 * Cartão de produto da IA com os botões do modelo de mensagem de produto
 * (os mesmos do envio manual): grade curricular, sem botão, com e sem
 * imagem, texto acima do limite, canal sem botões e modo sugestão.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  render: vi.fn(),
}));

import { executeV2Actions, productCardInteractive } from "../actions";
import { prisma } from "@/lib/prisma";
import { sendAgentMessage } from "@/services/ai/send-agent-message";
import { sendAgentFollowUpMedia } from "@/services/ai/send-agent-media";
import { parseButtonReplyId } from "@/services/product-message-buttons";
import type { V2AgentConfig, V2LLMOutput } from "@/lib/ai-v2/types";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    product: { findFirst: vi.fn() },
    conversation: { findUnique: vi.fn() },
    message: { findFirst: vi.fn(), create: vi.fn() },
  },
}));

vi.mock("@/services/product-messages", () => ({
  renderProductMessageForProduct: h.render,
}));

vi.mock("@/services/ai/send-agent-message", () => ({
  sendAgentMessage: vi.fn().mockResolvedValue({ status: "sent", messageId: "m1", interactive: true, headerImage: true }),
  assertAiStillAuthorized: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@/services/ai/send-agent-media", () => ({
  sendAgentFollowUpMedia: vi.fn().mockResolvedValue(1),
  mediaNotSentTrace: (what: string) => `${what} não enviados`,
}));

vi.mock("@/lib/meta-whatsapp/client", () => ({
  metaClientFromConfig: vi.fn().mockReturnValue({ configured: false }),
}));

vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

vi.mock("../handoff", () => ({
  simpleHandoff: vi.fn().mockResolvedValue({ ok: true }),
  leadsHandoffOption: () => undefined,
}));

const IMAGE = "/api/storage/org-1/media/curso.png";
const GRADE = { id: "btngrade", label: "Ver grade curricular", kind: "grade" as const, actions: [] };

function product(withImage: boolean) {
  return {
    id: "p1",
    name: "Curso de Teste",
    price: 100,
    description: null,
    imageUrl: withImage ? IMAGE : null,
    imageMime: withImage ? "image/png" : null,
    imageName: withImage ? "curso.png" : null,
    courseConfig: null,
    customValues: [],
  };
}

function rendered(text: string, buttons: unknown[]) {
  return {
    templateId: "t1",
    templateName: "Curso",
    text,
    gradeUrl: buttons.length ? "https://example.com/grade.pdf" : null,
    gradeFileName: null,
    gradeMime: null,
    buttons,
    imageUrl: null,
    imageMime: null,
    imageName: null,
  };
}

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    organizationId: "org-1",
    conversationId: "conv-1",
    contactId: "contact-1",
    dealId: "deal-1",
    agentUserId: "user-1",
    agentId: "agent-1",
    config: {} as V2AgentConfig,
    context: { contact: { name: "Ana" }, selectedDeal: null } as any,
    llmOutput: { collected: {} } as V2LLMOutput,
    channel: "meta",
    autonomyMode: "AUTONOMOUS" as const,
    ...overrides,
  };
}

const sendMsg = sendAgentMessage as ReturnType<typeof vi.fn>;
const findConv = prisma.conversation.findUnique as ReturnType<typeof vi.fn>;
const META_CONV = { channel: "whatsapp", channelRef: { provider: "META_CLOUD_API" } };
const sendMedia = sendAgentFollowUpMedia as ReturnType<typeof vi.fn>;

describe("send_product com botões do modelo de mensagem de produto", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendMsg.mockResolvedValue({ status: "sent", messageId: "m1", interactive: true, headerImage: true });
    sendMedia.mockResolvedValue(1);
    findConv.mockResolvedValue(META_CONV);
  });

  it("curso com botão de grade e imagem: uma mensagem com o botão e a imagem no cabeçalho", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(true));
    h.render.mockResolvedValue(rendered("Curso de Teste\nPor R$ 100,00", [GRADE]));

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());

    expect(res.results[0]).toMatchObject({ ok: true, productId: "p1", buttons: ["Ver grade curricular"], imageSent: false });
    expect(sendMedia).not.toHaveBeenCalled();
    expect(sendMsg).toHaveBeenCalledTimes(1);
    const arg = sendMsg.mock.calls[0][0];
    expect(arg.interactive).toMatchObject({
      kind: "buttons",
      body: "Curso de Teste\nPor R$ 100,00",
      options: [{ id: "pm:btngrade:p1:deal-1", title: "Ver grade curricular" }],
      headerImageUrl: IMAGE,
      displayContent: "Curso de Teste\nPor R$ 100,00\n[Botões: Ver grade curricular]",
    });
    // O id é o mesmo formato que o clique do envio manual entende.
    expect(parseButtonReplyId(arg.interactive.options[0].id)).toEqual({ buttonId: "btngrade", productId: "p1", dealId: "deal-1" });
    expect(arg.text).toBe("Curso de Teste\nPor R$ 100,00");
  });

  it("curso com botão e sem imagem: mensagem com botão, sem cabeçalho", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(false));
    h.render.mockResolvedValue(rendered("Curso de Teste", [GRADE]));
    sendMsg.mockResolvedValue({ status: "sent", messageId: "m1", interactive: true, headerImage: false });

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());

    expect(res.results[0]).toMatchObject({ ok: true, buttons: ["Ver grade curricular"] });
    const iv = sendMsg.mock.calls[0][0].interactive;
    expect(iv.kind).toBe("buttons");
    expect(iv.headerImageUrl).toBeUndefined();
    expect(sendMedia).not.toHaveBeenCalled();
  });

  it("sem botão configurado: segue o cartão de sempre (imagem com o texto na legenda)", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(true));
    h.render.mockResolvedValue(rendered("Curso de Teste", []));

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());

    expect(res.results[0]).toMatchObject({ ok: true, imageSent: true });
    expect(sendMedia).toHaveBeenCalledTimes(1);
    expect(sendMedia.mock.calls[0][0].attachments[0]).toMatchObject({ url: IMAGE, caption: "Curso de Teste" });
    expect(sendMsg).not.toHaveBeenCalled();
  });

  it("sem botão e sem imagem: só o texto, sem mensagem interativa", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(false));
    h.render.mockResolvedValue(rendered("Curso de Teste", []));
    sendMsg.mockResolvedValue({ status: "sent", messageId: "m1" });

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());

    expect(res.results[0].ok).toBe(true);
    expect(sendMsg).toHaveBeenCalledTimes(1);
    expect(sendMsg.mock.calls[0][0].interactive).toBeUndefined();
  });

  it("texto acima de 1024 caracteres: sem botões (limite da Meta), cartão de sempre", async () => {
    const long = `Curso de Teste\n${"a".repeat(1100)}`;
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(true));
    h.render.mockResolvedValue(rendered(long, [GRADE]));
    sendMsg.mockResolvedValue({ status: "sent", messageId: "m1" });

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());

    expect(res.results[0].ok).toBe(true);
    // Legenda também não cabe: imagem e depois o texto, nenhum com botões.
    expect(sendMedia).toHaveBeenCalledTimes(1);
    expect(sendMedia.mock.calls[0][0].attachments[0].caption).toBeUndefined();
    expect(sendMsg).toHaveBeenCalledTimes(1);
    expect(sendMsg.mock.calls[0][0].interactive).toBeUndefined();
  });

  // O turno chega como "meta" nesses casos (ex.: conversa de QR atribuída à IA
  // pela caixa); quem decide é o canal real da conversa.
  it.each([
    ["WhatsApp por QR", { channel: "whatsapp", channelRef: { provider: "BAILEYS_MD" } }],
    ["chat do site", { channel: "webchat", channelRef: { provider: "WEBCHAT" } }],
    ["Instagram", { channel: "instagram", channelRef: { provider: "META_CLOUD_API" } }],
    ["conversa sem canal", { channel: "whatsapp", channelRef: null }],
  ])("conversa sem botões (%s) com o turno marcado como meta: continua como hoje", async (_name, conv) => {
    findConv.mockResolvedValue(conv);
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(true));
    h.render.mockResolvedValue(rendered("Curso de Teste", [GRADE]));

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx({ channel: "meta" }));

    expect(res.results[0]).toMatchObject({ ok: true, imageSent: true });
    expect(sendMedia).toHaveBeenCalledTimes(1);
    expect(sendMsg).not.toHaveBeenCalled();
  });

  it("modo sugestão: não envia nada sozinho; o texto fica como rascunho, sem botões", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(true));
    h.render.mockResolvedValue(rendered("Curso de Teste", [GRADE]));
    sendMsg.mockResolvedValue({ status: "draft", messageId: "d1" });

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx({ autonomyMode: "DRAFT" }));

    expect(res.results[0].ok).toBe(true);
    expect(sendMedia).not.toHaveBeenCalled();
    expect(sendMsg).toHaveBeenCalledTimes(1);
    expect(sendMsg.mock.calls[0][0]).toMatchObject({ autonomyMode: "DRAFT" });
    expect(sendMsg.mock.calls[0][0].interactive).toBeUndefined();
  });

  it("WhatsApp recusou os botões e foi o texto: resultado sem botões", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(true));
    h.render.mockResolvedValue(rendered("Curso de Teste", [GRADE]));
    sendMsg.mockResolvedValue({ status: "sent", messageId: "m1", interactive: false, headerImage: false });

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());

    expect(res.results[0]).toMatchObject({ ok: true, buttons: [] });
  });

  it("cartão repetido há pouco: falha com o motivo de sempre", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product(true));
    h.render.mockResolvedValue(rendered("Curso de Teste", [GRADE]));
    sendMsg.mockResolvedValue({ status: "skipped", reason: "near_duplicate" });

    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());

    expect(res.results[0]).toMatchObject({ ok: false, error: "cartão já enviado há pouco" });
    expect(sendMedia).not.toHaveBeenCalled();
  });
});

describe("productCardInteractive", () => {
  const card = { productId: "p1", text: "Curso", image: null, buttons: [GRADE] };
  const base = { metaCloudWhatsApp: true, autonomyMode: "AUTONOMOUS" as const, dealId: "deal-1" };

  it("sem negócio no turno: id que o clique entende (cai no negócio aberto do contato)", () => {
    const iv = productCardInteractive(card, { ...base, dealId: undefined });
    expect(parseButtonReplyId(iv!.options[0].id)).toEqual({ buttonId: "btngrade", productId: "p1", dealId: "nodeal" });
  });

  it("no máximo 3 botões e rótulo de até 20 caracteres", () => {
    const many = [
      GRADE,
      { id: "b2", label: "Quero me matricular agora", kind: "custom" as const, actions: [] },
      { id: "b3", label: "Falar com alguém", kind: "custom" as const, actions: [] },
      { id: "b4", label: "Outro", kind: "custom" as const, actions: [] },
    ];
    const iv = productCardInteractive({ ...card, buttons: many }, base);
    expect(iv!.options).toHaveLength(3);
    expect(iv!.options.every((o) => o.title.length <= 20)).toBe(true);
    expect(iv!.options[1].title).toBe("Quero me matricular");
  });

  it("conversa que não é do WhatsApp da Meta ou modo sugestão: sem botões", () => {
    expect(productCardInteractive(card, { ...base, metaCloudWhatsApp: false })).toBeNull();
    expect(productCardInteractive(card, { ...base, autonomyMode: "DRAFT" })).toBeNull();
  });

  it("corpo exatamente no limite ainda vai com botões; um caractere a mais não", () => {
    expect(productCardInteractive({ ...card, text: "a".repeat(1024) }, base)).not.toBeNull();
    expect(productCardInteractive({ ...card, text: "a".repeat(1025) }, base)).toBeNull();
  });
});
