import { describe, expect, it } from "vitest";

import { attendanceKindOf, attendantKindOf, pickOutcomeConversation } from "./classify";

const d = (iso: string) => new Date(iso);

describe("attendantKindOf", () => {
  it("IA quando há agente; pessoa quando human; robô nos demais", () => {
    expect(attendantKindOf({ authorType: "bot", aiAgentUserId: "ag1" })).toBe("ai");
    expect(attendantKindOf({ authorType: "human", aiAgentUserId: null })).toBe("human");
    expect(attendantKindOf({ authorType: "bot", aiAgentUserId: null })).toBe("bot");
    expect(attendantKindOf({ authorType: "system", aiAgentUserId: null })).toBe("bot");
    expect(attendantKindOf(null)).toBe("none");
  });
});

describe("attendanceKindOf", () => {
  it("resume o atendimento", () => {
    expect(attendanceKindOf({ ai: 0, human: 0, bot: 0 }, "none", "none")).toBe("none");
    expect(attendanceKindOf({ ai: 0, human: 0, bot: 2 }, "bot", "bot")).toBe("bot_only");
    expect(attendanceKindOf({ ai: 3, human: 0, bot: 1 }, "bot", "ai")).toBe("ai_only");
    expect(attendanceKindOf({ ai: 0, human: 2, bot: 0 }, "human", "human")).toBe("human_only");
    expect(attendanceKindOf({ ai: 2, human: 2, bot: 0 }, "ai", "human")).toBe("ai_then_human");
    expect(attendanceKindOf({ ai: 2, human: 2, bot: 0 }, "human", "ai")).toBe("human_then_ai");
    expect(attendanceKindOf({ ai: 2, human: 2, bot: 0 }, "bot", "human")).toBe("mixed");
  });
});

describe("pickOutcomeConversation", () => {
  const at = d("2026-12-10T12:00:00Z");
  it("prefere a aberta mais recente", () => {
    const r = pickOutcomeConversation(
      [
        { id: "a", status: "RESOLVED", closedAt: d("2026-12-09T00:00:00Z"), updatedAt: d("2026-12-09T00:00:00Z") },
        { id: "b", status: "OPEN", closedAt: null, updatedAt: d("2026-12-01T00:00:00Z") },
        { id: "c", status: "PENDING", closedAt: null, updatedAt: d("2026-12-05T00:00:00Z") },
      ],
      at,
      30,
    );
    expect(r).toMatchObject({ reason: "open", conversation: { id: "c" } });
  });
  it("sem aberta, pega a encerrada mais recente dentro da janela", () => {
    const r = pickOutcomeConversation(
      [
        { id: "old", status: "RESOLVED", closedAt: d("2026-10-01T00:00:00Z"), updatedAt: d("2026-10-01T00:00:00Z") },
        { id: "x", status: "RESOLVED", closedAt: d("2026-11-20T00:00:00Z"), updatedAt: d("2026-11-20T00:00:00Z") },
        { id: "y", status: "RESOLVED", closedAt: d("2026-12-02T00:00:00Z"), updatedAt: d("2026-12-02T00:00:00Z") },
      ],
      at,
      30,
    );
    expect(r).toMatchObject({ reason: "closed_in_window", conversation: { id: "y" } });
  });
  it("fora da janela ou sem conversas: none", () => {
    expect(pickOutcomeConversation([], at, 30)).toEqual({ conversation: null, reason: "none" });
    const r = pickOutcomeConversation(
      [{ id: "old", status: "RESOLVED", closedAt: d("2026-10-01T00:00:00Z"), updatedAt: d("2026-10-01T00:00:00Z") }],
      at,
      30,
    );
    expect(r.reason).toBe("none");
  });
  it("janela maior alcança a conversa antiga", () => {
    const r = pickOutcomeConversation(
      [{ id: "old", status: "RESOLVED", closedAt: d("2026-10-01T00:00:00Z"), updatedAt: d("2026-10-01T00:00:00Z") }],
      at,
      90,
    );
    expect(r.conversation?.id).toBe("old");
  });
});
