import { describe, expect, it } from "vitest";

import { CSAT_CONFIG_KEY, DEFAULT_CSAT_QUESTION, parseCsatConfigOrDisabled } from "./config";

describe("csat.config", () => {
  it("a chave é csat.config", () => {
    expect(CSAT_CONFIG_KEY).toBe("csat.config");
  });

  it("ausente, vazia, inválida ou desligada = desligado (nasce desligada)", () => {
    for (const raw of [null, undefined, "", "  ", "{", "[]", "123", '"x"', "{}", '{"enabled":false}', '{"enabled":"true"}']) {
      expect(parseCsatConfigOrDisabled(raw)).toBeNull();
    }
  });

  it("campo desconhecido ou fora da faixa conta como desligado", () => {
    for (const bad of [
      { enabled: true, extra: 1 },
      { enabled: true, sampleRate: 1.5 },
      { enabled: true, sampleRate: -0.1 },
      { enabled: true, delayMinutes: -1 },
      { enabled: true, answerWindowHours: 48 },
      { enabled: true, channels: ["email"] },
      { enabled: true, question: "" },
      { enabled: true, minDaysBetweenPerContact: 1.5 },
    ]) {
      expect(parseCsatConfigOrDisabled(JSON.stringify(bad))).toBeNull();
    }
  });

  it("ligada só com enabled=true e os padrões recomendados", () => {
    const c = parseCsatConfigOrDisabled('{"enabled":true}');
    expect(c).toMatchObject({
      enabled: true,
      question: DEFAULT_CSAT_QUESTION,
      questionVersion: 1,
      sampleRate: 0.2,
      minDaysBetweenPerContact: 30,
      delayMinutes: 5,
      answerWindowHours: 24,
      channels: ["whatsapp"],
      channelIds: [],
      departmentIds: [],
      optOutTerms: [],
    });
    // Texto neutro: não cita IA, robô nem atendente.
    expect(DEFAULT_CSAT_QUESTION).not.toMatch(/\bIA\b|rob[oô]|atendente|assistente/i);
    expect(DEFAULT_CSAT_QUESTION).toContain("1 a 5");
  });
});
