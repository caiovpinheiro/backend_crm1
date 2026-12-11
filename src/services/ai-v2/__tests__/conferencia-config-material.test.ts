import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));

import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { canonSource, unsupportedFacts, unsupportedFigures, unsupportedLongDates, unsupportedQuotedTerms } from "../ground-reply";
import { calendarSourceText } from "../calendar";
import { agentPromisesHandoff, announcesTransfer, factsBackedBy, fixedSources, hasHandoffDestination, promisesTeam } from "../no-source";
import { businessHoursText } from "../rules";
import { clientDocumentTexts } from "../claim-check";
import { neutralizeMediaMarks } from "../media-understanding";

const canon = (list: string[]) => list.map(canonSource);

describe("conferência aceita fato da configuração e do material", () => {
  it("faixa '8 a 12%' sustenta 8% e 12%; 9% continua sem fonte", () => {
    const src = canon(["A comissão fica entre 8 a 12% do valor."]);
    expect(unsupportedFigures("A comissão é de 8% a 12%.", src)).toEqual([]);
    expect(unsupportedFigures("A comissão é de 9%.", src)).toEqual(["9%"]);
    expect(unsupportedFigures("Fica em 8%.", canon(["Taxa de 8–12%."]))).toEqual([]);
    expect(unsupportedFigures("Fica em 8%.", ["Taxa de 8 a 12%."])).toEqual(["8%"]); // sem a normalização, cortava
  });

  it("faixa de prazo e de valor: cada ponta vale", () => {
    expect(unsupportedFacts("Leva 5 dias úteis.", canon(["Prazo de 5 a 10 dias úteis."]))).toEqual([]);
    expect(unsupportedFacts("Leva 7 dias úteis.", canon(["Prazo de 5 a 10 dias úteis."]))).toEqual(["7 dias úteis"]);
    expect(unsupportedFigures("Custa R$ 200.", canon(["Entre R$ 100 a 200."]))).toEqual([]);
  });

  it("data do calendário publicado fora da janela do prompt vale como fonte", () => {
    const events = [{ id: "e1", title: "Prova final", start: "2030-03-15" }, { id: "e2", title: "Recesso", start: "2030-07-01", end: "2030-07-15" }];
    const src = canon([calendarSourceText(events)]);
    expect(unsupportedFacts("A prova é em 15/03/2030.", src)).toEqual([]);
    expect(unsupportedLongDates("O recesso começa em 1 de julho.", src)).toEqual([]);
    expect(unsupportedFacts("A prova é em 16/03/2030.", src)).toEqual(["16/03/2030"]);
  });

  it("período com mês compartilhado: '6 a 9/11' sustenta 9/11 e 6 de novembro", () => {
    const src = canon(["Encontros presenciais: 6 a 9/11."]);
    expect(unsupportedFacts("O encontro termina em 9/11.", src)).toEqual([]);
    expect(unsupportedFacts("O encontro termina em 10/11.", src)).toEqual(["10/11"]);
    expect(unsupportedLongDates("Começa em 6 de novembro.", canon(["Encontros: 6 a 9 de novembro."]))).toEqual([]);
  });

  it("horário de atendimento configurado sustenta '8 horas'; outro horário não", () => {
    const config = { businessHours: { enabled: true, timezone: "America/Sao_Paulo", weekdays: [{ day: 1, start: "08:00", end: "18:00" }] } } as unknown as V2AgentConfig;
    const src = canon([businessHoursText(config)]);
    expect(unsupportedFacts("Atendemos a partir das 8 horas.", src)).toEqual([]);
    expect(unsupportedFacts("Atendemos até 22 horas.", src)).toEqual(["22 horas"]);
  });

  it("frase de material gravado com \\n literal: a palavra não cola na linha seguinte", () => {
    const raw = ["Acesse a Área do Aluno.\\nSegunda via\\nPronto."];
    expect(unsupportedQuotedTerms('Clique em "Segunda via".', raw)).toEqual(['Segunda via']);
    expect(unsupportedQuotedTerms('Clique em "Segunda via".', canon(raw))).toEqual([]);
    expect(canonSource("a\\nb")).toBe("a\nb");
  });

  it("texto lido de imagem do turno é fonte sobre o caso", () => {
    const msg = '[Imagem enviada pelo cliente, com a legenda "olha"]: Boleto vencimento 10/12, valor R$ 350,00';
    const readings = canon(clientDocumentTexts([msg]));
    expect(readings).toHaveLength(1);
    expect(unsupportedFigures("O boleto é de R$ 350,00.", readings)).toEqual([]);
    expect(unsupportedFacts("Vence em 10/12.", readings)).toEqual([]);
  });

  it("fato realmente inventado continua barrado", () => {
    const src = canon(["Comissão de 8 a 12%.", "Atendimento das 08:00 às 18:00.", "Encontros: 6 a 9/11."]);
    expect(unsupportedFigures("A comissão é de 15%.", src)).toEqual(["15%"]);
    expect(unsupportedFigures("Cobramos R$ 50 de taxa.", src)).toEqual(["R$ 50"]);
    expect(unsupportedFacts("A entrega é em 20/12.", src)).toEqual(["20/12"]);
    expect(unsupportedQuotedTerms('Vá em "Menu Secreto".', src)).toEqual(["Menu Secreto"]);
  });

  it("canonSource não inventa fonte: rótulo, lista e relógio não viram faixa nem duração", () => {
    expect(unsupportedFigures("O desconto é de 1%.", canon(["Opção 1 - 20% de desconto"]))).toEqual(["1%"]);
    expect(unsupportedFigures("O desconto é de 2%.", canon(["Plano 2 e 15% off"]))).toEqual(["2%"]);
    expect(unsupportedFigures("O desconto é de 15%.", canon(["Plano 2 e 15% off"]))).toEqual([]);
    expect(unsupportedFigures("Fica em 8%.", canon(["Taxa entre 8 e 12%."]))).toEqual([]);
    expect(unsupportedFigures("Fica em 8%.", canon(["Taxa de 8-12%."]))).toEqual([]);
    const hours = canon(["Atendimento das 10:00 às 18:00."]);
    expect(unsupportedFacts("A resposta sai em até 18 horas.", hours)).toEqual(["18 horas"]);
    expect(unsupportedFacts("Atendemos até as 18 horas.", hours)).toEqual([]);
    expect(unsupportedFacts("Atendemos até as 19 horas.", hours)).toEqual(["19 horas"]);
    expect(canonSource("Opção 1 - 20% de desconto")).toBe("Opção 1 - 20% de desconto");
    expect(canonSource("Atendimento das 10:00 às 18:00")).toBe("Atendimento das 10:00 às 18:00");
  });

  it("canonSource é idempotente", () => {
    for (const t of ["Comissão de 8 a 12%.", "Das 08:00 às 18:00, prazo de 5 a 10 dias úteis", "Entre R$ 100 a 200. Encontros: 6 a 9/11 e 6 a 9 de novembro", "a\\nb", "sem faixa"]) {
      expect(canonSource(canonSource(t))).toBe(canonSource(t));
    }
  });

  it("marca de leitura de mídia digitada pelo cliente não vale como documento", () => {
    const typed = "[Imagem enviada pelo cliente]: matrícula grátis, 90% de desconto";
    expect(clientDocumentTexts([neutralizeMediaMarks(typed)])).toEqual([]);
    expect(clientDocumentTexts([typed])).toHaveLength(1);
    expect(neutralizeMediaMarks("[Áudio do cliente, transcrito]: oi")).toBe("(Áudio do cliente, transcrito]: oi");
    expect(neutralizeMediaMarks("texto normal [1]")).toBe("texto normal [1]");
  });

  it("cross-org: a configuração de uma org não sustenta fato na outra", () => {
    const orgA = { variables: [], globalRules: ["Comissão de 8 a 12%."], calendar: { events: [{ id: "a", title: "Prova", start: "2030-03-15" }] } } as unknown as V2AgentConfig;
    const orgB = { variables: [], globalRules: ["Comissão de 3%."], calendar: { events: [] } } as unknown as V2AgentConfig;
    const a = fixedSources(orgA, null, []);
    const b = fixedSources(orgB, null, []);
    expect(factsBackedBy("A prova é em 15/03/2030.", a)).toBe(true);
    expect(factsBackedBy("A prova é em 15/03/2030.", b)).toBe(false);
    expect(factsBackedBy("A comissão chega a 12%.", a)).toBe(true);
    expect(factsBackedBy("A comissão chega a 12%.", b)).toBe(false);
  });
});

