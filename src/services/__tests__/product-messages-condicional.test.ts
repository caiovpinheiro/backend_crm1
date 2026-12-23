import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ productFindUnique: vi.fn(), templateFindMany: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { product: { findUnique: mocks.productFindUnique }, productMessageTemplate: { findMany: mocks.templateFindMany } } }));

import { renderProductMessage, renderProductMessageForProduct } from "../product-messages";
const render = renderProductMessage;

/** Cópia literal do renderizador de antes desta mudança: o oráculo da igualdade. */
const antigo = (content: string, values: Record<string, string>) => content.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_, raw: string) => values[raw.toLowerCase()] ?? "");

const V = { nome: "Item Alfa", preco: "100,00", preco_promocional: "70,00", desconto: "30", descricao: "", "campo.extra": "Texto extra", parcelas: "" };
const V0 = { ...V, preco_promocional: "100,00", desconto: "" };

describe("modelos sem bloco condicional: mesma saída de sempre (sem opções e com opções ausentes)", () => {
  const modelos = [
    "{{nome}}",
    "De R$ {{preco}} por R$ {{preco_promocional}}\n{{descricao}}\n\n\n{{ campo.extra }} {{ NOME }} {{inexistente}}",
    "Texto sem variável\n\n{{#ainda não é bloco}} {{/x}} {{^ nada",
    "Linha {{parcelas}}x\r\n{{desconto}}% off\n",
    "",
    "{{nome}}\n{{#desconto}}De R$ {{preco}} por R$ {{preco_promocional}}{{/desconto}}{{^desconto}}Por R$ {{preco}}{{/desconto}}\nFim",
  ];
  it.each(modelos.map((m) => [m]))("%j", (m) => {
    for (const v of [V, V0]) {
      expect(renderProductMessage(m, v)).toBe(antigo(m, v));
      expect(renderProductMessage(m, v, undefined)).toBe(antigo(m, v));
      expect(renderProductMessage(m, v, {})).toBe(antigo(m, v));
    }
  });
});

describe("bloco condicional: só dentro do gateway", () => {
  const m = "{{nome}}\n{{#desconto}}De R$ {{preco}} por R$ {{preco_promocional}}{{/desconto}}{{^desconto}}Por R$ {{preco}}{{/desconto}}";
  it("fora do gateway a saída é a de antes, byte a byte, mesmo com bloco no modelo", () => {
    for (const v of [V, V0]) { expect(renderProductMessage(m, v)).toBe(antigo(m, v)); expect(renderProductMessage(m, v, {})).toBe(antigo(m, v)); }
    expect(renderProductMessage(m, V)).toContain("{{#desconto}}");
  });
  it("no gateway o bloco é interpretado", () => {
    expect(renderProductMessage(m, V, { gateway: {} })).toBe("Item Alfa\nDe R$ 100,00 por R$ 70,00");
    expect(renderProductMessage(m, V0, { gateway: {} })).toBe("Item Alfa\nPor R$ 100,00");
  });
});

describe("bloco condicional", () => {
  const renderProductMessage = (c: string, v: Record<string, string>) => render(c, v, { gateway: {} });
  const m = "{{nome}}\n{{#desconto}}\nDe R$ {{preco}} por R$ {{preco_promocional}} ({{desconto}}% off)\n{{/desconto}}\n{{^desconto}}\nPor R$ {{preco}}\n{{/desconto}}\nFim";
  it("com desconto mostra o 'de/por'; sem desconto mostra só o preço", () => {
    expect(renderProductMessage(m, V)).toBe("Item Alfa\nDe R$ 100,00 por R$ 70,00 (30% off)\nFim");
    expect(renderProductMessage(m, V0)).toBe("Item Alfa\nPor R$ 100,00\nFim");
  });
  it("em linha, aninhado, com espaços e maiúsculas", () => {
    expect(renderProductMessage("a{{ # desconto }}[{{#campo.extra}}{{campo.extra}}{{/campo.extra}}]{{ / DESCONTO }}b", V)).toBe("a[Texto extra]b");
    expect(renderProductMessage("a{{#desconto}}X{{/desconto}}b", V0)).toBe("ab");
    expect(renderProductMessage("{{^parcelas}}sem parcelas{{/parcelas}}", V)).toBe("sem parcelas");
  });
  it("variável inexistente conta como vazia; bloco sem fechamento fica como está", () => {
    expect(renderProductMessage("{{#nada}}X{{/nada}}.{{^nada}}Y{{/nada}}", V)).toBe(".Y");
    expect(renderProductMessage("{{#desconto}}aberto", V)).toBe("{{#desconto}}aberto");
  });
});

