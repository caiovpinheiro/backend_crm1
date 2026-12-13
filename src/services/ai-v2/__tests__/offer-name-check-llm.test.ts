import { beforeEach, describe, expect, it, vi } from "vitest";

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
  listV2ProductNames: vi.fn(async () => ["Curso Alfa"]),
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
const reply = (text: string) => ({ text: JSON.stringify({ reply: text, actions: [] }), inputTokens: 10, outputTokens: 5, toolCalls: [], steps: 1 });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const invented = "Temos pós em Gestão Beta e Saúde Gama para você.";

async function run(overrides: Partial<V2AgentConfig> = {}) {
  const config = baseConfig(overrides);
  return runWithV2Trace(async () => {
    const result = await callV2LLM({
      agentId: "agent-1", config,
      context: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
      userMessage: "que cursos vocês têm?", stage: "active",
    });
    return { result, facts: takeV2Facts() ?? {} };
  });
}
const vocabulary = { offerTerms: ["curso", "pós em"] } as unknown as V2AgentConfig["vocabulary"];

describe("offerNameCheck", () => {
  beforeEach(() => vi.clearAllMocks());

  it("'off' (padrão) é idêntico ao de sempre, mesmo com offerTerms (mesmas chamadas, saída e fato)", async () => {
    mockGen.mockResolvedValue(reply(invented));
    const a = await run({ vocabulary });
    const callsA = mockGen.mock.calls.map((c) => sha(String(c[0].system) + JSON.stringify(c[0].messages)));
    mockGen.mockClear();
    mockGen.mockResolvedValue(reply(invented));
    const b = await run({ vocabulary, offerNameCheck: "off" });
    const callsB = mockGen.mock.calls.map((c) => sha(String(c[0].system) + JSON.stringify(c[0].messages)));
    expect(callsB).toEqual(callsA);
    expect(callsA).toHaveLength(1);
    expect(b.result.output).toEqual(a.result.output);
    expect(b.facts.verification).toEqual(a.facts.verification);
    expect(a.result.output.reply).toBe(invented);
  });

  it("'flag' com offerTerms vazio é inerte", async () => {
    mockGen.mockResolvedValue(reply(invented));
    const { result } = await run({ offerNameCheck: "flag" });
    expect(mockGen).toHaveBeenCalledTimes(1);
    expect(result.output.reply).toBe(invented);
  });

  it("'flag': nome fora do catálogo entra nas afirmações sem fonte (aparece em verification.unsupported)", async () => {
    mockGen.mockResolvedValue(reply(invented));
    const { facts } = await run({ vocabulary, offerNameCheck: "flag" });
    expect(facts.verification).toMatchObject({ unsupported: expect.arrayContaining([expect.stringContaining("Gestão Beta"), expect.stringContaining("Saúde Gama")]) });
  });

  it("'flag': nome do catálogo passa", async () => {
    mockGen.mockResolvedValue(reply("Temos o curso Curso Alfa para você."));
    const { result, facts } = await run({ vocabulary, offerNameCheck: "flag" });
    expect(mockGen).toHaveBeenCalledTimes(1);
    expect(result.output.reply).toBe("Temos o curso Curso Alfa para você.");
    expect(facts.verification).toBeUndefined();
  });
});
