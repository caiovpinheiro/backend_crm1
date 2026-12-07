import { describe, expect, it } from "vitest";

import {
  flowResponseFingerprint,
  flowResponseFingerprintFromContent,
  formatWhatsappFlowResponse,
} from "@/lib/meta-whatsapp/parse-flow-response";

/** Caso real: uma submissão chegou como 2 mensagens, chaves diferentes e mesmos valores. */
const first = {
  name: "CAIO VINICIUS PINHEIRO SILVA",
  cpf: "49050041878",
  rg: "5840172",
  cep: "01140070",
  email: "lead@example.com",
  telefone: "11945010493",
  data_nascimento: "2023-09-08",
  nome_mae: "Fernanda",
};
const second = {
  screen_0_Nome_Completo_0: "CAIO VINICIUS PINHEIRO SILVA",
  screen_0_CPF_1: "49050041878",
  screen_0_RG_2: "5840172",
  screen_0_CEP_3: "01140070",
  screen_0_Email_4: "lead@example.com",
  screen_0_Telefone_5: "11945010493",
  screen_0_Data_Nascimento_6: "2023-09-08",
  screen_0_Nome_Mae_7: "Fernanda",
};

const contentOf = (payload: Record<string, unknown>) =>
  formatWhatsappFlowResponse({ name: "flow", response_json: JSON.stringify(payload) })!;

describe("impressão digital da resposta de Flow", () => {
  it("mesma submissão com chaves diferentes = mesma impressão (payload × texto gravado)", () => {
    const fp = flowResponseFingerprint(second);
    expect(fp).not.toBeNull();
    expect(flowResponseFingerprintFromContent(contentOf(first))).toBe(fp);
  });

  it("valores diferentes = outra resposta", () => {
    expect(flowResponseFingerprintFromContent(contentOf(first))).not.toBe(
      flowResponseFingerprint({ ...second, screen_0_Nome_Mae_7: "Maria" }),
    );
  });

  it("não compara respostas com menos de 2 valores nem texto que não é formulário", () => {
    expect(flowResponseFingerprint({ ok: "Sim" })).toBeNull();
    expect(flowResponseFingerprintFromContent("oi\n↳ a\n↳ b")).toBeNull();
  });
});
