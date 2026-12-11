import { describe, expect, it, vi } from "vitest";

vi.mock("@/services/ai/provider", () => ({ generateWithTools: vi.fn() }));

import { buildClaimCheckInput, claimBackedByAllowedDomain, claimBackedByProductCard, claimEchoesClient, claimFoundInSources, claimParaphrasesClient, notAFactClaim, parseClaimCheck, worthClaimCheck } from "../claim-check";

// Vocabulário da Cruzeiro, passado por parâmetro (o motor não tem termo de ramo).
const VERIFIABLE = ["ead", "semipresencia*", "semestre*", "reconhecid*", "mec", "certificad*", "diploma", "bolsa*", "emprego*", "salario*"];
const EQV = [["isento", "isenta", "isentos", "isentas", "isenção", "não tem taxa", "não há taxa", "não existe taxa", "não cobra taxa", "sem taxa"]];

describe("checagem por modelo — auxiliares", () => {
  it("só confere resposta com conteúdo", () => {
    expect(worthClaimCheck("Por nada!")).toBe(false);
    expect(worthClaimCheck("Qual o número do seu pedido? E a data da compra?")).toBe(false);
    expect(worthClaimCheck("A instalação é gratuita para todos os planos.")).toBe(true);
  });

  it("lê o JSON e descarta trecho que não está na resposta", () => {
    const reply = "A instalação é gratuita. O técnico vai em até 2 dias.";
    expect(parseClaimCheck('```json\n{"unsupported": ["A instalação é gratuita", "garantia de 5 anos"]}\n```', reply)).toEqual(["A instalação é gratuita"]);
    expect(parseClaimCheck("não sei", reply)).toEqual([]);
    expect(parseClaimCheck('{"unsupported": []}', reply)).toEqual([]);
  });

  it("separa fontes do que o cliente disse", () => {
    const t = buildClaimCheckInput({ reply: "Sim, R$ 30.", sources: ["Taxa de entrega: R$ 15"], clientTexts: ["a taxa é R$ 30, né?"] });
    expect(t).toContain("[1] Taxa de entrega: R$ 15");
    expect(t).toContain("O que o cliente disse (não é fonte):\n- a taxa é R$ 30, né?");
  });
});

describe("documento do cliente e conta conferida na checagem", () => {
  it("o texto do documento e as contas vão ao checador como fonte", async () => {
    const { buildClaimCheckInput, clientDocumentTexts } = await import("../claim-check");
    const clientTexts = ['não entendi o valor\n[Documento enviado pelo cliente ("fatura.pdf")]: Valor do documento R$ 300,00\nDesconto de R$ 120,00 até 13/10'];
    const docs = clientDocumentTexts(clientTexts);
    expect(docs).toEqual(["Valor do documento R$ 300,00\nDesconto de R$ 120,00 até 13/10"]);
    const input = buildClaimCheckInput({ reply: "x", sources: ["s"], clientTexts, clientDocuments: docs, derivedAmounts: ["R$ 180,00 = R$ 300,00 − R$ 120,00"] });
    expect(input).toContain("Documentos e imagens que o cliente enviou");
    expect(input).toContain("Desconto de R$ 120,00 até 13/10");
    expect(input).toContain("- R$ 180,00 = R$ 300,00 − R$ 120,00");
  });

  it("marcação com a conta conferida e números do documento é descartada; com número de fora, fica", async () => {
    const { claimBackedByArithmetic } = await import("../claim-check");
    const docs = ["Valor do documento R$ 300,00\nDesconto de R$ 120,00 até 13/10/26"];
    const derived = ["R$ 180,00 = R$ 300,00 − R$ 120,00"];
    expect(claimBackedByArithmetic("pagando até 13/10 você paga R$ 180,00", derived, docs)).toBe(true);
    expect(claimBackedByArithmetic("pagando até 20/10 você paga R$ 180,00", derived, docs)).toBe(false);
    expect(claimBackedByArithmetic("o desconto vale até 13/10", derived, docs)).toBe(false);
    expect(claimBackedByArithmetic("você paga R$ 180,00", [], docs)).toBe(false);
  });

  it("conta com percentual das fontes também sustenta a marcação", async () => {
    const { claimBackedByArithmetic } = await import("../claim-check");
    const derived = ["80% = 100% − 20%", "R$ 138,80 = R$ 173,50 − 20%", "10 pontos percentuais = 30% − 20%"];
    expect(claimBackedByArithmetic("são 10 pontos percentuais a menos", derived, [])).toBe(true);
    expect(claimBackedByArithmetic("você paga 80% de R$ 173,50, que dá R$ 138,80", derived, [])).toBe(true);
    expect(claimBackedByArithmetic("são 10 pontos percentuais a menos até 15/12", derived, [])).toBe(false);
  });
});


