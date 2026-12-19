import { describe, expect, it } from "vitest";

import { normalizeV2Config } from "@/lib/ai-v2/config";
import { validateAgentConfig, type ConfigValidationData } from "../config-validators";

const raw = (productPolicy: unknown, themes: unknown[] = []) => ({ name: "Agente", tone: "cordial", handoff: { defaultDestination: { type: "department", id: "d" } }, productPolicy, themes });
const run = (r: Record<string, unknown>, withRaw = true) => {
  const data: ConfigValidationData = {
    agents: [{ id: "a", name: "a", active: true, engine: "simple", createdAt: new Date("2026-01-01"), config: normalizeV2Config(r), ...(withRaw ? { rawConfig: r } : {}) }],
    departments: [{ id: "d", name: "D", memberCount: 1 }], users: [], distributionRules: [], tabulations: [], automations: [], runOnAiClose: false, now: new Date("2026-10-09T12:00:00Z"),
  };
  return validateAgentConfig("a", data).filter((f) => f.code === "limite_desconto_ilegivel");
};

describe("validação: limite de desconto ilegível", () => {
  it("avisa (não bloqueia), aponta o campo e fala em linguagem de administrador", () => {
    const f = run(raw({ enabled: true, priceMaxDiscountPercent: "abc" }));
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: "avisa", path: "productPolicy.priceMaxDiscountPercent", agentId: "a" });
    expect(f[0].message).toMatch(/ilegível.*nenhuma condição com desconto \(nem a oferta inicial, se ela tiver desconto\) e avisa a equipe/);
  });
  it("também avisa no assunto, com o caminho do assunto", () => {
    const f = run(raw({ enabled: true }, [{ id: "t", name: "T", instructions: "x", productPolicy: { enabled: true, priceMaxDiscountPercent: 150 } }]));
    expect(f.map((x) => x.path)).toEqual(["themes[0].productPolicy.priceMaxDiscountPercent"]);
  });
  it("não avisa com limite legível, nulo, ausente, ou sem a configuração crua", () => {
    for (const v of [10, "12,5", "20%", null, undefined]) expect(run(raw({ enabled: true, priceMaxDiscountPercent: v }))).toEqual([]);
    expect(run(raw({ enabled: true, priceMaxDiscountPercent: "abc" }), false)).toEqual([]);
  });
});
