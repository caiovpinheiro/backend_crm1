import { describe, expect, it } from "vitest";

import {
  HISTORY_MARKS,
  HISTORY_ORIGIN_NOTE,
  applyHistoryOrigins,
  historyOriginOf,
} from "../history-origin";

const row = (o: Partial<Parameters<typeof historyOriginOf>[0]>) => ({ direction: "out", authorType: "human", ...o });

describe("origem das mensagens do histórico", () => {
  it("cliente e agente de IA não ganham marca", () => {
    expect(historyOriginOf(row({ direction: "in", authorType: "human" }))).toBeUndefined();
    expect(historyOriginOf(row({ authorType: "bot", aiAgentUserId: "u1" }))).toBeUndefined();
  });

  it("pessoa da equipe é marcada como equipe", () => {
    expect(historyOriginOf(row({ authorType: "human" }))).toBe("team");
  });

  it("automação e evento de sistema são marcados como sistema", () => {
    expect(historyOriginOf(row({ authorType: "bot", aiAgentUserId: null }))).toBe("system");
    expect(historyOriginOf(row({ authorType: "system" }))).toBe("system");
  });

  it("disparo com texto hidratado segue como fala do agente só quando ligado", () => {
    const d = row({ authorType: "bot", aiAgentUserId: null, templateConfigId: "t1" });
    expect(historyOriginOf(d, true)).toBeUndefined();
    expect(historyOriginOf(d, false)).toBe("system");
  });

  it("fala da equipe chega marcada, no papel de assistente", () => {
    const r = applyHistoryOrigins([
      { role: "user", content: "oi" },
      { role: "assistant", content: "posso fazer por 100", origin: "team" as const },
      { role: "assistant", content: "aviso", origin: "system" as const },
    ]);
    expect(r.marked).toBe(true);
    expect(r.messages).toEqual([
      { role: "user", content: "oi" },
      { role: "assistant", content: `${HISTORY_MARKS.team} posso fazer por 100` },
      { role: "assistant", content: `${HISTORY_MARKS.system} aviso` },
    ]);
    expect(r.messages.every((m) => !("origin" in m))).toBe(true);
  });

  it("histórico só com agente fica idêntico byte a byte", () => {
    const hist = [
      { role: "user" as const, content: "oi" },
      { role: "assistant" as const, content: "olá, em que posso ajudar?" },
    ];
    const before = JSON.stringify(hist);
    const r = applyHistoryOrigins(hist);
    expect(r.marked).toBe(false);
    expect(JSON.stringify(r.messages)).toBe(before);
  });

  it("a instrução e as marcas não trazem termo de ramo", () => {
    const text = `${HISTORY_ORIGIN_NOTE} ${Object.values(HISTORY_MARKS).join(" ")}`.toLowerCase();
    for (const t of ["curso", "aluno", "matricula", "matrícula", "cruzeiro", "mensalidade", "ead"]) {
      expect(text).not.toContain(t);
    }
  });
});
