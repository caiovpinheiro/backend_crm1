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
    expect(isUsableReply("Por escrito.")).toBe(false);
    expect(isUsableReply("Por escrito")).toBe(false);
    expect(isUsableReply("Por escrito, te mando o link agora.")).toBe(true);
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

describe("falsos positivos da normalização", () => {
  it("frases diferentes não somem (número, negação)", () => {
    const a = "Você pode pagar em 3 vezes no boleto sem nenhum acréscimo. Você pode pagar em 6 vezes no boleto sem nenhum acréscimo com entrada.";
    expect(tidyTrimmedReply(a)).toBe(a);
    const b = "Aceitamos cartão de crédito em todas as lojas da rede. Não aceitamos cartão de crédito em todas as lojas da rede parcelado.";
    expect(tidyTrimmedReply(b)).toBe(b);
  });

  it("frase repetida ainda sai", () => {
    const t = "O prazo é de cinco dias úteis. O prazo é de cinco dias úteis.";
    expect(tidyTrimmedReply(t)).toBe("O prazo é de cinco dias úteis.");
  });

  it("\"e\" solto no fim é nome, não conector", () => {
    expect(tidyTrimmedReply("Temos o modelo E. Quer ver?")).toBe("Temos o modelo E. Quer ver?");
    expect(isUsableReply("Temos o modelo E.")).toBe(true);
    expect(isUsableReply("Temos o modelo A e")).toBe(false);
  });

  it("reticências que já estavam na resposta original não são fragmento", () => {
    const reply = "O valor do plano mensal é de R$ 90 por mês, com tudo incluso no pacote. A entrega é grátis em todo o país. Deixa eu ver aqui as outras opções para você...";
    const r = trimUnsupportedSentences(reply, ["A entrega é grátis em todo o país"]);
    expect(r?.reply).toBe("O valor do plano mensal é de R$ 90 por mês, com tudo incluso no pacote. Deixa eu ver aqui as outras opções para você...");
    expect(isUsableReply("Deixa eu ver aqui o seu cadastro...", "Deixa eu ver aqui o seu cadastro...")).toBe(true);
    expect(isUsableReply("Seu cadastro está aprov…", "Seu cadastro está aprovado.")).toBe(false);
    expect(isUsableReply("Seu cadastro está aprov… Quer seguir assim?")).toBe(false);
  });
});

describe("abreviação não quebra a frase", () => {
  it("\"Sr.\" não é fim de frase no dedupe", () => {
    expect(tidyTrimmedReply("Sr. João vai te atender. Sr. João vai te atender amanhã.")).toBe("Sr. João vai te atender amanhã.");
  });
});

describe("rótulo \"Por escrito\" sem dado depois da reescrita", () => {
  it("linha só com o rótulo e rótulo pendurado no fim saem", () => {
    expect(tidyTrimmedReply("Não tenho o valor do frete aqui.\nPor escrito:")).toBe("Não tenho o valor do frete aqui.");
    expect(tidyTrimmedReply("Por escrito:\nNão tenho o valor do frete aqui.")).toBe("Não tenho o valor do frete aqui.");
    expect(tidyTrimmedReply("Não tenho o valor do frete aqui. Por escrito:")).toBe("Não tenho o valor do frete aqui.");
  });
  it("rótulo com dado fica", () => {
    expect(tidyTrimmedReply("Fica assim.\nPor escrito: R$ 10,00")).toBe("Fica assim.\nPor escrito: R$ 10,00");
    expect(tidyTrimmedReply("Valor por escrito: R$ 10")).toBe("Valor por escrito: R$ 10");
  });
});
