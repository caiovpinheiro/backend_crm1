import { describe, expect, it } from "vitest";

import { unsupportedOfferNames } from "../offer-name-check";
import { claimCheckSystem } from "../claim-check";

const base = { offerTerms: ["curso", "pós em", "graduação em"], catalogNames: ["Curso Alfa"], sources: [] as string[], clientTexts: [] as string[] };
const check = (reply: string, over: Partial<Parameters<typeof unsupportedOfferNames>[0]> = {}) => unsupportedOfferNames({ ...base, reply, ...over });

describe("unsupportedOfferNames", () => {
  it("marca os dois nomes fora do catálogo", () => {
    expect(check("Temos pós em Gestão Beta e Saúde Gama.")).toEqual(["Gestão Beta", "Saúde Gama"]);
  });
  it("lista com vírgula também", () => {
    expect(check("Temos graduação em Gestão Beta, Saúde Gama.")).toEqual(["Gestão Beta", "Saúde Gama"]);
  });
  it("nome do catálogo não marca (caixa, acento e espaços normalizados)", () => {
    expect(check("O curso de Curso Alfa é ótimo.")).toEqual([]);
    expect(check("Temos o curso  CURSO ALFA!")).toEqual([]);
  });
  it("palavra comum, sem sequência com maiúscula, não marca", () => {
    expect(check("Na área de gestão temos opções, inclusive curso de gestão.")).toEqual([]);
  });
  it("nome que o cliente escreveu não marca", () => {
    expect(check("Não temos o curso Engenharia Delta.", { clientTexts: ["vocês têm Engenharia Delta?"] })).toEqual([]);
    expect(check("Não temos o curso Engenharia Delta.")).toEqual(["Engenharia Delta"]);
  });
  it("nome junto de outra instituição presente em fonte não marca", () => {
    const sources = ["Parceria com a Instituição Ômega para extensão."];
    expect(check("Há pós em Ergonomia Zeta da Instituição Ômega.", { sources })).toEqual([]);
    expect(check("Há pós em Ergonomia Zeta da Instituição Ômega.")).toEqual(["Ergonomia Zeta da Instituição Ômega"]);
    expect(check("Há pós em Ergonomia Zeta.", { sources })).toEqual(["Ergonomia Zeta"]);
  });
  it("instituição solta na frase não anula a checagem", () => {
    expect(check("Temos pós em Saúde Gama e Gestão Beta.", { sources: ["Saúde Gama, 40h."] })).toEqual(["Gestão Beta"]);
    const org = { sources: ["Escola Exemplo, unidade central."] };
    expect(check("A Escola Exemplo oferece pós em Gestão Beta.", org)).toEqual(["Gestão Beta"]);
    expect(check("Aqui, na Escola Exemplo, temos pós em Gestão Beta.", org)).toEqual(["Gestão Beta"]);
    expect(check("Ana Souza, temos pós em Gestão Beta.", { sources: ["Contato: Ana Souza"] })).toEqual(["Gestão Beta"]);
  });
  it("nome só na base de conhecimento não marca", () => {
    expect(check("Temos o curso Ergonomia Zeta.", { sources: ["Material: Ergonomia Zeta, 40h."] })).toEqual([]);
  });
  it("offerNameIgnore não marca", () => {
    expect(check("Temos pós em Gestão Beta.", { ignore: ["gestão beta"] })).toEqual([]);
  });
  it("offerTerms vazio: nada marca", () => {
    expect(check("Temos pós em Gestão Beta e Saúde Gama.", { offerTerms: [] })).toEqual([]);
  });
});

describe("catálogo: igualdade e termo dentro do nome", () => {
  it("nome inventado que estende um nome real é marcado", () => {
    expect(check("Temos pós em Administração Hospitalar.", { catalogNames: ["Administração"] })).toEqual(["Administração Hospitalar"]);
    expect(check("Temos graduação em Enfermagem Obstétrica e Direito Digital", { catalogNames: ["Enfermagem", "Direito"] })).toEqual(["Enfermagem Obstétrica", "Direito Digital"]);
  });
  it("candidato contido no nome do catálogo não marca", () => {
    expect(check("Temos pós em Gestão Beta.", { catalogNames: ["Gestão Beta Avançada"] })).toEqual([]);
  });
  it("termo que abre o nome do catálogo não gera candidato", () => {
    expect(check("O curso Curso Alfa está ok.")).toEqual([]);
    expect(check("Veja o Curso Alfa EAD.")).toEqual([]);
    expect(check("Temos pós em Gestão Beta e o Curso Alfa.")).toEqual(["Gestão Beta"]);
  });
});

describe("claimCheckSystem", () => {
  it("só muda o texto com offerNameCheck ligado", () => {
    expect(claimCheckSystem()).toContain("recurso ou serviço que existe");
    expect(claimCheckSystem(["pós em*", "pós em"])).toContain("recurso, serviço, produto ou oferta (pós em) que existe");
    expect(claimCheckSystem([])).toContain("recurso, serviço, produto ou oferta que existe");
  });
});
