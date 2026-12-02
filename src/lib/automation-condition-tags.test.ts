import { describe, expect, it } from "vitest";
import { effectiveTagRuleOp } from "./automation-condition";

describe("effectiveTagRuleOp", () => {
  it("'Tags do negócio igual a X' vira has_tag", () => {
    expect(effectiveTagRuleOp("deal.tags", "eq")).toBe("has_tag");
    expect(effectiveTagRuleOp("contact.tags", "eq")).toBe("has_tag");
    expect(effectiveTagRuleOp("deal.tagIds", "includes")).toBe("has_tag");
  });
  it("'diferente de' vira not_has_tag", () => {
    expect(effectiveTagRuleOp("contact.tags", "ne")).toBe("not_has_tag");
  });
  it("mantém ops que já fazem sentido em lista", () => {
    expect(effectiveTagRuleOp("deal.tags", "has_tag")).toBe("has_tag");
    expect(effectiveTagRuleOp("deal.tags", "empty")).toBe("empty");
    expect(effectiveTagRuleOp("deal.tags", "not_empty")).toBe("not_empty");
  });
  it("não mexe em campos que não são de tag", () => {
    expect(effectiveTagRuleOp("deal.stageName", "eq")).toBe("eq");
    expect(effectiveTagRuleOp("contact.name", "ne")).toBe("ne");
  });
});
