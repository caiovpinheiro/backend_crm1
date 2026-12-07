import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  extractInboundSiteRefs,
  lerCodigo,
  limparTexto,
  sendInboundSiteRefsToN8n,
} from "@/lib/meta-webhook/site-ref";

const ZW = ["​", "‌", "‍", "⁠"];
const FRASE = "Olá! Quero saber mais sobre os cursos EAD.";

/** Monta o texto como o site manda: INI + 32 dígitos base 4 + FIM + 50 U+200B + frase. */
function textoDoSite(ref: string, frase = FRASE): string {
  const digitos = [...ref]
    .map((c) => c.charCodeAt(0).toString(4).padStart(4, "0"))
    .join("");
  const codigo = [...digitos].map((d) => ZW[Number(d)]).join("");
  return "⁢" + codigo + "⁣" + "​".repeat(50) + frase;
}

describe("lerCodigo / limparTexto — teste de aceite", () => {
  it("mensagem do site: ~127 chars crus, ~85 invisíveis, ref de 8 e frase limpa de 42", () => {
    const cru = textoDoSite("K7P2QX9M");
    expect(cru.length).toBeGreaterThanOrEqual(125);
    expect(cru.length - FRASE.length).toBeGreaterThanOrEqual(84);
    const ref = lerCodigo(cru);
    expect(ref).toBe("K7P2QX9M");
    expect(ref).toHaveLength(8);
    expect(limparTexto(cru)).toBe(FRASE);
    expect(limparTexto(cru)).toHaveLength(42);
  });

  it("mesma frase digitada à mão → null", () => {
    expect(lerCodigo(FRASE)).toBeNull();
    expect(limparTexto(FRASE)).toBe(FRASE);
  });

  it("código perdido se o texto for limpo antes", () => {
    expect(lerCodigo(limparTexto(textoDoSite("ABCDEFGH")))).toBeNull();
  });

  it("ref fora do alfabeto (ex.: com I, O, 0 ou 1) → null", () => {
    expect(lerCodigo(textoDoSite("ABCDEFGI"))).toBeNull();
    expect(lerCodigo(textoDoSite("ABCDEF01"))).toBeNull();
  });
});

function payload(messages: unknown[]) {
  return {
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: "PN1" }, messages } }] }],
  };
}

describe("extractInboundSiteRefs", () => {
  it("lê ref, telefone, id, horário e texto limpo do payload cru", () => {
    const body = payload([
      { id: "wamid.1", from: "5511999999999", timestamp: "1765000000", type: "text", text: { body: textoDoSite("K7P2QX9M") } },
      { id: "wamid.2", from: "5511888888888", timestamp: "1765000001", type: "text", text: { body: FRASE } },
    ]);
    expect(extractInboundSiteRefs(body)).toEqual([
      { ref: "K7P2QX9M", telefone: "5511999999999", messageId: "wamid.1", timestamp: "1765000000", texto: FRASE },
      { ref: null, telefone: "5511888888888", messageId: "wamid.2", timestamp: "1765000001", texto: FRASE },
    ]);
  });

  it("ignora statuses, reações e objetos que não são WhatsApp", () => {
    expect(extractInboundSiteRefs(payload([{ id: "w", from: "55", type: "reaction", reaction: {} }]))).toEqual([]);
    expect(extractInboundSiteRefs({ object: "page", entry: [] })).toEqual([]);
  });
});

describe("sendInboundSiteRefsToN8n", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.N8N_INBOUND_MESSAGE_WEBHOOK_URL;
  });

  const item = { ref: "K7P2QX9M", telefone: "5511999999999", messageId: "wamid.1", timestamp: "1765000000", texto: FRASE };

  it("sem URL configurada não envia", async () => {
    await sendInboundSiteRefsToN8n([item]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("faz POST JSON com o ref num campo próprio", async () => {
    process.env.N8N_INBOUND_MESSAGE_WEBHOOK_URL = "https://n8n.example/webhook/x";
    await sendInboundSiteRefsToN8n([item], { organizationId: "org1", phoneNumberId: "PN1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://n8n.example/webhook/x");
    expect(JSON.parse(init.body)).toEqual({ ...item, organizationId: "org1", phoneNumberId: "PN1" });
  });

  it("falha de rede não lança", async () => {
    process.env.N8N_INBOUND_MESSAGE_WEBHOOK_URL = "https://n8n.example/webhook/x";
    fetchMock.mockRejectedValue(new Error("down"));
    await expect(sendInboundSiteRefsToN8n([item])).resolves.toBeUndefined();
  });
});
