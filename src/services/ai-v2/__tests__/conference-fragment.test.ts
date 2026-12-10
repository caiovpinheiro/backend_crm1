import { describe, expect, it } from "vitest";

import { isUsableReply, tidyTrimmedReply, trimUnsupportedSentences } from "../reply-trim";

describe("depois do corte, a resposta fica de pé", () => {
  it("vírgula e conector logo depois de emoji saem", () => {
    expect(tidyTrimmedReply("Que legal seu interesse em Alfa! 😊, mas posso ajudar você a encontrar uma opção."))
      .toBe("Que legal seu interesse em Alfa! 😊 Posso ajudar você a encontrar uma opção.");
  });

  it("conector legítimo depois de emoji no meio da frase fica", () => {
    for (const ok of ["Prefere café ☕, ou chá?", "Temos pizza 🍕, e hambúrguer 🍔.", "Oi 😊, e você, como está?", "Te espero amanhã, então!"]) {
      expect(tidyTrimmedReply(ok)).toBe(ok);
    }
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
    expect(isUsableReply("Não temos um item com esse nome, mas")).toBe(false);
    expect(isUsableReply("Esse item te int…")).toBe(false);
    expect(isUsableReply("O valor é de R$ 200,00 por mês.")).toBe(true);
    for (const ok of ["Alfa: R$ 200,00.", "Custa R$ 200,00.", "Temos sim, o plano A.", "Quer saber como?", "De nada! 😊", "Perfeito, obrigado!"]) {
      expect(isUsableReply(ok)).toBe(true);
    }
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
