import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { callV2LLM } from "../llm";
import { runWithV2Trace, takeV2Facts } from "../trace";
import { generateWithTools } from "@/services/ai/provider";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { createHash } from "node:crypto";

vi.mock("@/services/ai/provider", () => ({
  generateWithTools: vi.fn(),
}));

vi.mock("@/services/ai/agent-key", () => ({
  getAgentApiKey: vi.fn().mockResolvedValue("api-key"),
  getAgentChatKey: vi.fn(async () => "api-key"),
  tryGetAgentAnthropicKey: vi.fn(async () => null),
}));

vi.mock("@/services/ai/knowledge-docs", () => ({
  listKnowledgeDocs: vi.fn().mockResolvedValue({ items: [], total: 0, page: 1, perPage: 25 }),
  knowledgeDocTitlesByIds: vi.fn().mockResolvedValue([]),
  knowledgeDocTitleMapByIds: vi.fn(async () => new Map<string, string>()),
}));

vi.mock("../material-attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../material-attachments")>()),
  attachmentsForDocs: vi.fn(async () => []),
}));

vi.mock("../product-card", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../product-card")>()),
  buildV2ProductCard: vi.fn(async () => null),
}));

vi.mock("@/lib/request-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/request-context")>()),
  getOrgIdOrNull: vi.fn(() => "org-1"),
}));

vi.mock("../tools", () => ({
  findV2ProductsNamedIn: vi.fn(async () => []),
  searchV2Products: vi.fn(),
  searchV2CrmRecords: vi.fn(),
  searchV2Knowledge: vi.fn(),
  listV2MessageModels: vi.fn(),
  describeV2MessageModels: vi.fn().mockResolvedValue([]),
  knowledgeChunksContaining: vi.fn(async () => []),
}));

function baseConfig(overrides: Partial<V2AgentConfig> = {}): V2AgentConfig {
  return {
    name: "Agente de teste",
    model: "gpt-4o-mini",
    responseBehavior: "balanced",
    tone: "Objetivo",
    globalRules: ["Não prometa retornar depois."],
    // A maioria dos testes conta as chamadas ao modelo: a checagem por modelo
    // tem testes próprios ("checagem por modelo").
    groundingCheck: "rules",
    allowedDomains: [],
    contextFields: { contact: [], deal: [] },
    variables: [],
    entry: { confirmContact: true, onDealNotFound: "ask_identification" },
    handoff: { defaultDestination: { type: "department" }, message: "Vou transferir.", humanRequestKeywords: ["humano"] },
    closure: {},
    limits: {},
    media: {},
    sentiment: {},
    survey: {},
    themes: [],
    rules: [],
    autonomyMode: "auto",
    enabledTools: ["search_products", "search_crm_records", "knowledge_search", "list_message_models"],
    ...overrides,
  } as unknown as V2AgentConfig;
}

function makeLLMResponse(text: string, toolCalls: Array<{ toolName: string; args: unknown; result: unknown }> = []) {
  return {
    text,
    inputTokens: 100,
    outputTokens: 50,
    toolCalls,
    steps: 1 + toolCalls.length,
  };
}

const mockGen = generateWithTools as ReturnType<typeof vi.fn>;
const flagged = JSON.stringify({ reply: 'Vá em "Menu Secreto" e confirme.', actions: [] });
const clean = JSON.stringify({ reply: "Posso confirmar esse caminho com a equipe e te retorno por aqui.", actions: [] });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function run(overrides: Partial<V2AgentConfig> = {}) {
  const config = baseConfig(overrides);
  return runWithV2Trace(async () => {
    const result = await callV2LLM({
      agentId: "agent-1", config,
      context: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
      userMessage: "onde clico?", stage: "active",
    });
    return { result, facts: takeV2Facts() ?? {} };
  });
}

