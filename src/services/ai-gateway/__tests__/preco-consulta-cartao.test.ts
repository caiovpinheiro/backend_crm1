import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ prisma: { product: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn() }, productMessageTemplate: { findMany: vi.fn() }, dealProduct: { findMany: vi.fn() } } }));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org-1", getOrgIdOrNull: () => "org-1" }));
vi.mock("@/services/ai/retrieval", () => ({ retrieveAgentKnowledge: vi.fn() }));
vi.mock("@/services/ai/message-models-retrieval", () => ({ retrieveRelevantMessageModels: vi.fn() }));
vi.mock("@/lib/money", () => ({ orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }), moneyFormat: () => ({ format: (n: number) => `R$ ${n.toFixed(2).replace(".", ",")}` }) }));

import { requestNextPriceOption, searchV2Products } from "@/services/ai-v2/tools";
import { buildV2ProductCard, pickPolicyPrice } from "@/services/ai-v2/product-card";
import { missingPrices, revealedThisTurn, runWithGatewayPrices, unconfirmedPrices } from "../price";

const COTAS = [{ channel: "Alfa", price: 1000, discountPercent: 30 }, { channel: "Beta", price: 1000, discountPercent: 20 }, { channel: "Gama", price: 1000, discountPercent: 10 }, { channel: "Delta", price: 1000, discountPercent: 0 }];
const ROW = (id: string, over: object = {}) => ({ id, name: `Item ${id}`, sku: null, type: "SERVICE", unit: null, price: 1000, description: null, customValues: [], courseConfig: { level: null, grau: null, mode: null, semester: null, pricingOptions: COTAS }, ...over });
const gw = <T,>(fn: () => Promise<T>, strategy = {}, individual = new Map<string, any>()) => runWithGatewayPrices(individual, fn, strategy);

describe("consulta (search_products): fora do gateway nada muda", () => {
  beforeEach(() => { vi.clearAllMocks(); h.prisma.product.findMany.mockResolvedValue([ROW("a")]); });
  it("sem escopo: nenhum campo novo e o valor é o da primeira cota quando a opção está vazia (motor atual)", async () => {
    const r = await searchV2Products({ query: "Item a", priceChannel: "" });
    expect(r.products[0]).not.toHaveProperty("priceFacts");
    expect(r.products[0]).not.toHaveProperty("priceStatus");
    expect(r.products[0].price).toBe(700);
    const { unitPrice, discount } = pickPolicyPrice(1000, COTAS, "");
    expect([unitPrice, discount]).toEqual([1000, 30]);
    expect(Object.keys(r.products[0])).toEqual(["id", "name", "sku", "type", "unit", "price", "priceFormatted", "listPrice", "listPriceFormatted", "discountPercent", "description", "customFields"]);
  });
});

describe("consulta (search_products) no gateway: fatos com origem", () => {
  beforeEach(() => { vi.clearAllMocks(); h.prisma.product.findMany.mockResolvedValue([ROW("a")]); });
  it("traz só a condição vigente com origem e 'há mais'; nenhuma alternativa, sem 'cartão'", async () => {
    const r = await gw(() => searchV2Products({ query: "Item a", priceChannel: "Beta" }), { alternatives: ["Gama", "Alfa"], maxDiscountPercent: 25 });
    const f = r.products[0].priceFacts!;
    expect(f).toMatchObject({ finalPrice: 800, finalPriceFormatted: "R$ 800,00", listPrice: 1000, discountPercent: 20, source: "strategy", hasMore: false, needsTeam: false, alreadyPresented: [] });
    expect(f).not.toHaveProperty("next");
    expect(JSON.stringify(r)).not.toMatch(/Alfa|Gama/);
    expect(r.products[0].price).toBe(800);
    expect(JSON.stringify(r)).not.toMatch(/responda pelo cart|card/i);
  });
  it("há alternativa autorizada: diz que há mais, sem dizer qual nem o valor", async () => {
    const r = await gw(() => searchV2Products({ query: "Item a", priceChannel: "Delta" }), { alternatives: ["Gama", "Alfa"], maxDiscountPercent: 25 });
    expect(r.products[0].priceFacts).toMatchObject({ source: "strategy", hasMore: true, needsTeam: false });
    expect(JSON.stringify(r)).not.toMatch(/Alfa|Gama|900/);
  });
  it("pedido explícito da próxima: uma só, registrada como apresentada, e a seguinte vem depois", async () => {
    h.prisma.product.findFirst.mockResolvedValue({ id: "a", name: "Item a", price: 1000, courseConfig: { pricingOptions: COTAS } });
    const out: any[] = [];
    await gw(async () => {
      for (let i = 0; i < 3; i++) out.push(await requestNextPriceOption({ productId: "a", priceChannel: "Delta" }));
      out.push(revealedThisTurn().filter((r) => r.via === "next").map((r) => ({ productId: r.productId, option: r.commitment.option })));
    }, { alternatives: ["Gama", "Beta", "Alfa"] });
    expect(out.slice(0, 3).map((x) => x.priceFacts.next?.option ?? null)).toEqual(["Gama", "Beta", "Alfa"].slice(0, 3).map((x, i) => (i < 3 ? x : null)));
    expect(out[2].priceFacts).toMatchObject({ source: "presented", hasMore: true });
    expect(out[3]).toEqual([{ productId: "a", option: "Gama" }, { productId: "a", option: "Beta" }, { productId: "a", option: "Alfa" }]);
  });
  it("fora do gateway o pedido da próxima não existe", async () => { expect(await requestNextPriceOption({ productId: "a" })).toBeNull(); });
  it("opção vazia com várias cotas: sem valor, sem fatos, a equipe NÃO é avisada só por ter aparecido na busca", async () => {
    let miss = -1, unc = -1;
    const r = await gw(async () => { const x = await searchV2Products({ query: "Item a", priceChannel: "" }); miss = missingPrices().size; unc = unconfirmedPrices().size; return x; });
    expect(r.products[0]).toMatchObject({ price: null, priceStatus: "no_confirmed_price_for_this_customer" });
    expect(r.products[0]).not.toHaveProperty("priceFacts");
    expect([miss, unc]).toEqual([0, 1]);
  });
  it("condição individual do negócio vence e vem com a origem", async () => {
    const r = await gw(() => searchV2Products({ query: "Item a", priceChannel: "Beta" }), { alternatives: ["Gama"] }, new Map([["a", { unitPrice: 1000, discount: 15, source: "adjusted" }]]));
    expect(r.products[0].priceFacts).toMatchObject({ finalPrice: 850, source: "adjusted", hasMore: false, alreadyPresented: [] });
  });
});

