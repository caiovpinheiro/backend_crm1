import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
const getOrgSettingFor = vi.hoisted(() => vi.fn());
vi.mock("@/lib/org-settings", () => ({ getOrgSettingFor }));

import { hopsInWindow, parseV2Counters } from "../limits";
import { AGENT_RETURN_POLICY_KEY, LEGACY_AGENT_RETURN_POLICY, loadAgentReturnPolicy, parseAgentReturnPolicy } from "../agent-return-policy";

const LEGACY = { returnAfterClientTurns: null, maxHopsPerWindow: 0, hopWindowMinutes: 60, clearPreviousTheme: false };

describe("parseAgentReturnPolicy", () => {
  it("chave ausente, vazia, JSON inválido ou não-objeto = comportamento atual", () => {
    for (const raw of [null, undefined, "", "{", "[]", "3", "null"]) expect(parseAgentReturnPolicy(raw as string | null)).toEqual(LEGACY);
  });

  it("valores válidos são aceitos", () => {
    expect(parseAgentReturnPolicy('{"returnAfterClientTurns":1,"maxHopsPerWindow":3,"hopWindowMinutes":60,"clearPreviousTheme":true}')).toEqual({
      returnAfterClientTurns: 1, maxHopsPerWindow: 3, hopWindowMinutes: 60, clearPreviousTheme: true,
    });
  });

  it("teto acima de MAX_AI_HOPS_KEPT é limitado a 10, para o teto poder disparar", () => {
    expect(parseAgentReturnPolicy('{"returnAfterClientTurns":1,"maxHopsPerWindow":12}').maxHopsPerWindow).toBe(10);
    expect(parseAgentReturnPolicy('{"maxHopsPerWindow":999}').maxHopsPerWindow).toBe(10);
  });

  it("retorno ligado com teto 0 ou ausente recebe teto 3; retorno desligado mantém 0", () => {
    expect(parseAgentReturnPolicy('{"returnAfterClientTurns":1,"maxHopsPerWindow":0}').maxHopsPerWindow).toBe(3);
    expect(parseAgentReturnPolicy('{"returnAfterClientTurns":2}').maxHopsPerWindow).toBe(3);
    expect(parseAgentReturnPolicy('{"returnAfterClientTurns":null,"maxHopsPerWindow":0}').maxHopsPerWindow).toBe(0);
  });

  it("campo fora da faixa ou do tipo recebe o padrão, sem derrubar os outros", () => {
    expect(
      parseAgentReturnPolicy('{"returnAfterClientTurns":0,"maxHopsPerWindow":-1,"hopWindowMinutes":5000,"clearPreviousTheme":"sim"}'),
    ).toEqual(LEGACY);
    expect(parseAgentReturnPolicy('{"returnAfterClientTurns":2.5,"maxHopsPerWindow":"3","hopWindowMinutes":30,"clearPreviousTheme":true}')).toEqual({
      ...LEGACY, hopWindowMinutes: 30, clearPreviousTheme: true,
    });
  });

  it("os valores explícitos do padrão restauram o comportamento antigo", () => {
    expect(parseAgentReturnPolicy('{"returnAfterClientTurns":null,"maxHopsPerWindow":0,"clearPreviousTheme":false}')).toEqual(LEGACY);
  });
});

describe("loadAgentReturnPolicy", () => {
  beforeEach(() => getOrgSettingFor.mockReset());

  it("lê a chave com o orgId do turno", async () => {
    getOrgSettingFor.mockResolvedValue('{"returnAfterClientTurns":2}');
    expect((await loadAgentReturnPolicy("org-1")).returnAfterClientTurns).toBe(2);
    expect(getOrgSettingFor).toHaveBeenCalledWith("org-1", AGENT_RETURN_POLICY_KEY);
  });

  it("erro de leitura devolve o comportamento atual", async () => {
    getOrgSettingFor.mockRejectedValueOnce(new Error("redis fora"));
    const r = await loadAgentReturnPolicy("org-1");
    expect(r).toEqual(LEGACY_AGENT_RETURN_POLICY);
  });
});

describe("contadores do retorno entre agentes", () => {
  it("parseV2Counters lê aiHopAt (só strings, as 10 últimas) e clientTurnsSinceReceived", () => {
    const hops = Array.from({ length: 12 }, (_, i) => `2026-12-11T10:${String(i).padStart(2, "0")}:00.000Z`);
    const c = parseV2Counters({ aiHopAt: [...hops, 7, null], clientTurnsSinceReceived: 2 });
    expect(c.aiHopAt).toEqual(hops.slice(-10));
    expect(c.clientTurnsSinceReceived).toBe(2);
    const empty = parseV2Counters({ clientTurnsSinceReceived: 0 });
    expect(empty.aiHopAt).toBeUndefined();
    expect(empty.clientTurnsSinceReceived).toBeUndefined();
  });

  it("hopsInWindow conta só os saltos dentro da janela, com now fixo", () => {
    const now = Date.parse("2026-12-11T12:00:00.000Z");
    const c = parseV2Counters({ aiHopAt: ["2026-12-11T10:30:00.000Z", "2026-12-11T11:10:00.000Z", "2026-12-11T11:50:00.000Z", "lixo"] });
    expect(hopsInWindow(c, 60, now)).toBe(2);
    expect(hopsInWindow(c, 10, now)).toBe(1);
    expect(hopsInWindow(c, 1440, now)).toBe(3);
    expect(hopsInWindow(parseV2Counters({}), 60, now)).toBe(0);
  });
});