describe("linguagem de conversa não é afirmação de fato", () => {
  it("anúncio do que vai junto e o que o atendente faz na conversa ficam livres", () => {
    expect(notAFactClaim("Te mandei os detalhes aqui embaixo")).toBe(true);
    expect(notAFactClaim("Vou te mandar o formulário de inscrição")).toBe(true);
    expect(notAFactClaim("Consigo, sim. Vou falar mais de boa com você daqui pra frente.")).toBe(true);
    expect(notAFactClaim("É uma ótima escolha pra quem gosta de lidar com pessoas")).toBe(true);
    expect(notAFactClaim("Faz total sentido comparar com calma")).toBe(true);
  });

  it("com característica verificável continua sendo conferida", () => {
    expect(notAFactClaim("Boa escolha! É uma graduação EAD de 4 semestres", VERIFIABLE)).toBe(false);
    expect(notAFactClaim("Ótima escolha, e a matrícula é isenta")).toBe(false);
    expect(notAFactClaim("Consigo sim, garanto o desconto até sexta")).toBe(false);
    expect(notAFactClaim("Vou te mandar o formulário, que leva 2 minutos")).toBe(false);
    expect(notAFactClaim("O curso tem estágio obrigatório")).toBe(false);
  });
});

describe("notAFactClaim: termos do negócio vêm da configuração", () => {
  it("sem configuração, EAD/semestres sem número não forçam conferência; com a lista, sim", () => {
    const frase = "Que bom, é uma boa escolha, esse EAD de semestres fica bem leve";
    expect(notAFactClaim(frase)).toBe(true);
    expect(notAFactClaim(frase, VERIFIABLE)).toBe(false);
  });
  it("o reconhecimento pelo MEC só é verificável pela lista", () => {
    expect(notAFactClaim("Consigo, sim, explicar: o diploma é reconhecido pelo MEC", VERIFIABLE)).toBe(false);
    expect(notAFactClaim("Consigo, sim, explicar: o selo é reconhecido pelo órgão")).toBe(true);
  });
});

describe("checador recebe as regras inteiras", () => {
  it("regras de ~29 mil caracteres chegam inteiras (o teto de 20 mil cortava o fim)", () => {
    const rules = Array.from({ length: 29 }, (_, i) => `REGRA ${i + 1}. ${"x".repeat(990)}`);
    const input = buildClaimCheckInput({ reply: "ok", sources: [...rules, "Sinto muito... Eu vejo o cancelamento com você aqui."], clientTexts: [] });
    expect(input).toContain("REGRA 29.");
    expect(input).toContain("Eu vejo o cancelamento com você aqui.");
  });
});

