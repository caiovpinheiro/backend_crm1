import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  productFindFirst: vi.fn(),
  dealFindFirst: vi.fn(),
  messageUpdate: vi.fn(),
  fireTrigger: vi.fn(),
  couponUpdateMany: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    product: { findFirst: h.productFindFirst },
    deal: { findFirst: h.dealFindFirst },
    message: { update: h.messageUpdate },
    productCoupon: { updateMany: h.couponUpdateMany },
  },
}));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: h.fireTrigger,
}));

import { markMessageProductSent } from "../product-sent-trigger";

const base = {
  messageId: "m1",
  productId: "p1",
  conversationId: "c1",
  contactId: "ct1",
};

describe("markMessageProductSent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.productFindFirst.mockResolvedValue({ id: "p1", name: "Curso X" });
    h.dealFindFirst.mockResolvedValue({ id: "d1" });
    h.messageUpdate.mockResolvedValue({});
    h.fireTrigger.mockResolvedValue(undefined);
    h.couponUpdateMany.mockResolvedValue({ count: 0 });
  });

  it("envio do produto consome 1 unidade dos cupons LIMITED com saldo", async () => {
    await markMessageProductSent(base);
    expect(h.couponUpdateMany).toHaveBeenCalledWith({
      where: { productId: "p1", mode: "LIMITED", quantity: { gt: 0 } },
      data: { quantity: { decrement: 1 } },
    });
  });

  it("falha nos cupons não impede o product_sent", async () => {
    h.couponUpdateMany.mockRejectedValue(new Error("db"));
    await markMessageProductSent(base);
    expect(h.fireTrigger).toHaveBeenCalledWith("product_sent", expect.anything());
  });

  it("envio que falhou não consome cupom", async () => {
    await markMessageProductSent({ ...base, failed: true });
    expect(h.couponUpdateMany).not.toHaveBeenCalled();
  });

  it("sem productId não faz nada", async () => {
    await markMessageProductSent({ ...base, productId: null });
    await markMessageProductSent({ ...base, productId: undefined });
    expect(h.productFindFirst).not.toHaveBeenCalled();
    expect(h.messageUpdate).not.toHaveBeenCalled();
    expect(h.fireTrigger).not.toHaveBeenCalled();
  });

  it("failed:true não faz nada", async () => {
    await markMessageProductSent({ ...base, failed: true });
    expect(h.messageUpdate).not.toHaveBeenCalled();
    expect(h.fireTrigger).not.toHaveBeenCalled();
  });

  it("produto inexistente na org não faz nada", async () => {
    h.productFindFirst.mockResolvedValue(null);
    await markMessageProductSent(base);
    expect(h.messageUpdate).not.toHaveBeenCalled();
    expect(h.fireTrigger).not.toHaveBeenCalled();
  });

  it("válido grava productId e dispara product_sent", async () => {
    await markMessageProductSent({ ...base, dealId: "d1" });
    expect(h.messageUpdate).toHaveBeenCalledWith({
      where: { id: "m1" },
      data: { productId: "p1" },
      select: { channelId: true },
    });
    expect(h.dealFindFirst).toHaveBeenCalledWith({
      where: { id: "d1", contactId: "ct1" },
      select: { id: true },
    });
    expect(h.fireTrigger).toHaveBeenCalledWith("product_sent", {
      contactId: "ct1",
      dealId: "d1",
      data: {
        productId: "p1",
        productName: "Curso X",
        messageId: "m1",
        conversationId: "c1",
      },
    });
  });

  it("leva o channelId da mensagem no payload (follow-up sai pelo número da conversa)", async () => {
    h.messageUpdate.mockResolvedValue({ channelId: "ch-wa-2" });
    await markMessageProductSent(base);
    expect(h.fireTrigger.mock.calls[0][1].data).toEqual({
      productId: "p1",
      productName: "Curso X",
      messageId: "m1",
      conversationId: "c1",
      channelId: "ch-wa-2",
    });
  });

  it("mensagem sem canal não inventa channelId", async () => {
    h.messageUpdate.mockResolvedValue({ channelId: null });
    await markMessageProductSent(base);
    expect(h.fireTrigger.mock.calls[0][1].data).not.toHaveProperty("channelId");
  });

  it("dealId de outro contato dispara sem dealId", async () => {
    h.dealFindFirst.mockResolvedValue(null);
    await markMessageProductSent({ ...base, dealId: "dX" });
    const ctx = h.fireTrigger.mock.calls[0][1];
    expect(ctx.dealId).toBeUndefined();
    expect(ctx.contactId).toBe("ct1");
  });

  it("nunca lança", async () => {
    h.messageUpdate.mockRejectedValue(new Error("boom"));
    await expect(markMessageProductSent(base)).resolves.toBeUndefined();
  });
});
