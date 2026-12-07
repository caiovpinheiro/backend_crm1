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
