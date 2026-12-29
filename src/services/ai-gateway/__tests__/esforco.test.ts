/**
 * Esforço de raciocínio por agente: só a chamada que conversa com a pessoa usa
 * o valor configurado; conferências e reescritas de segurança ficam no padrão.
 * Modelo, banco e envio são simulados.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ calls: [] as Array<{ kind: string; effort: unknown; has: boolean }> }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: { findMany: async () => [], findFirst: async () => null },
    note: { findMany: async () => [] },
    aIV2ScheduledSend: { findMany: async () => [] },
    deal: { findFirst: async () => null },
    tag: { upsert: async () => ({}) },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/money", async (orig) => ({ ...(await orig<object>()), orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }) }));
vi.mock("@/services/ai/agent-key", () => ({ getAgentApiKey: async () => "k", getAgentChatKey: async (_id: string, _model: string, openaiKey?: string) => openaiKey ?? "k" }));
vi.mock("@/services/ai-v2/action-policy", () => ({ allowedFlowIdsFor: () => [], schedulingGuideOptions: () => null, writableFieldsForGuide: () => [] }));
vi.mock("@/services/ai-v2/cost-guard", () => ({ checkV2CostCap: async () => ({ allowed: true }) }));
vi.mock("@/services/ai-v2/llm", () => ({ actionStageNames: async () => [], buildV2ToolSet: () => ({ tools: {} }), currentDateLine: () => "", describeAllowedFlows: async () => [], emojiInstruction: () => "" }));
vi.mock("@/services/ai-v2/tools", () => ({ listV2ProductsByPrice: async () => ({}) }));
vi.mock("@/services/ai-v2/state", () => ({ upsertV2ConversationState: async () => undefined }));
vi.mock("@/services/ai-v2/agent-task", () => ({ createAgentTask: async () => ({}) }));
vi.mock("@/services/ai-v2/log", () => ({ logV2Turn: async () => undefined }));
vi.mock("../switch", () => ({ hasTag: async () => false }));
vi.mock("../price", async (orig) => ({ ...(await orig<object>()), loadIndividualPrices: async () => new Map() }));
vi.mock("@/services/ai-v2/agenda", async (orig) => ({ ...(await orig<object>()), agendaTimezone: () => "UTC", isOptOut: () => false }));
vi.mock("@/services/outbound-messaging", () => ({ createInternalNoteOnConversation: async () => ({ ok: true }) }));
vi.mock("@/services/ai-v2/actions", () => ({
  v2HumanBehavior: () => ({}),
  executeV2Actions: async (acts: any[]) => ({ results: acts.map((action) => ({ action, ok: true })) }),
  sendV2TextMessage: async () => ({ sent: true }),
}));
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: async (args: any) => {
    const system = String(args.system);
    const last = String(args.messages.at(-1)?.content ?? "");
    const kind = system.startsWith("Você confere") ? "conferencia" : last.startsWith("[sistema]") ? "reescrita" : "principal";
    h.calls.push({ kind, effort: args.reasoningEffort, has: "reasoningEffort" in args });
    const base = { inputTokens: 1, outputTokens: 1 };
    if (system.startsWith("Você confere uma mensagem de atendimento antes do envio")) {
      const msg = last.slice(last.indexOf("Mensagem a conferir:\n") + "Mensagem a conferir:\n".length);
      return { ...base, text: /avisei/i.test(msg) ? msg : "OK" };
    }
    if (kind === "conferencia") return { ...base, text: "NAO" };
    return { ...base, text: kind === "principal" ? "Avisei a equipe agora mesmo." : "Posso ajudar com outra coisa?" };
  },
}));

import { runGatewayTurn } from "../turn";

const args = (cfg: Record<string, unknown>) => ({
  orgId: "o", conversationId: "c", contactId: "p", turnId: "t", channel: "meta", userMessage: "vocês avisaram?",
  agent: { userId: "u", configId: "g" }, config: { globalRules: [], themes: [], tone: "", emojis: "", model: "m", ...cfg },
  context: {}, actionCtx: { autonomyMode: "AUTONOMOUS" }, stopTag: "parar", ownsTurn: async () => true,
}) as never;

beforeEach(() => { h.calls = []; });

describe("esforço de raciocínio no turno do gateway", () => {
  it("com 'medium', a chamada principal recebe medium e as auxiliares não recebem o campo", async () => {
    await runGatewayTurn(args({ reasoningEffort: "medium" }));
    const main = h.calls.filter((c) => c.kind === "principal");
    const aux = h.calls.filter((c) => c.kind !== "principal");
    expect(main).toHaveLength(1);
    expect(main[0].effort).toBe("medium");
    expect(new Set(aux.map((c) => c.kind))).toEqual(new Set(["conferencia", "reescrita"]));
    expect(aux.filter((c) => c.has)).toEqual([]);
  });

  it("sem o campo, nenhuma chamada leva esforço", async () => {
    await runGatewayTurn(args({}));
    expect(h.calls.length).toBeGreaterThan(1);
    expect(h.calls.filter((c) => c.has)).toEqual([]);
  });
});
