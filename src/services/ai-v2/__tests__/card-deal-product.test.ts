import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  deal: null as { id: string } | null,
  dealWhere: null as unknown,
  product: null as { id: string; name: string; price: number; kind: string } | null,
  items: [] as Array<{ id: string; productId: string; unitPrice: number; discount: number; product: { name: string; kind: string; price: number } | null }>,
  created: [] as unknown[],
  deleted: [] as unknown[],
  createFails: false,
  recalc: vi.fn(async () => {}),
  event: vi.fn(async () => {}),
  mark: vi.fn(async () => {}),
}));

vi.mock("@/lib/prisma", () => {
  const dealProduct = {
    findMany: vi.fn(async () => h.items),
    create: vi.fn(async (a: unknown) => { if (h.createFails) throw new Error("falhou"); h.created.push(a); return {}; }),
    deleteMany: vi.fn(async (a: unknown) => { h.deleted.push(a); return { count: 1 }; }),
  };
  return {
    prisma: {
      deal: { findFirst: vi.fn(async (a: { where: unknown }) => { h.dealWhere = a.where; return h.deal; }) },
      product: { findFirst: vi.fn(async () => h.product) },
      dealProduct,
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ dealProduct })),
    },
  };
});
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));
vi.mock("@/services/deals", () => ({ createDealEvent: h.event }));
vi.mock("@/services/deal-product-price-sync", () => ({ recalcDealValues: h.recalc }));
vi.mock("@/services/product-sent-trigger", () => ({ markMessageProductSent: h.mark }));

import { linkSentCardToDeal } from "../card-deal-product";

const base = { organizationId: "org", dealId: "d1", productId: "pA", contactId: "c1", conversationId: "cv1", agentUserId: "ia", messageId: "m1" };
const curso = (id: string, name: string, price = 200) => ({ id, name, price, kind: "COURSE" });
const item = (id: string, productId: string, kind: string, unitPrice = 200, discount = 0, price = 200) => ({ id, productId, unitPrice, discount, product: { name: productId, kind, price } });

describe("cartão do agente → produto do negócio", () => {
  beforeEach(() => {
    h.deal = { id: "d1" }; h.dealWhere = null; h.product = curso("pA", "Curso A"); h.items = []; h.created = []; h.deleted = []; h.createFails = false;
    h.recalc.mockClear(); h.event.mockClear(); h.mark.mockClear();
  });

  it("negócio sem produto: entra pelo valor de tabela, sem desconto, e dispara o envio", async () => {
    expect(await linkSentCardToDeal(base)).toEqual({ added: true, removed: [], kept: [] });
    expect(h.created).toEqual([{ data: { organizationId: "org", dealId: "d1", productId: "pA", quantity: 1, unitPrice: 200, discount: 0 } }]);
    expect(h.deleted).toEqual([]);
    expect(h.recalc).toHaveBeenCalledWith(["d1"]);
    expect(h.mark).toHaveBeenCalledWith({ messageId: "m1", productId: "pA", conversationId: "cv1", contactId: "c1", dealId: "d1" });
  });

  it("a guarda do negócio exige o contato, a organização e negócio ABERTO", async () => {
    await linkSentCardToDeal(base);
    expect(h.dealWhere).toEqual({ id: "d1", contactId: "c1", organizationId: "org", status: "OPEN" });
  });

  it("outro curso no valor registrado: sai o antigo e fica o do último cartão; item que não é curso fica", async () => {
    h.items = [item("i1", "pB", "COURSE"), item("i2", "pX", "PHYSICAL")];
    expect(await linkSentCardToDeal(base)).toEqual({ added: true, removed: ["pB"], kept: [] });
    expect(h.deleted).toEqual([{ where: { id: { in: ["i1"] }, dealId: "d1", organizationId: "org" } }]);
    expect(h.created).toHaveLength(1);
    expect(h.event).toHaveBeenCalledWith("d1", "ia", "PRODUCT_REMOVED", { productName: "pB", unitPrice: 200, discount: 0 });
  });

  it("outro curso negociado por alguém (preço ou desconto fora do registrado): fica no negócio", async () => {
    h.items = [item("i1", "pB", "COURSE", 200, 30), item("i3", "pC", "COURSE", 150, 0)];
    expect(await linkSentCardToDeal(base)).toEqual({ added: true, removed: [], kept: ["pB", "pC"] });
    expect(h.deleted).toEqual([]);
  });

  it("mesmo curso já no negócio: não mexe nos itens (preço negociado fica), só dispara o envio", async () => {
    h.items = [item("i1", "pA", "COURSE", 200, 25)];
    expect(await linkSentCardToDeal({ ...base, messageId: null })).toEqual({ added: false, removed: [], kept: [] });
    expect(h.created).toEqual([]); expect(h.deleted).toEqual([]); expect(h.recalc).not.toHaveBeenCalled();
    expect(h.mark).toHaveBeenCalledWith(expect.objectContaining({ messageId: null, productId: "pA" }));
  });

  it("produto sem valor de tabela: não cria item a zero, mas dispara o envio", async () => {
    h.product = curso("pA", "Curso A", 0);
    expect(await linkSentCardToDeal(base)).toEqual({ added: false, removed: [], kept: [], skipped: "sem_preco_de_tabela" });
    expect(h.created).toEqual([]);
    expect(h.mark).toHaveBeenCalledTimes(1);
  });

  it("produto que não é curso: só acrescenta, não tira os outros", async () => {
    h.product = { id: "pA", name: "Serviço A", price: 50, kind: "SERVICE" };
    h.items = [item("i1", "pB", "COURSE")];
    expect(await linkSentCardToDeal(base)).toEqual({ added: true, removed: [], kept: [] });
    expect(h.deleted).toEqual([]);
  });

  it("negócio fechado ou de outro contato, produto inexistente, ou falha ao gravar: nada dispara", async () => {
    h.deal = null;
    expect(await linkSentCardToDeal(base)).toBeNull();
    h.deal = { id: "d1" }; h.product = null;
    expect(await linkSentCardToDeal(base)).toBeNull();
    h.product = curso("pA", "Curso A"); h.createFails = true;
    expect(await linkSentCardToDeal(base)).toBeNull();
    expect(h.mark).not.toHaveBeenCalled(); expect(h.recalc).not.toHaveBeenCalled();
  });
});
