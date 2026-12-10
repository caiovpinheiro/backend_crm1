import { describe, expect, it } from "vitest";

import { normalizeContactSource } from "./source";

describe("normalizeContactSource", () => {
  it("tira o e-mail entre parênteses e deixa só o código", () => {
    expect(normalizeContactSource("Integração X - disparador (fulano@exemplo.test)")).toBe(
      "integracao_x_disparador",
    );
  });

  it("recusa e-mail ou telefone fora dos parênteses", () => {
    expect(normalizeContactSource("fulano@exemplo.test")).toBeNull();
    expect(normalizeContactSource("lead 5511999990000")).toBeNull();
    expect(normalizeContactSource("lead (11) 99999-0000")).toBeNull();
    expect(normalizeContactSource("origem 1234")).toBeNull();
  });

  it("descarta parêntese aberto e texto longo", () => {
    expect(normalizeContactSource("site (fulano@exemplo.test")).toBe("site");
    expect(normalizeContactSource("um dois tres quatro cinco seis")).toBeNull();
  });

  it("mantém origens simples e trata vazio", () => {
    expect(normalizeContactSource("Facebook Ads")).toBe("facebook_ads");
    expect(normalizeContactSource("whatsapp")).toBe("whatsapp");
    expect(normalizeContactSource("  ")).toBeNull();
    expect(normalizeContactSource(null)).toBeNull();
  });

  it("limita o tamanho", () => {
    expect(normalizeContactSource("a".repeat(100))!.length).toBeLessThanOrEqual(40);
  });
});
