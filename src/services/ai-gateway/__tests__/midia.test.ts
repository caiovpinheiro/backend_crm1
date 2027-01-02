/**
 * Mídia no gateway: mensagem absorvida durante o turno, histórico do turno seguinte e pedido de parar.
 * Só vale com `readMedia` (o motor decide pela configuração do agente).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, sent: [] as string[], main: [] as Array<{ system: string; messages: Array<{ role: string; content: string }> }>, facts: "", queries: [] as Array<Record<string, any>>, checkpoint: null as null | Record<string, unknown>, note: "", saved: [] as Array<{ messageId: string; text: string }>, textQueries: 0, read: vi.fn() }));

vi.mock("../merge", () => ({ checkpointBeforeSend: async () => h.checkpoint ?? { kind: "keep", reason: "none_waiting", situation: "clean" } }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: { findMany: async (q: any) => { h.queries.push(q); if (q.where.isPrivate === true) return q.where.senderName && h.note ? [{ content: h.note }] : []; return [...h.rows]; }, findFirst: async () => null },
    note: { findMany: async () => [] },
    aIV2ScheduledSend: { findMany: async () => [] },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { $queryRawUnsafe: async () => { h.textQueries += 1; return h.saved; } } }));
vi.mock("@/services/ai-v2/media-turn", () => ({ readTurnMedia: h.read }));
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
vi.mock("@/services/ai-v2/agenda", async (orig) => ({ ...(await orig<object>()), agendaTimezone: () => "UTC" }));
vi.mock("@/services/outbound-messaging", () => ({ createInternalNoteOnConversation: async () => ({ ok: true }) }));
vi.mock("@/services/ai-v2/actions", () => ({
  v2HumanBehavior: () => ({}),
  executeV2Actions: async () => ({ results: [] }),
  sendV2TextMessage: async (x: any) => { h.sent.push(x.text); return { sent: true }; },
}));
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: async (args: any) => {
    if (String(args.system).startsWith("Você confere uma mensagem")) { h.facts = String(args.messages.at(-1).content); return { text: "OK", inputTokens: 1, outputTokens: 1 }; }
    h.main.push({ system: args.system, messages: [...args.messages] });
    return { text: "Enviei o arquivo. Quer seguir?", inputTokens: 1, outputTokens: 1 };
  },
}));

import { runGatewayTurn } from "../turn";

const AUDIO = "[Áudio do cliente, transcrito]: conteúdo falado";
const STOP_LINE = "A última mensagem traz um termo";
const args = (over: Record<string, unknown> = {}) => ({
  orgId: "o", conversationId: "c", contactId: "p", channel: "meta", userMessage: "linha escrita", messageIds: ["m1"],
  agent: { userId: "u", configId: "g" }, config: { globalRules: [], themes: [], tone: "", emojis: "", model: "m", autoSend: { optOutTerms: ["cessar envio"] } },
  context: {}, actionCtx: { autonomyMode: "AUTONOMOUS" }, stopTag: "parar", ownsTurn: async () => true, ...over,
}) as never;
const inbound = (id: string, messageType: string, content: string, at: number) => ({ id, direction: "in", messageType, content, createdAt: new Date(at) });
const history = () => [
  { id: "r", direction: "out", messageType: "text", content: "resposta", createdAt: new Date(2000) },
  inbound("a1", "ptt", "[Áudio]", 1000),
];

beforeEach(() => {
  Object.assign(h, { rows: [], sent: [], main: [], facts: "", queries: [], checkpoint: null, saved: [], textQueries: 0 });
  h.read.mockReset();
  h.read.mockResolvedValue({ userMessage: AUDIO, understood: 1, failed: 0 });
});

describe("gateway: mídia", () => {
  it("áudio absorvido: a nova redação recebe a transcrição (redo_all e rewrite)", async () => {
    for (const kind of ["redo_all", "rewrite"]) {
      h.main = [];
      h.checkpoint = { kind, situation: kind === "redo_all" ? "clean" : "executed_unsent", absorbedTurnIds: ["t2"], absorbedMessageIds: ["m2"], absorbedText: "[Áudio]", mergedUserMessage: "linha escrita\n[Áudio]" };
      await runGatewayTurn(args({ turnId: "t1", readMedia: true }));
      expect(h.read).toHaveBeenLastCalledWith(expect.objectContaining({ userMessage: "[Áudio]", messageIds: ["m2"] }));
      expect(h.main).toHaveLength(2);
      const last = h.main[1].messages.map((m) => m.content);
      expect(last.join("\n")).toContain(`linha escrita\n${AUDIO}`);
      expect(last.join("\n")).not.toContain("[Áudio]\n");
      expect(last.some((c) => c.includes('"[Áudio]"'))).toBe(false);
      if (kind === "rewrite") expect(last.at(-1)).toContain(`A pessoa escreveu mais enquanto você respondia: "${AUDIO}"`);
    }
    // Leitura sem resultado: o texto de sempre.
    h.main = [];
    h.checkpoint = { ...h.checkpoint, kind: "redo_all", situation: "clean" };
    h.read.mockResolvedValue({ userMessage: "[Áudio]", understood: 0, failed: 1 });
    await runGatewayTurn(args({ turnId: "t1", readMedia: true }));
    expect(h.main[1].messages.at(-1)!.content).toBe("linha escrita\n[Áudio]");
  });

  it("turno seguinte: o histórico traz a transcrição, não \"[Áudio]\"", async () => {
    h.rows = history();
    h.saved = [{ messageId: "a1", text: "conteúdo falado" }];
    await runGatewayTurn(args({ readMedia: true }));
    expect(h.main[0].messages.map((m) => m.content)).toEqual([AUDIO, "resposta", "linha escrita"]);
  });

  it("sem readMedia: consulta e histórico de sempre", async () => {
    h.rows = history();
    h.saved = [{ messageId: "a1", text: "conteúdo falado" }];
    h.checkpoint = { kind: "redo_all", situation: "clean", absorbedTurnIds: ["t2"], absorbedMessageIds: ["m2"], absorbedText: "[Áudio]", mergedUserMessage: "linha escrita\n[Áudio]" };
    await runGatewayTurn(args({ turnId: "t1" }));
    expect(h.queries.find((q) => q.take === 30)?.select).toEqual({ direction: true, content: true, createdAt: true });
    expect(h.main[0].messages.map((m) => m.content)).toEqual(["[Áudio]", "resposta", "linha escrita"]);
    expect(h.main[1].messages.at(-1)!.content).toBe("linha escrita\n[Áudio]");
    expect(h.textQueries).toBe(0);
    expect(h.read).not.toHaveBeenCalled();
  });

  it("parar dito em áudio gera o aviso; o mesmo termo dentro de documento não gera", async () => {
    await runGatewayTurn(args({ readMedia: true, userMessage: "[Áudio do cliente, transcrito]: cessar envio" }));
    expect(h.main[0].system).toContain(STOP_LINE);
    h.main = [];
    await runGatewayTurn(args({ readMedia: true, userMessage: "[Documento enviado pelo cliente]: cessar envio" }));
    expect(h.main[0].system).not.toContain(STOP_LINE);
  });
});
