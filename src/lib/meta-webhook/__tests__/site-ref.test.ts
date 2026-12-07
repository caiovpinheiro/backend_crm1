import { describe, expect, it } from "vitest";

import { lerCodigo, limparTexto } from "@/lib/meta-webhook/site-ref";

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
