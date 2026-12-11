import { beforeEach, describe, expect, it, vi } from "vitest";

import { callV2LLM } from "../llm";
import { runWithV2Trace } from "../trace";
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

vi.mock("../claim-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../claim-check")>()),
  checkClaimsWithModel: vi.fn(async () => ({ ok: true, unsupported: [], inputTokens: 0, outputTokens: 0 })),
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

const mockGen = generateWithTools as ReturnType<typeof vi.fn>;

async function run(reply: string) {
  mockGen.mockResolvedValue({ text: JSON.stringify({ reply, actions: [] }), inputTokens: 100, outputTokens: 50, toolCalls: [], steps: 1 });
  const config = baseConfig();
  return runWithV2Trace(() =>
    callV2LLM({
      agentId: "agent-1", config,
      context: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
      userMessage: "fecha?", stage: "active",
      previousMessages: [
        { role: "user", content: "quanto fica?" },
        { role: "assistant", content: "fecho por 100", origin: "team" },
        { role: "assistant", content: "aviso", origin: "system" },
      ],
    }),
  );
}

describe("origem do histórico no provedor", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a marca vai ao provedor no texto e o campo origin não vaza", async () => {
    await run("Certo.");
    const sent = JSON.stringify(mockGen.mock.calls[0][0]);
    expect(sent).toContain("[equipe] fecho por 100");
    expect(sent).toContain("[sistema] aviso");
    expect(sent).not.toContain('"origin"');
  });

  it("resposta que repete a marca sai sem ela", async () => {
    const { output } = await run("[equipe] Combinado, fica por 100.");
    expect(output.reply).toBe("Combinado, fica por 100.");
  });

  it("sem marca no começo, a resposta fica como veio", async () => {
    const { output } = await run("Combinado, fica por 100.");
    expect(output.reply).toBe("Combinado, fica por 100.");
  });
  it("reescrita de repetição que copia a marca também sai sem ela", async () => {
    const out = (reply: string) => ({ text: JSON.stringify({ reply, actions: [] }), inputTokens: 1, outputTokens: 1, toolCalls: [], steps: 1 });
    mockGen.mockResolvedValueOnce(out("fecho por 100")).mockResolvedValue(out("[equipe] Combinado, sai por 100."));
    const config = baseConfig();
    const { output } = await runWithV2Trace(() =>
      callV2LLM({
        agentId: "agent-1", config,
        context: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
        userMessage: "fecha?", stage: "active",
        previousMessages: [
          { role: "user", content: "quanto fica?" },
          { role: "assistant", content: "fecho por 100", origin: "team" },
        ],
      }),
    );
    expect(mockGen.mock.calls.length).toBeGreaterThan(1);
    expect(output.reply).toBe("Combinado, sai por 100.");
  });

  it("sem mensagem marcada, o system não ganha a nota e as messages seguem iguais", async () => {
    mockGen.mockResolvedValue({ text: JSON.stringify({ reply: "Certo.", actions: [] }), inputTokens: 1, outputTokens: 1, toolCalls: [], steps: 1 });
    const config = baseConfig();
    const prev = [
      { role: "user" as const, content: "quanto fica?" },
      { role: "assistant" as const, content: "fecho por 100" },
    ];
    await runWithV2Trace(() =>
      callV2LLM({
        agentId: "agent-1", config,
        context: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
        userMessage: "fecha?", stage: "active", previousMessages: prev,
      }),
    );
    const call = mockGen.mock.calls[0][0];
    expect(String(call.system)).not.toContain("# Origem das mensagens");
    expect(JSON.stringify(call.messages)).not.toContain("[equipe]");
    expect(call.messages.slice(0, 2)).toEqual(prev);
  });
});
