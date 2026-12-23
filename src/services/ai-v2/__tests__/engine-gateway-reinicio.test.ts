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
  enrichMedia: vi.fn(async (args: { userMessage: string }): Promise<{ userMessage: string; understood: number; failed: number }> => ({ userMessage: args.userMessage, understood: 0, failed: 0 })),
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

vi.mock("../media-turn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media-turn")>()),
  enrichTurnWithMedia: mocks.enrichMedia,
}));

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


const gw = vi.hoisted(() => {
  const rows = new Map<string, { organizationId: string; key: string; value: string; updatedAt: Date }>();
  class Uniq extends Error { code = "P2002"; }
  const id = (o: string, k: string) => `${o}|${k}`;
  const tick = () => new Promise((r) => setImmediate(r));
  const organizationSetting = {
    create: async ({ data }: any) => { await tick(); const k = id(data.organizationId, data.key); if (rows.has(k)) throw new Uniq("dup"); rows.set(k, { ...data, updatedAt: new Date() }); return data; },
    findUnique: async ({ where }: any) => { await tick(); const r = rows.get(id(where.organizationId_key.organizationId, where.organizationId_key.key)); return r ? { ...r } : null; },
    findMany: async ({ where }: any) => [...rows.values()].filter((r) => r.organizationId === where.organizationId && r.key.startsWith(where.key.startsWith)).map((r) => ({ ...r })),
    count: async ({ where }: any) => [...rows.values()].filter((r) => r.organizationId === where.organizationId && r.key.startsWith(where.key.startsWith)).length,
    updateMany: async ({ where, data }: any) => { await tick(); const r = rows.get(id(where.organizationId, where.key)); if (!r || r.value !== where.value) return { count: 0 }; r.value = data.value; r.updatedAt = new Date(); return { count: 1 }; },
    deleteMany: async ({ where }: any) => {
      let n = 0;
      for (const [k, r] of [...rows]) {
        if ((where.organizationId && r.organizationId !== where.organizationId) || !r.key.startsWith(where.key.startsWith)) continue;
        if (where.updatedAt?.lt && !(r.updatedAt < where.updatedAt.lt)) continue;
        rows.delete(k); n += 1;
      }
      return { count: n };
    },
  };
  return { rows, organizationSetting, gatewayFor: vi.fn(), sideEffects: { cards: 0, finals: 0, snapshots: [] as string[] }, crashAfterCard: { on: false }, bodies: vi.fn() };
});
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { organizationSetting: gw.organizationSetting } }));
vi.mock("@/services/ai/turn-manager", () => ({ turnStaleMs: () => 60_000, turnMaxAttempts: () => 3 }));
vi.mock("@/services/ai-gateway/switch", () => ({ gatewayFor: gw.gatewayFor }));
// Corpo do gateway dublado (o real é do P3 e está em edição): usa o REGISTRO REAL (`once.ts`). O que se prova aqui é o motor + o registro.
vi.mock("@/services/ai-gateway/turn", async () => {
  const { runOnce } = await import("@/services/ai-gateway/once");
  return {
    runGatewayFallback: vi.fn(async () => ({ handoff: false, closed: false })),
    runGatewayTurn: vi.fn(async (a: { orgId: string; turnId?: string; userMessage: string }) => {
      gw.bodies(a.turnId);
      await runOnce({ organizationId: a.orgId, groupId: a.turnId!, type: "act:send_product", args: { productId: "p1" } }, async () => {
        gw.sideEffects.cards += 1;
        return { ok: true, messageId: "msg-card-1", text: `CARTAO ${a.userMessage}`, action: { type: "send_product", productId: "p1" } };
      });
      if (gw.crashAfterCard.on) throw new Error(`queda ${a.userMessage}`);
      await runOnce({ organizationId: a.orgId, groupId: a.turnId!, type: "final_reply", args: {} }, async () => {
        gw.sideEffects.finals += 1;
        return { sent: true, text: `RESPOSTA ${a.userMessage}`, messageId: "msg-final-1" };
      });
      gw.sideEffects.snapshots = [...gw.rows.values()].map((r) => r.value);
      return { sentReply: "enviada", handoff: false, closed: false };
    }),
  };
});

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


const CLIENT_TEXT = "frase-secreta-do-cliente-123";
const CLAIM = new Date("2026-12-19T10:00:00Z");

