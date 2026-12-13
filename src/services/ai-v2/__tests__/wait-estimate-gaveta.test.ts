import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V2AgentConfig } from "@/lib/ai-v2/types";

const mocks = vi.hoisted(() => ({ callV2LLMTest: vi.fn(), gate: vi.fn() }));

vi.mock("@/services/ai/agent-key", () => ({
  tryGetAgentApiKey: vi.fn(async () => "sk-test"),
  getAgentChatKey: vi.fn(async () => "api-key"),
  tryGetAgentAnthropicKey: vi.fn(async () => null),
}));
vi.mock("../llm", () => ({ callV2LLMTest: mocks.callV2LLMTest }));
vi.mock("@/services/ai/provider", () => ({ embedTexts: vi.fn().mockRejectedValue(new Error("sem rede no teste")) }));
vi.mock("../context", () => ({ loadV2Context: vi.fn(async () => ({ contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } })), buildAskDealMessage: vi.fn(), describeV2ContextForTrace: () => "" }));
vi.mock("../wait-estimate", async (importOriginal) => ({ ...(await importOriginal<typeof import("../wait-estimate")>()), gateWaitEstimate: mocks.gate }));

import { readWaitEstimatePolicy } from "../wait-estimate";
import { validateWaitEstimate } from "../config-validators";

function config(waitEstimate?: Record<string, unknown>, extra: Record<string, unknown> = {}): V2AgentConfig {
  return {
    name: "Agente de teste", model: "gpt-4o-mini", responseBehavior: "balanced", tone: "Objetivo", globalRules: [], allowedDomains: [],
    contextFields: { contact: [], deal: [] }, variables: [], entry: { confirmContact: false, onDealNotFound: "handoff" },
    handoff: { defaultDestination: { type: "department", id: "dep-1" }, message: "Vou transferir.", ...(waitEstimate ? { waitEstimate } : {}) },
    closure: {}, limits: {}, media: {}, sentiment: {}, survey: {}, themes: [], rules: [], autonomyMode: "auto", ...extra,
  } as unknown as V2AgentConfig;
}

function llm(reply: string, handoff: boolean) {
  return { output: { reply, confirmed: null, handoff, concluded: false, outOfScope: false, sentiment: "neutral", collected: {}, reason: "r", actions: [] }, inputTokens: 10, outputTokens: 5, latencyMs: 100, toolCalls: [], systemPrompt: "" };
}

const result = { state: "busy", method: "B", position: 4, ahead: 3, agents: 2, concurrent: 1, samples: 0, windowMinutes: 60, raw: 20, minutes: 20, overMax: false, range: "entre 20 e 30 min", origin: "db" };

describe("gaveta Testar agora: previsão de espera", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.gate.mockImplementation(async (input: { config: V2AgentConfig }) => {
      const policy = readWaitEstimatePolicy(input.config);
      return policy ? { policy, result } : null;
    });
  });
  const sim = async (cfg: V2AgentConfig, history: Array<{ role: "user" | "assistant"; content: string }> = []) => {
    const { simulateV2Turn } = await import("../test-turn");
    mocks.callV2LLMTest.mockResolvedValueOnce(llm("Vou chamar a equipe.", true));
    return simulateV2Turn("agent-1", cfg, "preciso de ajuda com o meu pedido", history, "org-1", undefined, undefined, "active", null, { skipEntry: true });
  };

  it("sem a opção: igual ao de sempre e nada consultado", async () => {
    const r = await sim(config());
    expect(r.handoff).toBe(true);
    expect(r.reply).toBe("Vou transferir.");
    expect(mocks.gate).not.toHaveBeenCalled();
    expect(r.waitEstimate).toBeUndefined();
  });

  it("ligada: mostra a previsão, os botões e o bloco da gaveta", async () => {
    const r = await sim(config({ mode: "always" }));
    expect(r.handoff).toBe(true);
    expect(r.reply).toContain("entre 20 e 30 min");
    expect(r.interactive?.labels).toEqual(["Quero aguardar", "Chamar depois"]);
    expect(mocks.gate.mock.calls[0][0].conversationId).toBeUndefined();
    expect(r.waitEstimate).toMatchObject({ state: "busy", method: "B", range: "entre 20 e 30 min", ahead: 3, agents: 2 });
  });

  it("já ofereceu na conversa de teste: não repete", async () => {
    const first = await sim(config({ mode: "always" }));
    const again = await sim(config({ mode: "always" }), [{ role: "user", content: "oi" }, { role: "assistant", content: first.reply }]);
    expect(again.reply).toBe("Vou transferir.");
  });
});

