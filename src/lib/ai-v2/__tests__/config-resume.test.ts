import { describe, expect, it } from "vitest";

import { normalizeV2Config, receptionPreset } from "@/lib/ai-v2/config";
import { readGatewayState, withGatewayState } from "@/services/ai-gateway/conv-state";

const withResume = (resume: unknown) => normalizeV2Config({ ...receptionPreset(), resume }).resume;

describe("config resume", () => {
  it("ausente: sem a chave", () => {
    expect(receptionPreset().resume).toBeUndefined();
  });

  it("inválida: desligada, sem derrubar o resto da configuração", () => {
    for (const bad of ["x", 1, null, []]) expect(withResume(bad)).toBeUndefined();
    expect(withResume({ enabled: "sim", signals: "a", notePrefixes: 3, guidance: 5, afterSpaceMinutes: 10 })).toEqual({
      enabled: false,
      signals: [],
      notePrefixes: [],
    });
    expect(withResume({})).toEqual({ enabled: false, signals: [], notePrefixes: [] });
    expect(withResume({ enabled: true, guidance: "a".repeat(1201), afterSpaceMinutes: 43201 })).toEqual({
      enabled: true,
      signals: [],
      notePrefixes: [],
    });
  });

  it("descarta item inválido e mantém os válidos na ordem", () => {
    const r = withResume({
      enabled: true,
      guidance: "conduta",
      afterSpaceMinutes: 4320,
      notePrefixes: ["ab", "[externo]", "x".repeat(61), 4, "um", "dois", "tres", "quatro", "cinco"],
      signals: [
        { id: "a", tag: "Aguardando", meaning: "em análise", followUp: "hold" },
        { id: "sem-significado", tag: "t" },
        { id: "dois", tag: "t", field: "f", meaning: "m" },
        { id: "nenhum", meaning: "m" },
        { id: "equals-sem-campo", tag: "t", equals: "1", meaning: "m" },
        { id: "modo", tag: "t", meaning: "m", followUp: "talvez" },
        { id: "b", field: "Andamento", equals: "aberto", meaning: "não concluiu" },
        null,
      ],
    });
    expect(r).toEqual({
      enabled: true,
      guidance: "conduta",
      afterSpaceMinutes: 4320,
      notePrefixes: ["[externo]", "dois", "tres", "quatro", "cinco"],
      signals: [
        { id: "a", tag: "Aguardando", meaning: "em análise", followUp: "hold" },
        { id: "b", field: "Andamento", equals: "aberto", meaning: "não concluiu", followUp: "allow" },
      ],
    });
  });

  it("até 20 sinais", () => {
    const signals = Array.from({ length: 25 }, (_, i) => ({ id: `s${i}`, tag: "t", meaning: "m" }));
    expect(withResume({ enabled: true, signals })?.signals).toHaveLength(20);
  });
});

describe("estado da conversa", () => {
  it("lê e grava dúvidas abertas (3 últimas) e o sinal da leitura", () => {
    const stored = withGatewayState({}, { openQuestions: ["t1", "t2", "t3", "t4"], read: { sinal: "claro" } });
    expect(readGatewayState(stored)).toEqual({ openQuestions: ["t2", "t3", "t4"], read: { sinal: "claro" } });
  });

  it("forma inesperada vale como sem estado", () => {
    expect(readGatewayState({ gateway: { openQuestions: "t1", read: { sinal: 2 } } })).toEqual({ read: {} });
  });
});