async function runTurn(attempt: number, over: Record<string, unknown> = {}) {
  const { processV2Turn } = await import("../engine");
  return processV2Turn({ conversationId: "conv-1", channel: "meta", userMessage: CLIENT_TEXT, turnId: "turn-9", organizationId: "org-1", messageIds: ["m1"], attempt, claimedAt: CLAIM, ...over } as any);
}

describe("reinício através do motor (gateway)", () => {
  beforeAll(async () => { await import("../engine"); }, 60_000);
  beforeEach(() => {
    vi.clearAllMocks();
    gw.rows.clear(); gw.sideEffects.cards = 0; gw.sideEffects.finals = 0; gw.sideEffects.snapshots = []; gw.crashAfterCard.on = false;
    mocks.resolveAgent.mockResolvedValue({ userId: "user-1", agentConfigId: "agent-1", wasAssigned: true });
    mocks.prismaConversationFindUnique.mockResolvedValue({ contactId: "contact-1", organizationId: "org-1" });
    mocks.prismaAIAgentFindUnique.mockResolvedValue({ id: "agent-1", simpleConfig: baseConfig() });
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
    mocks.turnFindUnique.mockResolvedValue({ status: "PROCESSING", claimedAt: CLAIM });
    // A resposta de uma tentativa que já falou existe depois da mensagem do cliente.
    mocks.messageFindMany.mockImplementation(async (args: any) => (args?.where?.id?.in ? [{ createdAt: new Date("2026-12-19T09:59:00Z") }] : []));
    mocks.messageFindFirst.mockResolvedValue({ id: "out-1" });
    gw.gatewayFor.mockResolvedValue({ stopTag: "x", model: undefined });
  });

  it("cartão enviado, queda, nova tentativa: cartão não repete e a resposta final sai uma vez", async () => {
    gw.crashAfterCard.on = true;
    await expect(runTurn(0)).rejects.toThrow("queda");
    expect(gw.sideEffects.cards).toBe(1);
    expect(gw.sideEffects.finals).toBe(0);
    expect(gw.rows.size).toBe(1); // o registro sobrevive à exceção (há nova tentativa pela frente)

    // Reinício: nada de memória sobrevive; só o banco. A nova tentativa vê resposta posterior à mensagem do cliente.
    gw.crashAfterCard.on = false;
    vi.resetModules();
    const out = await runTurn(1);
    expect(out).toMatchObject({ handoff: false, closed: false });
    expect(gw.bodies).toHaveBeenCalledTimes(2); // o motor NÃO encerrou a tentativa antes de chegar ao gateway
    expect(gw.sideEffects.cards).toBe(1);       // cartão não repete
    expect(gw.sideEffects.finals).toBe(1);      // resposta final sai uma vez
    expect(gw.rows.size).toBe(0);               // fim do turno limpou
  });

  it("nenhuma linha do registro contém texto do cliente nem da resposta", async () => {
    gw.crashAfterCard.on = true;
    await expect(runTurn(0)).rejects.toThrow();
    const afterCrash = [...gw.rows.values()].map((r) => r.value);
    gw.crashAfterCard.on = false;
    await runTurn(1);
    for (const v of [...afterCrash, ...gw.sideEffects.snapshots]) {
      expect(v).not.toContain(CLIENT_TEXT);
      expect(v).not.toContain("CARTAO");
      expect(v).not.toContain("RESPOSTA");
    }
    const joined = [...afterCrash, ...gw.sideEffects.snapshots].join("|");
    expect(joined).toContain("msg-card-1");   // ids ficam
    expect(joined).toContain("sentMessageIds");
    expect(afterCrash.length).toBeGreaterThan(0);
  });

  it("sem gateway para o agente: a nova tentativa que já respondeu termina como sempre (motor atual intocado)", async () => {
    gw.gatewayFor.mockResolvedValue(null);
    gw.rows.set("org-1|ai.gw.once:turn-9:x:y", { organizationId: "org-1", key: "ai.gw.once:turn-9:x:y", value: "{}", updatedAt: new Date() });
    const out = await runTurn(1);
    expect(out).toEqual({ handoff: false, closed: false });
    expect(gw.bodies).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.logTurn.mock.calls[0][0].discardedActions[0].reason).toBe("already replied in a previous attempt");
  });

  it("com gateway mas sem registro: a nova tentativa que já respondeu termina como sempre", async () => {
    const out = await runTurn(1);
    expect(out).toEqual({ handoff: false, closed: false });
    expect(gw.bodies).not.toHaveBeenCalled();
    expect(mocks.logTurn.mock.calls[0][0].discardedActions[0].reason).toBe("already replied in a previous attempt");
  });

  it("limpeza: exceção na última tentativa limpa; em tentativa com retry pela frente mantém; sem posse não limpa", async () => {
    mocks.messageFindFirst.mockResolvedValue(null);
    gw.crashAfterCard.on = true;
    await expect(runTurn(2)).rejects.toThrow();
    expect(gw.rows.size).toBe(0);
    await expect(runTurn(0, { turnId: "turn-10" })).rejects.toThrow();
    expect(gw.rows.size).toBe(1);
    // turn_lost: outro processo ficou com o turno; o registro fica para ele.
    gw.crashAfterCard.on = false;
    mocks.turnFindUnique.mockResolvedValue({ status: "PROCESSING", claimedAt: new Date("2026-12-19T10:05:00Z") });
    await runTurn(0, { turnId: "turn-10", attempt: 0 }).catch(() => undefined);
    expect([...gw.rows.keys()].some((k) => k.includes("turn-10"))).toBe(true);
  });

  it("limpeza por idade no início do turno do gateway", async () => {
    vi.resetModules(); // a limpeza por idade tem intervalo mínimo por processo
    gw.rows.set("org-1|ai.gw.once:velho:x:y", { organizationId: "org-1", key: "ai.gw.once:velho:x:y", value: "{}", updatedAt: new Date(Date.now() - 48 * 3600_000) });
    gw.rows.set("org-1|ai.gw.once:novo:x:y", { organizationId: "org-1", key: "ai.gw.once:novo:x:y", value: "{}", updatedAt: new Date() });
    gw.rows.set("org-1|outra.chave", { organizationId: "org-1", key: "outra.chave", value: "1", updatedAt: new Date(Date.now() - 48 * 3600_000) });
    await runTurn(0, { turnId: "turn-11" });
    await new Promise((r) => setTimeout(r, 20));
    const keys = [...gw.rows.keys()];
    expect(keys).not.toContain("org-1|ai.gw.once:velho:x:y");
    expect(keys).toContain("org-1|ai.gw.once:novo:x:y");
    expect(keys).toContain("org-1|outra.chave");
  });

  it("N3: turno absorvido revivido (attempts>=1) depois de o turno que absorveu já ter respondido: não responde em dobro", async () => {
    // Turno revivido: sem registro próprio, mensagem do agente posterior às mensagens dele.
    const out = await runTurn(1, { turnId: "turn-absorbido", messageIds: ["m2"] });
    expect(out).toEqual({ handoff: false, closed: false });
    expect(gw.bodies).not.toHaveBeenCalled();
    expect(mocks.logTurn.mock.calls[0][0].discardedActions[0].reason).toBe("already replied in a previous attempt");
  });
  it("N3 (caso legítimo): o turno que absorveu falhou SEM responder: o absorvido revivido responde uma vez", async () => {
    mocks.messageFindFirst.mockResolvedValue(null); // nenhuma mensagem do agente depois das do cliente
    const out = await runTurn(1, { turnId: "turn-absorbido", messageIds: ["m2"] });
    expect(out).toMatchObject({ handoff: false, closed: false });
    expect(gw.bodies).toHaveBeenCalledTimes(1);
    expect(gw.sideEffects.finals).toBe(1);
  });
  it("sem gateway: só o ponto de conferência do gateway chama a absorção (o motor atual nunca absorve)", async () => {
    const { execSync } = await import("node:child_process");
    const files = execSync("grep -rlE 'absorbNewerTurn|checkpointBeforeSend' src --include=*.ts || true", { encoding: "utf8" }).split("\n").filter(Boolean)
      .filter((f) => !f.includes("__tests__") && !f.endsWith(".test.ts"));
    expect(files.sort()).toEqual(["src/services/ai-gateway/merge.ts", "src/services/ai-gateway/turn.ts", "src/services/ai/turn-manager.ts"].sort());
  });
});
