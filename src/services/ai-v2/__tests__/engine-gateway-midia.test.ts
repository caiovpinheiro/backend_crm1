import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { V2AgentConfig, V2LLMOutput } from "@/lib/ai-v2/types";

const mocks = vi.hoisted(() => ({
  prismaAIAgentFindUnique: vi.fn(),
  prismaConversationFindUnique: vi.fn(),
  resolveAgent: vi.fn(),
  loadContext: vi.fn(),
  sendText: vi.fn(),
  writeSummary: vi.fn(),
  appliedRules: vi.fn(),
  loadPriorSummary: vi.fn(),
  updateRunningSummary: vi.fn(),
  executeActions: vi.fn(),
  simpleHandoff: vi.fn(),
  getState: vi.fn(),
  upsertState: vi.fn(),
  logTurn: vi.fn(),
  callLLM: vi.fn(),
  loadBridge: vi.fn(),
  mapBridgeVars: vi.fn(),
  createDeal: vi.fn(),
  attendanceEnabled: vi.fn(),
  messageFindMany: vi.fn(),
  templateFindMany: vi.fn(),
  findInherited: vi.fn(),
  resolveInline: vi.fn(),
  distributeNewInbound: vi.fn(),
  recentlySent: vi.fn(async (): Promise<Set<string>> => new Set()),
  pendingFindFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
  turnLogFindFirst: vi.fn(async (): Promise<{ reply: string | null } | null> => null),
  messageFindFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
  conversationUpdateMany: vi.fn(async () => ({ count: 1 })),
  stateUpdateMany: vi.fn(async () => ({ count: 1 })),
  turnFindUnique: vi.fn(async (): Promise<{ status: string; claimedAt: Date | null } | null> => null),
  pipelineFindFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
  stageFindFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
  closureFieldUpdates: vi.fn(async (): Promise<unknown[]> => []),
  continueAutomation: vi.fn(async () => undefined),
  costCap: vi.fn(async (): Promise<{ allowed: boolean; reason?: string }> => ({ allowed: true })),
  versionFindFirst: vi.fn(async (_args?: unknown): Promise<{ id?: string; versionNumber: number } | null> => null),
}));

const agendaStoreMocks = vi.hoisted(() => ({ cancelOpenScheduledSends: vi.fn(async () => 0) }));
vi.mock("../agenda-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agenda-store")>()),
  cancelOpenScheduledSends: agendaStoreMocks.cancelOpenScheduledSends,
}));

vi.mock("../sent-materials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sent-materials")>()),
  recentlySentMessageModels: mocks.recentlySent,
  recentlyAppliedRuleIds: mocks.appliedRules,
}));

const eventMocks = vi.hoisted(() => ({ createConversationEvent: vi.fn(async () => ({ id: "ev-1" })) }));
vi.mock("@/services/conversation-events", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/conversation-events")>()),
  createConversationEvent: eventMocks.createConversationEvent,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    aIAgentConfig: { findUnique: mocks.prismaAIAgentFindUnique },
    aIAgentConfigVersion: { findFirst: mocks.versionFindFirst },
    conversation: { findUnique: mocks.prismaConversationFindUnique, updateMany: mocks.conversationUpdateMany },
    distributionPending: { findFirst: mocks.pendingFindFirst },
    aISimpleConversationState: { updateMany: mocks.stateUpdateMany },
    aISimpleTurnLog: { findFirst: mocks.turnLogFindFirst },
    message: { findMany: mocks.messageFindMany, findFirst: mocks.messageFindFirst },
    messageTemplate: { findMany: mocks.templateFindMany },
    conversationTurn: { findUnique: mocks.turnFindUnique },
    pipeline: { findFirst: mocks.pipelineFindFirst },
    stage: { findFirst: mocks.stageFindFirst },
  },
}));

vi.mock("../agent-resolver", () => ({
  resolveV2AgentForConversation: mocks.resolveAgent,
  isSimpleEngineConversation: vi.fn().mockReturnValue(true),
}));

vi.mock("../context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../context")>();
  return {
    ...actual,
    loadV2Context: mocks.loadContext,
  };
});

vi.mock("../actions", () => ({
  sendV2TextMessage: mocks.sendText,
  executeV2Actions: mocks.executeActions,
  applyV2ClosureFieldUpdates: mocks.closureFieldUpdates,
  v2HumanBehavior: (config: { simulateTyping?: boolean; typingPerCharMs?: number; markMessagesRead?: boolean } = {}) => ({
    simulateTyping: config.simulateTyping !== false,
    typingPerCharMs: typeof config.typingPerCharMs === "number" && config.typingPerCharMs >= 0 ? config.typingPerCharMs : 25,
    markMessagesRead: config.markMessagesRead !== false,
  }),
}));

