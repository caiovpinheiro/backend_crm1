import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ queryRaw: vi.fn(), agentFindFirst: vi.fn(), turnCreate: vi.fn(), cfgFindFirst: vi.fn(), verFindFirst: vi.fn() }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { $queryRawUnsafe: mocks.queryRaw, aIAgentConfig: { findFirst: mocks.agentFindFirst } } }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    aISimpleTurnLog: { create: mocks.turnCreate },
    aIAgentConfig: { findFirst: mocks.cfgFindFirst },
    aIAgentConfigVersion: { findFirst: mocks.verFindFirst },
  },
}));
vi.mock("../ensure-schema", () => ({ ensureV2AgentSchema: vi.fn(async () => undefined) }));
vi.mock("../model-catalog", () => ({ estimateCostForOrg: vi.fn(async () => 0) }));

import { aggregateDecisions, getDecisionReport, type DecisionReportRow } from "../decision-report";
import { buildV2DecisionRecord } from "../decision-record";

const rec = (over: Parameters<typeof buildV2DecisionRecord>[0]["facts"] = {}, extra: Partial<Parameters<typeof buildV2DecisionRecord>[0]> = {}) =>
  buildV2DecisionRecord({ facts: { decisionOperation: { key: "support", basis: "missing_profile_defaulted" }, ...over }, handoff: false, reply: "ok", executedActions: [], discardedActions: [], inputTokens: 0, now: new Date("2026-12-01T12:00:01.000Z"), ...extra });

describe("aggregateDecisions", () => {
  it("cobertura sobre turnos novos (com e sem modelo), legado separado, distribuições por versão", () => {
    const rows: DecisionReportRow[] = [
      // Legado: antes do primeiro registro na janela.
      { createdAt: "2026-12-01T10:00:00.000Z", inputTokens: 50, versionNumber: null, decision: null },
      // Versão 7: um turno do modelo com descarte, uma regra, um turno com modelo SEM registro (buraco).
      {
        createdAt: "2026-12-01T12:00:01.050Z",
        inputTokens: 50,
        versionNumber: 7,
        decision: rec(
          { decisionAt: "2026-12-01T12:00:01.000Z", decisionDiscards: [{ kind: "action", type: "send_product", reason: "product_not_allowed", layer: "config_policy" }], decisionEligible: { actions: ["add_tag"], strategies: ["reply", "handoff"] } },
          { llmOutput: { reply: "x" }, inputTokens: 50, discardedActions: [{ type: "send_product" }], crmContext: { contact: { a: 1 } } },
        ),
      },
      { createdAt: "2026-12-01T12:05:00.000Z", inputTokens: 0, versionNumber: 7, decision: rec({}, { appliedRuleId: "regra-1" }) },
      { createdAt: "2026-12-01T12:06:00.000Z", inputTokens: 40, versionNumber: 7, decision: null },
      // Versão 6, probabilidade conhecida.
      { createdAt: "2026-12-01T12:07:00.000Z", inputTokens: 0, versionNumber: 6, decision: rec({ decisionDraw: { probabilityOfChosen: 0.25, policyRef: "canario-1" } }) },
    ];
    const [v7, v6, none] = aggregateDecisions(rows);
    expect(v7.versionNumber).toBe(7);
    expect(v6.versionNumber).toBe(6);
    expect(none.versionNumber).toBeNull();
    expect(none.legacyTurns).toBe(1);
    expect(none.newTurns).toBe(0);
    expect(v7).toMatchObject({ turns: 3, newTurns: 3, newTurnsWithDecision: 2, llmTurns: 2, llmTurnsWithDecision: 1, nonLlmTurns: 1, nonLlmTurnsWithDecision: 1 });
    expect(v7.llmCoverage).toBe(0.5);
    expect(v7.nonLlmCoverage).toBe(1);
    expect(v7.decidedBy).toEqual({ model: 1, rule: 1 });
    expect(v7.propensityKinds).toEqual({ unknown: 1, deterministic: 1 });
    expect(v7.discards).toEqual({ "action|send_product|product_not_allowed|config_policy": 1 });
    expect(v7.eligibleEvaluated).toBe(1);
    expect(v7.eligibleNotEvaluated).toBe(1);
    expect(v7.tracks).toEqual({ "A|missing_profile_defaulted": 2 });
    expect(v7.modelInfluenced).toBe(1);
    expect(v7.rules).toEqual({ "regra-1": 1 });
    expect(v7.decidedAtBases).toEqual({ decision_point: 1, log_write: 1 });
    expect(v7.decisionLagMs).toEqual({ p50: 50, max: 50 });
    expect(v7.observations["crm_contact|fact|crm|independente"]).toBe(1);
    expect(v7.observations["model_assessment|hypothesis|model|dependente"]).toBe(1);
    expect(v7.statuses).toEqual({ complete: 2 });
    expect(v6.knownProbabilityMean).toBe(0.25);
    expect(v6.policyRefs).toEqual({ "canario-1": 1 });
  });

  it("sem nenhum registro na janela: tudo é legado, cobertura nula", () => {
    const [b] = aggregateDecisions([{ createdAt: "2026-12-01T10:00:00.000Z", inputTokens: 5, versionNumber: 3, decision: null }]);
    expect(b.legacyTurns).toBe(1);
    expect(b.llmCoverage).toBeNull();
  });
});