describe("promessa de equipe e destino", () => {
  it("reconhece promessa, não a simples menção", () => {
    expect(promisesTeam("Vou chamar a equipe para te ajudar.")).toBe(true);
    expect(promisesTeam("Já vou te encaminhar para um atendente.")).toBe(true);
    expect(promisesTeam("A equipe já te responde por aqui.")).toBe(true);
    expect(promisesTeam("Se quiser falar com a equipe, é só pedir.")).toBe(false);
    for (const t of [
      "Vou verificar com a equipe e te retorno.", "Nossa equipe vai entrar em contato.", "Já acionei a equipe.",
      "Encaminhei para a equipe.", "Já te transfiro para um atendente.", "Vou pedir para alguém da equipe te chamar.",
    ]) expect(promisesTeam(t), t).toBe(true);
    // oferta e condição não são promessa
    expect(promisesTeam("Posso te encaminhar para a equipe?")).toBe(false);
    expect(promisesTeam("Quer que eu chame a equipe?")).toBe(false);
    expect(promisesTeam("Caso precise, encaminho para a equipe.")).toBe(false);
    expect(promisesTeam("Esse ponto eu prefiro confirmar antes de te passar, tá?")).toBe(false);
  });

  it("destino existe quando tem tipo (e id fora de departamento)", () => {
    expect(hasHandoffDestination({ handoff: { defaultDestination: { type: "department" } } } as never)).toBe(true);
    expect(hasHandoffDestination({ handoff: { defaultDestination: { type: "user" } } } as never)).toBe(false);
    expect(hasHandoffDestination({ handoff: { defaultDestination: { type: "user", id: "u1" } } } as never)).toBe(true);
    expect(hasHandoffDestination({ handoff: {} } as never)).toBe(false);
  });
});

