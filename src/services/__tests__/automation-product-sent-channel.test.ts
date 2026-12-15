/**
 * `product_sent` carrega o `channelId` da mensagem do produto: o follow-up
 * da automação sai pelo número da conversa, não pelo canal fixo do passo
 * (em org com 2+ números o canal do passo é obrigatório na UI).
 */
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
});

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: vi.fn(async () => undefined),
  notifyDealStageChanged: vi.fn(),
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { resolveOutboundChannelId } from "@/services/automation-executor";

describe("product_sent: follow-up sai pelo número da conversa", () => {
  type Rt = Parameters<typeof resolveOutboundChannelId>[1];

  it("channelId da mensagem no payload vence o canal fixo do passo", () => {
    const rt = {
      event: "product_sent",
      data: { productId: "p1", conversationId: "conv-1", channelId: "ch-wa-2" },
    } as unknown as Rt;
    expect(resolveOutboundChannelId({ channelId: "ch-wa-1" }, rt)).toBe("ch-wa-2");
  });

  it("sem channelId no payload o canal fixo do passo segue valendo", () => {
    const rt = {
      event: "product_sent",
      data: { productId: "p1", conversationId: "conv-1" },
      conversation: { id: "conv-1", channelId: "ch-wa-2" },
    } as unknown as Rt;
    expect(resolveOutboundChannelId({ channelId: "ch-wa-1" }, rt)).toBe("ch-wa-1");
  });
});

// Regra do CRM: a automação responde sempre pelo número da última mensagem
// do lead (deal 76748: escreveu no Comercial 2, disparo manual de Flow a
// partir do ticket do Comercial saiu pelo Comercial e falhou fora da janela).
describe("envio sai pelo número da última mensagem do lead", () => {
  type Rt = Parameters<typeof resolveOutboundChannelId>[1];
  const prefer = { preferCustomerChannel: true };
  const base = {
    event: "manual",
    data: { conversationId: "conv-comercial" },
    conversation: { id: "conv-comercial", channelId: "ch-comercial" },
    customerChannelId: "ch-comercial2",
  };

  it("disparo manual com 'Selecionar tudo' sai pelo número do lead, não pelo ticket da tela", () => {
    const rt = base as unknown as Rt;
    expect(resolveOutboundChannelId({ channelScope: "all", channelIds: [] }, rt, prefer)).toBe("ch-comercial2");
  });

  it("ganha do número fixo do passo", () => {
    const rt = { ...base, event: "stage_changed" } as unknown as Rt;
    expect(resolveOutboundChannelId({ channelId: "ch-comercial" }, rt, prefer)).toBe("ch-comercial2");
  });

  it("ganha também do channelId do payload (gatilho de outro canal)", () => {
    const rt = { ...base, event: "product_sent", data: { channelId: "ch-comercial" } } as unknown as Rt;
    expect(resolveOutboundChannelId({}, rt, prefer)).toBe("ch-comercial2");
  });

  it("passo que só permite outro número não envia por ele", () => {
    const rt = base as unknown as Rt;
    expect(() =>
      resolveOutboundChannelId({ channelScope: "selected", channelIds: ["ch-comercial"] }, rt, prefer),
    ).toThrow(/última mensagem/);
  });

  it("campanha segue com o número do wizard", () => {
    const rt = { ...base, event: "campaign_trigger", data: { channelId: "ch-comercial" } } as unknown as Rt;
    expect(resolveOutboundChannelId({}, rt, prefer)).toBe("ch-comercial");
  });

  it("lead que nunca escreveu mantém a regra antiga", () => {
    const rt = { ...base, customerChannelId: null } as unknown as Rt;
    expect(resolveOutboundChannelId({ channelScope: "all", channelIds: [] }, rt, prefer)).toBe("ch-comercial");
  });
});
