import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ productFindUnique: vi.fn(), templateFindMany: vi.fn(), customFieldFindMany: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    product: { findUnique: mocks.productFindUnique },
    productMessageTemplate: { findMany: mocks.templateFindMany },
    customField: { findMany: mocks.customFieldFindMany },
  },
}));

import { listMessageVariables, renderProductMessageForProduct } from "../product-messages";

const PRODUCT = {
  id: "gf", name: "Gestão Financeira", description: null, sku: null, price: 189.5, unit: "mês", kind: "COURSE",
  courseConfig: { level: "GRADUATION", grau: null, mode: "EAD", semester: 8, pricingOptions: [], gradeUrl: "/api/storage/o/automation-media/g.pdf", gradeFileName: "g.pdf", gradeMime: "application/pdf" },
  customValues: [],
};

describe("grade curricular fora do texto e das variáveis", () => {
  beforeEach(() => {
    mocks.productFindUnique.mockResolvedValue(PRODUCT);
    mocks.templateFindMany.mockResolvedValue([{ id: "t", name: "T", courseLevel: null, content: "A {{grade}} B" }]);
  });

  it("listMessageVariables não lista grade", async () => {
    mocks.customFieldFindMany.mockResolvedValue([]);
    const vars = await listMessageVariables({ kind: "COURSE" });
    expect(vars.some((v) => v.key === "grade")).toBe(false);
  });

  it("{{grade}} renderiza vazio e gradeUrl continua no retorno", async () => {
    const r = await renderProductMessageForProduct({ productId: "gf" });
    expect(r.text).toBe("A  B");
    expect(r.gradeUrl).toBe("/api/storage/o/automation-media/g.pdf");
  });
});