describe("afirmação sustentada pelo cartão do produto", () => {
  const cards = ["🎓 *Administração*\n🎁 Matrícula isenta\nDe R$ 173,50 por R$ 121,45 ao mês", "Taxa de matrícula: *R$99,00*"];
  it("isenção e valores do cartão passam; valor que o cartão não traz, não", () => {
    expect(claimBackedByProductCard("a matrícula de Administração é isenta", cards, EQV)).toBe(true);
    expect(claimBackedByProductCard("a taxa de matrícula é R$ 99,00", cards, EQV)).toBe(true);
    expect(claimBackedByProductCard("fica R$ 121,45 por mês", cards, EQV)).toBe(true);
    expect(claimBackedByProductCard("a taxa de matrícula é R$ 50,00", cards, EQV)).toBe(false);
    expect(claimBackedByProductCard("a matrícula é isenta", ["Taxa de matrícula: *R$99,00*"], EQV)).toBe(false);
    expect(claimBackedByProductCard("o curso dura 8 semestres", cards, EQV)).toBe(false);
  });
  it("equivalentes configurados: \"não tem taxa de matrícula\" passa em \"Matrícula isenta\"", () => {
    expect(claimBackedByProductCard("não tem taxa de matrícula em Administração", cards, EQV)).toBe(true);
    expect(claimBackedByProductCard("não tem taxa de matrícula em Administração", cards)).toBe(false);
  });
  it("negação diferente da do cartão não passa", () => {
    expect(claimBackedByProductCard("a matrícula não é isenta", cards, EQV)).toBe(false);
    expect(claimBackedByProductCard("a matrícula não é isenta", cards)).toBe(false);
  });
  it("neutro: frase que repete o cartão passa; equivalentes ligam outras palavras", () => {
    const frete = ["📦 Frete grátis\nEntrega em 3 dias"];
    expect(claimBackedByProductCard("o frete é grátis", frete)).toBe(true);
    expect(claimBackedByProductCard("o frete é sem custo", frete)).toBe(false);
    expect(claimBackedByProductCard("o frete é sem custo", frete, [["grátis", "sem custo"]])).toBe(true);
    expect(claimBackedByProductCard("o frete não é grátis", frete)).toBe(false);
    expect(claimBackedByProductCard("a entrega é em 3 dias", frete)).toBe(true);
    expect(claimBackedByProductCard("a entrega é em 5 dias", frete)).toBe(false);
  });
  it("palavras espalhadas por linhas diferentes do cartão não passam", () => {
    const direito = ["*Direito*\nTaxa de matrícula: *R$ 99,00*\nSem taxa de rematrícula\n10 semestres"];
    expect(claimBackedByProductCard("A matrícula de Direito é isenta", direito, EQV)).toBe(false);
    expect(claimBackedByProductCard("Direito não tem taxa de matrícula", direito, EQV)).toBe(false);
    const semTitulo = ["Taxa de matrícula: isenta\nDesconto de 30% nas mensalidades"];
    expect(claimBackedByProductCard("Pedagogia tem desconto na matrícula", semTitulo, EQV)).toBe(false);
    expect(claimBackedByProductCard("A matrícula tem desconto de 30%", semTitulo, EQV)).toBe(false);
    expect(claimBackedByProductCard("tem desconto de 30% nas mensalidades", semTitulo, EQV)).toBe(true);
  });
});

describe("texto das regras vale como fonte (cópia, frase-modelo e negação curta)", () => {
  const rule = "QUANDO TRANSFERIR. Na demora, diga: 'Entendi, [o que está demorando] ainda não chegou. Anotei aqui e te respondo por aqui.' e transfira.";
  const cancel = "Cancelar não tem multa nem fidelidade; você paga só a mensalidade do mês em aberto.";
  it("frase copiada da regra", () => {
    expect(claimFoundInSources("Anotei aqui e te respondo por aqui.", [rule])).toBe(true);
    expect(claimFoundInSources("Anotei aqui e te ligo amanhã.", [rule])).toBe(false);
  });
  it("frase-modelo com [colchetes] preenchida", () => {
    expect(claimFoundInSources("Entendi, a proposta ainda não chegou.", [rule])).toBe(true);
    expect(claimFoundInSources("Entendi, a proposta já chegou.", [rule])).toBe(false);
  });
  it("negação curta da regra", () => {
    expect(claimFoundInSources("cancelar não tem multa", [cancel])).toBe(true);
    expect(claimFoundInSources("o cancelamento não tem multa", [cancel])).toBe(true);
    expect(claimFoundInSources("trancar não tem multa", [cancel])).toBe(false);
    expect(claimFoundInSources("não tem taxa de matrícula", [cancel])).toBe(false);
  });
});

describe("paráfrase do relato do cliente", () => {
  it("repetir o que o cliente contou, com outras palavras, não é afirmação sem fonte", () => {
    expect(claimParaphrasesClient("Entendi, o pix aparece pendente", ["fiz o pix e tá pendente ainda"])).toBe(true);
    expect(claimParaphrasesClient("o cartão foi recusado", ["meu cartão recusou"])).toBe(true);
    expect(claimParaphrasesClient("Entendi, o pix que você fez ainda aparece como pendente", ["fiz o pix ontem e ainda tá pendente"])).toBe(true);
    expect(claimParaphrasesClient("o pix cai em 2 dias", ["fiz o pix"])).toBe(false);
    expect(claimParaphrasesClient("o pix foi estornado", ["fiz o pix e tá pendente"])).toBe(false);
  });
});

