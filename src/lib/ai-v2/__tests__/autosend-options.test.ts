import { describe, expect, it } from "vitest";

import { blankPreset, normalizeV2Config } from "../config";

describe("autoSend: teto sem automações e espaço mínimo", () => {
  const autoSend = (extra: Record<string, unknown>) => normalizeV2Config({ ...blankPreset(), autoSend: { maxPerDay: 4, ...extra } }).autoSend as Record<string, unknown>;

  it("sem as opções: nenhuma chave nova aparece (comportamento de antes)", () => {
    const out = autoSend({});
    expect(out).not.toHaveProperty("dailyCapCountsAutomations");
    expect(out).not.toHaveProperty("minGapMinutes");
  });

  it("com as opções: são preservadas", () => {
    expect(autoSend({ dailyCapCountsAutomations: false, minGapMinutes: "45" })).toMatchObject({ maxPerDay: 4, dailyCapCountsAutomations: false, minGapMinutes: 45 });
  });
});
