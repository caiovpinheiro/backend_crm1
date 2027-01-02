/**
 * Turno aberto pelo clique no botão do cartão: o documento que o sistema enviou depois do
 * clique entra como fato, o clique não se repete no histórico e o agente responde.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, sent: [] as string[], main: [] as Array<{ system: string; messages: Array<{ role: string; content: string }> }>, facts: "", queries: [] as Array<Record<string, any>>, checkpoint: null as null | Record<string, unknown>, note: "" }));

vi.mock("../merge", () => ({ checkpointBeforeSend: async () => h.checkpoint ?? { kind: "keep", reason: "none_waiting", situation: "clean" } }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: { findMany: async (q: any) => { h.queries.push(q); if (q.where.isPrivate === true) return q.where.senderName && h.note ? [{ content: h.note }] : []; return [...h.rows]; }, findFirst: async () => null },
    note: { findMany: async () => [] },
    aIV2ScheduledSend: { findMany: async () => [] },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/money", async (orig) => ({ ...(await orig<object>()), orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }) }));
vi.mock("@/services/ai/agent-key", () => ({ getAgentApiKey: async () => "k", getAgentChatKey: async () => "k" }));
vi.mock("@/services/ai-v2/action-policy", () => ({ allowedFlowIdsFor: () => [], schedulingGuideOptions: () => null, writableFieldsForGuide: () => [] }));
vi.mock("@/services/ai-v2/cost-guard", () => ({ checkV2CostCap: async () => ({ allowed: true }) }));
vi.mock("@/services/ai-v2/llm", () => ({ actionStageNames: async () => [], buildV2ToolSet: () => ({ tools: {} }), currentDateLine: () => "", describeAllowedFlows: async () => [], emojiInstruction: () => "" }));
vi.mock("@/services/ai-v2/tools", () => ({ listV2ProductsByPrice: async () => ({}) }));
vi.mock("@/services/ai-v2/state", () => ({ getV2ConversationState: async () => null, upsertV2ConversationState: async () => undefined }));
vi.mock("@/services/ai-v2/agent-task", () => ({ createAgentTask: async () => ({}) }));
vi.mock("@/services/ai-v2/log", () => ({ logV2Turn: async () => undefined }));
vi.mock("../switch", () => ({ hasTag: async () => false }));
vi.mock("../price", async (orig) => ({ ...(await orig<object>()), loadIndividualPrices: async () => new Map() }));
vi.mock("@/services/ai-v2/agenda", async (orig) => ({ ...(await orig<object>()), agendaTimezone: () => "UTC", isOptOut: () => false }));
vi.mock("@/services/outbound-messaging", () => ({ createInternalNoteOnConversation: async () => ({ ok: true }) }));
vi.mock("@/services/ai-v2/actions", () => ({
  v2HumanBehavior: () => ({}),
  executeV2Actions: async () => ({ results: [] }),
  sendV2TextMessage: async (x: any) => { h.sent.push(x.text); return { sent: true }; },
}));
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: async (args: any) => {
    if (String(args.system).startsWith("Você confere uma mensagem")) { h.facts = String(args.messages.at(-1).content); return { text: "OK", inputTokens: 1, outputTokens: 1 }; }
    h.main.push({ system: args.system, messages: args.messages });
    return { text: "Enviei o arquivo. Quer seguir?", inputTokens: 1, outputTokens: 1 };
  },
}));

import { runGatewayTurn } from "../turn";

const args = (on = true, over: Record<string, unknown> = {}) => ({
  orgId: "o", conversationId: "c", contactId: "p", channel: "meta", userMessage: "Ver arquivo", messageIds: ["clique"],
  agent: { userId: "u", configId: "g" }, config: { globalRules: [], themes: [], tone: "", emojis: "", model: "m", ...(on ? { productPolicy: { enabled: false, replyAfterCardButton: true } } : {}) },
  context: {}, actionCtx: { autonomyMode: "AUTONOMOUS" }, stopTag: "parar", ownsTurn: async () => true, ...over,
}) as never;
const click = { id: "clique", direction: "in", messageType: "interactive", authorType: "human", content: "Ver arquivo", createdAt: new Date(3000) };
const card = { id: "cartao", direction: "out", messageType: "interactive", authorType: "bot", aiAgentUserId: "u", senderName: "Agente", content: "Cartão", createdAt: new Date(2000) };
const doc = { id: "doc", direction: "out", messageType: "document", authorType: "bot", aiAgentUserId: null, senderName: "Sistema", content: "arquivo.pdf", createdAt: new Date(4000) };

beforeEach(() => Object.assign(h, { rows: [], sent: [], main: [], facts: "", queries: [], checkpoint: null }));

describe("gateway: clique no botão do cartão", () => {
  it("responde, com o documento como fato e o clique uma vez só", async () => {
    h.rows = [doc, click, card];
    const out = await runGatewayTurn(args());
    expect(out.sentReply).toBe("Enviei o arquivo. Quer seguir?");
    expect(h.sent).toHaveLength(1);
    expect(h.main[0].messages.map((m) => m.content)).toEqual(["Cartão", "Ver arquivo"]);
    expect(h.main[0].system).toContain("arquivo.pdf");
    expect(h.facts).toContain("envio de documento pelo sistema");
  });
  it("toque sem resultado: o fato da nota interna entra no contexto do agente", async () => {
    h.rows = [click, card];
    h.note = "Botão do cartão sem resultado: a pessoa tocou no botão \"Ver arquivo\" do cartão e o documento não pôde ser entregue.";
    await runGatewayTurn(args());
    expect(h.main[0].system).toContain("o documento não pôde ser entregue");
    expect(h.main[0].system).toContain("não diga que enviou");
    expect(h.main[0].messages.map((m) => m.content)).toEqual(["Cartão", "Ver arquivo"]);
    h.note = "Botão do cartão sem resultado: a pessoa tocou no botão \"Ver arquivo\" do cartão e o envio do documento não foi confirmado.";
    h.main = [];
    await runGatewayTurn(args());
    expect(h.main[0].system).toContain("não afirme que enviou nem que não chegou, e não prometa reenvio");
    expect(h.main[0].system).not.toContain("Nada foi enviado");
    h.note = "";
    h.main = [];
    await runGatewayTurn(args());
    expect(h.main[0].system).not.toContain("o documento não pôde");
  });
  it("mensagem anterior do cliente ainda sem resposta continua no histórico", async () => {
    h.rows = [doc, click, { ...click, id: "antes", messageType: "text", content: "quanto custa?", createdAt: new Date(2500) }, card];
    await runGatewayTurn(args());
    expect(h.main[0].messages.map((m) => m.content)).toEqual(["Cartão", "quanto custa?", "Ver arquivo"]);
  });
  it("clique absorvido por um turno em andamento: a redação nova recebe o documento como fato (só com a opção)", async () => {
    for (const on of [true, false]) {
      Object.assign(h, { main: [], queries: [] });
      h.rows = [doc, click, { ...click, id: "antes", messageType: "text", content: "oi, tudo bem?", createdAt: new Date(2500) }, card];
      h.checkpoint = { kind: "redo_all", situation: "clean", absorbedTurnIds: ["t2"], absorbedMessageIds: ["clique"], absorbedText: "Ver arquivo", mergedUserMessage: "oi, tudo bem?\nVer arquivo" };
      await runGatewayTurn(args(on, { turnId: "t1", userMessage: "oi, tudo bem?", messageIds: ["antes"] }));
      expect(h.main).toHaveLength(2);
      expect(h.main[0].system).not.toContain("arquivo.pdf");
      expect(h.main[1].system.includes("arquivo.pdf")).toBe(on);
      expect(h.facts.includes("envio de documento pelo sistema")).toBe(on);
    }
  });
  it("(C) opção desligada, turno só com um botão comum: consulta, histórico e contexto de sempre", async () => {
    const sim = { ...click, content: "Sim" };
    h.rows = [doc, { ...click, id: "pm", createdAt: new Date(3500) }, sim, card];
    await runGatewayTurn(args(false, { userMessage: "Sim" }));
    expect(h.main[0].messages.map((m) => m.content)).toEqual(["Cartão", "Sim", "Ver arquivo", "arquivo.pdf", "Sim"]);
    expect(h.main[0].system).not.toContain("arquivo.pdf");
    expect(h.facts).not.toContain("envio de documento pelo sistema");
    expect(h.queries.find((q) => q.take === 30)?.select).toEqual({ direction: true, content: true, createdAt: true });
  });
  it("documento de automação: histórico e contexto como sempre", async () => {
    h.rows = [{ ...doc, senderName: "Automação" }, click, card];
    await runGatewayTurn(args());
    expect(h.main[0].messages.map((m) => m.content)).toEqual(["Cartão", "Ver arquivo", "arquivo.pdf", "Ver arquivo"]);
    expect(h.main[0].system).not.toContain("arquivo.pdf");
  });
});