describe("política para afirmação sem base (unsupportedClaimPolicy)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // O prompt leva a hora com minutos: sem fixar o relógio, o minuto virava
    // entre as duas execuções comparadas e o teste falhava por acaso.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T15:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("padrão = 'log': sem a política e com 'log' explícito o fluxo é idêntico (mesmas chamadas, mesmo prompt, mesmo fato)", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const a = await run();
    const callsA = mockGen.mock.calls.map((c) => sha(String(c[0].system) + JSON.stringify(c[0].messages)));
    mockGen.mockClear();
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const b = await run({ unsupportedClaimPolicy: "log" } as Partial<V2AgentConfig>);
    const callsB = mockGen.mock.calls.map((c) => sha(String(c[0].system) + JSON.stringify(c[0].messages)));
    expect(callsB).toEqual(callsA);
    expect(callsA).toHaveLength(2); // resposta + a reescrita de sempre
    expect(b.result.output).toEqual(a.result.output);
    expect(b.facts.verification).toEqual(a.facts.verification);
    expect(a.facts.verification).not.toHaveProperty("policy");
    expect(a.facts.verification).toMatchObject({ forcedHandoff: true });
  });

  it("regenerate_once: uma nova tentativa só com o que está na base; limpa, sai essa", async () => {
    mockGen
      .mockResolvedValueOnce(makeLLMResponse(flagged))
      .mockResolvedValueOnce(makeLLMResponse(clean));
    const { result, facts } = await run({ unsupportedClaimPolicy: "regenerate_once" } as Partial<V2AgentConfig>);
    expect(mockGen).toHaveBeenCalledTimes(2);
    expect(mockGen.mock.calls[1][0].system).toContain("SOMENTE o que está nos trechos da base");
    expect(mockGen.mock.calls[1][0].system).toContain("Menu Secreto");
    expect(result.output.reply).toBe("Posso confirmar esse caminho com a equipe e te retorno por aqui.");
    expect(result.output.handoff).toBeFalsy();
    expect(facts.verification).toMatchObject({
      unsupported: expect.arrayContaining([expect.stringContaining("Menu Secreto")]),
      rewritten: true, forcedHandoff: false, policy: "regenerate_once", regenerations: 1, policyOutcome: "regenerated",
    });
  });

  it("regenerate_once: a nova resposta ainda inventa → no máximo 1 regeneração, sem a reescrita de sempre; sai a saída configurada", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result, facts } = await run({ unsupportedClaimPolicy: "regenerate_once" } as Partial<V2AgentConfig>);
    expect(mockGen).toHaveBeenCalledTimes(2); // original + 1 regeneração; a reescrita não roda
    expect(result.output.handoff).toBe(true);
    expect(result.output.reply).toBe("");
    expect(facts.verification).toMatchObject({ policy: "regenerate_once", regenerations: 1, forcedHandoff: true, policyOutcome: "handoff" });
  });

  it("regenerate_once com a frase de 'sem fonte' da tela: sem regeneração limpa, responde com ela, sem transferir", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result, facts } = await run({
      unsupportedClaimPolicy: "regenerate_once",
      fallback: { noSource: { message: "Esse detalhe eu te confirmo, tá?" } },
    } as Partial<V2AgentConfig>);
    expect(mockGen).toHaveBeenCalledTimes(2);
    expect(result.output.handoff).toBeFalsy();
    expect(result.output.reply).toBe("Esse detalhe eu te confirmo, tá?");
    expect(facts.verification).toMatchObject({ regenerations: 1, policyOutcome: "answered_confirmed" });
  });

  it("regenerate_once: a chamada da regeneração falha → segue o corte e a saída de sempre, sem outra chamada", async () => {
    mockGen.mockResolvedValueOnce(makeLLMResponse(flagged)).mockRejectedValueOnce(new Error("timeout"));
    const { result } = await run({ unsupportedClaimPolicy: "regenerate_once" } as Partial<V2AgentConfig>);
    expect(mockGen).toHaveBeenCalledTimes(2);
    expect(result.output.handoff).toBe(true);
  });

  it("safe_fallback: resposta neutra configurável, sem nenhuma chamada extra ao modelo", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result, facts } = await run({
      unsupportedClaimPolicy: "safe_fallback", unsupportedClaimFallbackMessage: "Vou confirmar essa informação e já te respondo.",
    } as Partial<V2AgentConfig>);
    expect(mockGen).toHaveBeenCalledTimes(1);
    expect(result.output.reply).toBe("Vou confirmar essa informação e já te respondo.");
    expect(result.output.handoff).toBeFalsy();
    expect(result.output.attachments ?? []).toEqual([]);
    expect(facts.verification).toMatchObject({ policy: "safe_fallback", regenerations: 0, policyOutcome: "safe_fallback", forcedHandoff: false, onlyFallback: true });
  });

  it("safe_fallback sem frase própria usa a de 'sem fonte' da tela; sem nenhuma, a frase padrão", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    let r = await run({ unsupportedClaimPolicy: "safe_fallback", fallback: { noSource: { message: "Essa informação eu não tenho por aqui." } } } as Partial<V2AgentConfig>);
    expect(r.result.output.reply).toBe("Essa informação eu não tenho por aqui.");
    r = await run({ unsupportedClaimPolicy: "safe_fallback" } as Partial<V2AgentConfig>);
    expect(r.result.output.reply).toBe("Esse ponto eu prefiro confirmar antes de te passar, tá?");
  });

  it("safe_fallback com ação 'handoff': transfere, sem texto e sem chamada extra", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result, facts } = await run({ unsupportedClaimPolicy: "safe_fallback", unsupportedClaimFallbackAction: "handoff" } as Partial<V2AgentConfig>);
    expect(mockGen).toHaveBeenCalledTimes(1);
    expect(result.output.handoff).toBe(true);
    expect(result.output.reply).toBe("");
    expect(result.output.actions).toEqual(expect.arrayContaining([{ type: "handoff" }]));
    expect(facts.verification).toMatchObject({ policy: "safe_fallback", policyOutcome: "safe_handoff", forcedHandoff: true });
    expect(facts.handoffCause).toBe("verification");
  });

  it("resposta sem afirmação sem base não aciona nenhuma política", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(clean));
    for (const policy of ["regenerate_once", "safe_fallback"] as const) {
      mockGen.mockClear();
      const { result, facts } = await run({ unsupportedClaimPolicy: policy } as Partial<V2AgentConfig>);
      expect(mockGen).toHaveBeenCalledTimes(1);
      expect(result.output.reply).toBe("Posso confirmar esse caminho com a equipe e te retorno por aqui.");
      expect(facts.verification).toBeUndefined();
    }
  });

  it("o fato da verificação não carrega o texto da resposta nem da pergunta do cliente", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { facts } = await run({ unsupportedClaimPolicy: "safe_fallback" } as Partial<V2AgentConfig>);
    expect(JSON.stringify(facts.verification)).not.toContain("onde clico");
    expect(JSON.stringify(facts.verification)).not.toContain("confirme.");
  });
});
