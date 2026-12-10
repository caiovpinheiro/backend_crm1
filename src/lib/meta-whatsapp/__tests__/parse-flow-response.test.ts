import { describe, expect, it } from "vitest";

import {
  flowResponseFingerprint,
  flowResponseFingerprintFromContent,
  formatWhatsappFlowResponse,
} from "@/lib/meta-whatsapp/parse-flow-response";

const contentOf = (payload: Record<string, unknown>) =>
  formatWhatsappFlowResponse({
    name: "inscricao_vestibular_v2",
    response_json: JSON.stringify(payload),
  })!;

const pdf = {
  id: 2085943868913078,
  mime_type: "application/pdf",
  sha256: "abc123",
  file_name: "RG FRENTE.PDF",
};
const foto = {
  id: "998877",
  mime_type: "image/jpeg",
  sha256: "def456",
  file_name: "rg-verso.jpg",
};

describe("formatWhatsappFlowResponse — anexos do formulário", () => {
  it("um anexo vira 📎 nome do arquivo, sem o JSON da Meta", () => {
    const content = contentOf({ nome: "Maria", rg_anexo: [pdf] });
    expect(content).toContain("*Rg Anexo*\n↳ 📎 RG FRENTE.PDF");
    expect(content).not.toContain("mime_type");
    expect(content).not.toContain("sha256");
  });

  it("dois anexos ficam um por linha", () => {
    const content = contentOf({ nome: "Maria", rg_anexo: [pdf, foto] });
    expect(content).toContain("*Rg Anexo*\n↳ 📎 RG FRENTE.PDF\n📎 rg-verso.jpg");
  });

  it("nenhum anexo (array vazio) vira —", () => {
    const content = contentOf({ nome: "Maria", rg_anexo: [] });
    expect(content).toContain("*Rg Anexo*\n↳ —");
  });

  it("anexo sem nome mostra a quantidade", () => {
    const semNome = (id: string) => ({ id, mime_type: "image/jpeg", sha256: "x" });
    expect(contentOf({ nome: "Maria", foto: [semNome("1")] })).toContain("*Foto*\n↳ 1 arquivo");
    expect(contentOf({ nome: "Maria", foto: [semNome("1"), semNome("2")] })).toContain(
      "*Foto*\n↳ 2 arquivos",
    );
  });

  it("demais campos continuam iguais", () => {
    const content = contentOf({
      screen_0_Nome_Completo_0: "Maria",
      turno: ["0_Manhã", "1_Noite"],
      data_nascimento: "2001-05-09",
      aceite: true,
    });
    expect(content).toBe(
      [
        "📋 *Resposta do formulário* — _inscricao vestibular v2_",
        "",
        "*Nome Completo*\n↳ Maria",
        "",
        "*Turno*\n↳ Manhã, Noite",
        "",
        "*Data Nascimento*\n↳ 09/05/2001",
        "",
        "*Aceite*\n↳ Sim",
      ].join("\n"),
    );
  });

  it("impressão digital do texto gravado casa com a do payload com dois anexos", () => {
    const payload = { nome: "Maria", cpf: "12345678900", rg_anexo: [pdf, foto] };
    expect(flowResponseFingerprintFromContent(contentOf(payload))).toBe(
      flowResponseFingerprint(payload),
    );
  });
});
