import { describe, expect, it } from "vitest";
import { isDefinitiveVoiceFailure } from "../voice-delivery-state";

describe("isDefinitiveVoiceFailure", () => {
  it("definitiva: recusa clara da Meta, cancelamento do job, conexão que nem saiu", () => {
    expect(isDefinitiveVoiceFailure("Não entregue (Meta: x) (code 131026, fbtrace=abc)")).toBe(true);
    expect(isDefinitiveVoiceFailure("Erro (code 100/33, fbtrace=a)")).toBe(true);
    expect(isDefinitiveVoiceFailure("cancelled:ack")).toBe(true);
    expect(isDefinitiveVoiceFailure("getaddrinfo ENOTFOUND graph.facebook.com")).toBe(true);
  });
  it("incerta: trava de envio, timeout, código transitório, vazio", () => {
    expect(isDefinitiveVoiceFailure("Retida pela trava de envio: pode já ter chegado ao contato")).toBe(false);
    expect(isDefinitiveVoiceFailure("The operation was aborted due to timeout")).toBe(false);
    expect(isDefinitiveVoiceFailure("x (code 131000, fbtrace=a)")).toBe(false);
    expect(isDefinitiveVoiceFailure("socket hang up")).toBe(false);
    expect(isDefinitiveVoiceFailure(null)).toBe(false);
    expect(isDefinitiveVoiceFailure("")).toBe(false);
  });
});