describe("caminho do gateway", () => {
  const gw = { gateway: { priceLine: "R$ 100,00" } };
  const modelo = "{{nome}}\nDe ~R$ {{preco}}~ por *R$ {{preco_promocional}}*\nDuração: {{duracao}}\n{{descricao}}\nExtra: {{campo.extra_x}}\nFim";
  const vals = { ...V0, duracao: "", "campo.extra_x": "" };
  it("sem desconto: nunca 'de X por X'; o preço sai uma vez no lugar da linha; linhas de variável vazia saem", () => {
    const t = renderProductMessage(modelo, vals, gw);
    expect(t).toBe("Item Alfa\nR$ 100,00\nFim");
    expect(t).not.toMatch(/\bde\b.*\bpor\b/i);
  });
  it("sem desconto e com o preço em outra linha: não duplica", () => {
    expect(renderProductMessage("{{nome}}\nPreço: {{preco}}\nDe {{preco}} por {{preco_promocional}}", vals, gw)).toBe("Item Alfa\nPreço: 100,00");
  });
  it("com desconto: a linha 'de/por' fica como está", () => {
    expect(renderProductMessage("De {{preco}} por {{preco_promocional}}\n{{desconto}}% off", V, gw)).toBe("De 100,00 por 70,00\n30% off");
  });
  it("bloco condicional + gateway: o administrador controla a redação", () => {
    expect(renderProductMessage("{{#desconto}}De {{preco}} por {{preco_promocional}}{{/desconto}}{{^desconto}}Por {{preco}}{{/desconto}}", V0, gw)).toBe("Por 100,00");
  });
  it("linha mista (uma variável preenchida) não some; sem priceLine a linha de 'de X por X' é só omitida", () => {
    expect(renderProductMessage("{{nome}} - {{grau}}", { nome: "Item Alfa", grau: "" }, gw)).toBe("Item Alfa - ");
    expect(renderProductMessage("A\nDe {{preco}} por {{preco_promocional}}\nB", V0, { gateway: {} })).toBe("A\nB");
  });
  it("quebras de linha em excesso viram duas", () => { expect(renderProductMessage("A\n\n\n\nB", V, gw)).toBe("A\n\nB"); });
});

describe("renderProductMessageForProduct", () => {
  const PRODUCT = { id: "p", name: "Item Alfa", description: null, sku: null, price: 100, unit: "un", kind: "COURSE", courseConfig: { level: "GRADUATION", grau: null, mode: null, semester: null, pricingOptions: [{ price: 100, channel: "Alfa", discountPercent: 0 }], gradeUrl: null, gradeFileName: null, gradeMime: null }, customValues: [] };
  beforeEach(() => { mocks.productFindUnique.mockResolvedValue(PRODUCT); mocks.templateFindMany.mockResolvedValue([{ id: "t", name: "T", courseLevel: null, content: "{{nome}}\nDe R$ {{preco}} por R$ {{preco_promocional}}\nDesconto: {{desconto}}%" }]); });
  it("sem a opção do gateway: igual a antes (inclui 'de X por X')", async () => {
    expect((await renderProductMessageForProduct({ productId: "p", unitPrice: 100, discount: 0 })).text).toBe("Item Alfa\nDe R$ 100,00 por R$ 100,00\nDesconto: %");
  });
  it("com a opção do gateway: sem promoção inexistente", async () => {
    expect((await renderProductMessageForProduct({ productId: "p", unitPrice: 100, discount: 0, gateway: { priceLine: "R$ 100,00" } })).text).toBe("Item Alfa\nR$ 100,00");
  });
});
