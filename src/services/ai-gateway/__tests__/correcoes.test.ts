import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
let raw: string | null = null;
process.env.AI_GATEWAY_ORG_IDS = "o"; // só organização na lista do ambiente pode ter o gateway ligado
vi.mock("@/lib/org-settings", () => ({ getOrgSettingFor: async () => raw }));
import { gatewayFor, samePhone } from "../switch";
import { pickStrictPrice, pickPolicyPrice } from "@/services/ai-v2/product-card";
import { resolveGatewayPrice, runWithGatewayPrices, missingPrices } from "../price";
import { unsourcedFigures, priceSourceText } from "../turn";


const cfg = (agent: object) => JSON.stringify({ enabled: true, agents: { a1: agent } });
describe("lista de telefones", () => {
  beforeEach(() => { raw = null; });
  it("ausente, vazia ou nula = ninguém; allPhones = todos", async () => {
    for (const ag of [{ stopTag: "x" }, { stopTag: "x", phones: [] }, { stopTag: "x", phones: null }]) { raw = cfg(ag); expect(await gatewayFor("o", "a1", "5500900001234")).toBeNull(); }
    raw = cfg({ stopTag: "x", allPhones: true }); expect(await gatewayFor("o", "a1", "5500900001234")).not.toBeNull();
  });
  it("sem stopTag o gateway não assume", async () => { raw = cfg({ allPhones: true }); expect(await gatewayFor("o", "a1", "5500900001234")).toBeNull(); });
  it("só dígitos e igualdade EXATA: sem regra de país; o item de 10 dígitos não casa com o número maior que termina igual", () => {
    expect(samePhone("+55 (00) 90000-1234", "5500900001234")).toBe(true);
    expect(samePhone("00900001234", "5500900001234")).toBe(false);
    expect(samePhone("0900001234", "5500900001234")).toBe(false);
    expect(samePhone("5501900001234", "5500900001234")).toBe(false);
    expect(samePhone("00001234", "5500900001234")).toBe(false);
    expect(samePhone("", "5500900001234")).toBe(false);
  });
});
const opts = [{ channel: "Cliente antigo", price: 1000, discountPercent: 25 }, { channel: "Balcão", price: 1000, discountPercent: 10 }, { channel: "Tabela", price: 1000, discountPercent: 0 }];
describe("escolha estrita da opção de preço", () => {
  it("canal existe -> essa; canal ausente -> sem preço; sem canal e várias -> sem preço; uma só -> ela; nenhuma -> tabela", () => {
    expect(pickStrictPrice(1000, opts, "balcao")?.discount).toBe(10);
    expect(pickStrictPrice(1000, opts, "Outro")).toBeNull();
    expect(pickStrictPrice(1000, opts, "")).toBeNull();
    expect(pickStrictPrice(1000, [opts[1]], "")?.discount).toBe(10);
    expect(pickStrictPrice(1000, [opts[1]], "Outro")).toBeNull();
    expect(pickStrictPrice(1000, [], "Outro")).toEqual({ unitPrice: 1000, discount: 0, source: "table" });
  });
  it("o motor atual continua caindo na primeira opção (não mudou)", () => { expect(pickPolicyPrice(1000, opts, "Outro").discount).toBe(25); expect(pickPolicyPrice(1000, opts, "").discount).toBe(25); });
  it("fora do gateway não há escopo (undefined); dentro, item do negócio vence o canal e conflito = sem preço", async () => {
    expect(resolveGatewayPrice("p", "Produto", 1000, opts, "Balcão")).toBeUndefined();
    const ind = new Map<string, any>([["p", { unitPrice: 1000, discount: 15, source: "individual" }], ["q", "conflict"]]);
    await runWithGatewayPrices(ind, async () => {
      expect(resolveGatewayPrice("p", "Produto", 1000, opts, "Balcão")).toMatchObject({ discount: 15, source: "individual" });
      expect(resolveGatewayPrice("q", "Outro", 1000, opts, "Balcão")).toBeNull();
      expect(resolveGatewayPrice("r", "Terceiro", 1000, opts, "Balcão")).toMatchObject({ discount: 10 });
      expect([...missingPrices().keys()]).toEqual(["q"]);
    });
  });
});