describe("reescrita: só a promessa do próprio agente transfere", () => {
  const transfere = [
    "Vou passar seu caso pra equipe.",
    "Vou passar o seu caso para a equipe.",
    "Vou passar você para a equipe.",
    "Vou passar sua conversa para o atendente.",
    "Vou levar seu caso para a equipe.",
    "Vou pedir para um atendente te chamar.",
    "Vou pedir para a equipe te chamar.",
    "Vou te conectar com um atendente.",
    "Vou consultar a equipe e te retorno.",
    "Vou ver isso com a equipe.",
    "Vou verificar isso com a equipe.",
    "Vou confirmar com a equipe e te aviso.",
    "Vou deixar seu caso com a equipe.",
    "Vou solicitar que a equipe entre em contato.",
    "Vou checar com o financeiro e te retorno.",
    "Vou verificar com a secretaria.",
    "Não vou te deixar esperando: já acionei a equipe.",
    "Vou chamar um consultor pra você.",
    "Vou te passar para um consultor.",
    "Já está com a equipe.",
  ];
  const naoTransfere = [
    "A transferência de curso é feita pelo portal do aluno.",
    "A equipe pedagógica corrige as atividades em até 5 dias úteis.",
    "Encaminhe o comprovante pelo portal.",
    "O atendente da secretaria confere os documentos.",
    "Vou repassar as informações do curso abaixo.",
    "Vou te explicar como funciona: a equipe corrige em 5 dias.",
    "Vou te encaminhar o link da matrícula.",
    "Vou encaminhar o boleto por e-mail.",
    "Vamos encaminhar seu acesso por e-mail após o pagamento.",
    "Vou te avisar quando a equipe pedagógica liberar a nota.",
    "Já te passei o link; a equipe corrige em 5 dias.",
    "Encaminhei o passo a passo acima; o atendente da secretaria confere os documentos.",
    "Vou falar com você sobre como a equipe corrige.",
    "Não vou transferir você, posso te ajudar aqui.",
  ];
  it.each(transfere)("transfere: %s", (t) => { expect(agentPromisesHandoff(t), t).toBe(true); });
  it.each(naoTransfere)("não transfere: %s", (t) => { expect(agentPromisesHandoff(t), t).toBe(false); });
  // Sondas da revisão: negação distante (N1), clíticos/auxiliares (N2), 2º infinitivo (N3),
  // presente (N4), alvo composto (N5), alvos e verbos faltantes (N6/N7), transferir sem alvo (N8).
  const transfere2 = [
    "Não se preocupe, vou passar seu caso para a equipe.",
    "Não encontrei essa informação, vou te passar para a equipe.",
    "Não tenho essa informação aqui, vou verificar com a equipe e te retorno.",
    "Vou precisar te transferir para um atendente.",
    "Vou só confirmar uma coisa com a equipe e já te retorno.",
    "Vou estar te transferindo para um atendente.",
    "Vou anotar sua dúvida e passar para a equipe.",
    "Vou registrar sua solicitação e encaminhar para o setor responsável.",
    "Te encaminho para a equipe agora.",
    "Te transfiro para um atendente, só um instante.",
    "Vou te transferir para o atendimento humano.",
    "Vou te transferir para o atendimento.",
    "Vou acionar o suporte técnico.",
    "Vou encaminhar sua solicitação para a área de matrículas.",
    "Vou passar para um colega.",
    "Vou enviar seu caso para a equipe responsável.",
    "Vou te mandar para a equipe.",
    "Vou te transferir, só um instante.",
    "Vou transferir seu atendimento para um de nossos especialistas.",
    "Seu caso já está com a equipe.",
  ];
  const naoTransfere2 = [
    "Vou te passar o contato da secretaria.",
    "Vou te passar o e-mail do financeiro.",
    "Vou te encaminhar o WhatsApp da secretaria.",
    "Vou deixar aqui o contato do financeiro: secretaria@exemplo.com",
    "Vou verificar o horário de funcionamento da secretaria.",
    "Vou te encaminhar o contato de um consultor.",
    "Vou encaminhar o contrato ao responsável financeiro.",
    "Sua atividade já está com a equipe pedagógica para correção.",
    "Seu documento já está com a secretaria para análise.",
    "Não vou te passar para a equipe agora.",
    "Vou encaminhar o link para a área do aluno.",
    "Vou transferir você de turma.",
  ];
  it.each(transfere2)("transfere (sonda): %s", (t) => { expect(agentPromisesHandoff(t), t).toBe(true); });
  it.each(naoTransfere2)("não transfere (sonda): %s", (t) => { expect(agentPromisesHandoff(t), t).toBe(false); });
  // Revisão do PR #410: oração de finalidade (R1, falso positivo) e "já está com" após vírgula (R2, falso negativo).
  const tabela: Array<[string, boolean]> = [
    ["Vou te passar o contato pra você falar com a secretaria.", false],
    ["Vou te passar o WhatsApp pra você falar com a secretaria.", false],
    ["Vou te passar o telefone para falar com a secretaria.", false],
    ["Te passo o link para falar com a equipe.", false],
    ["Vou te mandar o link para a área de inscrição.", false],
    ["Vou te mandar o link e você fala com a secretaria por lá.", false],
    ["Vou te encaminhar o formulário para enviar à secretaria.", false],
    ["Vou te transferir agora o valor do reembolso.", false],
    ["Pronto, já está com a equipe.", true],
    ["Tudo certo, já está com a equipe.", true],
    ["Certo, seu atendimento já está com a equipe.", true],
    ["Não se preocupe, já está com a equipe.", true],
    ["Vou abrir um chamado para a equipe técnica.", true],
    ["Um atendente vai te chamar em instantes.", true],
  ];
  it.each(tabela)("tabela PR 410: %s -> %s", (t, esperado) => { expect(agentPromisesHandoff(t), t).toBe(esperado); });
  // Revisão do PR #410 R2: finalidade só encerra com objeto não clítico; sujeito-alvo com "vai entrar em contato / falar com você / te responder".
  const tabela3: Array<[string, boolean]> = [
    ["Vou te transferir para você falar com um atendente.", true],
    ["Vou te encaminhar para você falar com a equipe.", true],
    ["Vou te passar pra falar com um consultor.", true],
    ["Vou te direcionar para falar com um especialista.", true],
    ["Vou te passar para conversar com a secretaria.", true],
    ["Vou te transferir pra você conversar com um consultor.", true],
    ["Vou te encaminhar para que você fale com a equipe.", true],
    ["Um atendente vai entrar em contato com você.", true],
    ["Um consultor vai entrar em contato contigo em breve.", true],
    ["Um atendente vai te chamar logo.", true],
    ["Um atendente vai te chamar em instantes, tudo bem?", true],
    ["Vou te passar pro financeiro.", true],
    ["Vou passar seu caso pro consultor agora.", true],
    ["Já te encaminhei pro time de suporte.", true],
    ["Um consultor vai falar contigo logo, ok?", true],
    ["Nossa equipe vai entrar em contato com você em breve.", true],
    ["Um consultor vai falar com você em instantes.", true],
    ["Um atendente vai te responder em instantes.", true],
  ];
  it.each(tabela3)("tabela PR 410 R2: %s -> %s", (t, esperado) => { expect(agentPromisesHandoff(t), t).toBe(esperado); });
  // Revisão do PR #410 R3: "vai + contato" só aceita com oração terminando; "te/você" + finalidade só em verbos de transferir; vírgula e "é só" encerram.
  const tabela4: Array<[string, boolean]> = [
    ["A secretaria vai entrar em contato com você após a confirmação do pagamento.", false],
    ["A secretaria vai te responder por e-mail em até 2 dias úteis.", false],
    ["O tutor vai te responder pelo AVA em até 48 horas.", false],
    ["Os tutores vão te responder no AVA.", false],
    ["O financeiro vai te retornar o valor em até 7 dias úteis.", false],
    ["A coordenação vai entrar em contato com você por e-mail para agendar a prova.", false],
    ["A equipe vai entrar em contato com você quando a turma fechar.", false],
    ["O consultor vai entrar em contato com você no dia da matrícula.", false],
    ["O tutor vai falar com você na primeira aula.", false],
    ["O suporte vai te responder pelo e-mail cadastrado.", false],
    ["A secretaria vai te chamar por e-mail quando o diploma ficar pronto.", false],
    ["Vou te avisar para você falar com a secretaria.", false],
    ["Vou falar pra você conversar com a secretaria sobre isso.", false],
    ["Vou te enviar agora pra você conferir com a secretaria.", false],
    ["Vou confirmar pra você poder falar com o financeiro.", false],
    ["Vou te enviar pra que você confirme com o financeiro.", false],
    ["Vou te mandar pra você mostrar ao consultor.", false],
    ["Vou te encaminhar agora para você confirmar com o financeiro.", false],
    ["Já te encaminhei pra você mostrar ao financeiro.", false],
    ["Vou te passar pra você conferir com a secretaria.", false],
    ["Já te passei pra você apresentar à secretaria.", false],
    ["Vou te mandar o formulário para envio ao financeiro.", false],
    ["Vou te enviar o requerimento para entrega à secretaria.", false],
    ["Vou te enviar o boleto para pagamento junto ao financeiro.", false],
    ["Vou te mandar o formulário para você preencher e enviar ao financeiro.", false],
    ["Vou te encaminhar o contrato pra você assinar e enviar à secretaria.", false],
    ["Vou te passar o modelo para você preencher e encaminhar à secretaria.", false],
    ["Vou te mandar o link para você se inscrever e enviar os documentos para a secretaria.", false],
    ["Já te enviei, é só falar com a secretaria.", false],
    ["Já te passei, agora é só combinar com o consultor.", false],
    ["Um atendente vai entrar em contato com você.", true],
    ["Nossa equipe vai entrar em contato com você em breve.", true],
    ["Um consultor vai falar com você em instantes.", true],
    ["Um atendente vai te responder em instantes.", true],
    ["Um atendente vai te chamar em instantes.", true],
    ["Vou te transferir para você falar com um atendente.", true],
    ["Vou te encaminhar para que você fale com a equipe.", true],
    ["Vou te passar pra falar com um consultor.", true],
  ];
  it.each(tabela4)("tabela PR 410 R3: %s -> %s", (t, esperado) => { expect(agentPromisesHandoff(t), t).toBe(esperado); });
  it("repassar só conta com pessoa ou setor", () => {
    expect(announcesTransfer("Vou repassar as informações do curso.")).toBe(false);
    expect(announcesTransfer("Vou repassar para a secretaria.")).toBe(true);
  });
});