vi.mock("../summary", () => ({
  writeV2Summary: mocks.writeSummary,
  loadPriorV2Summary: mocks.loadPriorSummary,
  SUMMARY_MESSAGE_TYPE: "ai_summary",
  updateRunningSummary: mocks.updateRunningSummary,
  summaryEnabled: (config: { closure?: { summary?: { enabled?: boolean } } }) =>
    config.closure?.summary?.enabled ? config.closure.summary : null,
}));

vi.mock("../handoff", () => ({
  simpleHandoff: mocks.simpleHandoff,
  leadsHandoffOption: (config: { handoff?: { leads?: { enabled?: boolean; roleIds?: string[]; userIds?: string[] } } }) => {
    const leads = config.handoff?.leads;
    if (!leads?.enabled) return undefined;
    return { enabled: true as const, roleIds: leads.roleIds ?? [], userIds: leads.userIds ?? [] };
  },
}));

vi.mock("../state", () => ({
  getV2ConversationState: mocks.getState,
  upsertV2ConversationState: mocks.upsertState,
  findInheritablePostCloseState: mocks.findInherited,
  resetV2Counters: vi.fn(),
}));

vi.mock("../log", () => ({
  logV2Turn: mocks.logTurn,
}));

vi.mock("../llm", () => ({
  callV2LLM: mocks.callLLM,
  callV2LLMTest: vi.fn(),
}));

vi.mock("../automation-bridge", () => ({
  loadV2AutomationBridge: mocks.loadBridge,
  mapAutomationVariables: mocks.mapBridgeVars,
  continueV2AutomationOnClose: mocks.continueAutomation,
}));

vi.mock("../cost-guard", () => ({
  checkV2CostCap: mocks.costCap,
}));

// Leitura de mídia REAL (`media-turn`); só a ida ao modelo e a consulta das mensagens são dubladas.
const gw = vi.hoisted(() => ({
  gatewayFor: vi.fn(),
  turn: vi.fn(async (_a: any) => ({ sentReply: "enviada", handoff: false, closed: false })),
  fallback: vi.fn(async (_a: any, _r: string) => ({ handoff: false, closed: false })),
  rows: vi.fn(async (_q?: any): Promise<any[]> => []),
  understand: vi.fn(async (_a: any): Promise<{ text: string | null; error?: string; cached: boolean }> => ({ text: null, cached: false })),
  read: vi.fn(),
}));
vi.mock("../media-turn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media-turn")>();
  gw.read.mockImplementation((...args: any[]) => (actual as any).readTurnMedia(...args));
  return { ...actual, readTurnMedia: gw.read };
});
vi.mock("../media-understanding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media-understanding")>()),
  understandMedia: gw.understand,
}));
vi.mock("@/services/ai/agent-key", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  tryGetAgentApiKey: vi.fn(async () => "k"),
  tryGetAgentVoiceKey: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    message: { findMany: gw.rows },
    organizationSetting: { findMany: async () => [], findUnique: async () => null, deleteMany: async () => ({ count: 0 }), create: async () => ({}), updateMany: async () => ({ count: 0 }), count: async () => 0 },
    $queryRawUnsafe: async () => [],
    $executeRawUnsafe: async () => 0,
  },
}));
vi.mock("@/services/ai/turn-manager", () => ({ turnStaleMs: () => 60_000, turnMaxAttempts: () => 3 }));
vi.mock("@/services/ai-gateway/switch", () => ({ gatewayFor: gw.gatewayFor }));
vi.mock("@/services/ai-gateway/turn", () => ({ runGatewayTurn: gw.turn, runGatewayFallback: gw.fallback }));

vi.mock("@/services/deals", () => ({
  createDeal: mocks.createDeal,
}));

vi.mock("@/services/ai/attendance-gate", () => ({
  isAiAttendanceEnabled: mocks.attendanceEnabled,
}));

vi.mock("../ensure-schema", () => ({
  ensureV2AgentSchema: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/org-settings", () => ({
  getOrgSetting: vi.fn(async () => null),
  getOrgSettingBool: vi.fn(async (_k: string, d: boolean) => d),
}));

vi.mock("@/services/conversations", () => ({
  resolveConversationsInline: mocks.resolveInline,
}));

vi.mock("@/services/distribution", () => ({
  maybeDistributeNewInboundTicket: mocks.distributeNewInbound,
}));


