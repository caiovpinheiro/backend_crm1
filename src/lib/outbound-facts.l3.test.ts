/**
 * N-B/N-B2: critério em memória do vínculo L3. Vale a manifestação mais recente com texto legível, que não
 * pode ser pedido de parar (termos padrão OU termos próprios dos agentes da organização). Mídia e vazio são
 * ignorados; falha ao ler a configuração dos agentes = sem vínculo.
 */
import { describe, expect, it } from "vitest";

import {
  isStopRequestText,
  isStopRequestWithAgentTerms,
  latestClientMessageOpensService,
  legibleClientText,
  stopTermsOfAgentConfigs,
} from "@/lib/outbound-facts";

describe("isStopRequestText (detector único do pedido de parar)", () => {
  it("reconhece variações de escrita dos termos padrão", () => {
    for (const t of ["PARE DE MANDAR!!!", "pare   de   mandar", "nao quero mais", "Não me mande mais nada", "Sair da lista", "descadastrar", "oi, não tenho interesse"]) {
      expect(isStopRequestText(t), t).toBe(true);
    }
  });
  it("conversa comum não é pedido de parar", () => {
    for (const t of ["ok", "Quanto custa a entrega?", "obrigado", "quero mais informações"]) expect(isStopRequestText(t), t).toBe(false);
  });
});

describe("legibleClientText", () => {
  it("texto comum é legível; sem texto legível (vazio, espaços, marcador de mídia, valor que não é texto) não", () => {
    expect(legibleClientText("  Quanto custa?  ")).toBe("Quanto custa?");
    for (const v of ["", "   ", "[áudio]", "[imagem]", " [vídeo] ", null, undefined, 42, {}]) expect(legibleClientText(v), String(v)).toBeNull();
  });
});

describe("stopTermsOfAgentConfigs", () => {
  it("lê autoSend.optOutTerms de todas as configurações; ausência é sem termos próprios", () => {
    expect(stopTermsOfAgentConfigs([{ autoSend: { optOutTerms: ["sair", " "] } }, {}, null, undefined, { autoSend: {} }, { autoSend: { optOutTerms: ["basta", 7] } }])).toEqual(["sair", "basta"]);
    expect(stopTermsOfAgentConfigs([])).toEqual([]);
  });
  it("forma inesperada lança (configuração ilegível não é 'sem termos')", () => {
    expect(() => stopTermsOfAgentConfigs(["texto"])).toThrow();
    expect(() => stopTermsOfAgentConfigs([[]])).toThrow();
    expect(() => stopTermsOfAgentConfigs([{ autoSend: "x" }])).toThrow();
    expect(() => stopTermsOfAgentConfigs([{ autoSend: { optOutTerms: "sair" } }])).toThrow();
  });
});

describe("isStopRequestWithAgentTerms", () => {
  it("termos padrão OU termos próprios (a lista própria não substitui a padrão aqui)", () => {
    expect(isStopRequestWithAgentTerms("sair", [])).toBe(false);
    expect(isStopRequestWithAgentTerms("sair", ["sair"])).toBe(true);
    expect(isStopRequestWithAgentTerms("Pare de mandar", ["sair"])).toBe(true);
    expect(isStopRequestWithAgentTerms("ok", ["sair"])).toBe(false);
  });
});

describe("latestClientMessageOpensService (mais recente legível, da mais nova para a mais antiga)", () => {
  const none = async () => [] as string[];
  it("vale só se a mais recente legível NÃO é pedido de parar", async () => {
    expect(await latestClientMessageOpensService(["Quando chega?"], none)).toBe(true);
    expect(await latestClientMessageOpensService(["pare de mandar", "Quando chega?"], none)).toBe(false);
    expect(await latestClientMessageOpensService(["Quando chega?", "pare de mandar"], none)).toBe(true);
    expect(await latestClientMessageOpensService(["Quando chega?", "pare de mandar", "ok"], none)).toBe(true);
  });
  it("mídia e vazio são ignorados para achar a mais recente legível; nenhuma legível = sem vínculo", async () => {
    expect(await latestClientMessageOpensService(["[áudio]", "", null, "pare de mandar", "Quando chega?"], none)).toBe(false);
    expect(await latestClientMessageOpensService(["[áudio]", "Quando chega?"], none)).toBe(true);
    expect(await latestClientMessageOpensService(["[áudio]", "", null], none)).toBe(false);
    expect(await latestClientMessageOpensService([], none)).toBe(false);
  });
  it("termos próprios entram na avaliação; falha ao lê-los = sem vínculo", async () => {
    expect(await latestClientMessageOpensService(["sair"], async () => ["sair"])).toBe(false);
    expect(await latestClientMessageOpensService(["sair"], none)).toBe(true);
    expect(await latestClientMessageOpensService(["Quando chega?"], async () => { throw new Error("falhou"); })).toBe(false);
  });
  it("a configuração só é lida se há mensagem legível", async () => {
    let reads = 0;
    const load = async () => { reads++; return [] as string[]; };
    await latestClientMessageOpensService(["[áudio]", ""], load);
    await latestClientMessageOpensService([], load);
    expect(reads).toBe(0);
    await latestClientMessageOpensService(["oi"], load);
    expect(reads).toBe(1);
  });
});
