import { beforeEach, describe, expect, it, vi } from "vitest";

const customMocks = vi.hoisted(() => ({
  upsertDeal: vi.fn(async () => []),
  upsertContact: vi.fn(async () => []),
  findField: vi.fn(async () => ({ id: "cf-1" })),
  linkCard: vi.fn(async (_o: Record<string, unknown>) => ({ added: true, removed: [] as string[], kept: [] as string[] })),
}));

import { executeV2Actions } from "../actions";
import { prisma } from "@/lib/prisma";
import { sendAgentMessage } from "@/services/ai/send-agent-message";
import { sendAgentFollowUpMedia } from "@/services/ai/send-agent-media";
import { metaClientFromConfig } from "@/lib/meta-whatsapp/client";
import type { V2Action, V2AgentConfig, V2LLMOutput } from "@/lib/ai-v2/types";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    messageTemplate: { findFirst: vi.fn() },
    product: { findFirst: vi.fn() },
    note: { create: vi.fn() },
    conversation: { findUnique: vi.fn() },
    contact: { findUnique: vi.fn(), update: vi.fn() },
    customField: { findFirst: customMocks.findField },
    message: { create: vi.fn() },
    whatsAppTemplateConfig: { findFirst: vi.fn() },
  },
}));

vi.mock("@/services/ai/send-agent-message", () => ({
  sendAgentMessage: vi.fn().mockResolvedValue(undefined),
  assertAiStillAuthorized: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@/services/ai/send-agent-media", () => ({
  sendAgentFollowUpMedia: vi.fn().mockResolvedValue(1),
  mediaNotSentTrace: (what: string) => `${what} não enviados`,
}));

vi.mock("@/lib/meta-whatsapp/client", () => ({
  metaClientFromConfig: vi.fn().mockReturnValue({ configured: false }),
}));

vi.mock("@/lib/meta-whatsapp/enrich-template-flow", () => ({
  enrichTemplateComponentsForFlowSend: vi.fn(),
}));

vi.mock("@/services/custom-fields", () => ({
  upsertDealCustomFieldValues: customMocks.upsertDeal,
  upsertContactCustomFieldValues: customMocks.upsertContact,
}));

vi.mock("@/lib/sse-bus", () => ({
  sseBus: { publish: vi.fn() },
}));

vi.mock("@/services/ai-v2/card-deal-product", () => ({ linkSentCardToDeal: customMocks.linkCard }))

vi.mock("../handoff", () => ({
  simpleHandoff: vi.fn().mockResolvedValue({ ok: true }),
  leadsHandoffOption: () => undefined,
}));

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

