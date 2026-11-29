import { describe, expect, it } from "vitest";

import {
  DEFAULT_PRODUCT_LIST_SECTION_TITLE,
  PRODUCT_LIST_SECTION_TITLE_MAX,
  resolveProductListSectionTitle,
} from "./product-whatsapp-send-mode";

describe("resolveProductListSectionTitle", () => {
  it("sem valor salvo usa o padrão neutro", () => {
    expect(DEFAULT_PRODUCT_LIST_SECTION_TITLE).toBe("Produtos");
    expect(resolveProductListSectionTitle(null)).toBe("Produtos");
    expect(resolveProductListSectionTitle(undefined)).toBe("Produtos");
    expect(resolveProductListSectionTitle("   ")).toBe("Produtos");
  });

  it("usa o título da org", () => {
    expect(resolveProductListSectionTitle("  Cursos ")).toBe("Cursos");
    expect(resolveProductListSectionTitle("Planos")).toBe("Planos");
  });

  it("corta no limite da Meta sem quebrar emoji", () => {
    const long = "🛍️ Coleção de verão com muitos itens";
    const out = resolveProductListSectionTitle(long);
    expect(Array.from(out).length).toBeLessThanOrEqual(PRODUCT_LIST_SECTION_TITLE_MAX);
    expect(long.startsWith(out)).toBe(true);
  });
});
