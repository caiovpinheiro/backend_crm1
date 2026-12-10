import { describe, expect, it } from "vitest";

import { aiTurnSkipReason, conversationIsReturnToHuman } from "../inbound-turn-gate";

describe("gate do turno de IA na entrada", () => {
  it("ticket devolvido à equipe: o motivo é só post_close_return_to_human", () => {
    expect(aiTurnSkipReason({ hasText: true, returnToHuman: true })).toBe("post_close_return_to_human");
    // Mesmo com automação que respondeu, o motivo da devolução é o gravado.
    expect(aiTurnSkipReason({ hasText: true, returnToHuman: true, automationReplied: true })).toBe("post_close_return_to_human");
  });

  it("ticket comum com texto: abre o turno", () => {
    expect(aiTurnSkipReason({ hasText: true, returnToHuman: false })).toBeNull();
    expect(aiTurnSkipReason({ hasText: true })).toBeNull();
  });

  it("outros motivos seguem como antes", () => {
    expect(aiTurnSkipReason({ hasText: true, isSystemMessage: true, returnToHuman: true })).toBe("system_message");
    expect(aiTurnSkipReason({ hasText: false, returnToHuman: true })).toBe("no_text");
    expect(aiTurnSkipReason({ hasText: true, automationReplied: true })).toBe("automation_replied");
  });

  it("lê a marca returnToHuman da conversa devolvida pelos canais", () => {
    expect(conversationIsReturnToHuman({ id: "c", returnToHuman: true })).toBe(true);
    expect(conversationIsReturnToHuman({ id: "c", returnToHuman: false })).toBe(false);
    expect(conversationIsReturnToHuman({ id: "c" })).toBe(false);
  });
});