describe("frase mista: fica marcada só a oração sem fonte", () => {
  const SOURCES = ["Entrega: a entrega leva até 48 horas após a confirmação do pagamento."];

  it("separa orações por vírgula, travessão e \" e \" entre orações; a condição fica presa à consequência", async () => {
    const { claimClauses } = await import("../claim-check");
    expect(claimClauses("Seu cadastro já foi aprovado e a entrega leva até 48 horas")).toEqual(["Seu cadastro já foi aprovado", "a entrega leva até 48 horas"]);
    expect(claimClauses("Use cadastro e senha")).toEqual(["Use cadastro e senha"]);
    expect(claimClauses("Como seu cadastro foi aprovado, se pagar no boleto, a entrega leva até 48 horas")).toEqual(["seu cadastro foi aprovado", "se pagar no boleto, a entrega leva até 48 horas"]);
  });

  it("estreita só quando há oração sustentada e outra sem fonte", async () => {
    const { narrowUnsupportedClaim } = await import("../claim-check");
    const backed = (c: string) => claimFoundInSources(c, SOURCES);
    const fromClient = (c: string) => notAFactClaim(c);
    expect(narrowUnsupportedClaim("Seu cadastro já foi aprovado e a entrega leva até 48 horas", { fromClient, backed })).toEqual(["Seu cadastro já foi aprovado"]);
    // Nenhuma oração sustentada: a marcação fica como veio.
    expect(narrowUnsupportedClaim("Seu cadastro já foi aprovado e o frete sai de graça", { fromClient, backed })).toEqual(["Seu cadastro já foi aprovado e o frete sai de graça"]);
    // Uma oração só: nada a estreitar.
    expect(narrowUnsupportedClaim("A garantia é de cinco anos", { fromClient, backed })).toEqual(["A garantia é de cinco anos"]);
  });

  it("oração que repete o relato do cliente + oração sustentada: a marcação sai; duas de fato da empresa, fica", async () => {
    const { narrowUnsupportedClaim } = await import("../claim-check");
    const clientTexts = ["Meu cadastro foi aprovado ontem."];
    const backed = (c: string) => claimFoundInSources(c, [...SOURCES, "Troca: a troca é grátis em até 7 dias."]);
    const fromClient = (c: string) => notAFactClaim(c) || claimEchoesClient(c, clientTexts);
    expect(narrowUnsupportedClaim("Seu cadastro foi aprovado e a entrega leva até 48 horas", { fromClient, backed })).toEqual([]);
    const two = "A entrega leva até 48 horas após a confirmação, e a troca é grátis em até 7 dias";
    expect(narrowUnsupportedClaim(two, { fromClient, backed })).toEqual([two]);
  });

  it("checkClaimsWithModel: o checador devolve a frase inteira e sai só o trecho sem fonte", async () => {
    const { generateWithTools } = await import("@/services/ai/provider");
    const { checkClaimsWithModel } = await import("../claim-check");
    (generateWithTools as ReturnType<typeof vi.fn>).mockResolvedValue({
      text: '{"unsupported": ["Seu cadastro já foi aprovado e a entrega leva até 48 horas após a confirmação do pagamento"]}',
      inputTokens: 10,
      outputTokens: 5,
    });
    const reply = "Seu cadastro já foi aprovado e a entrega leva até 48 horas após a confirmação do pagamento.";
    const out = await checkClaimsWithModel({ model: "m", apiKey: "k", reply, sources: SOURCES, clientTexts: ["Quanto tempo leva a entrega?"] });
    expect(out.unsupported).toEqual(["Seu cadastro já foi aprovado"]);
    const system = String((generateWithTools as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0].system ?? "");
    expect(system).toContain("liste só a parte sem fonte");
  });
});

