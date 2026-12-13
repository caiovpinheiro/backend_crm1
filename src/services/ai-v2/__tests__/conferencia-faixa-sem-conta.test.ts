import { describe, expect, it } from "vitest";

import { canonSource, unsupportedFigures, percentDerivations, moneyDerivations } from "../ground-reply";

describe("canonSource: pontas da faixa não entram nas contas", () => {
  it("faixa de percentual: a ponta vale literal, mas 4% (12-8) e 92% (100-8) continuam barrados", () => {
    const src = [canonSource("O desconto vai de 8 a 12%.")];
    expect(unsupportedFigures("O desconto é de 12%.", src)).toEqual([]);
    expect(unsupportedFigures("O desconto é de 8%.", src)).toEqual([]);
    expect(unsupportedFigures("O desconto é de 4%.", src)).toEqual(["4%"]);
    expect(unsupportedFigures("Você paga 92%.", src)).toEqual(["92%"]);
    expect(percentDerivations("4% e 92%", src)).toEqual([]);
  });

  it("faixa em dinheiro: a soma das pontas continua barrada", () => {
    const src = [canonSource("O valor vai de R$ 100 a 200.")];
    expect(unsupportedFigures("Fica R$ 200.", src)).toEqual([]);
    expect(unsupportedFigures("Fica R$ 300.", src)).toEqual(["R$ 300"]);
    expect(moneyDerivations("R$ 300", src)).toEqual([]);
  });

  it("conta de fatos fora da faixa continua valendo", () => {
    const src = [canonSource("Taxa de 30%. Desconto de 20%. Faixa de 8 a 12%.")];
    expect(unsupportedFigures("A diferença é de 10%.", src)).toEqual([]);
  });

  it("idempotente", () => {
    const once = canonSource("De 8 a 12%.");
    expect(canonSource(once)).toBe(once);
  });
});
