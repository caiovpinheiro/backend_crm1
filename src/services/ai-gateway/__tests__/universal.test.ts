import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
import { unsupportedFigures } from "@/services/ai-v2/ground-reply";
import { moneyFormat, parseAmount } from "@/lib/money";
import { canonicalAmounts, citesRule, flaggedSentences } from "../turn";

const CASES = [
  { money: { currency: "BRL", locale: "pt-BR" }, ok: ["R$ 1.299,00", "1.299 reais", "R$1299"], bad: "R$ 1.199,00" },
  { money: { currency: "MXN", locale: "es-MX" }, ok: ["$1,299.00", "$1299", "1,299 pesos", "MXN 1,299.00", "$1,299.00 MXN"], bad: "$1,199.00" },
  { money: { currency: "EUR", locale: "de-DE" }, ok: ["1.299,00 €", "1299 Euro", "EUR 1.299"], bad: "1.199,00 €" },
  { money: { currency: "USD", locale: "en-US" }, ok: ["$1,299.00", "1299 dollars", "USD 1,299"], bad: "$1,199" },
];
describe("valores em qualquer moeda", () => {
  for (const c of CASES) it(c.money.currency, () => {
    const src = [canonicalAmounts(moneyFormat(c.money).format(1299), c.money)];
    for (const t of c.ok) expect([t, unsupportedFigures(canonicalAmounts(`x ${t}.`, c.money), src)]).toEqual([t, []]);
    expect(unsupportedFigures(canonicalAmounts(`x ${c.bad}.`, c.money), src)).toHaveLength(1);
  });
  it("lê os dois formatos de número", () => { expect(["1.299", "1,299.50", "1.299,50", "49,9", "700"].map(parseAmount)).toEqual([1299, 1299.5, 1299.5, 49.9, 700]); });
});
describe("chamar a equipe exige regra que existe", () => {
  const rules = "- Reclamación de garantía: pasa la conversación al equipo de soporte.";
  it("aceita trecho real e recusa inventado", () => {
    expect(citesRule("pasa la conversación al equipo", rules)).toBe(true);
    expect(citesRule("pedido de desconto deve ir para a equipe", rules)).toBe(false);
    expect(citesRule("equipo", rules)).toBe(false);
  });
});
describe("ação afirmada sem registro", () => {
  const es = "Ya avisé a recepción sobre la hinchazón. ¿Tiene fiebre?";
  it("aponta só a frase citada, em qualquer idioma", () => {
    expect(flaggedSentences(es, "Ya avisé a recepción sobre la hinchazón.")).toEqual(["Ya avisé a recepción sobre la hinchazón."]);
    expect(flaggedSentences("I booked it for Friday. Anything else?", "1. \"I booked it for Friday.\"")).toEqual(["I booked it for Friday."]);
  });
  it("OK libera; resposta vazia é conferência que falhou, não liberação", () => {
    expect(flaggedSentences(es, "OK")).toEqual([]);
    expect(flaggedSentences(es, "")).toBeNull();
    expect(flaggedSentences(es, undefined)).toBeNull();
  });
  it("apontou algo que não localiza: vale para a mensagem toda", () => {
    expect(flaggedSentences(es, "La frase sobre el equipo no tiene registro")).toHaveLength(2);
  });
});
