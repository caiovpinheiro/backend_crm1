import { describe, expect, it } from "vitest";

import { listV2Presets, normalizeV2Config } from "@/lib/ai-v2/config";
import { categoriesIn, categoryOf, displayTerms, textHasTerm, vocabularyOf } from "@/lib/ai-v2/vocabulary";

// Termos de exemplo de um ramo qualquer: o motor não conhece nenhum.
const cats = [
  { name: "Premium", terms: ["premium", "premium-plus*", "vip"] },
  { name: "Básico", terms: ["básico", "essencial", "starter"] },
];

describe("vocabulary", () => {
  it("sem config, todas as listas vêm vazias", () => {
    expect(vocabularyOf({})).toEqual({
      productIgnoreWords: [],
      productCategories: [],
      priceTerms: [],
      conditionTerms: [],
      verifiableTerms: [],
      cardEquivalents: [],
      processSteps: [],
    });
    expect(vocabularyOf(null).priceTerms).toEqual([]);
  });

  it("casa palavra inteira, sem acento nem maiúscula; '*' casa o começo", () => {
    expect(textHasTerm("Quero o plano BÁSICO", ["basico"])).toBe(true);
    expect(textHasTerm("basicamente isso", ["básico"])).toBe(false);
    expect(textHasTerm("quantas parcelas?", ["parcel*"])).toBe(true);
    expect(textHasTerm("não  tem taxa", ["nao tem taxa"])).toBe(true);
    expect(textHasTerm("qualquer coisa", [])).toBe(false);
  });

  it("hífen faz parte da palavra", () => {
    expect(textHasTerm("premium-plus anual", ["premium"])).toBe(false);
    expect(textHasTerm("premium-plus anual", ["premium-plus*"])).toBe(true);
  });

  it("categoria pela ordem de prioridade", () => {
    expect(categoryOf("Plano VIP", cats)).toBe("Premium");
    expect(categoryOf("Essencial", cats)).toBe("Básico");
    expect(categoryOf("Avulso", cats)).toBeNull();
    expect(categoriesIn("vip ou básico?", cats)).toEqual(["Premium", "Básico"]);
    expect(categoriesIn("oi", [])).toEqual([]);
  });

  it("displayTerms tira o '*' e repetidos", () => {
    expect(displayTerms(["parcel*", "taxa", "taxa"])).toEqual(["parcel", "taxa"]);
  });

  it("normalização do config preserva o vocabulário e limpa a lista", () => {
    const preset = listV2Presets()[0].config;
    const base = normalizeV2Config(preset);
    expect(base.vocabulary).toBeUndefined();
    const cfg = normalizeV2Config({
      ...preset,
      vocabulary: {
        productIgnoreWords: [" plano ", "Plano", "", 3],
        productCategories: [{ name: "Premium", terms: ["vip"] }, { name: "", terms: ["x"] }],
        cardEquivalents: [["grátis", "sem custo"], ["só um"]],
        processSteps: ["cadastro"],
      },
    });
    expect(cfg.vocabulary).toEqual({
      productIgnoreWords: ["plano"],
      productCategories: [{ name: "Premium", terms: ["vip"] }],
      priceTerms: [],
      conditionTerms: [],
      verifiableTerms: [],
      cardEquivalents: [["grátis", "sem custo"]],
      processSteps: ["cadastro"],
    });
    // Ida e volta (rascunho salvo e lido de novo) não perde nada.
    expect(normalizeV2Config(JSON.parse(JSON.stringify(cfg))).vocabulary).toEqual(cfg.vocabulary);
  });
});