describe("executeV2Actions effect tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("add_note cria nota vinculada ao contato", async () => {
    (prisma.note.create as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "n1" });
    const action: V2Action = { type: "add_note", content: "Cliente pediu desconto" };
    const res = await executeV2Actions([action], ctx());
    expect(res.results[0].ok).toBe(true);
    expect(prisma.note.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ content: "Cliente pediu desconto", contactId: "contact-1" }),
      }),
    );
  });

  it("send_message_model envia texto renderizado do template", async () => {
    (prisma.messageTemplate.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "m1",
      name: "Boas-vindas",
      content: "Olá @contact.name, bem-vinda!",
      mediaUrl: null,
      mediaType: null,
    });
    const action: V2Action = { type: "send_message_model", modelId: "m1" };
    const res = await executeV2Actions([action], ctx());
    expect(res.results[0].ok).toBe(true);
    expect(sendAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Olá Ana, bem-vinda!" }),
    );
  });

  it("send_product envia resumo do produto", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "p1",
      name: "Notebook Pro",
      price: 3500,
      description: "14 polegadas",
      sku: "NB-01",
      unit: "un",
      customValues: [],
    });
    const action: V2Action = { type: "send_product", productId: "p1" };
    const res = await executeV2Actions([action], ctx());
    expect(res.results[0].ok).toBe(true);
    expect(sendAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("Notebook Pro") }),
    );
  });

  it("send_product com imagem: a imagem sai com o texto na legenda e o texto não se repete", async () => {
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "p1", name: "Notebook Pro", price: 3500, description: "14 polegadas", imageUrl: "/api/storage/org-1/media/nb.png", imageMime: "image/png", imageName: "nb.png", customValues: [],
    });
    const res = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());
    expect(res.results[0]).toMatchObject({ ok: true, imageSent: true });
    const media = (sendAgentFollowUpMedia as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(media.attachments[0]).toMatchObject({ url: "/api/storage/org-1/media/nb.png", mimeType: "image/png" });
    expect(media.attachments[0].caption).toContain("Notebook Pro");
    expect(sendAgentMessage).not.toHaveBeenCalled();
  });

  it("send_product: imagem que não pôde sair ou modo sugestão → vai o texto; produto fora da lista liberada falha", async () => {
    const product = { id: "p1", name: "Notebook Pro", price: 3500, description: null, imageUrl: "/api/storage/org-1/media/nb.png", imageMime: "image/png", imageName: "nb.png", customValues: [] };
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product);
    (sendAgentFollowUpMedia as ReturnType<typeof vi.fn>).mockResolvedValueOnce(0);
    const blocked = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx());
    expect(blocked.results[0]).toMatchObject({ ok: true, imageSent: false });
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product);
    const draft = await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx({ autonomyMode: "DRAFT" }));
    expect(draft.results[0].ok).toBe(true);
    expect(sendAgentFollowUpMedia).not.toHaveBeenCalled();
    expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ autonomyMode: "DRAFT", text: expect.stringContaining("Notebook Pro") }));

    vi.clearAllMocks();
    const notAllowed = await executeV2Actions(
      [{ type: "send_product", productId: "p1" }],
      ctx({ config: { productPolicy: { enabled: true, sendCard: true, allowedProductIds: ["p2"] } } as unknown as V2AgentConfig }),
    );
    expect(notAllowed.results[0].ok).toBe(false);
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
  });

  it("send_product com linkDealProduct: só o cartão entregue de verdade grava o produto no negócio", async () => {
    const product = { id: "p1", name: "Notebook Pro", price: 3500, description: null, customValues: [] };
    const on = { config: { productPolicy: { enabled: true, sendCard: true, linkDealProduct: true } } as unknown as V2AgentConfig };
    const send = sendAgentMessage as ReturnType<typeof vi.fn>;
    const run = async (c: Record<string, unknown>) => {
      (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(product);
      return executeV2Actions([{ type: "send_product", productId: "p1" }], ctx(c));
    };

    // Desligado (padrão): nada toca o negócio.
    customMocks.linkCard.mockClear();
    send.mockResolvedValueOnce({ status: "sent", messageId: "m1" });
    await run({});
    expect(customMocks.linkCard).not.toHaveBeenCalled();

    // Ligado e enviado: grava, com o id da mensagem do cartão.
    send.mockResolvedValueOnce({ status: "sent", messageId: "m1" });
    expect((await run(on)).results[0].ok).toBe(true);
    expect(customMocks.linkCard).toHaveBeenCalledTimes(1);
    expect(customMocks.linkCard.mock.calls[0][0]).toMatchObject({ dealId: "deal-1", productId: "p1", contactId: "contact-1", conversationId: "conv-1", messageId: "m1" });
    // O cartão só é barrado como repetido quando é o mesmo texto: item irmão (outro prazo, outro valor) sai.
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ dedupeExact: true });

    // Rascunho (canal sem credencial, falha do provedor, modo sugestão) ou envio barrado: não grava.
    customMocks.linkCard.mockClear();
    send.mockResolvedValueOnce({ status: "draft" });
    await run(on);
    send.mockResolvedValueOnce({ status: "draft", reason: "provider_failed" });
    await run(on);
    send.mockResolvedValueOnce({ status: "skipped", reason: "outbound_guard" });
    await run(on);
    send.mockResolvedValueOnce({ status: "sent", messageId: "m2" });
    await run({ ...on, autonomyMode: "DRAFT" });
    send.mockResolvedValueOnce({ status: "sent", messageId: "m3" });
    await run({ ...on, dealId: "contact:contact-1" });
    expect(customMocks.linkCard).not.toHaveBeenCalled();

    // Cartão na legenda da imagem: grava, sem id de mensagem.
    (prisma.product.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({ ...product, imageUrl: "/api/storage/org-1/media/nb.png", imageMime: "image/png", imageName: "nb.png" });
    await executeV2Actions([{ type: "send_product", productId: "p1" }], ctx(on));
    expect(customMocks.linkCard).toHaveBeenCalledTimes(1);
    expect(customMocks.linkCard.mock.calls[0][0]).toMatchObject({ productId: "p1", messageId: null });

    // O mesmo cartão barrado como repetido (já está na conversa): vale como a escolha do cliente e grava.
    customMocks.linkCard.mockClear();
    send.mockResolvedValueOnce({ status: "skipped", reason: "near_duplicate" });
    const repeated = await run(on);
    expect(repeated.results[0]).toMatchObject({ ok: false, error: "cartão já enviado há pouco" });
    expect(customMocks.linkCard).toHaveBeenCalledTimes(1);
    expect(customMocks.linkCard.mock.calls[0][0]).toMatchObject({ productId: "p1", messageId: null });
    // Desligado: repetido não toca o negócio.
    customMocks.linkCard.mockClear();
    send.mockResolvedValueOnce({ status: "skipped", reason: "near_duplicate" });
    await run({});
    expect(customMocks.linkCard).not.toHaveBeenCalled();
  });

  it("handoff delega para simpleHandoff com destino específico", async () => {
    const { simpleHandoff } = await import("../handoff");
    const action: V2Action = { type: "handoff", destination: { type: "user", id: "u-99" } };
    const res = await executeV2Actions([action], ctx());
    expect(res.results[0].ok).toBe(true);
    expect(simpleHandoff).toHaveBeenCalledWith(
      expect.objectContaining({ destination: { type: "user", id: "u-99" } }),
    );
  });

  it("update_field bloqueia campo somente leitura", async () => {
    const action: V2Action = { type: "update_field", entity: "contact", field: "name", value: "Novo" };
    const config = {
      contextFields: { contact: [{ key: "name", label: "Nome", permissions: ["read"] }], deal: [] },
    } as unknown as V2AgentConfig;
    const res = await executeV2Actions([action], ctx({ config }));
    expect(res.results[0].ok).toBe(false);
    expect(res.results[0].error).toContain("read-only");
  });

  it("update_field permite campo com permissão de escrita", async () => {
    (prisma.contact.update as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "contact-1" });
    const action: V2Action = { type: "update_field", entity: "contact", field: "email", value: "novo@exemplo.com" };
    const config = {
      contextFields: { contact: [{ key: "email", label: "Email", permissions: ["read", "write"] }], deal: [] },
    } as unknown as V2AgentConfig;
    const res = await executeV2Actions([action], ctx({ config }));
    expect(res.results[0].ok).toBe(true);
    expect(prisma.contact.update).toHaveBeenCalled();
  });

  it("update_field grava campo personalizado do negócio pelo nome", async () => {
    customMocks.findField.mockResolvedValue({ id: "cf-plano" });
    const action: V2Action = { type: "update_field", entity: "deal", field: "plano", value: "Básico" };
    const config = {
      contextFields: { contact: [], deal: [{ key: "plano", label: "Plano", permissions: ["write"] }] },
    } as unknown as V2AgentConfig;
    const res = await executeV2Actions([action], ctx({ config }));
    expect(res.results[0].ok).toBe(true);
    expect(customMocks.upsertDeal).toHaveBeenCalledWith("deal-1", [{ fieldId: "cf-plano", value: "Básico" }]);
    expect(prisma.customField.findFirst).toHaveBeenCalled();
  });

  it("update_field aceita o rótulo quando a chave da configuração é o id do campo, e grava pela chave", async () => {
    customMocks.findField.mockResolvedValue({ id: "cf-123" });
    const config = {
      contextFields: {
        contact: [],
        deal: [
          { key: "cf-123", label: "plano_escolhido", permissions: ["read", "write"] },
          { key: "cf-456", label: "Origem", permissions: ["read"] },
        ],
      },
    } as unknown as V2AgentConfig;
    const byLabel = await executeV2Actions([{ type: "update_field", entity: "deal", field: "Plano escolhido", value: "Básico" }], ctx({ config }));
    expect(byLabel.results[0].ok).toBe(true);
    expect(prisma.customField.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ OR: [{ id: "cf-123" }, expect.anything()] }) }));
    expect(customMocks.upsertDeal).toHaveBeenCalledWith("deal-1", [{ fieldId: "cf-123", value: "Básico" }]);

    // Campo só de leitura continua recusado, pelo rótulo ou pela chave; desconhecido também.
    for (const field of ["origem", "cf-456", "campo que não existe"]) {
      const res = await executeV2Actions([{ type: "update_field", entity: "deal", field, value: "x" }], ctx({ config }));
      expect(res.results[0].ok, field).toBe(false);
    }
  });

  it("update_field: rótulo que serve a dois campos não grava em nenhum", async () => {
    const config = {
      contextFields: { contact: [], deal: [{ key: "cf-1", label: "Curso", permissions: ["write"] }, { key: "cf-2", label: "curso", permissions: ["write"] }] },
    } as unknown as V2AgentConfig;
    const res = await executeV2Actions([{ type: "update_field", entity: "deal", field: "curso", value: "x" }], ctx({ config }));
    expect(res.results[0].ok).toBe(false);
    expect(customMocks.upsertDeal).not.toHaveBeenCalled();
  });
});
