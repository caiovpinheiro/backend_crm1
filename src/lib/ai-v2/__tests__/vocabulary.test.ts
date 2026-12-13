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
      offerTerms: [],
      offerNameIgnore: [],
      advancedLevelTerms: [],
      completedMarkers: [],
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

  it("hífen separa palavras; termo com hífen também casa", () => {
    expect(textHasTerm("premium-plus anual", ["premium"])).toBe(true);
    expect(textHasTerm("premium-plus anual", ["premium-plus*"])).toBe(true);
    expect(textHasTerm("premiumplus", ["premium"])).toBe(false);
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
      offerTerms: [],
      offerNameIgnore: [],
      advancedLevelTerms: [],
      completedMarkers: [],
    });
    // Campo ruim não apaga o resto: nome longo é cortado, lista inválida vira vazia.
    const messy = normalizeV2Config({
      ...preset,
      vocabulary: { productCategories: [{ name: "x".repeat(90), terms: ["vip"] }, null, "a"], priceTerms: "mensal", processSteps: ["cadastro"] },
    });
    expect(messy.vocabulary?.productCategories).toEqual([{ name: "x".repeat(80), terms: ["vip"] }]);
    expect(messy.vocabulary?.priceTerms).toEqual([]);
    expect(messy.vocabulary?.processSteps).toEqual(["cadastro"]);
    expect(normalizeV2Config({ ...preset, vocabulary: null }).vocabulary).toBeUndefined();
    expect(normalizeV2Config({ ...preset, vocabulary: ["x"] }).vocabulary).toBeUndefined();
    // Ida e volta (rascunho salvo e lido de novo) não perde nada.
    expect(normalizeV2Config(JSON.parse(JSON.stringify(cfg))).vocabulary).toEqual(cfg.vocabulary);
  });
});
