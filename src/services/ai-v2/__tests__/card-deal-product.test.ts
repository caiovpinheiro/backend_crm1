import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  deal: null as { id: string } | null,
  product: null as { id: string; name: string; price: number; kind: string } | null,
  items: [] as Array<{ id: string; productId: string; product: { name: string; kind: string } | null }>,
  created: [] as unknown[],
  deleted: [] as unknown[],
  recalc: vi.fn(async () => {}),
  event: vi.fn(async () => {}),
  mark: vi.fn(async () => {}),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    deal: { findFirst: vi.fn(async () => h.deal) },
    product: { findFirst: vi.fn(async () => h.product) },
    dealProduct: {
      findMany: vi.fn(async () => h.items),
      create: vi.fn(async (a: unknown) => { h.created.push(a); return {}; }),
      deleteMany: vi.fn(async (a: unknown) => { h.deleted.push(a); return { count: 1 }; }),
    },
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));
vi.mock("@/services/deals", () => ({ createDealEvent: h.event }));
vi.mock("@/services/deal-product-price-sync", () => ({ recalcDealValues: h.recalc }));
vi.mock("@/services/product-sent-trigger", () => ({ markMessageProductSent: h.mark }));

import { linkSentCardToDeal } from "../card-deal-product";

const base = { organizationId: "org", dealId: "d1", productId: "pA", contactId: "c1", conversationId: "cv1", agentUserId: "ia", messageId: "m1" };
const curso = (id: string, name: string) => ({ id, name, price: 200, kind: "COURSE" });

describe("cartão do agente → produto do negócio", () => {
  beforeEach(() => {
    h.deal = { id: "d1" }; h.product = curso("pA", "Curso A"); h.items = []; h.created = []; h.deleted = [];
    h.recalc.mockClear(); h.event.mockClear(); h.mark.mockClear();
  });

  it("negócio sem produto: entra pelo valor de tabela, sem desconto, e dispara o envio", async () => {
    expect(await linkSentCardToDeal(base)).toEqual({ added: true, removed: [] });
    expect(h.created).toEqual([{ data: { organizationId: "org", dealId: "d1", productId: "pA", quantity: 1, unitPrice: 200, discount: 0 } }]);
    expect(h.deleted).toEqual([]);
    expect(h.recalc).toHaveBeenCalledWith(["d1"]);
    expect(h.mark).toHaveBeenCalledWith({ messageId: "m1", productId: "pA", conversationId: "cv1", contactId: "c1", dealId: "d1" });
  });

  it("outro curso no negócio: sai o antigo e fica o do último cartão; item que não é curso fica", async () => {
    h.items = [
      { id: "i1", productId: "pB", product: { name: "Curso B", kind: "COURSE" } },
      { id: "i2", productId: "pX", product: { name: "Apostila", kind: "PHYSICAL" } },
    ];
    expect(await linkSentCardToDeal(base)).toEqual({ added: true, removed: ["pB"] });
    expect(h.deleted).toEqual([{ where: { id: { in: ["i1"] }, dealId: "d1", organizationId: "org" } }]);
    expect(h.created).toHaveLength(1);
  });

  it("mesmo curso já no negócio: não mexe nos itens (preço negociado fica), só dispara o envio", async () => {
    h.items = [{ id: "i1", productId: "pA", product: { name: "Curso A", kind: "COURSE" } }];
    expect(await linkSentCardToDeal({ ...base, messageId: null })).toEqual({ added: false, removed: [] });
    expect(h.created).toEqual([]); expect(h.deleted).toEqual([]); expect(h.recalc).not.toHaveBeenCalled();
    expect(h.mark).toHaveBeenCalledWith(expect.objectContaining({ messageId: null, productId: "pA" }));
  });

  it("produto que não é curso: só acrescenta, não tira os outros", async () => {
    h.product = { id: "pA", name: "Serviço A", price: 50, kind: "SERVICE" };
    h.items = [{ id: "i1", productId: "pB", product: { name: "Curso B", kind: "COURSE" } }];
    expect(await linkSentCardToDeal(base)).toEqual({ added: true, removed: [] });
    expect(h.deleted).toEqual([]);
  });

  it("negócio de outro contato ou produto inexistente: nada acontece", async () => {
    h.deal = null;
    expect(await linkSentCardToDeal(base)).toBeNull();
    h.deal = { id: "d1" }; h.product = null;
    expect(await linkSentCardToDeal(base)).toBeNull();
    expect(h.created).toEqual([]); expect(h.mark).not.toHaveBeenCalled();
  });
});
