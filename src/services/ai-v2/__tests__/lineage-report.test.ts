import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ queryRaw: vi.fn(), findMany: vi.fn() }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { $queryRawUnsafe: mocks.queryRaw, aIAgentConfig: { findMany: mocks.findMany } } }));
vi.mock("../ensure-schema", () => ({ ensureV2AgentSchema: vi.fn(async () => undefined) }));

import { aggregateLineage, clampLineageRange, getLineageReport, parseReportDay, runDailyLineageCheck, type LineageGroupRow } from "../lineage-report";

const row = (r: Partial<LineageGroupRow>): LineageGroupRow => ({
  day: "2026-12-01",
  agentId: "a1",
  match: "exact",
  basis: "loaded_in_turn",
  agentDiffers: false,
  source: "production",
  sourceBasis: "turn",
  afterFirstKeyed: true,
  n: 1,
  ...r,
});

describe("aggregateLineage", () => {
  it("separa legado (antes da E1.1) de achado (depois), e calcula a taxa sobre turnos novos", () => {
    const rep = aggregateLineage(
      [
        row({ match: null, basis: null, source: null, sourceBasis: null, afterFirstKeyed: false, n: 40 }),
        row({ n: 95 }),
        row({ match: "mismatch", n: 3 }),
        row({ match: "lookup_failed", n: 1 }),
        row({ match: null, basis: null, n: 1 }),
        row({ source: "test", sourceBasis: "fallback_unresolved", n: 2 }),
        row({ basis: "resolved_at_log", sourceBasis: "agent_config_at_log", n: 4 }),
        row({ agentDiffers: true, n: 1 }),
      ],
      { from: "f", to: "t" },
    );
    expect(rep.days).toHaveLength(1);
    const d = rep.days[0];
    expect(d.turns).toBe(147);
    expect(d.legacyWithoutKey).toBe(40);
    expect(d.missingKey).toBe(1);
    expect(d.mismatch).toBe(3);
    expect(d.lookupFailed).toBe(1);
    expect(d.sourceUnresolved).toBe(2);
    expect(d.sourceAtLog).toBe(4);
    expect(d.resolvedAtLog).toBe(4);
    expect(d.loadedAgentDiffers).toBe(1);
    expect(rep.totals.newTurns).toBe(107);
    expect(rep.totals.newTurnsExact).toBe(95 + 2 + 4 + 1 + 0);
    expect(rep.totals.matchRate).toBeCloseTo(102 / 107);
    expect(rep.findings.map((f) => [f.kind, f.count])).toEqual([
      ["mismatch", 3],
      ["lookup_failed", 1],
      ["missing_key", 1],
      ["source_unresolved", 2],
    ]);
  });

  it("sem turno novo não inventa taxa nem achado", () => {
    const rep = aggregateLineage([row({ match: null, basis: null, afterFirstKeyed: false, n: 10 })], { from: "f", to: "t" });
    expect(rep.totals.matchRate).toBeNull();
    expect(rep.findings).toEqual([]);
  });

  it("um dia por agente, em ordem", () => {
    const rep = aggregateLineage([row({ day: "2026-12-02", agentId: "b" }), row({ day: "2026-12-01", agentId: "b" }), row({ day: "2026-12-01", agentId: "a" })], { from: "f", to: "t" });
    expect(rep.days.map((d) => `${d.day}/${d.agentId}`)).toEqual(["2026-12-01/a", "2026-12-01/b", "2026-12-02/b"]);
  });
});

describe("getLineageReport", () => {
  it("consulta escopada pela organização como parâmetro, só com chaves de linhagem (sem texto)", async () => {
    mocks.queryRaw.mockResolvedValueOnce([row({ n: 2 })]);
    const rep = await getLineageReport({ organizationId: "org-1", from: new Date("2026-12-01T03:00:00Z"), to: new Date("2026-12-02T03:00:00Z"), agentId: "a1" });
    const [sql, ...params] = mocks.queryRaw.mock.calls[0];
    expect(params[0]).toBe("org-1");
    expect(params[4]).toBe("a1");
    expect(sql).toContain(`l."organizationId" = $1`);
    expect(sql).not.toMatch(/inboundText|reply|prompt|"name"|phone/);
    expect(rep.totals.turns).toBe(2);
  });

  it("recusa organização vazia", async () => {
    await expect(getLineageReport({ organizationId: "", from: new Date(), to: new Date() })).rejects.toThrow();
  });

  it("período limitado a 62 dias e coerente", () => {
    const to = new Date("2026-12-31T00:00:00Z");
    const r = clampLineageRange(new Date("2026-01-01T00:00:00Z"), to);
    expect((to.getTime() - r.from.getTime()) / 86_400_000).toBe(62);
    expect(parseReportDay("2026-12-01", false)?.toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(parseReportDay("2026-12-01", true)?.toISOString()).toBe("2026-12-02T03:00:00.000Z");
    expect(parseReportDay("x", true)).toBeNull();
  });
});

describe("runDailyLineageCheck", () => {
  it("passa por organização, uma consulta escopada para cada uma, e conta os achados", async () => {
    mocks.findMany.mockResolvedValueOnce([{ organizationId: "org-1" }, { organizationId: "org-2" }]);
    mocks.queryRaw.mockReset();
    mocks.queryRaw.mockResolvedValueOnce([row({ match: "mismatch", n: 2 })]).mockResolvedValueOnce([row({ n: 5 })]);
    const r = await runDailyLineageCheck(new Date("2026-12-02T12:00:00Z"));
    expect(r.organizations).toBe(2);
    expect(r.findings).toBe(1);
    expect(mocks.queryRaw.mock.calls.map((c) => c[1])).toEqual(["org-1", "org-2"]);
  });
});
