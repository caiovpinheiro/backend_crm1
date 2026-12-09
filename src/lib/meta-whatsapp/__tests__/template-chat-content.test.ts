import { describe, expect, it } from "vitest";

import { templateChatContentFromGraph } from "../template-chat-content";

const LONG_BODY =
  "Sua inscrição foi confirmada e sua prova online já está disponível!\n\n" +
  "x".repeat(520) +
  "\n\nBoa prova! Quando terminar, é só me avisar aqui que eu sigo com a sua matrícula.";

const GRAPH = {
  name: "multipla_com_link_da_prova_v2",
  category: "UTILITY",
  parameter_format: "POSITIONAL",
  components: [
    { type: "HEADER", format: "TEXT", text: "Sua prova está liberada" },
    { type: "BODY", text: LONG_BODY },
    {
      type: "BUTTONS",
      buttons: [
        { type: "URL", text: "Acessar sua prova", url: "https://prova.test/{{1}}" },
      ],
    },
  ],
};

describe("templateChatContentFromGraph", () => {
  it("grava cabeçalho, corpo inteiro (acima de 500 caracteres) e o marcador de botões", () => {
    const out = templateChatContentFromGraph(GRAPH, {
      templateName: GRAPH.name,
      category: "UTILITY",
      variables: [{ component: "button", key: "1", value: "marcilio-hu817", buttonIndex: 0 }],
    });
    expect(out).toBe(
      `*Sua prova está liberada*\n\n${LONG_BODY}\n\n[Botões: Acessar sua prova]`,
    );
  });

  it("preenche as variáveis do corpo e do cabeçalho, cada uma no seu componente", () => {
    const out = templateChatContentFromGraph(
      {
        components: [
          { type: "HEADER", format: "TEXT", text: "Olá {{1}}" },
          { type: "BODY", text: "Seu curso: {{1}}" },
        ],
      },
      {
        templateName: "t",
        category: null,
        variables: [
          { component: "header", key: "1", value: "Ana" },
          { component: "body", key: "1", value: "Direito" },
        ],
      },
    );
    expect(out).toBe("*Olá Ana*\n\nSeu curso: Direito");
  });

  it("devolve null quando a Graph não traz componentes", () => {
    expect(templateChatContentFromGraph(null, { templateName: "t", category: null, variables: [] })).toBeNull();
    expect(
      templateChatContentFromGraph({ components: [] }, { templateName: "t", category: null, variables: [] }),
    ).toBeNull();
  });

  it("grava o rodapé em itálico entre o corpo e os botões", () => {
    const out = templateChatContentFromGraph(
      {
        components: [
          { type: "BODY", text: "Corpo" },
          { type: "FOOTER", text: "Responda SAIR para parar" },
          { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Quero" }] },
        ],
      },
      { templateName: "t", category: null, variables: [] },
    );
    expect(out).toBe("Corpo\n\n_Responda SAIR para parar_\n\n[Botões: Quero]");
  });

  it("botão sem texto não entra no marcador; só ele (sem corpo) devolve null", () => {
    const withBody = templateChatContentFromGraph(
      {
        components: [
          { type: "BODY", text: "Corpo" },
          { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY" }, { type: "QUICK_REPLY", text: "Sim" }] },
        ],
      },
      { templateName: "t", category: null, variables: [] },
    );
    expect(withBody).toBe("Corpo\n\n[Botões: Sim]");

    const onlyBlankButton = templateChatContentFromGraph(
      { components: [{ type: "BUTTONS", buttons: [{ type: "QUICK_REPLY" }] }] },
      { templateName: "t", category: null, variables: [] },
    );
    expect(onlyBlankButton).toBeNull();
  });
});
