import { beforeEach, describe, expect, it, vi } from "vitest";
const findMany = vi.fn();
vi.mock("@/lib/prisma", () => ({ prisma: { product: { findMany: (...a: unknown[]) => findMany(...a) } } }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/request-context", async (o) => ({ ...(await o<object>()), getOrgIdOrThrow: () => "org" }));
vi.mock("@/lib/money", async (o) => ({ ...(await o<object>()), orgMoney: async () => ({ currency: "MXN", locale: "es-MX" }) }));
import { listV2ProductsByPrice } from "../tools";
const item = (id: string, name: string, price: number, discountPercent = 0, description = "") => ({ id, name, sku: null, description, price, customValues: [], courseConfig: discountPercent ? { level: null, grau: null, mode: null, pricingOptions: [{ channel: "x", price, discountPercent }] } : null });
beforeEach(() => findMany.mockResolvedValue([item("a", "Refrigerador", 900), item("b", "Lavadora", 1000, 20), item("c", "Ventilador de pie", 810), item("d", "Sin precio", 0), item("e", "Ventilador de techo", 790, 0, "silencioso")]));
describe("itens por preço final", () => {
  it("ordena pelo preço com desconto, não pelo de tabela, e ignora item sem preço", async () => {
    const r = await listV2ProductsByPrice({ order: "lowest" });
    expect(r.matching).toBe(4);
    expect(r.products.map((p) => [p.id, p.price])).toEqual([["e", 790], ["b", 800], ["c", 810], ["a", 900]]);
  });
  it("maior primeiro e filtro com acento, caixa e singular", async () => {
    expect((await listV2ProductsByPrice({ order: "highest", limit: 1 })).products[0].id).toBe("a");
    expect((await listV2ProductsByPrice({ order: "lowest", filter: "VENTILADOR" })).products.map((p) => p.id)).toEqual(["e", "c"]);
  });
  it("sem correspondência não inventa", async () => { expect(await listV2ProductsByPrice({ order: "lowest", filter: "zzz" })).toMatchObject({ matching: 0, products: [] }); });
  it("parcela menor com total maior: devolve os dois vencedores", async () => {
    const plan = (id: string, price: number, installments: number) => ({ ...item(id, id, price), courseConfig: { level: null, grau: null, mode: null, pricingOptions: [{ channel: "x", price, discountPercent: 0, installments }] } });
    findMany.mockResolvedValue([plan("longo", 150, 15), plan("corto", 170, 12)]);
    const r = await listV2ProductsByPrice({ order: "lowest" });
    expect(r.products[0]).toMatchObject({ id: "longo", installments: 15, total: 2250 });
    expect(r).toMatchObject({ firstByTotal: { id: "corto", total: 2040 } });
    findMany.mockResolvedValue([plan("a", 100, 12), plan("b", 170, 12)]);
    expect(await listV2ProductsByPrice({ order: "lowest" })).not.toHaveProperty("firstByTotal");
  });
});
