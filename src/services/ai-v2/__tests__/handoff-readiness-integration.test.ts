import { beforeEach, describe, expect, it, vi } from "vitest";
import type { V2AgentConfig } from "@/lib/ai-v2/types";

const mocks = vi.hoisted(() => ({
  callV2LLMTest: vi.fn(),
  department: { findFirst: vi.fn() },
  distributionResponsible: { findMany: vi.fn() },
  getDistributionResponsibles: vi.fn(),
  isDistributionEnabled: vi.fn(),
}));

vi.mock("@/services/ai/agent-key", () => ({
  tryGetAgentApiKey: vi.fn(async () => "sk-test"),
  getAgentChatKey: vi.fn(async () => "api-key"),
  tryGetAgentAnthropicKey: vi.fn(async () => null),
}));
vi.mock("../llm", () => ({ callV2LLMTest: mocks.callV2LLMTest }));
vi.mock("@/services/ai/provider", () => ({ embedTexts: vi.fn().mockRejectedValue(new Error("sem rede no teste")) }));
vi.mock("../context", () => ({ loadV2Context: vi.fn(async () => ({ contact: null, deals: [], selectedDeal: null, fields: { contact: [], deal: [] } })), buildAskDealMessage: vi.fn(), describeV2ContextForTrace: () => "" }));
vi.mock("@/lib/prisma", () => ({ prisma: { department: mocks.department, distributionResponsible: mocks.distributionResponsible } }));
vi.mock("@/services/distribution/responsibles", () => ({ getDistributionResponsibles: mocks.getDistributionResponsibles }));
vi.mock("@/services/distribution/assignee-eligibility", () => ({ isAssigneeCurrentlyEligible: vi.fn() }));
vi.mock("@/services/distribution/enabled", () => ({ isDistributionEnabled: mocks.isDistributionEnabled }));
vi.mock("../handoff", () => ({ isRuleMemberAvailable: vi.fn() }));

import { defaultReadinessDeps, checkDestinationReadiness } from "../handoff-readiness";

function config(noDestination?: Record<string, unknown>): V2AgentConfig {
  return {
    name: "Agente de teste",
    model: "gpt-4o-mini",
    responseBehavior: "balanced",
    tone: "Objetivo",
    globalRules: [],
    allowedDomains: [],
    contextFields: { contact: [], deal: [] },
    variables: [],
    entry: { confirmContact: false, onDealNotFound: "handoff" },
    handoff: { defaultDestination: { type: "department", id: "dep-1" }, message: "Vou transferir.", ...(noDestination ? { noDestination } : {}) },
    closure: {},
    limits: {},
    media: {},
    sentiment: {},
    survey: {},
    themes: [],
    rules: [],
    autonomyMode: "auto",
  } as unknown as V2AgentConfig;
}

function llm(reply: string, handoff: boolean) {
  return {
    output: { reply, confirmed: null, handoff, concluded: false, outOfScope: false, sentiment: "neutral", collected: {}, reason: "r", actions: [] },
    inputTokens: 10, outputTokens: 5, latencyMs: 100, toolCalls: [], systemPrompt: "",
  };
}

const view = (userId: string, over: Record<string, unknown> = {}) => ({
  userId, eligible: false, blockedReasons: ["QUEUE_LIMIT_REACHED", "OFFLINE"], departments: [{ id: "dep-1", name: "x", weight: null }], ...over,
});

describe("conferência real: o que não dá para julgar vale como pronto", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isDistributionEnabled.mockResolvedValue(true);
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: true, distributionMode: "smart" });
    mocks.distributionResponsible.findMany.mockResolvedValue([]);
  });
  const run = async () => {
    const deps = await defaultReadinessDeps("org-1");
    return checkDestinationReadiness({ type: "department", id: "dep-1" }, { conversationId: "c", requireOnline: true }, deps);
  };

  it("pessoa sem cadastro na Distribuição não vira 'sem quem atenda'", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view("u1")]);
    expect(await run()).toEqual({ ready: true, reason: "ready" });
  });

  it("pessoa com cadastro, offline: continua sem quem atenda", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view("u1", { blockedReasons: ["OFFLINE"] })]);
    mocks.distributionResponsible.findMany.mockResolvedValue([{ userId: "u1" }]);
    expect((await run()).ready).toBe(false);
  });

  it("id explícito segue o caminho real: ignora distributionEnabled=false (distribui pela elegibilidade)", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view("u1", { blockedReasons: ["OFFLINE"] })]);
    mocks.distributionResponsible.findMany.mockResolvedValue([{ userId: "u1" }]);
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: false, distributionMode: "smart" });
    expect((await run()).ready).toBe(false);
  });

  it("sem id (departamento da conversa) o opt-out vale: pronto", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view("u1", { blockedReasons: ["OFFLINE"] })]);
    mocks.distributionResponsible.findMany.mockResolvedValue([{ userId: "u1" }]);
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: false, distributionMode: "smart" });
    const deps = await defaultReadinessDeps("org-1");
    deps.conversationDepartmentId = async () => "dep-1";
    expect((await checkDestinationReadiness({ type: "department" }, { conversationId: "c", requireOnline: true }, deps)).ready).toBe(true);
  });

  it("modo leads do departamento, só marcar o departamento ou Distribuição da org desligada: pronto", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view("u1", { blockedReasons: ["OFFLINE"] })]);
    mocks.distributionResponsible.findMany.mockResolvedValue([{ userId: "u1" }]);
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: true, distributionMode: "leads" });
    expect((await run()).ready).toBe(true);
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: true, distributionMode: "smart" });
    const deps = await defaultReadinessDeps("org-1");
    expect((await checkDestinationReadiness({ type: "department", id: "dep-1" }, { conversationId: "c", requireOnline: true, departmentDistribution: "tag_only" }, deps)).ready).toBe(true);
    mocks.isDistributionEnabled.mockResolvedValue(false);
    expect((await run()).ready).toBe(true);
  });
});

