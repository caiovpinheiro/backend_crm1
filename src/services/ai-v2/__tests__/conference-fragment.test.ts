import { describe, expect, it } from "vitest";

import { isUsableReply, tidyTrimmedReply, trimUnsupportedSentences } from "../reply-trim";
import { voiceCompanionLine } from "../voice";

describe("depois do corte, a resposta fica de pé", () => {
  it("vírgula e conector logo depois de emoji saem", () => {
    expect(tidyTrimmedReply("Que legal seu interesse em Alfa! 😊, mas posso ajudar você a encontrar uma opção."))
      .toBe("Que legal seu interesse em Alfa! 😊 Posso ajudar você a encontrar uma opção.");
  });

  it("conector pendurado (\"mas;\") e frase repetida", () => {
    const text = "Não temos um item com esse nome, mas; esse item te interessa. Não temos um item com esse nome, mas Beta aborda logística; esse item te interessa.";
    const out = tidyTrimmedReply(text);
    expect(out).not.toMatch(/mas;|,;/);
    expect(out.match(/Não temos um item/g)).toHaveLength(1);
    expect(out).toContain("Beta aborda logística");
  });

  it("ponto e vírgula pendurado no fim vira ponto", () => {
    expect(tidyTrimmedReply("O prazo é de cinco dias úteis;")).toBe("O prazo é de cinco dias úteis.");
  });

  it("texto sem defeito não muda", () => {
    const ok = "O prazo é de cinco dias úteis, mas pode ser menor. Quer que eu confirme?";
    expect(tidyTrimmedReply(ok)).toBe(ok);
  });
});

describe("o que sobra é resposta?", () => {
  it("só a linha \"Por escrito:\", vazio, curto ou fragmento não são resposta", () => {
    expect(isUsableReply("")).toBe(false);
    expect(isUsableReply("Por escrito: R$ 200,00 · R$ 138,78")).toBe(false);
    expect(isUsableReply("Valores")).toBe(false);
    expect(isUsableReply("Não temos um item com esse nome, mas")).toBe(false);
    expect(isUsableReply("Esse item te int…")).toBe(false);
    expect(isUsableReply("O valor é de R$ 200,00 por mês.")).toBe(true);
    expect(isUsableReply("O valor é de R$ 200,00.\nPor escrito: R$ 200,00")).toBe(true);
  });

  it("corte que deixaria fragmento não sai (vale reescrita ou reserva)", () => {
    const reply = "Oi! A taxa de adesão é de R$ 90,00 e a entrega leva até 48 horas úteis para qualquer endereço.";
    const r = trimUnsupportedSentences(reply, ["a taxa de adesão é de R$ 90,00 e a entrega leva até 48 horas úteis para qualquer endereço"]);
    expect(r).toBeNull();
  });

  it("corte normal continua e sai arrumado", () => {
    const reply = "Que bom ter você por aqui! 😊 O cadastro leva poucos minutos pelo aplicativo. A entrega chega em 3 dias úteis garantidos. Posso ajudar em mais alguma coisa sobre o seu cadastro?";
    const r = trimUnsupportedSentences(reply, ["A entrega chega em 3 dias úteis garantidos"]);
    expect(r?.reply).toBe("Que bom ter você por aqui! 😊 O cadastro leva poucos minutos pelo aplicativo. Posso ajudar em mais alguma coisa sobre o seu cadastro?");
  });
});

describe("linha \"Por escrito:\" só acompanha um corpo", () => {
  const config = { voice: { companionLine: "always" } } as never;
  it("resposta que é só dado solto não ganha a linha", () => {
    expect(voiceCompanionLine(config, "R$ 200,00 · R$ 138,78")).toBeNull();
  });
  it("corpo válido com valor ganha a linha", () => {
    expect(voiceCompanionLine(config, "A mensalidade é de R$ 200,00 com desconto de R$ 61,22.")).toContain("Por escrito:");
  });
});
