import { describe, expect, it } from "vitest";
import { evaluateTrigger } from "@/services/automations";

const ctx = (data: Record<string, unknown>) => ({ event: "x", data } as never);

describe("evaluateTrigger custom_field_filled", () => {
  const base = { entity: "deal", field: "data_matricula", firstTime: false };
  it("casa entidade e campo no modo on_change", () => {
    expect(evaluateTrigger("custom_field_filled", { entity: "deal", field: "data_matricula", mode: "on_change" }, ctx(base))).toBe(true);
  });
  it("recusa outro campo ou outra entidade", () => {
    expect(evaluateTrigger("custom_field_filled", { entity: "deal", field: "outro", mode: "on_change" }, ctx(base))).toBe(false);
    expect(evaluateTrigger("custom_field_filled", { entity: "contact", field: "data_matricula", mode: "on_change" }, ctx(base))).toBe(false);
  });
  it("first_time exige firstTime", () => {
    const cfg = { entity: "deal", field: "data_matricula", mode: "first_time" };
    expect(evaluateTrigger("custom_field_filled", cfg, ctx(base))).toBe(false);
    expect(evaluateTrigger("custom_field_filled", cfg, ctx({ ...base, firstTime: true }))).toBe(true);
  });
  it("sem campo configurado não dispara", () => {
    expect(evaluateTrigger("custom_field_filled", { entity: "deal", field: "", mode: "on_change" }, ctx(base))).toBe(false);
  });
});

describe("evaluateTrigger product_sent", () => {
  it("sem filtro casa qualquer produto; com filtro, só o produto", () => {
    expect(evaluateTrigger("product_sent", { productId: "" }, ctx({ productId: "p1" }))).toBe(true);
    expect(evaluateTrigger("product_sent", { productId: "p1" }, ctx({ productId: "p1" }))).toBe(true);
    expect(evaluateTrigger("product_sent", { productId: "p1" }, ctx({ productId: "p2" }))).toBe(false);
  });
});