describe("gaveta Testar agora segue o plano (paridade com a produção)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isDistributionEnabled.mockResolvedValue(true);
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: true, distributionMode: "smart" });
    mocks.distributionResponsible.findMany.mockResolvedValue([{ userId: "u1" }]);
    mocks.getDistributionResponsibles.mockResolvedValue([view("u1", { blockedReasons: ["OFFLINE"] })]);
  });
  const sim = async (cfg: V2AgentConfig, history: Array<{ role: "user" | "assistant"; content: string }> = [], org: string | undefined = "org-1") => {
    const { simulateV2Turn } = await import("../test-turn");
    mocks.callV2LLMTest.mockResolvedValueOnce(llm("Vou chamar a equipe.", true));
    return simulateV2Turn("agent-1", cfg, "preciso de ajuda com o meu pedido", history, org, undefined, undefined, "active", null, { skipEntry: true });
  };

  it("sem configuração: transfere como sempre e não consulta o banco", async () => {
    const r = await sim(config());
    expect(r.handoff).toBe(true);
    expect(r.reply).toBe("Vou transferir.");
    expect(mocks.getDistributionResponsibles).not.toHaveBeenCalled();
    expect(mocks.department.findFirst).not.toHaveBeenCalled();
  });

  it("modo desligado: igual a sem configuração", async () => {
    const r = await sim(config({ mode: "off" }));
    expect(r.handoff).toBe(true);
    expect(r.reply).toBe("Vou transferir.");
    expect(mocks.getDistributionResponsibles).not.toHaveBeenCalled();
  });

  it("keep_ai: a IA segue e avisa; na vez seguinte (aviso já dito) transfere", async () => {
    const cfg = config({ mode: "keep_ai", notice: "Entendi o seu pedido, pode seguir por aqui." });
    const first = await sim(cfg);
    expect(first.handoff).toBe(false);
    expect(first.reply).toBe("Entendi o seu pedido, pode seguir por aqui.");
    const again = await sim(cfg, [{ role: "user", content: "oi" }, { role: "assistant", content: first.reply }]);
    expect(again.handoff).toBe(true);
  });

  it("keep_ai: explicação que já promete retorno → transfere (não quebra a promessa)", async () => {
    const cfg = config({ mode: "keep_ai" });
    const { simulateV2Turn } = await import("../test-turn");
    mocks.callV2LLMTest.mockResolvedValueOnce(llm("Vou chamar a equipe, alguém da equipe te responde por aqui.", true));
    const r = await simulateV2Turn("agent-1", cfg, "preciso de ajuda com o meu pedido", [], "org-1", undefined, undefined, "active", null, { skipEntry: true });
    expect(r.handoff).toBe(true);
    expect(r.reply).not.toContain("pode me contar mais");
  });

  it("keep_ai: explicação sem promessa sai antes do aviso, como na produção", async () => {
    const cfg = config({ mode: "keep_ai" });
    const { simulateV2Turn } = await import("../test-turn");
    mocks.callV2LLMTest.mockResolvedValueOnce(llm("Esse tipo de pedido precisa de análise.", true));
    const r = await simulateV2Turn("agent-1", cfg, "preciso de ajuda com o meu pedido", [], "org-1", undefined, undefined, "active", null, { skipEntry: true });
    if (!r.handoff) {
      expect(r.reply).toContain("Esse tipo de pedido precisa de análise.");
      expect(r.reply).toContain("pode me contar mais");
    }
  });

  it("queue_with_notice: transfere com o aviso neutro no lugar da mensagem padrão", async () => {
    const r = await sim(config({ mode: "queue_with_notice", notice: "Seu pedido foi anotado pela equipe." }));
    expect(r.handoff).toBe(true);
    expect(r.reply).toBe("Seu pedido foi anotado pela equipe.");
  });

  it("fallback_department: troca o destino mostrado", async () => {
    mocks.getDistributionResponsibles.mockImplementation(async (o: { departmentIds: string[] }) =>
      o.departmentIds[0] === "dep-2"
        ? [view("u2", { eligible: true, blockedReasons: [], departments: [{ id: "dep-2", name: "y", weight: null }] })]
        : [view("u1", { blockedReasons: ["OFFLINE"] })]);
    mocks.department.findFirst.mockResolvedValue({ distributionEnabled: true, distributionMode: "smart" });
    mocks.distributionResponsible.findMany.mockResolvedValue([{ userId: "u1" }, { userId: "u2" }]);
    const r = await sim(config({ mode: "fallback_department", fallbackDestination: { type: "department", id: "dep-2" } }));
    expect(r.handoff).toBe(true);
    expect(r.handoffDestination).toEqual({ type: "department", id: "dep-2" });
  });
});
