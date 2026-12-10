import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { callV2LLM } from "../llm";
import { generateWithTools } from "@/services/ai/provider";
import type { V2AgentConfig } from "@/lib/ai-v2/types";

/**
 * Igualdade do prompt montado por perfil: a base de cada perfil existente (e
 * a ausência de perfil) tem de continuar byte a byte igual depois de o perfil
 * virar configuração. O golden foi gerado ANTES da mudança, com o código da main.
 */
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


const GOLDEN = path.join(__dirname, "fixtures", "profile-prompt-golden.json");
const CASES: Array<[string, Partial<V2AgentConfig>]> = [
  ["sem perfil", {}],
  ["support", { conversationProfile: "support" }],
  ["sales", { conversationProfile: "sales" }],
  ["collections", { conversationProfile: "collections" }],
  ["aftercare com memória própria", { conversationProfile: "aftercare", personMemory: [{ key: "pedido", label: "Número do pedido" }] }],
  ["collections com memória própria", { conversationProfile: "collections", personMemory: [{ key: "pedido", label: "Número do pedido" }] }],
  ["aftercare sem memória (novo)", { conversationProfile: "aftercare" }],
  ["sales com memória própria e balões", { conversationProfile: "sales", personMemory: [{ key: "pedido", label: "Número do pedido" }], replyBubbles: "split" }],
];

async function promptOf(overrides: Partial<V2AgentConfig>): Promise<string> {
  (generateWithTools as ReturnType<typeof vi.fn>).mockResolvedValue({ text: JSON.stringify({ reply: "ok", actions: [] }), inputTokens: 1, outputTokens: 1, toolCalls: [], steps: 1 });
  const config = baseConfig(overrides);
  const result = await callV2LLM({
    agentId: "agent-1",
    config,
    context: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
    userMessage: "oi",
    stage: "active",
    previousMessages: [{ role: "assistant", content: "Posso ajudar com mais alguma coisa nesse tema?" }],
    collectedVariables: { motivo: "teste" },
  } as never);
  return result.systemPrompt;
}

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

describe("igualdade do prompt por perfil (golden da main)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-09T15:00:00-03:00"));
  });
  afterEach(() => vi.useRealTimers());

  if (process.env.WRITE_PROFILE_GOLDEN === "1") {
    it("grava o golden", async () => {
      const out: Record<string, string> = {};
      for (const [name, o] of CASES) out[name] = sha(await promptOf(o));
      fs.writeFileSync(GOLDEN, JSON.stringify(out, null, 2) + "\n");
    });
    return;
  }

  const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8")) as Record<string, string>;
  it("aftercare sem memória não promete memória; com memória mantém a frase", async () => {
    const without = await promptOf({ conversationProfile: "aftercare" });
    expect(without).not.toContain("não fazer repetir a história");
    expect(without).toContain("acolha reclamação antes de resolver");
    const withMemory = await promptOf({ conversationProfile: "aftercare", personMemory: [{ key: "pedido", label: "Número do pedido" }] });
    expect(withMemory).toContain("não fazer repetir a história");
  });

  for (const [name, o] of CASES) {
    it(`prompt igual ao da main: ${name}`, async () => {
      expect(sha(await promptOf(o))).toBe(golden[name]);
    });
  }
});