function baseConfig(overrides: Partial<V2AgentConfig> = {}): V2AgentConfig {
  return {
    name: "Agente de teste",
    model: "gpt-4o-mini",
    responseBehavior: "balanced",
    tone: "Objetivo",
    globalRules: ["Não prometa retornar depois."],
    allowedDomains: [],
    contextFields: { contact: [], deal: [] },
    variables: [],
    entry: { confirmContact: true, onDealNotFound: "ask_identification" },
    handoff: {
      defaultDestination: { type: "department" },
      message: "Vou transferir.",
      humanRequestKeywords: ["humano"],
    },
    closure: {},
    limits: {},
    media: {},
    sentiment: {},
    survey: {},
    themes: [],
    rules: [],
    autonomyMode: "auto",
    ...overrides,
  } as unknown as V2AgentConfig;
}


const READ = { audio: { action: "transcribe" }, image: { action: "describe" }, document: { action: "describe" } };
const AUDIO = "[Áudio do cliente, transcrito]: conteúdo falado";

type Msg = { id: string; messageType: string; content: string };
const msg = (id: string, messageType: string, content: string) => ({ id, messageType, content });
function setup(rows: Msg[], texts: Record<string, string | null>, media: unknown = READ, over: Record<string, unknown> = {}) {
  gw.rows.mockResolvedValue(rows.map((r, i) => ({ ...r, mediaUrl: "https://x/f", createdAt: new Date(i + 1) })));
  gw.understand.mockImplementation(async (a: any) => ({ text: texts[a.message.id] ?? null, cached: false }));
  mocks.prismaAIAgentFindUnique.mockResolvedValue({ id: "agent-1", simpleConfig: baseConfig({ media: media as never, ...over }) });
}
async function run(messageType: string | undefined, userMessage: string, messageIds = ["m1"]) {
  const { processV2Turn } = await import("../engine");
  return processV2Turn({ conversationId: "conv-1", channel: "meta", messageType, userMessage, turnId: "turn-9", organizationId: "org-1", messageIds, attempt: 0, claimedAt: new Date() } as any);
}
const sent = () => gw.turn.mock.calls[0][0].userMessage as string;
const safe = (original: string) => {
  expect(gw.turn).not.toHaveBeenCalled();
  expect(gw.fallback).toHaveBeenCalledTimes(1);
  expect(gw.fallback.mock.calls[0][0].userMessage).toBe(original);
  expect(gw.fallback.mock.calls[0][1]).toBe("media_not_supported");
};
const times = (text: string, part: string) => text.split(part).length - 1;