describe("cartão", () => {
  const PRODUCT = (opts: unknown) => ({ id: "a", name: "Item a", price: 1000, description: null, imageUrl: null, imageMime: null, imageName: null, courseConfig: { pricingOptions: opts }, customValues: [] });
  const FULL = (_opts: unknown) => ({ id: "a", name: "Item a", description: null, sku: null, price: 1000, unit: "un", kind: "SERVICE", imageUrl: null, imageMime: null, imageName: null, courseConfig: null, customValues: [] });
  beforeEach(() => {
    vi.clearAllMocks();
    h.prisma.productMessageTemplate.findMany.mockResolvedValue([{ id: "t", name: "T", courseLevel: null, content: "{{nome}}\nDe R$ {{preco}} por R$ {{preco_promocional}}\nDesconto: {{desconto}}%" }]);
  });
  const sem = [{ channel: "Delta", price: 1000, discountPercent: 0 }];
  it("fora do gateway: o cartão continua com 'de X por X' (igual a antes)", async () => {
    h.prisma.product.findFirst.mockResolvedValue(PRODUCT(sem)); h.prisma.product.findUnique.mockResolvedValue(FULL(sem));
    expect((await buildV2ProductCard({ organizationId: "org-1", productId: "a", priceChannel: "Delta" }))!.text).toBe("Item a\nDe R$ 1000,00 por R$ 1000,00\nDesconto: %");
  });
  it("no gateway sem desconto: sem promoção inexistente, preço uma vez", async () => {
    h.prisma.product.findFirst.mockResolvedValue(PRODUCT(sem)); h.prisma.product.findUnique.mockResolvedValue(FULL(sem));
    const c = await gw(() => buildV2ProductCard({ organizationId: "org-1", productId: "a", priceChannel: "Delta" }));
    expect(c!.text).toBe("Item a\nR$ 1000,00");
  });
  it("no gateway com desconto: o 'de/por' do modelo permanece", async () => {
    h.prisma.product.findFirst.mockResolvedValue(PRODUCT(COTAS)); h.prisma.product.findUnique.mockResolvedValue(FULL(COTAS));
    const c = await gw(() => buildV2ProductCard({ organizationId: "org-1", productId: "a", priceChannel: "Beta" }));
    expect(c!.text).toBe("Item a\nDe R$ 1000,00 por R$ 800,00\nDesconto: 20%");
  });
  it("no gateway sem valor confirmado: sem cartão e a falta é registrada (item enviado)", async () => {
    h.prisma.product.findFirst.mockResolvedValue(PRODUCT(COTAS));
    let miss = 0;
    const c = await gw(async () => { const x = await buildV2ProductCard({ organizationId: "org-1", productId: "a", priceChannel: "" }); miss = missingPrices().size; return x; });
    expect(c).toBeNull(); expect(miss).toBe(1);
  });
});
