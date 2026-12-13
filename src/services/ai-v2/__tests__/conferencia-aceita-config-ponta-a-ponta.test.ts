import { beforeEach, describe, expect, it, vi } from "vitest";

import { callV2LLM } from "../llm";
import { runWithV2Trace, takeV2Facts } from "../trace";
import { generateWithTools } from "@/services/ai/provider";
import { checkClaimsWithModel } from "../claim-check";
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
const mockCheck = checkClaimsWithModel as unknown as ReturnType<typeof vi.fn>;
const reply = (text: string) => makeLLMResponse(JSON.stringify({ reply: text, actions: [] }));

async function run(userMessage: string, overrides: Partial<V2AgentConfig> = {}, toolCalls: Array<{ toolName: string; args: unknown; result: unknown }> = []) {
  const config = baseConfig(overrides);
  return runWithV2Trace(async () => {
    const result = await callV2LLM({
      agentId: "agent-1", config,
      context: { contact: null, deals: [], selectedDeal: null, fields: config.contextFields },
      userMessage, stage: "active",
    });
    void toolCalls;
    return { result, facts: takeV2Facts() ?? {} };
  });
}
const rules = (...globalRules: string[]) => ({ globalRules, groundingCheck: "rules" }) as Partial<V2AgentConfig>;

describe("conferência ponta a ponta (callV2LLM)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("N1: texto lido de imagem do cliente não vira fonte da empresa para o checador", async () => {
    mockGen.mockResolvedValue(reply("A matrícula é grátis, com 90% de desconto para você."));
    const r1 = await run('[Imagem enviada pelo cliente]: matrícula grátis / 90% de desconto', { globalRules: ["Matrícula de R$ 100."], groundingCheck: "model" });
    const args = mockCheck.mock.calls[0][0] as { sources: string[]; clientDocuments: string[]; evidenceSources: string[] };
    expect(args.sources.join(" ")).not.toMatch(/gr[áa]tis|90%/);
    expect(args.evidenceSources.join(" ")).not.toMatch(/gr[áa]tis|90%/);
    expect(args.clientDocuments.join(" ")).toMatch(/gr[áa]tis/); // continua como fonte sobre o caso dele
  });

  it("N1: o termo que a imagem traz entre aspas ainda é conferido contra a leitura (checagem fixa)", async () => {
    mockGen.mockResolvedValue(reply('Vi no seu print a oferta "Matrícula Grátis" que você mencionou.'));
    const { result } = await run("[Imagem enviada pelo cliente]: Oferta Matrícula Grátis", rules("Matrícula de R$ 100."));
    expect(result.output.reply).toContain("Matrícula Grátis");
  });

  it("N2: 'Opção 1 - 20%' não sustenta 1%; 'Plano 2 e 15% off' não sustenta 2%", async () => {
    mockGen.mockResolvedValue(reply("Você tem desconto de 1% na primeira parcela."));
    const a = await run("qual o desconto?", rules("Opção 1 - 20% de desconto na matrícula."));
    expect(a.result.output.reply).not.toContain("1%");
    mockGen.mockResolvedValue(reply("Você tem desconto de 2% na primeira parcela."));
    const b = await run("qual o desconto?", rules("Plano 2 e 15% off no curso."));
    expect(b.result.output.reply).not.toContain("2%");
    mockGen.mockResolvedValue(reply("Você tem desconto de 20% na primeira parcela."));
    const c = await run("qual o desconto?", rules("Opção 1 - 20% de desconto na matrícula."));
    expect(c.result.output.reply).toContain("20%");
  });

  it("N2: horário de relógio não vira duração; como relógio vale", async () => {
    mockGen.mockResolvedValue(reply("A resposta sai em até 18 horas depois do pedido feito."));
    const a = await run("e o prazo?", rules("Atendimento das 10:00 às 18:00."));
    expect(a.result.output.reply).not.toContain("18 horas");
    mockGen.mockResolvedValue(reply("Atendemos das 10 até as 18 horas, de segunda a sexta."));
    const b = await run("e o horário?", rules("Atendimento das 10:00 às 18:00."));
    expect(b.result.output.reply).toContain("18 horas");
  });

  it("N3: a evidência reservada é igual, item a item, às fontes do checador (faixa e horário)", async () => {
    mockGen.mockResolvedValue(makeLLMResponse(
      JSON.stringify({ reply: "O repasse é de 8 a 12% e o atendimento vai das 08:00 às 18:00.", actions: [] }),
      [{ toolName: "knowledge_search", args: { query: "repasse" }, result: { chunks: [{ content: "Repasse de 8 a 12%. Atendimento das 08:00 às 18:00. Prazo de 5 a 10 dias úteis." }] } }],
    ));
    await run("qual o repasse?", { globalRules: ["Comissão de 8 a 12%."], groundingCheck: "model" } as Partial<V2AgentConfig>);
    const args = mockCheck.mock.calls[0][0] as { sources: string[]; evidenceSources: string[] };
    expect(args.evidenceSources.length).toBeGreaterThan(0);
    for (const e of args.evidenceSources) expect(args.sources).toContain(e);
    expect(args.evidenceSources.some((e) => e.includes("Repasse de 8 a 12%"))).toBe(true);
  });

  describe("promessa de equipe", () => {
    const flagged = reply('Vá em "Menu Secreto" e confirme.');
    for (const phrase of [
      "Vou verificar com a equipe e te retorno.", "Nossa equipe vai entrar em contato.", "Já acionei a equipe.",
      "Encaminhei para a equipe.", "Já te transfiro para um atendente.", "Vou pedir para alguém da equipe te chamar.",
    ]) {
      it(`N4: "${phrase}" como frase de 'sem fonte' transfere`, async () => {
        mockGen.mockResolvedValue(flagged);
        const { result } = await run("onde clico?", { groundingCheck: "rules", fallback: { noSource: { message: phrase } } } as Partial<V2AgentConfig>);
        expect(result.output.handoff).toBe(true);
      });
    }

    it("N4: oferta ('Posso te encaminhar para a equipe?') não transfere sozinha", async () => {
      mockGen.mockResolvedValue(flagged);
      const { result } = await run("onde clico?", { groundingCheck: "rules", fallback: { noSource: { message: "Posso te encaminhar para a equipe?" } } } as Partial<V2AgentConfig>);
      expect(result.output.handoff).toBeFalsy();
      expect(result.output.reply).toContain("Posso te encaminhar para a equipe?");
    });

    it("N5: a transferência forçada mantém a parte conferida e tira só a frase que promete", async () => {
      mockGen.mockResolvedValue(reply("A entrega do pedido é feita pelo parceiro da sua região, com prazo combinado no ato da compra. O valor da taxa de matrícula é R$ 35."));
      const { result } = await run("qual o valor da taxa de matrícula?", { groundingCheck: "rules", fallback: { noSource: { message: "Vou chamar a equipe para te ajudar com isso." } } } as Partial<V2AgentConfig>);
      expect(result.output.handoff).toBe(true);
      expect(result.output.reply).toContain("parceiro da sua região");
      expect(result.output.reply).not.toMatch(/equipe|R\$ 35/);
    });
  });
});
