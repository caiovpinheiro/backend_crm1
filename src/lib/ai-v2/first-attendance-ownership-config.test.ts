import { describe, expect, it } from "vitest";

import { normalizeV2Config } from "./config";

const base = (entry?: Record<string, unknown>) =>
  normalizeV2Config({ name: "Agente", tone: "cordial", handoff: { defaultDestination: { type: "department" } }, ...(entry ? { entry } : {}) });

describe("entry.firstAttendanceOwnership na leitura da config", () => {
  it("ausente continua ausente: o schema não materializa padrão", () => {
    expect(base().entry.firstAttendanceOwnership).toBeUndefined();
    expect(base({}).entry.firstAttendanceOwnership).toBeUndefined();
  });

  it("valores aceitos passam como estão", () => {
    expect(base({ firstAttendanceOwnership: "take_unowned" }).entry.firstAttendanceOwnership).toBe("take_unowned");
    expect(base({ firstAttendanceOwnership: "conversation_only" }).entry.firstAttendanceOwnership).toBe("conversation_only");
  });

  it("valor desconhecido volta a ausente em vez de derrubar a config", () => {
    for (const v of ["follow_department", "xyz", 3, null, {}]) {
      const c = base({ firstAttendanceOwnership: v, openingEnabled: false });
      expect(c.entry.firstAttendanceOwnership).toBeUndefined();
      // O vizinho continua lido: a leitura não foi derrubada.
      expect(c.entry.openingEnabled).toBe(false);
    }
  });
});
