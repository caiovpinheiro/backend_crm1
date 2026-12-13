import { beforeEach, describe, expect, it, vi } from "vitest";

import { callV2LLM } from "../llm";
import { runWithV2Trace, takeV2Facts } from "../trace";
import { generateWithTools } from "@/services/ai/provider";
import type { V2AgentConfig } from "@/lib/ai-v2/types";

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


describe("conferência: transferência de verdade quando a reserva promete equipe", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  const promise = "Vou chamar a equipe para te ajudar com isso.";

  it("safe_fallback com frase que promete equipe e destino → handoff=true, sem prometer sozinho", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result, facts } = await run({ unsupportedClaimPolicy: "safe_fallback", unsupportedClaimFallbackMessage: promise } as Partial<V2AgentConfig>);
    expect(result.output.handoff).toBe(true);
    expect(result.output.reply).toBe("");
    expect(result.output.actions).toEqual(expect.arrayContaining([{ type: "handoff" }]));
    expect(facts.handoffCause).toBe("verification");
    expect(facts.verification).toMatchObject({ forcedHandoff: true, fallbackPromisedTeam: true });
  });

  it("resposta com a frase de 'sem fonte' da tela que promete equipe também transfere", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result } = await run({ fallback: { noSource: { message: promise } } } as Partial<V2AgentConfig>);
    expect(result.output.handoff).toBe(true);
    expect(result.output.reply).toBe("");
  });

  it("sem destino de transferência não promete equipe: sai a resposta segura", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result, facts } = await run({
      unsupportedClaimPolicy: "safe_fallback",
      unsupportedClaimFallbackMessage: promise,
      handoff: { message: "Vou transferir.", humanRequestKeywords: ["humano"] },
    } as unknown as Partial<V2AgentConfig>);
    expect(result.output.handoff).toBeFalsy();
    expect(result.output.reply).toBe("Esse ponto eu prefiro confirmar antes de te passar, tá?");
    expect(facts.verification).toMatchObject({ fallbackTeamDropped: true });
  });

  it("sem destino, usa a frase de 'sem fonte' da tela quando ela não promete equipe", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result } = await run({
      unsupportedClaimPolicy: "safe_fallback",
      unsupportedClaimFallbackMessage: promise,
      fallback: { noSource: { message: "Essa informação eu não tenho por aqui." } },
      handoff: { message: "Vou transferir.", humanRequestKeywords: ["humano"] },
    } as unknown as Partial<V2AgentConfig>);
    expect(result.output.reply).toBe("Essa informação eu não tenho por aqui.");
    expect(result.output.handoff).toBeFalsy();
  });

  it("frase de reserva que não promete equipe segue como estava (sem handoff)", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result } = await run({ unsupportedClaimPolicy: "safe_fallback", unsupportedClaimFallbackMessage: "Se quiser falar com a equipe, é só pedir." } as Partial<V2AgentConfig>);
    expect(result.output.handoff).toBeFalsy();
    expect(result.output.reply).toBe("Se quiser falar com a equipe, é só pedir.");
  });
});