describe("nome de opção repetido", () => {
  it("valores diferentes = sem preço; mesmo valor final = vale", () => {
    expect(pickStrictPrice(1000, [{ channel: "Balcão", price: 1000, discountPercent: 25 }, { channel: "balcao", price: 1000, discountPercent: 10 }], "BALCAO")).toBeNull();
    expect(pickStrictPrice(1000, [{ channel: "Balcão", price: 1000, discountPercent: 10 }, { channel: "balcao", price: 900, discountPercent: 0 }], "balcão")?.discount).toBe(10);
  });
});
describe("fonte de preço da conferência (comparação exata, só resultado de ferramenta de produto)", () => {
  const money = { currency: "BRL", locale: "pt-BR" } as never;
  const used = [{ toolName: "search_products", result: { query: "x", total: 1, products: [{ id: "p", name: "Produto", price: 1250, priceFormatted: "R$ 1.250,00", discountPercent: 25 }] } }, { toolName: "request_better_terms", result: { ok: true } }];
  const src = priceSourceText(used);
  it("argumento de ferramenta não é fonte", () => {
    const u2 = [...used, { toolName: "request_better_terms", args: { request: "R$ 500,00 com 40%" }, result: { ok: true } } as never];
    expect(unsourcedFigures("Combinado, fica R$ 500,00 com 40%", priceSourceText(u2), money)).toEqual(["R$ 500,00", "40%"]);
  });
  it("comparação exata de percentual e valor", () => {
    expect(unsourcedFigures("Sai com 5%", src, money)).toEqual(["5%"]);
    expect(unsourcedFigures("Sai por R$ 250,00", src, money)).toEqual(["R$ 250,00"]);
  });
  it("legítimos passam: preço da consulta, percentual da consulta, data, hora, duração, parcelas vindas do resultado", () => {
    expect(unsourcedFigures("Sai por R$ 1.250,00 com 25% de desconto. Aula em 20/01 às 19h, 8 semestres.", src, money)).toEqual([]);
    const u3 = [{ toolName: "send_offer", result: { sent: "12x de R$ 104,17" } }];
    expect(unsourcedFigures("Pode ser em 12x de R$ 104,17", priceSourceText(u3), money)).toEqual([]);
  });
});

describe("P1 fonte de preço = só campos de preço (lista de permissão)", () => {
  const money = { currency: "BRL", locale: "pt-BR" } as never;
  const prod = { id: "p", name: "Produto 50% R$ 99,00", price: 1250, priceFormatted: "R$ 1.250,00", discountPercent: 25, description: "Promoção de 50% ou R$ 99,00", customFields: [{ value: "R$ 77,00" }] };
  const ok = (resp: string, used: unknown[]) => unsourcedFigures(resp, priceSourceText(used as never), money);
  it("(a) valor na consulta (eco query) não vale", () => expect(ok("Sai por R$ 500,00", [{ toolName: "search_products", result: { query: "produto R$ 500,00", total: 1, products: [prod] } }])).toEqual(["R$ 500,00"]));
  it("(b) percentual na consulta não vale", () => expect(ok("Tem 40% de desconto", [{ toolName: "search_products", result: { query: "produto 40%", total: 1, products: [prod] } }])).toEqual(["40%"]));
  it("(c) contagem total do resultado não vira preço", () => expect(ok("Sai por R$ 500,00", [{ toolName: "search_products", result: { query: "x", total: 500, products: [prod] } }])).toEqual(["R$ 500,00"]));
  it("(d) descrição, nome e campo personalizado não valem", () => {
    const u = [{ toolName: "search_products", result: { query: "x", total: 1, products: [prod] } }];
    expect(ok("Tem R$ 99,00 na adesão", u)).toEqual(["R$ 99,00"]); expect(ok("Tem 50% de desconto", u)).toEqual(["50%"]); expect(ok("Sai por R$ 77,00", u)).toEqual(["R$ 77,00"]);
  });
  it("(e) legítimos: preço, percentual, parcela e número de parcelas vindos dos campos de preço ou do cartão; data, hora, duração", () => {
    const u = [{ toolName: "offers_by_price", result: { matching: 1, products: [{ id: "p", name: "x", price: 1250, priceFormatted: "R$ 1.250,00", installments: 12, total: 1250, totalFormatted: "R$ 1.250,00", discountPercent: 25, details: "texto livre R$ 5,00" }] } }, { toolName: "send_offer", result: { ok: true, sent: "12x de R$ 104,17" } }];
    expect(ok("Sai por R$ 1.250,00 com 25%, em 12x de R$ 104,17. Aula em 20/01 às 19h, 8 semestres.", u)).toEqual([]);
    expect(ok("Sai por R$ 5,00", u)).toEqual(["R$ 5,00"]);
  });
  it("(d) a descrição que vem DENTRO do texto do cartão também não vale", () => {
    const u = [{ toolName: "search_products", result: { query: "x", total: 1, products: [{ id: "p", price: 1250, priceFormatted: "R$ 1.250,00", description: "Promoção de 50% ou R$ 99,00", card: "Produto\nR$ 1.250,00\nPromoção de 50% ou R$ 99,00" }] } }];
    expect(ok("Tem R$ 99,00", u)).toEqual(["R$ 99,00"]); expect(ok("Tem 50%", u)).toEqual(["50%"]); expect(ok("Sai por R$ 1.250,00", u)).toEqual([]);
  });
});