describe("claimFoundInSources: URL inteira colada a marcação", () => {
  const url = "https://portal.exemplo.test/area-do-aluno/financeiro/login";
  const src = [`Para pagar a fatura, acesse ${url} e entre com seu acesso.`];
  const lead = "Para pagar a fatura, acesse";
  it.each([
    ["negrito", `*${url}*.`],
    ["itálico", `_${url}_.`],
    ["tachado", `~${url}~.`],
    ["código", `\`${url}\`.`],
    ["colchete", `[${url}].`],
  ])("URL inteira em %s vale", (_n, wrapped) => {
    expect(claimFoundInSources(`${lead} ${wrapped}`, src)).toBe(true);
  });
  it("prefixo de URL em negrito continua barrado", () => {
    const s = ["Acesse https://portal.exemplo.test/area-do-aluno/financeiro/login para pagar."];
    expect(claimFoundInSources("Acesse *https://portal.exemplo.test/area*", s)).toBe(false);
    expect(claimFoundInSources("Acesse *https://portal.exemplo.test/area-do-aluno*.", s)).toBe(false);
  });
});

describe("claimBackedByAllowedDomain: URL colada a marcação", () => {
  const dom = ["portal.exemplo.test"];
  const full = "https://portal.exemplo.test/area-do-aluno/financeiro/login";
  const src = [`Para pagar a fatura, acesse ${full} e entre.`];
  const root = "https://portal.exemplo.test";
  it.each([
    ["negrito", `*${root}*`],
    ["negrito com ponto", `*${root}*.`],
    ["itálico", `_${root}_`],
    ["código", `\`${root}\``],
    ["negrito com frase", `Para pagar a fatura, acesse *${root}*.`],
    ["caminho completo em negrito", `*${full}*`],
  ])("raiz/caminho liberado em %s vale", (_n, claim) => {
    expect(claimBackedByAllowedDomain(claim, dom, src)).toBe(true);
  });
  it("caminho inventado em negrito não vale", () => {
    expect(claimBackedByAllowedDomain(`*${root}/inventado*`, dom, src)).toBe(false);
  });
  it("subdomínio fora das fontes não vale, com ou sem marcação", () => {
    expect(claimBackedByAllowedDomain("*https://sub.portal.exemplo.test*", dom, src)).toBe(false);
    expect(claimBackedByAllowedDomain("https://sub.portal.exemplo.test", dom, src)).toBe(false);
  });
});

describe("conferência: cortesia e adiamento não viram afirmação sem fonte", () => {
  it.each([
    "Claro",
    "vale olhar com calma",
    "Claro, vale conferir se a empresa paga!",
    "Sem pressa, fica à vontade.",
  ])("notAFactClaim aceita %s", (c) => {
    expect(notAFactClaim(c)).toBe(true);
  });

  it("afirmação de fato sem fonte continua marcada", () => {
    expect(notAFactClaim("O curso tem desconto de 20% para quem paga à vista")).toBe(false);
    expect(notAFactClaim("A matrícula é gratuita")).toBe(false);
    expect(notAFactClaim("Vale a pena: a taxa é de R$ 30")).toBe(false);
    expect(notAFactClaim("Vale conferir: não oferecemos esse plano")).toBe(false);
    expect(notAFactClaim("Claro, o prazo de entrega é de 5 dias")).toBe(false);
  });

  it("checkClaimsWithModel: despedida marcada pelo modelo é descartada; fato sem fonte permanece", async () => {
    const { generateWithTools } = await import("@/services/ai/provider");
    const { checkClaimsWithModel } = await import("../claim-check");
    const mock = generateWithTools as ReturnType<typeof vi.fn>;
    const reply = "Claro, vale olhar com calma. A matrícula tem 30% de desconto até sexta.";
    mock.mockResolvedValue({ text: '{"unsupported": ["Claro", "vale olhar com calma", "A matrícula tem 30% de desconto até sexta"]}', inputTokens: 1, outputTokens: 1 });
    const out = await checkClaimsWithModel({ model: "m", apiKey: "k", reply, sources: ["Matrícula: R$ 100"], clientTexts: ["ok, vou verificar com calma"] });
    expect(out.unsupported).toEqual(["A matrícula tem 30% de desconto até sexta"]);
    mock.mockResolvedValue({ text: '{"unsupported": ["Claro", "vale olhar com calma"]}', inputTokens: 1, outputTokens: 1 });
    const only = await checkClaimsWithModel({ model: "m", apiKey: "k", reply: "Claro, vale olhar com calma.", sources: [], clientTexts: ["ok, vou verificar com calma"] });
    expect(only.unsupported).toEqual([]);
  });
});
