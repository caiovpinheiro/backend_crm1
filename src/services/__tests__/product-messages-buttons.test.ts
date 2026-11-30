import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ productFindUnique: vi.fn(), templateFindMany: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    product: { findUnique: mocks.productFindUnique },
    productMessageTemplate: { findMany: mocks.templateFindMany },
  },
}));

import { renderProductMessageForProduct } from "../product-messages";

const product = (gradeUrl: string | null) => ({
  id: "gf", name: "GF", description: null, sku: null, price: 100, unit: "mês", kind: "COURSE",
  imageUrl: "https://img/x.png", imageMime: "image/png", imageName: "x.png",
  courseConfig: { level: "GRADUATION", grau: null, mode: "EAD", semester: 8, pricingOptions: [], gradeUrl, gradeFileName: null, gradeMime: null },
  customValues: [],
});
const GRADE = { id: "g", label: "Ver grade curricular", kind: "grade", actions: [] };
const CUSTOM = { id: "c", label: "Falar", kind: "custom", actions: [{ type: "add_note", text: "x" }] };

describe("renderProductMessageForProduct: botões e imagem", () => {
  beforeEach(() => {
    mocks.templateFindMany.mockResolvedValue([
      { id: "t", name: "T", courseLevel: null, content: "oi", buttons: [GRADE, CUSTOM] },
    ]);
  });

  it("curso sem grade: só o botão custom", async () => {
    mocks.productFindUnique.mockResolvedValue(product(null));
    const r = await renderProductMessageForProduct({ productId: "gf" });
    expect(r.buttons).toEqual([CUSTOM]);
    expect(r).toMatchObject({ imageUrl: "https://img/x.png", imageMime: "image/png", imageName: "x.png" });
  });

  it("curso com grade: mantém os dois", async () => {
    mocks.productFindUnique.mockResolvedValue(product("https://g/grade.pdf"));
    const r = await renderProductMessageForProduct({ productId: "gf" });
    expect(r.buttons).toEqual([GRADE, CUSTOM]);
  });

  it("sem template: buttons []", async () => {
    mocks.templateFindMany.mockResolvedValue([]);
    mocks.productFindUnique.mockResolvedValue(product(null));
    const r = await renderProductMessageForProduct({ productId: "gf" });
    expect(r.buttons).toEqual([]);
    expect(r.imageUrl).toBe("https://img/x.png");
  });
});