describe("validação", () => {
  const run = (w: Record<string, unknown>, extra: Record<string, unknown> = {}, tabs: Array<{ id: string; name: string }> = []) => {
    const out: Array<{ code: string; severity: string }> = [];
    validateWaitEstimate(config(w, extra), { tabulations: tabs } as never, (f) => out.push(f));
    return out;
  };
  const codes = (o: Array<{ code: string }>) => o.map((f) => f.code);
  const ok = { mode: "always" };

  it("desligado ou ausente: nada a validar", () => {
    expect(run({ mode: "off", minMinutes: 100, maxMinutes: 10 })).toEqual([]);
    expect(validateWaitEstimate(config(), { tabulations: [] } as never, () => { throw new Error("não devia"); })).toBeUndefined();
  });

  it("bloqueia: mín >= máx, limite fora, janela, amostras", () => {
    expect(codes(run({ ...ok, minMinutes: 30, maxMinutes: 20 }))).toContain("previsao_minmax");
    expect(codes(run({ mode: "above_threshold", thresholdMinutes: 200 }))).toContain("previsao_limite");
    expect(codes(run({ ...ok, windowMinutes: 10 }))).toContain("previsao_janela");
    expect(codes(run({ ...ok, windowMinutes: 300 }))).toContain("previsao_janela");
    expect(codes(run({ ...ok, minSamples: 2 }))).toContain("previsao_amostras");
    expect(codes(run({ ...ok, minSamples: 60 }))).toContain("previsao_amostras");
  });

  it("bloqueia: rótulos longos ou iguais; modelo sem {faixa}/{minutos}", () => {
    expect(codes(run({ ...ok, waitLabel: "x".repeat(21) }))).toContain("previsao_rotulo");
    expect(codes(run({ ...ok, waitLabel: "Sim", laterLabel: "sim" }))).toContain("previsao_rotulo_igual");
    expect(codes(run({ ...ok, busyMessage: "Aguarde." }))).toContain("previsao_modelo");
    expect(codes(run({ ...ok, busyMessage: "Cerca de {minutos} min." }))).not.toContain("previsao_modelo");
  });

  it("bloqueia: encerrar exige tabulação existente", () => {
    expect(codes(run({ ...ok, laterAction: "close" }))).toContain("previsao_encerrar_sem_tabulacao");
    expect(codes(run({ ...ok, laterAction: "close", laterTabulationId: "t9" }, {}, [{ id: "t1", name: "x" }]))).toContain("tabulacao_inexistente");
    expect(codes(run({ ...ok, laterAction: "close", laterTabulationId: "t1" }, {}, [{ id: "t1", name: "x" }]))).not.toContain("tabulacao_inexistente");
  });

  it("avisa: destino de IA/automação e horário de atendimento desligado", () => {
    const f = run(ok, { handoff: { defaultDestination: { type: "ai_agent", id: "a" }, message: "x", waitEstimate: ok } });
    expect(f.filter((x) => x.severity === "avisa").map((x) => x.code)).toEqual(expect.arrayContaining(["previsao_destino_sem_calculo", "previsao_sem_horario"]));
    expect(codes(run(ok, { businessHours: { enabled: true, weekdays: [], timezone: "America/Sao_Paulo" } }))).not.toContain("previsao_sem_horario");
  });

  it("config boa não gera achado de bloqueio", () => {
    expect(run({ mode: "above_threshold", thresholdMinutes: 10 }, { businessHours: { enabled: true } }).filter((x) => x.severity === "bloqueia")).toEqual([]);
  });
});
