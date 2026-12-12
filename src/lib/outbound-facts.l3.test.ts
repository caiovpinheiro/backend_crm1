/**
 * N-B: critério em memória do vínculo L3. Mensagem comum = texto legível que NÃO é pedido de parar
 * (mesmo detector do gancho de mensagem recebida). Falha do detector ou texto ilegível = não conta.
 */
import { describe, expect, it } from "vitest";

import { hasOrdinaryClientMessage, isOrdinaryClientMessage, isStopRequestText } from "@/lib/outbound-facts";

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

describe("isOrdinaryClientMessage", () => {
  it("texto comum conta; pedido de parar não", () => {
    expect(isOrdinaryClientMessage("Quanto custa a entrega?")).toBe(true);
    expect(isOrdinaryClientMessage("ok")).toBe(true);
    expect(isOrdinaryClientMessage("Pare de mandar mensagem")).toBe(false);
  });
  it("sem texto legível não conta (vazio, espaços, marcador de mídia, valor que não é texto)", () => {
    for (const v of ["", "   ", "[áudio]", "[imagem]", " [vídeo] ", null, undefined, 42, {}]) expect(isOrdinaryClientMessage(v), String(v)).toBe(false);
  });
  it("falha do detector não presume vínculo", () => {
    expect(isOrdinaryClientMessage("Quanto custa?", () => { throw new Error("falhou"); })).toBe(false);
  });
});

describe("hasOrdinaryClientMessage", () => {
  it("basta uma comum entre as candidatas", () => {
    expect(hasOrdinaryClientMessage(["pare de mandar", "", "Quando chega?"])).toBe(true);
    expect(hasOrdinaryClientMessage(["pare de mandar", "[áudio]", null])).toBe(false);
    expect(hasOrdinaryClientMessage([])).toBe(false);
  });
  it("detector que falha em todas: nenhuma conta", () => {
    expect(hasOrdinaryClientMessage(["a", "b"], () => { throw new Error("x"); })).toBe(false);
  });
});