describe("mídia através do motor (gateway)", () => {
  beforeAll(async () => { await import("../engine"); }, 60_000);
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveAgent.mockResolvedValue({ userId: "user-1", agentConfigId: "agent-1", wasAssigned: true });
    mocks.prismaConversationFindUnique.mockResolvedValue({ contactId: "contact-1", organizationId: "org-1" });
    mocks.loadContext.mockResolvedValue({ contact: { name: "Pessoa" }, deals: [], selectedDeal: null, dealId: undefined });
    mocks.loadBridge.mockResolvedValue({ variables: {} });
    mocks.mapBridgeVars.mockReturnValue({});
    mocks.getState.mockResolvedValue(null);
    mocks.logTurn.mockResolvedValue(undefined);
    mocks.attendanceEnabled.mockResolvedValue(true);
    mocks.findInherited.mockResolvedValue(null);
    mocks.loadPriorSummary.mockResolvedValue(null);
    mocks.appliedRules.mockResolvedValue(new Set());
    mocks.executeActions.mockResolvedValue({ results: [], anyHandoff: false, anyClose: false });
    mocks.simpleHandoff.mockResolvedValue({ ok: true });
    mocks.sendText.mockResolvedValue({ sent: true });
    mocks.callLLM.mockResolvedValue({ output: { reply: "ok", actions: [] }, inputTokens: 1, outputTokens: 1, latencyMs: 1 });
    mocks.turnFindUnique.mockResolvedValue(null);
    mocks.messageFindMany.mockResolvedValue([]);
    gw.gatewayFor.mockResolvedValue({ stopTag: "x", model: undefined });
  });

  it("áudio lido: runGatewayTurn recebe a transcrição marcada e o caminho seguro não roda", async () => {
    setup([msg("m1", "ptt", "[Áudio]")], { m1: "conteúdo falado" });
    await run("ptt", "[Áudio]");
    expect(sent()).toBe(AUDIO);
    expect(gw.turn.mock.calls[0][0].readMedia).toBe(true);
    expect(gw.fallback).not.toHaveBeenCalled();
  });

  it("texto + áudio e áudio + texto: um turno com os dois conteúdos", async () => {
    for (const [type, message] of [["ptt", "linha escrita\n[Áudio]"], ["text", "[Áudio]\nlinha escrita"]]) {
      vi.clearAllMocks();
      setup([msg("m1", "ptt", "[Áudio]"), msg("m2", "text", "linha escrita")], { m1: "conteúdo falado" });
      await run(type, message, ["m1", "m2"]);
      expect(gw.turn).toHaveBeenCalledTimes(1);
      expect(sent()).toBe(`linha escrita\n${AUDIO}`);
      expect(gw.fallback).not.toHaveBeenCalled();
    }
  });

  it("falha ou tempo esgotado: caminho seguro com o texto original", async () => {
    setup([msg("m1", "ptt", "[Áudio]")], { m1: null });
    await run("ptt", "[Áudio]");
    expect(gw.understand).toHaveBeenCalledTimes(1);
    safe("[Áudio]");
    vi.clearAllMocks();
    gw.rows.mockRejectedValue(new Error("tempo esgotado"));
    await run("ptt", "[Áudio]");
    safe("[Áudio]");
  });

  it("tipo com ask_text, handoff ou sem media: caminho seguro, sem leitura", async () => {
    for (const media of [{ audio: { action: "ask_text" } }, { audio: { action: "handoff" } }, {}]) {
      vi.clearAllMocks();
      setup([msg("m1", "ptt", "[Áudio]")], { m1: "conteúdo falado" }, media);
      await run("ptt", "[Áudio]");
      expect(gw.understand).not.toHaveBeenCalled();
      safe("[Áudio]");
    }
  });

  it("imagem com legenda e documento: conteúdo e legenda chegam uma vez", async () => {
    setup([msg("m1", "image", "legenda escrita"), msg("m2", "document", "arquivo.pdf")], { m1: "figura descrita", m2: "texto extraído" });
    await run("document", "legenda escrita\narquivo.pdf", ["m1", "m2"]);
    for (const part of ["legenda escrita", "figura descrita", "arquivo.pdf", "texto extraído"]) expect(times(sent(), part)).toBe(1);
    expect(gw.fallback).not.toHaveBeenCalled();
  });

  it("figurinha e vídeo: caminho seguro", async () => {
    for (const [type, mark] of [["sticker", "[Figurinha]"], ["video", "[Vídeo]"]]) {
      vi.clearAllMocks();
      setup([msg("m1", type, mark)], {});
      await run(type, mark);
      expect(gw.understand).not.toHaveBeenCalled();
      safe(mark);
    }
  });

  it("mediaMode legacy: motor antigo responde; mediaMode safe: não lê", async () => {
    setup([msg("m1", "ptt", "[Áudio]")], { m1: "conteúdo falado" });
    gw.gatewayFor.mockResolvedValue({ stopTag: "x", mediaMode: "legacy" });
    await run("ptt", "[Áudio]");
    expect(gw.read).not.toHaveBeenCalled();
    expect(gw.turn).not.toHaveBeenCalled();
    expect(gw.fallback).not.toHaveBeenCalled();
    expect(gw.understand).toHaveBeenCalledTimes(1); // quem lê é o motor antigo
    expect(mocks.sendText).toHaveBeenCalled();
    vi.clearAllMocks();
    gw.gatewayFor.mockResolvedValue({ stopTag: "x", mediaMode: "safe" });
    await run("ptt", "[Áudio]");
    expect(gw.read).not.toHaveBeenCalled();
    expect(gw.understand).not.toHaveBeenCalled();
    safe("[Áudio]");
  });

  it("gateway desligado: readTurnMedia não é chamada", async () => {
    setup([msg("m1", "ptt", "[Áudio]")], { m1: "conteúdo falado" });
    gw.gatewayFor.mockResolvedValue(null);
    await run("ptt", "[Áudio]");
    expect(gw.read).not.toHaveBeenCalled();
    expect(gw.turn).not.toHaveBeenCalled();
    expect(mocks.sendText).toHaveBeenCalled();
  });

  it("palavra de transferência dita em áudio: a regra transfere e o conteúdo não duplica", async () => {
    const rules = [{ id: "r1", name: "Atalho", enabled: true, order: 1, conditions: [{ type: "keywords", values: ["sinalizador"] }], actions: [{ type: "handoff" }] }];
    setup([msg("m1", "ptt", "[Áudio]")], { m1: "o sinalizador apareceu aqui" }, READ, { rules });
    await run("ptt", "[Áudio]");
    expect(gw.turn).not.toHaveBeenCalled();
    expect(gw.fallback).not.toHaveBeenCalled();
    expect(mocks.simpleHandoff).toHaveBeenCalledTimes(1);
    const logged = mocks.logTurn.mock.calls.at(-1)![0].inboundText as string;
    expect(logged).toBe("[Áudio do cliente, transcrito]: o sinalizador apareceu aqui");
  });

  it("resposta de formulário (interactive): texto intacto", async () => {
    setup([msg("m1", "interactive", "campo: valor")], {});
    await run("interactive", "campo: valor");
    expect(sent()).toBe("campo: valor");
    expect(gw.understand).not.toHaveBeenCalled();
  });
});
