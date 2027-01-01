import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ productFindUnique: vi.fn(), templateFindMany: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    product: { findUnique: mocks.productFindUnique },
    productMessageTemplate: { findMany: mocks.templateFindMany },
  },
}));

import { renderProductMessage, renderProductMessageForProduct } from "../product-messages";

const PRODUCT = {
  id: "gf", name: "Gestão Financeira", description: null, sku: null, price: 189.5, unit: "mês", kind: "COURSE",
  courseConfig: { level: "GRADUATION", grau: null, mode: "EAD", semester: 8, pricingOptions: [{ price: 189.5, channel: "Black Friday", discountPercent: 35 }], gradeUrl: null, gradeFileName: null, gradeMime: null },
  customValues: [],
};

describe("mensagem do produto: prévia sem preço pedido usa a opção principal (27/11)", () => {
  beforeEach(() => {
    mocks.productFindUnique.mockResolvedValue(PRODUCT);
    mocks.templateFindMany.mockResolvedValue([{ id: "t", name: "T", courseLevel: null, content: "De ~R$ {{preco}}~ por *R$ {{preco_promocional}} ao mês*" }]);
  });

  it("sem unitPrice/discount: 'por' com o desconto da opção principal, igual ao envio da equipe", async () => {
    const r = await renderProductMessageForProduct({ productId: "gf" });
    expect(r.text).toBe("De ~R$ 189,50~ por *R$ 123,17 ao mês*");
  });

  it("com preço e desconto pedidos (envio pelo negócio): vale o que veio", async () => {
    const r = await renderProductMessageForProduct({ productId: "gf", unitPrice: 189.5, discount: 30 });
    expect(r.text).toBe("De ~R$ 189,50~ por *R$ 132,65 ao mês*");
  });
});

describe("conta na variável: {{-1(parcelas)}} e {{+1(parcelas)}}", () => {
  const values = { parcelas: "12", preco: "164,70", duracao: "8 semestres", vazio: "" };

  it("subtrai e soma, com qualquer número", () => {
    expect(renderProductMessage("{{-1(parcelas)}} {{+1(parcelas)}} {{-3(parcelas)}} {{parcelas}}", values)).toBe("11 13 9 12");
  });

  it("aceita espaços e mantém os centavos", () => {
    expect(renderProductMessage("{{ - 1 ( Parcelas ) }} {{+10(preco)}}", values)).toBe("11 174,70");
  });

  it("valor que não é número, vazio ou desconhecido fica em branco", () => {
    expect(renderProductMessage("[{{-1(duracao)}}{{-1(vazio)}}{{+1(nada)}}]", values)).toBe("[]");
  });

  it("no gateway, a linha só com conta vazia some, como as outras variáveis", () => {
    expect(renderProductMessage("A\n{{-1(vazio)}}x\n{{-1(parcelas)}}x", values, { gateway: {} })).toBe("A\n11x");
  });

  it("na mensagem da pós, usa as parcelas do curso", async () => {
    mocks.productFindUnique.mockResolvedValue({
      ...PRODUCT,
      courseConfig: { ...PRODUCT.courseConfig, level: "POSTGRADUATE", pricingOptions: [{ price: 164.7, discountPercent: 30, installments: 12, months: 6 }] },
    });
    mocks.templateFindMany.mockResolvedValue([
      { id: "t", name: "T", courseLevel: null, content: "De ~{{-1(parcelas)}}x de R$ {{preco}}~ por *{{parcelas}}x de R$ {{preco_promocional}}*" },
    ]);
    const r = await renderProductMessageForProduct({ productId: "gf", unitPrice: 164.7, discount: 30 });
    expect(r.text).toBe("De ~11x de R$ 164,70~ por *12x de R$ 115,29*");
  });
});