describe("getDecisionReport", () => {
  beforeEach(() => vi.clearAllMocks());

  it("agente de outra organização: null, sem consultar o log", async () => {
    mocks.agentFindFirst.mockResolvedValueOnce(null);
    const r = await getDecisionReport({ organizationId: "org-1", agentId: "agente-da-org-2", from: new Date("2026-12-01"), to: new Date("2026-12-02") });
    expect(r).toBeNull();
    expect(mocks.agentFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "agente-da-org-2", organizationId: "org-1" } }));
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it("consulta escopada pela organização e pelo agente, só com chaves de decisão e versão, com limite", async () => {
    mocks.agentFindFirst.mockResolvedValueOnce({ id: "a1" });
    mocks.queryRaw.mockResolvedValueOnce([]);
    const r = await getDecisionReport({ organizationId: "org-1", agentId: "a1", from: new Date("2025-01-01"), to: new Date("2026-12-02") });
    const [sql, ...params] = mocks.queryRaw.mock.calls[0];
    expect(params.slice(0, 2)).toEqual(["org-1", "a1"]);
    expect(params[4]).toBe(20001);
    expect(sql).toContain(`l."organizationId" = $1 AND l."agentId" = $2`);
    expect(sql).not.toMatch(/inboundText|"reply"|prompt|contacts|phone/);
    // Janela limitada a 62 dias.
    expect((new Date(r!.to).getTime() - new Date(r!.from).getTime()) / 86_400_000).toBe(62);
  });
});

describe("gravação do log (logV2Turn) com o registro", () => {
  it("grava facts.decision e não deixa as anotações de montagem soltas", async () => {
    mocks.cfgFindFirst.mockResolvedValue({ simpleConfig: { name: "A", tone: "x", conversationProfile: "sales" } });
    mocks.verFindFirst.mockResolvedValue(null);
    mocks.turnCreate.mockResolvedValue({ id: "log-1" });
    const { runWithV2Trace, noteV2Fact } = await import("../trace");
    const { logV2Turn } = await import("../log");
    await runWithV2Trace(async () => {
      noteV2Fact("decisionEligible", { actions: ["add_tag"], strategies: ["reply"] });
      noteV2Fact("decisionAt", "2026-12-01T12:00:00.000Z");
      await logV2Turn({
        organizationId: "org-1",
        conversationId: "c1",
        agentId: "a1",
        inboundText: "oi",
        crmContext: { contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } } as never,
        prompt: "",
        executedActions: [],
        discardedActions: [],
        reply: "Olá",
        handoff: false,
        latencyMs: 1,
        inputTokens: 0,
        outputTokens: 0,
        owner: "agente",
        stage: "active",
      });
    });
    const facts = mocks.turnCreate.mock.calls[0][0].data.contextSnapshot.facts;
    expect(facts.decision).toMatchObject({ schemaVersion: 1, status: "complete", track: "B", operation: "sales", operationBasis: "explicit_profile", decidedAtBasis: "decision_point" });
    expect(facts.decision.eligible).toEqual({ actions: ["add_tag"], strategies: ["reply"] });
    for (const k of ["decisionEligible", "decisionAt", "decisionOperation", "decisionDiscards", "decisionObservations", "decisionChosenActions", "decisionDraw"]) expect(facts).not.toHaveProperty(k);
    expect(facts.source).toBe("production");
    expect(facts.loadedVersion).toMatchObject({ match: "no_published_version", basis: "resolved_at_log" });
  });
});
