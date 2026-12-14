/**
 * Texto da campanha gravado no chat: o consultor precisa ver o que o lead
 * recebeu, não só "Modelo de mensagem enviado… Nome: x".
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));

import { campaignTemplateChatContent } from "@/workers/campaigns-worker";

const DEFINITION = {
  name: "dezembro99",
  category: "MARKETING",
  components: [
    { type: "HEADER", format: "TEXT", text: "Condição especial" },
    { type: "BODY", text: "Olá {{1}}, sua matrícula sai por R$ 99 até {{2}}." },
    { type: "FOOTER", text: "Cruzeiro do Sul" },
    { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Quero saber mais" }] },
  ],
};

const SEND = [
  { type: "body", parameters: [{ type: "text", text: "Ana" }, { type: "text", text: "20/12" }] },
];

describe("campaignTemplateChatContent", () => {
  it("grava cabeçalho, corpo com variáveis do destinatário, rodapé e botões", () => {
    const out = campaignTemplateChatContent(
      { templateDefinition: DEFINITION, category: "MARKETING", bodyPreview: null, buttonLabels: [] },
      "dezembro99",
      SEND,
    );
    expect(out).toContain("*Condição especial*");
    expect(out).toContain("Olá Ana, sua matrícula sai por R$ 99 até 20/12.");
    expect(out).toContain("_Cruzeiro do Sul_");
    expect(out).toContain("[Botões: Quero saber mais]");
    expect(out).not.toContain("Modelo de mensagem enviado");
  });

  it("sem definição da Graph, usa o corpo do config com as variáveis preenchidas", () => {
    const out = campaignTemplateChatContent(
      { templateDefinition: null, category: null, bodyPreview: "Oi {{1}}!", buttonLabels: ["Sim"] },
      "x",
      [{ type: "body", parameters: [{ type: "text", text: "Bia" }] }],
    );
    expect(out).toBe("Oi Bia!\n\n[Botões: Sim]");
  });

  it("sem corpo em lugar nenhum, mantém o rótulo com o nome", () => {
    const out = campaignTemplateChatContent(
      { templateDefinition: null, category: null, bodyPreview: null, buttonLabels: [] },
      "dezembro99",
      undefined,
    );
    expect(out).toContain("Nome: dezembro99");
  });
});
