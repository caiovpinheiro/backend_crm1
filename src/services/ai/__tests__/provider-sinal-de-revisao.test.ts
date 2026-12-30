import { describe, expect, it } from "vitest";
import {
  CONTINUE_AFTER_ASSISTANT,
  CONTINUE_SYSTEM_NOTE,
  messagesForModel,
  systemWithContinueNote,
} from "@/services/ai/provider";

const cliente = { role: "user" as const, content: "E agora?" };
const atendente = { role: "assistant" as const, content: '{"reply":"Parabéns!"}' };

describe("sinal de revisão (conversa terminada na resposta do atendente)", () => {
  it("Claude: entra o sinal no fim da conversa e a nota no fim do system", () => {
    const msgs = [cliente, atendente];
    const out = messagesForModel("claude-sonnet-5-5", msgs);
    expect(out).toHaveLength(3);
    expect(out[2]).toEqual({ role: "user", content: CONTINUE_AFTER_ASSISTANT });
    const system = systemWithContinueNote("claude-sonnet-5-5", "REGRAS\n\n# REVISÃO\nReescreva.", msgs);
    expect(system.startsWith("REGRAS\n\n# REVISÃO\nReescreva.")).toBe(true);
    expect(system.endsWith(CONTINUE_SYSTEM_NOTE)).toBe(true);
    // A nota cita o sinal por inteiro e diz que ele não é do cliente.
    expect(CONTINUE_SYSTEM_NOTE).toContain(CONTINUE_AFTER_ASSISTANT);
    expect(CONTINUE_SYSTEM_NOTE).toContain("não pelo cliente");
  });

  it("Claude: conversa terminada no cliente fica como está", () => {
    const msgs = [atendente, cliente];
    expect(messagesForModel("claude-sonnet-5-5", msgs)).toBe(msgs);
    expect(systemWithContinueNote("claude-sonnet-5-5", "REGRAS", msgs)).toBe("REGRAS");
  });

  it("outros modelos: nem sinal nem nota", () => {
    const msgs = [cliente, atendente];
    expect(messagesForModel("gpt-5.4", msgs)).toBe(msgs);
    expect(systemWithContinueNote("gpt-5.4", "REGRAS", msgs)).toBe("REGRAS");
  });
});
