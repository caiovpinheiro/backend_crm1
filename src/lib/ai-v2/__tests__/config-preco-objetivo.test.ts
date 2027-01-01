import { describe, expect, it } from "vitest";

import { fullAgentPreset, unreadablePriceLimits, v2AgentConfigSchema } from "../config";

const base = () => JSON.parse(JSON.stringify(fullAgentPreset()));

describe("campos novos de estratégia de preço e objetivo", () => {
  it("configuração já publicada, sem os campos, continua válida e nada aparece", () => {
    const c = base();
    c.productPolicy = { enabled: true, priceChannel: "Alfa", sendCard: true };
    const r = v2AgentConfigSchema.safeParse(c);
    expect(r.success).toBe(true);
    const out = (r as any).data;
    expect("objective" in out).toBe(false);
    expect("priceAlternatives" in out.productPolicy).toBe(false);
    expect("priceMaxDiscountPercent" in out.productPolicy).toBe(false);
    expect("replyAfterCardButton" in out.productPolicy).toBe(false);
    expect(out.productPolicy.priceChannel).toBe("Alfa");
  });
  it("resposta depois do botão do cartão: aceita ligado e desligado", () => {
    for (const v of [true, false]) {
      const c = base();
      c.productPolicy = { enabled: true, sendCard: true, replyAfterCardButton: v };
      expect((v2AgentConfigSchema.parse(c) as any).productPolicy.replyAfterCardButton).toBe(v);
    }
  });
  it("tema sem os campos também continua válido", () => {
    const c = base();
    const r = v2AgentConfigSchema.safeParse(c);
    expect(r.success).toBe(true);
    for (const t of (r as any).data.themes) { expect("priceAlternatives" in t.productPolicy).toBe(false); expect("priceMaxDiscountPercent" in t.productPolicy).toBe(false); }
  });
  it("aceita objetivo, alternativas (limpas, em ordem) e limite", () => {
    const c = base();
    c.objective = "  Objetivo de teste ";
    c.productPolicy = { enabled: true, priceAlternatives: [" Beta ", "", "beta", "Gama", 3, null], priceMaxDiscountPercent: 25 };
    const out = (v2AgentConfigSchema.parse(c) as any);
    expect(out.productPolicy.priceAlternatives).toEqual(["Beta", "Gama"]);
    expect(out.productPolicy.priceMaxDiscountPercent).toBe(25);
    expect(typeof out.objective).toBe("string");
  });
  it("limite nulo, vazio, texto numérico ou com %; ilegível FALHA FECHADO (0), sem derrubar a configuração (M2)", () => {
    const lim = (v: unknown) => { const c = base(); c.productPolicy = { enabled: true, priceMaxDiscountPercent: v }; const r = v2AgentConfigSchema.safeParse(c); expect(r.success).toBe(true); return (r as any).data.productPolicy.priceMaxDiscountPercent; };
    expect(lim(null)).toBeNull(); expect(lim("")).toBeNull(); expect(lim("12,5")).toBe(12.5); expect(lim("20%")).toBe(20); expect(lim("20 %")).toBe(20); expect(lim(0)).toBe(0);
    for (const bad of [150, -1, "abc", "1e3", {}, [], true]) expect(lim(bad)).toBe(0);
  });
  it("a validação enxerga o limite ilegível (agente e assunto) e não acusa o legível", () => {
    expect(unreadablePriceLimits({ productPolicy: { priceMaxDiscountPercent: "abc" }, themes: [{ productPolicy: { priceMaxDiscountPercent: 150 } }, { productPolicy: { priceMaxDiscountPercent: "10%" } }, {}] })).toEqual(["productPolicy.priceMaxDiscountPercent", "themes[0].productPolicy.priceMaxDiscountPercent"]);
    expect(unreadablePriceLimits({ productPolicy: { priceMaxDiscountPercent: null } })).toEqual([]);
    expect(unreadablePriceLimits(null)).toEqual([]);
  });
  it("alternativas que não são lista voltam a ausente; objetivo vazio vira ausente", () => {
    const c = base(); c.objective = "   "; c.productPolicy = { enabled: true, priceAlternatives: "Beta" };
    const out = (v2AgentConfigSchema.parse(c) as any);
    expect(out.productPolicy.priceAlternatives).toBeUndefined(); expect(out.objective).toBeUndefined();
  });
});
