import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("../trace", () => ({ traceStep: vi.fn() }));

import { normalizeV2Config } from "@/lib/ai-v2/config";
import { destinationFromModel, handoffRoutingOptions } from "../handoff-options";
import { resolveHandoffDestination } from "../engine";

const base = (extra: Record<string, unknown> = {}) => normalizeV2Config({
  name: "A", tone: "t",
  handoff: { defaultDestination: { type: "department", id: "dep-1", ownership: "take_over_unless_human" } },
  themes: [{ id: "t1", name: "T", instructions: "i", when: ["x"], handoffDestination: { type: "user", id: "u-1", ownership: "conversation_only" } }],
  rules: [{ id: "r1", name: "R", enabled: true, conditions: [], actions: [{ type: "handoff", destination: { type: "ai_agent", id: "ag-1", ownership: "take_over" } }] }],
  ...extra,
});

describe("ownership na leitura da config", () => {
  it("é lido em todos os lugares de destino; ausente continua ausente; desconhecido volta a ausente", () => {
    const c = base();
    expect(c.handoff.defaultDestination.ownership).toBe("take_over_unless_human");
    expect(c.themes[0].handoffDestination?.ownership).toBe("conversation_only");
    expect(c.rules[0].actions[0].destination?.ownership).toBe("take_over");
    const bad = normalizeV2Config({ name: "A", tone: "t", handoff: { defaultDestination: { type: "user", id: "u", ownership: "x" } } });
    expect(bad.handoff.defaultDestination.ownership).toBeUndefined();
    expect(bad.handoff.defaultDestination).toEqual({ type: "user", id: "u" });
  });
});

describe("ownership vindo da saída do modelo é descartado", () => {
  it("o modo do modelo some; só vale o do destino igual na configuração", () => {
    const c = base();
    // Modelo escolhe um destino que a config não conhece e tenta impor o modo.
    expect(destinationFromModel(c, { type: "user", id: "outro", ownership: "take_over" } as never)).toStrictEqual({ type: "user", id: "outro" });
    // Destino igual a um da config: vale o modo da config, não o do modelo.
    expect(destinationFromModel(c, { type: "user", id: "u-1", ownership: "take_over" } as never)).toStrictEqual({ type: "user", id: "u-1", ownership: "conversation_only" });
    expect(destinationFromModel(c, { type: "department", id: "dep-1" })).toStrictEqual({ type: "department", id: "dep-1", ownership: "take_over_unless_human" });
    // Sem modo na config para o destino: modelo não cria um.
    const none = normalizeV2Config({ name: "A", tone: "t", handoff: { defaultDestination: { type: "department", id: "dep-1" } } });
    expect(destinationFromModel(none, { type: "department", id: "dep-1", ownership: "take_over" } as never)).toStrictEqual({ type: "department", id: "dep-1" });
  });

  it("configurações ambíguas (mesmo destino com modos diferentes) ficam sem modo", () => {
    const c = normalizeV2Config({ name: "A", tone: "t", handoff: { defaultDestination: { type: "user", id: "u", ownership: "take_over" } }, themes: [{ id: "t", name: "T", instructions: "i", when: ["x"], handoffDestination: { type: "user", id: "u", ownership: "conversation_only" } }] });
    expect(destinationFromModel(c, { type: "user", id: "u" })).toStrictEqual({ type: "user", id: "u" });
  });
});

describe("proteção por laço/limite usa o modo do destino efetivo", () => {
  const counters = (o: Record<string, unknown> = {}) => ({ chainAgentIds: [], aiTransferCount: 0, ...o }) as never;
  it("redireciona ao padrão com modo: o modo do padrão vai junto; ao departamento sem id: legado", () => {
    const c = normalizeV2Config({ name: "A", tone: "t", handoff: { defaultDestination: { type: "user", id: "u", ownership: "take_over_unless_human" } } });
    const eff = resolveHandoffDestination(c, { type: "ai_agent", id: "a-1", ownership: "take_over" }, counters({ receivedFromAgentId: "a-1" }), "a-2");
    expect(handoffRoutingOptions(c, eff)).toMatchObject({ ownership: "take_over_unless_human" });
    const loop = normalizeV2Config({ name: "A", tone: "t", handoff: { defaultDestination: { type: "ai_agent", id: "a-2", ownership: "take_over" } } });
    const dept = resolveHandoffDestination(loop, { type: "ai_agent", id: "a-2" }, counters(), "a-2");
    expect(dept).toStrictEqual({ type: "department" });
    expect(Object.keys(handoffRoutingOptions(loop, dept))).not.toContain("ownership");
  });
});

describe("atalho (rule) com modo próprio não perde o modo para um assunto com o mesmo destino", () => {
  it("mesmo destino com modos diferentes: cada um usa o seu; só a saída do modelo, ambígua, fica sem modo", () => {
    const c = normalizeV2Config({
      name: "A", tone: "t",
      handoff: { defaultDestination: { type: "department", id: "dep-1" } },
      themes: [{ id: "t1", name: "T", instructions: "i", when: ["x"], handoffDestination: { type: "user", id: "u-1", ownership: "conversation_only" } }],
      rules: [{ id: "r1", name: "R", enabled: true, conditions: [], actions: [{ type: "handoff", destination: { type: "user", id: "u-1", ownership: "take_over" } }] }],
    });
    const counters = { chainAgentIds: [], aiTransferCount: 0 } as never;
    const ruleDest = c.rules[0].actions[0].destination!;
    const themeDest = c.themes[0].handoffDestination!;
    // O atalho chega ao motor pelo próprio destino (config), sem passar pela saída do modelo.
    expect(handoffRoutingOptions(c, resolveHandoffDestination(c, ruleDest, counters, "ag"))).toMatchObject({ ownership: "take_over" });
    expect(handoffRoutingOptions(c, resolveHandoffDestination(c, themeDest, counters, "ag"))).toMatchObject({ ownership: "conversation_only" });
    // Um destino igual vindo do modelo é ambíguo: sem modo (caminho de sempre).
    expect(destinationFromModel(c, { type: "user", id: "u-1" })).toStrictEqual({ type: "user", id: "u-1" });
  });
});
