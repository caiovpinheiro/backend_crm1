import { describe, expect, it } from "vitest";
import { mayClaim } from "../claims-gate";
import { parseDecision, parseLimit } from "../decision";

describe("porta da conferência de afirmações", () => {
  it("dispensa só mensagem sem vocabulário de ação, promessa, terceiro ou comparação", () => {
    expect(mayClaim("Gestão de RH é tecnólogo EAD, dura 4 semestres e está por R$ 148,14 ao mês. Quer fazer a inscrição sem compromisso?")).toBe(false);
    expect(mayClaim("Pra quando você pensa em começar Administração?")).toBe(false);
  });
  it.each([
    "Te mandei as informações do curso.", "Anotei seu pedido.", "Registrei seu pedido de condição.", "Avisei a equipe.",
    "Seu pedido foi encaminhado.", "Vou verificar e te retorno.", "Uma pessoa vai falar com você.", "Alguém da central confirma amanhã.",
    "Esse é o mais barato.", "Consegui uma condição melhor.", "Já está tudo certo, fiz a reserva.", "Deixei agendado para amanhã.",
  ])("confere: %s", (t) => expect(mayClaim(t)).toBe(true));
});

describe("valor máximo dito pela pessoa", () => {
  it.each([["110", 110], ["R$ 150 por mês", 150], ["R$ 1.200,50", 1200.5], ["149,90", 149.9], ["", undefined], ["não disse", undefined]])("%s", (x, n) => expect(parseLimit(x)).toBe(n));
  it("vem da leitura, fora do contrato obrigatório", () => {
    const d = parseDecision({ leitura: { valor_maximo: "110" }, mensagem: "oi" });
    expect(d.limit).toBe(110);
    expect(d.contract).toBe("broken");
  });
});

describe("universalidade dos marcadores e da impressão do texto", async () => {
  const { textKey } = await import("../commitments");
  it("ação feita na primeira pessoa segue conferida sem vocabulário de segmento", () => {
    for (const t of ["Já te inscrevi.", "Preenchi seus dados.", "Concluí o pedido.", "Recebi seu documento."]) expect(mayClaim(t)).toBe(true);
  });
  it("a impressão do texto não muda com a troca de saudação feita no envio", () => {
    expect(textKey("Até mais, boa noite!")).toBe(textKey("Até mais, boa tarde!"));
    expect(textKey("Qualquer coisa me chama. Boa noite de estudos!")).toBe(textKey("Qualquer coisa me chama. Bons estudos!"));
  });
});
