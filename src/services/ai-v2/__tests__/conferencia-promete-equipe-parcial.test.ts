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

async function run(overrides: Partial<V2AgentConfig> = {}, userMessage = "onde clico?") {
  const config = baseConfig(overrides);
  return runWithV2Trace(async () => {
    const result = await callV2LLM({
      agentId: "agent-1", config,
      context: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
      userMessage, stage: "active",
    });
    return { result, facts: takeV2Facts() ?? {} };
  });
}



const fact = "A transferência de curso do pedido é feita pelo parceiro da sua região, com prazo combinado no ato da compra.";
const ask = "qual o valor da taxa de matrícula?";

describe("conferência: só a frase de reserva é conferida e tirada", () => {
  beforeEach(() => vi.clearAllMocks());

  it("fato conferido que fala em transferência fica; reserva sem equipe não transfere", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(JSON.stringify({ reply: `${fact} O valor da taxa de matrícula é R$ 35.`, actions: [] })));
    const { result } = await run({
      fallback: { noSource: { message: "Vou confirmar isso e te retorno por aqui." } },
    } as Partial<V2AgentConfig>, ask);
    expect(result.output.handoff).toBeFalsy();
    expect(result.output.reply).toContain(fact);
    expect(result.output.reply).toContain("Vou confirmar isso e te retorno por aqui.");
  });

  it("reserva que promete equipe, com fato conferido: transfere e mantém só o fato", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(JSON.stringify({ reply: `${fact} O valor da taxa de matrícula é R$ 35.`, actions: [] })));
    const { result } = await run({
      fallback: { noSource: { message: "Vou chamar a equipe para te ajudar." } },
    } as Partial<V2AgentConfig>, ask);
    expect(result.output.handoff).toBe(true);
    expect(result.output.reply).toContain(fact);
    expect(result.output.reply).not.toMatch(/equipe|R\$ 35/);
  });

  it("reserva 'Já acionei o setor responsável' (conjugação) também transfere", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result } = await run({ fallback: { noSource: { message: "Já acionei o setor responsável." } } } as Partial<V2AgentConfig>);
    expect(result.output.handoff).toBe(true);
  });

  it("reserva 'Vou repassar para a secretaria' também transfere", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(flagged));
    const { result } = await run({ fallback: { noSource: { message: "Vou repassar para a secretaria." } } } as Partial<V2AgentConfig>);
    expect(result.output.handoff).toBe(true);
  });
});

describe("conferência: reescrita que promete equipe transfere", () => {
  beforeEach(() => vi.clearAllMocks());

  it("saída reescrita pelo modelo com 'vou verificar com a equipe' vira handoff", async () => {
    mockGen
      .mockResolvedValueOnce(makeLLMResponse(flagged))
      .mockResolvedValue(makeLLMResponse(JSON.stringify({ reply: "Não tenho esse caminho aqui. Vou verificar com a equipe e te retorno por aqui.", actions: [] })));
    const { result } = await run();
    expect(result.output.handoff).toBe(true);
    expect(result.output.reply).toBe("Não tenho esse caminho aqui.");
  });
});
