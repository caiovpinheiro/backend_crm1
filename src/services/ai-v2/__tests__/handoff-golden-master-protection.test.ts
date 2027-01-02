import { describe, expect, it, vi } from "vitest";

/**
 * GOLDEN MASTER da proteção contra laço/limite (caminho 10): o destino é
 * trocado pelo padrão do agente (ou pelo departamento) e o resultado é o do
 * legado, sem modo de propriedade em nenhum dos destinos. Roda igual no
 * `origin/main` acaf2558 e na branch do modo por destino.
 */

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("../trace", () => ({ traceStep: vi.fn() }));

import { normalizeV2Config } from "@/lib/ai-v2/config";
import { resolveHandoffDestination } from "../engine";
import { LEGACY_AGENT_RETURN_POLICY } from "../agent-return-policy";
import { handoffRoutingOptions } from "../handoff-options";

const cfg = (defaultDestination: Record<string, unknown>) => normalizeV2Config({ name: "Agente", tone: "cordial", handoff: { defaultDestination } });
const counters = (over: Record<string, unknown> = {}) => ({ chainAgentIds: [], aiTransferCount: 0, ...over }) as never;

describe("golden master: proteção contra laço e limite sem modo de propriedade", () => {
  it("devolver ao agente que acabou de passar: vale o destino padrão", () => {
    const c = cfg({ type: "department", id: "dep-1" });
    const out = resolveHandoffDestination(c, { type: "ai_agent", id: "a-1" }, counters({ receivedFromAgentId: "a-1" }), "a-2");
    expect(out).toStrictEqual({ type: "department", id: "dep-1" });
    expect(handoffRoutingOptions(c)).toStrictEqual({ leads: undefined, departmentDistribution: "org", keepDealOwner: null });
  });

  it("destino é o próprio agente com padrão também o próprio agente: cai no departamento sem id", () => {
    const c = cfg({ type: "ai_agent", id: "a-2" });
    expect(resolveHandoffDestination(c, { type: "ai_agent", id: "a-2" }, counters(), "a-2")).toStrictEqual({ type: "department" });
  });

  it("ciclo na mesma mensagem: o padrão, ou o departamento se o padrão também já passou", () => {
    const c = cfg({ type: "user", id: "h-2" });
    expect(resolveHandoffDestination(c, { type: "ai_agent", id: "a-9" }, counters({ chainAgentIds: ["a-9"] }), "a-2")).toStrictEqual({ type: "user", id: "h-2" });
    const loop = cfg({ type: "ai_agent", id: "a-9" });
    expect(resolveHandoffDestination(loop, { type: "ai_agent", id: "a-9" }, counters({ chainAgentIds: ["a-9"] }), "a-2")).toStrictEqual({ type: "department" });
  });

  it("destino sem proteção a aplicar volta como veio", () => {
    const c = cfg({ type: "department" });
    const d = { type: "ai_agent" as const, id: "a-5" };
    expect(resolveHandoffDestination(c, d, counters(), "a-2")).toBe(d);
  });

  it("política LEGACY explícita decide igual ao chamado sem política", () => {
    const c = cfg({ type: "department", id: "dep-1" });
    const cases = [
      [{ type: "ai_agent" as const, id: "a-1" }, counters({ receivedFromAgentId: "a-1" })],
      [{ type: "ai_agent" as const, id: "a-2" }, counters()],
      [{ type: "ai_agent" as const, id: "a-9" }, counters({ chainAgentIds: ["a-9"] })],
      [{ type: "ai_agent" as const, id: "a-5" }, counters({ aiHopAt: [new Date().toISOString(), new Date().toISOString(), new Date().toISOString(), new Date().toISOString()] })],
    ] as const;
    for (const [dest, cn] of cases) {
      expect(resolveHandoffDestination(c, dest, cn, "a-2", LEGACY_AGENT_RETURN_POLICY)).toStrictEqual(resolveHandoffDestination(c, dest, cn, "a-2"));
    }
  });

  it("teto de saltos por janela: estourou vai ao padrão (ou ao departamento se o padrão é agente de IA); fora da janela passa", () => {
    const now = Date.parse("2026-12-11T12:00:00.000Z");
    const policy = { returnAfterClientTurns: 1, maxHopsPerWindow: 3, hopWindowMinutes: 60, clearPreviousTheme: true };
    const recent = ["2026-12-11T11:10:00.000Z", "2026-12-11T11:30:00.000Z", "2026-12-11T11:50:00.000Z"];
    const old = ["2026-12-11T09:10:00.000Z", "2026-12-11T09:30:00.000Z", "2026-12-11T09:50:00.000Z"];
    const dest = { type: "ai_agent" as const, id: "a-5" };
    const humano = cfg({ type: "user", id: "h-1" });
    expect(resolveHandoffDestination(humano, dest, counters({ aiHopAt: recent }), "a-2", policy, now)).toStrictEqual({ type: "user", id: "h-1" });
    expect(resolveHandoffDestination(cfg({ type: "ai_agent", id: "a-7" }), dest, counters({ aiHopAt: recent }), "a-2", policy, now)).toStrictEqual({ type: "department" });
    expect(resolveHandoffDestination(humano, dest, counters({ aiHopAt: old }), "a-2", policy, now)).toBe(dest);
    expect(resolveHandoffDestination(humano, dest, counters({ aiHopAt: recent.slice(1) }), "a-2", policy, now)).toBe(dest);
    // sem teto (0), nada muda
    expect(resolveHandoffDestination(humano, dest, counters({ aiHopAt: recent }), "a-2", { ...policy, maxHopsPerWindow: 0 }, now)).toBe(dest);
    // destino humano não é salto IA -> IA
    const dep = { type: "department" as const };
    expect(resolveHandoffDestination(humano, dep, counters({ aiHopAt: recent }), "a-2", policy, now)).toBe(dep);
  });

  it("ciclo na mesma mensagem segue bloqueado com a política mais permissiva", () => {
    const policy = { returnAfterClientTurns: 1, maxHopsPerWindow: 0, hopWindowMinutes: 60, clearPreviousTheme: true };
    const c = cfg({ type: "department", id: "dep-1" });
    expect(resolveHandoffDestination(c, { type: "ai_agent", id: "a-9" }, counters({ chainAgentIds: ["a-9"] }), "a-2", policy)).toStrictEqual({ type: "department", id: "dep-1" });
    expect(resolveHandoffDestination(c, { type: "ai_agent", id: "a-1" }, counters({ receivedFromAgentId: "a-1" }), "a-2", policy)).toStrictEqual({ type: "department", id: "dep-1" });
  });
});
