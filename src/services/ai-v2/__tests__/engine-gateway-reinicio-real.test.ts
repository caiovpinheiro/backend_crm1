import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { V2AgentConfig } from "@/lib/ai-v2/types";

const W = vi.hoisted(() => {
  const w: any = { history: [] as any[], sent: [] as string[], actions: [] as any[], notes: [] as string[], tasks: [] as string[], products: [] as any[], individual: new Map(), script: [] as any[], crashNextSend: false, hangAfterSend: false, sendHung: false, dead: false, seq: 0, clock: 1_000_000, state: null as any, stateFail: false, finals: 0 };
  w.pushOut = (text: string) => w.history.push({ id: `o${++w.seq}`, direction: "out", content: text, createdAt: new Date(++w.clock), isPrivate: false, aiAgentUserId: "user-1" });
  return w;
});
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
    product: { findMany: async () => W.products, findFirst: async (q: any) => W.products.find((p: any) => p.id === q.where.id) ?? null, findUnique: async (q: any) => W.products.find((p: any) => p.id === q.where.id) ?? null },
    note: { findMany: async () => [] }, aIV2ScheduledSend: { findMany: async () => [] }, deal: { findFirst: async () => ({ ownerId: "pessoa-1" }) }, tag: { upsert: async () => ({}) },
    productMessageTemplate: { findMany: async () => [{ id: "t", name: "T", courseLevel: null, content: "{{nome}}\nDe R$ {{preco}} por R$ {{preco_promocional}}" }] }, dealProduct: { findMany: async () => [] },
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

vi.mock("../actions", async () => {
  const { buildV2ProductCard } = await import("../product-card");
  return {
    v2HumanBehavior: () => ({}),
    applyV2ClosureFieldUpdates: mocks.closureFieldUpdates,
    executeV2Actions: async (acts: any[]) => {
      const out: any[] = [];
      for (const action of acts) {
        W.actions.push(action);
        if (action.type === "send_product") {
          const card = await buildV2ProductCard({ organizationId: "org-1", productId: action.productId, priceChannel: "Delta" });
          const before = W.history.length;
          W.sent.push(card?.text ?? ""); W.pushOut(card?.text ?? "");
          out.push({ action, ok: true, sentMessageIds: W.history.slice(before).map((m: any) => m.id) });
          continue;
        }
        out.push({ action, ok: true });
      }
      return { results: out, anyHandoff: false, anyClose: false };
    },
    sendV2TextMessage: async (x: any) => {
      if (W.crashNextSend) { W.crashNextSend = false; W.sendHung = true; return new Promise(() => undefined); }
      W.sent.push(x.text); W.pushOut(x.text);
      if (W.hangAfterSend) { W.hangAfterSend = false; W.sendHung = true; return new Promise(() => undefined); }
      return { sent: true };
    },
  };
});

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

vi.mock("../llm", async () => {
  const { tool } = await import("ai"); const { z } = await import("zod"); const t = await import("../tools");
  return {
    callV2LLM: mocks.callLLM, callV2LLMTest: vi.fn(),
    actionStageNames: async () => [{ id: "st-1", name: "Fechamento" }], describeAllowedFlows: async () => [], currentDateLine: () => "", emojiInstruction: () => "",
    buildV2ToolSet: ({ config }: any) => ({ tools: { search_products: tool({ description: "busca", inputSchema: z.object({ query: z.string() }), execute: async ({ query }: any) => t.searchV2Products({ query, allowedIds: config.productPolicy?.allowedProductIds, priceChannel: config.productPolicy?.priceChannel }) }) } }),
  };
});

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
  const organizationSetting = {
    create: async ({ data }: any) => { if (W.dead) throw new Error("processo morto"); const k = id(data.organizationId, data.key); if (rows.has(k)) throw new Uniq("dup"); rows.set(k, { ...data, updatedAt: new Date() }); return data; },
    findUnique: async ({ where }: any) => { const r = rows.get(id(where.organizationId_key.organizationId, where.organizationId_key.key)); return r ? { ...r } : null; },
    findMany: async ({ where }: any) => [...rows.values()].filter((r) => r.organizationId === where.organizationId && r.key.startsWith(where.key.startsWith)).map((r) => ({ ...r })),
    count: async ({ where }: any) => [...rows.values()].filter((r) => r.organizationId === where.organizationId && r.key.startsWith(where.key.startsWith)).length,
    updateMany: async ({ where, data }: any) => { if (W.dead) throw new Error("processo morto"); const r = rows.get(id(where.organizationId, where.key)); if (!r || r.value !== where.value) return { count: 0 }; r.value = data.value; r.updatedAt = new Date(); return { count: 1 }; },
    deleteMany: async ({ where }: any) => { if (W.dead) throw new Error("processo morto"); let n = 0; for (const [k, r] of [...rows]) { if ((where.organizationId && r.organizationId !== where.organizationId) || !r.key.startsWith(where.key.startsWith)) continue; if (where.updatedAt?.lt && !(r.updatedAt < where.updatedAt.lt)) continue; rows.delete(k); n += 1; } return { count: n }; },
  };
  return { rows, organizationSetting, gatewayFor: vi.fn(), bodies: vi.fn() };
});
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { organizationSetting: gw.organizationSetting } }));
vi.mock("@/services/ai/turn-manager", () => ({ turnStaleMs: () => 60_000, turnMaxAttempts: () => 3, peekNewerWaitingTurn: async () => ({ waiting: false, waitingTurnIds: [], alreadyAbsorbed: false }), absorbNewerTurn: async () => ({ absorbed: false, reason: "none_waiting" }) }));
vi.mock("@/services/ai-gateway/switch", () => ({ gatewayFor: gw.gatewayFor, hasTag: async () => false }));
// O corpo do gateway é o REAL (turn.ts, price.ts, tools, cartão, once.ts); dublês só nas bordas: banco, modelo, envio, notas, tarefas.
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org-1", getOrgIdOrNull: () => "org-1" }));
vi.mock("@/services/ai/retrieval", () => ({ retrieveAgentKnowledge: vi.fn() }));
vi.mock("@/services/ai/message-models-retrieval", () => ({ retrieveRelevantMessageModels: vi.fn() }));
vi.mock("@/lib/money", async (orig) => ({ ...(await orig<object>()), orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }), moneyFormat: () => ({ format: (n: number) => `R$ ${n.toFixed(2).replace(".", ",")}` }) }));
vi.mock("@/services/ai/agent-key", () => ({ getAgentApiKey: async () => "k", getAgentChatKey: async (_id: string, _model: string, openaiKey?: string) => openaiKey ?? "k" }));
vi.mock("@/services/ai-v2/action-policy", () => ({ allowedFlowIdsFor: () => [], schedulingGuideOptions: () => null, writableFieldsForGuide: () => [] }));
vi.mock("@/services/ai-v2/agent-task", () => ({ createAgentTask: async (x: any) => { if (W.dead) throw new Error("processo morto"); W.tasks.push(x.content); return {}; } }));
vi.mock("@/services/outbound-messaging", () => ({ createInternalNoteOnConversation: async (x: any) => { if (W.dead) throw new Error("processo morto"); W.notes.push(x.content); W.history.push({ id: `n${++W.seq}`, direction: "out", content: x.content, createdAt: new Date(++W.clock), isPrivate: true }); return { ok: true }; } }));
vi.mock("@/services/ai-gateway/price", async (orig) => ({ ...(await orig<object>()), loadIndividualPrices: async () => W.individual }));
vi.mock("@/services/ai-v2/agenda", async (orig) => ({ ...(await orig<object>()), agendaTimezone: () => "UTC", isOptOut: () => false }));
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: async (args: any) => {
    const sys = String(args.system);
    if (sys.startsWith("Você confere uma mensagem de atendimento antes do envio")) return { text: "OK", inputTokens: 1, outputTokens: 1, toolCalls: [] };
    if (sys.startsWith("Você confere uma mensagem de atendimento.")) return { text: "NAO", inputTokens: 1, outputTokens: 1, toolCalls: [] };
    const step = W.script.shift();
    if (!step) throw new Error("roteiro acabou");
    return step({ tools: args.tools });
  },
}));

const ROW = (id: string, name: string, cotas: unknown = COTAS) => ({ id, name, sku: null, type: "SERVICE", unit: null, price: 1000, description: null, imageUrl: null, imageMime: null, imageName: null, customValues: [], courseConfig: { level: null, grau: null, mode: null, semester: null, pricingOptions: cotas } });
const COTAS = [{ channel: "Alfa", price: 1000, discountPercent: 30 }, { channel: "Beta", price: 1000, discountPercent: 20 }, { channel: "Gama", price: 1000, discountPercent: 10 }, { channel: "Delta", price: 1000, discountPercent: 0 }];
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


const CLAIM = new Date("2026-12-19T10:00:00Z");
const LEIT = { momento: "avaliando", mudou: { houve: false, texto: "" }, criterio: "", objecao: "nenhuma", sinal_compra: "nenhum", saida: "nenhuma", inconsistencia: { houve: false, texto: "" }, falta_saber: "", confianca: "alta" };
/** Passo do modelo: roda as ferramentas pedidas (como o laço real) e devolve a ferramenta final. */
const step = (calls: Array<[string, any]>, mensagem: string) => async ({ tools }: { tools: any }) => {
  for (const [name, a] of calls) await tools[name].execute(a, {});
  return { text: "", inputTokens: 1, outputTokens: 1, toolCalls: [{ toolName: "reply", args: { leitura: LEIT, estrategia: "apresentar_alternativa", mensagem }, result: undefined }] };
};
const stateOf = () => (W.state?.collectedVariables?.gateway ?? {}) as { presented?: Record<string, Array<{ finalPrice: number }>>; pending?: unknown };

async function runTurn(attempt: number) {
  const { processV2Turn } = await import("../engine");
  return processV2Turn({ conversationId: "conv-1", channel: "meta", userMessage: "tá caro, manda o cartão do Item a", turnId: "turn-9", organizationId: "org-1", messageIds: ["m1"], attempt, claimedAt: CLAIM } as any);
}

describe("reinício: motor + registro durável REAL + turno REAL do gateway (só o modelo, o banco e o envio são dublês)", () => {
  beforeAll(async () => { await import("../engine"); }, 60_000);
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(W, { history: [{ id: "m1", direction: "in", content: "tá caro, manda o cartão do Item a", createdAt: new Date("2026-12-19T09:59:00Z"), isPrivate: false }], sent: [], actions: [], notes: [], tasks: [], script: [], crashNextSend: false, hangAfterSend: false, sendHung: false, dead: false, seq: 0, clock: new Date("2026-12-19T10:00:00Z").getTime(), state: { collectedVariables: {} }, products: [ROW("a", "Item a")], individual: new Map() });
    gw.rows.clear();
    mocks.resolveAgent.mockResolvedValue({ userId: "user-1", agentConfigId: "agent-1", wasAssigned: true });
    mocks.prismaConversationFindUnique.mockResolvedValue({ contactId: "contact-1", organizationId: "org-1" });
    mocks.prismaAIAgentFindUnique.mockResolvedValue({ id: "agent-1", simpleConfig: baseConfig({ objective: "ajudar a pessoa a decidir", productPolicy: { enabled: true, sendCard: true, priceChannel: "Delta", priceAlternatives: ["Gama", "Beta", "Alfa"], priceMaxDiscountPercent: 25 } } as any) });
    mocks.loadContext.mockResolvedValue({ contact: { name: "Pessoa" }, deals: [], selectedDeal: null, dealId: undefined });
    mocks.loadBridge.mockResolvedValue({ variables: {} });
    mocks.mapBridgeVars.mockReturnValue({});
    mocks.getState.mockImplementation(async () => (W.state ? { ...W.state, collectedVariables: JSON.parse(JSON.stringify(W.state.collectedVariables)) } : null));
    mocks.upsertState.mockImplementation(async (x: any) => { if (W.dead) throw new Error("processo morto"); W.state = { collectedVariables: x.collectedVariables ?? W.state?.collectedVariables ?? {} }; return W.state; });
    mocks.logTurn.mockResolvedValue(undefined);
    mocks.attendanceEnabled.mockResolvedValue(true);
    mocks.findInherited.mockResolvedValue(null);
    mocks.loadPriorSummary.mockResolvedValue(null);
    mocks.appliedRules.mockResolvedValue(new Set());
    mocks.executeActions.mockResolvedValue({ results: [], anyHandoff: false, anyClose: false });
    mocks.turnFindUnique.mockResolvedValue({ status: "PROCESSING", claimedAt: CLAIM });
    (mocks.messageFindMany as any).mockImplementation(async (q: any) => {
      if (q.where?.id?.in) return W.history.filter((m: any) => q.where.id.in.includes(m.id)).map((m: any) => ({ createdAt: m.createdAt }));
      if (q.where?.direction === "out" && q.where?.createdAt?.gt) return W.history.filter((m: any) => m.direction === "out" && !m.isPrivate && (q.where.aiAgentUserId === undefined || m.aiAgentUserId === q.where.aiAgentUserId) && m.createdAt > q.where.createdAt.gt).map((m: any) => ({ id: m.id, content: m.content }));
      if (q.where?.isPrivate === true) return W.history.filter((m: any) => m.isPrivate).slice(-8).map((m: any) => ({ content: m.content, createdAt: m.createdAt }));
      return W.history.filter((m: any) => !m.isPrivate).sort((a: any, b: any) => b.createdAt - a.createdAt).slice(0, 30).map((m: any) => ({ direction: m.direction, content: m.content, createdAt: m.createdAt }));
    });
    (mocks.messageFindFirst as any).mockImplementation(async (q: any) => {
      const gt = q.where?.createdAt?.gt as Date | undefined;
      if (q.where?.direction === "out" && gt) return W.history.find((m: any) => m.direction === "out" && !m.isPrivate && (q.where.aiAgentUserId === undefined || m.aiAgentUserId === q.where.aiAgentUserId) && m.createdAt > gt && (q.where.content === undefined || m.content === q.where.content)) ?? null;
      if (q.where?.isPrivate === true) return W.history.find((m: any) => m.isPrivate && m.content === q.where.content) ?? null;
      return W.history.filter((m: any) => m.direction === "out" && !m.isPrivate).at(-1) ?? null;
    });
    gw.gatewayFor.mockResolvedValue({ stopTag: "x", model: undefined });
  });

  it("cartão enviado e queda antes da resposta final: a nova tentativa (processo novo) não repete o cartão, a resposta sai uma vez e o compromisso do valor dito fica", async () => {
    const calls: Array<[string, any]> = [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }], ["request_next_price_option", { productId: "a" }]];
    W.script.push(step(calls, "Enviei o cartão e consigo R$ 900,00."));
    W.crashNextSend = true;
    // O processo morre no meio do envio da resposta final: a chamada de envio nunca volta e a tentativa 0 é abandonada.
    void runTurn(0).catch(() => undefined);
    for (let i = 0; i < 200 && !W.sendHung; i++) await new Promise((r) => setTimeout(r, 10));
    expect(W.sendHung).toBe(true);
    expect(W.actions.filter((x: any) => x.type === "send_product")).toHaveLength(1);
    expect(gw.rows.size).toBeGreaterThan(0);                 // o registro sobrevive à exceção (há nova tentativa pela frente)
    expect(stateOf().pending).toBeDefined();               // compromisso pendente gravado ANTES do envio
    const cardMsgs = W.history.filter((m: any) => m.direction === "out" && !m.isPrivate).length;
    expect(cardMsgs).toBe(1);                              // só o cartão saiu

    // Reinício: nada de memória sobrevive; só banco (registro + estado).
    // Passou o tempo da concessão: o dono morto deixou o envio como 'iniciado'.
    for (const r of gw.rows.values()) { const v = JSON.parse(r.value); if (v.state === "started") { v.startedAt -= 120_000; r.value = JSON.stringify(v); } }
    vi.resetModules();
    W.script.push(step(calls, "Enviei o cartão e consigo R$ 900,00."));
    await runTurn(1);
    expect(W.actions.filter((x: any) => x.type === "send_product")).toHaveLength(1);        // cartão não repete
    expect(W.sent.filter((t: string) => t.startsWith("Enviei o cartão e consigo"))).toHaveLength(1); // resposta final uma vez
    const st = stateOf();
    expect(st.pending ?? null).toBeNull();
    expect((st.presented?.a ?? []).some((c: any) => c.finalPrice === 900)).toBe(true);
    expect(gw.rows.size).toBe(0);                          // fim do turno: o motor limpou o registro
    for (const r of gw.rows.values()) expect(r.value).not.toContain("consigo");
  });

  it("N1: a mensagem com 1000 saiu e o processo morreu antes de registrar; a nova tentativa NÃO chama o modelo, não envia nada e o compromisso é 1000", async () => {
    W.script.push(step([["search_products", { query: "Item a" }]], "O Item a sai por R$ 1.000,00."));
    W.hangAfterSend = true;
    void runTurn(0).catch(() => undefined);
    for (let i = 0; i < 200 && !W.sendHung; i++) await new Promise((r) => setTimeout(r, 10));
    expect(W.sendHung).toBe(true);
    expect(W.sent).toEqual(["O Item a sai por R$ 1.000,00."]);
    for (const r of gw.rows.values()) { const v = JSON.parse(r.value); if (v.state === "started") { v.startedAt -= 120_000; r.value = JSON.stringify(v); } }
    vi.resetModules();
    // Se o modelo fosse chamado, diria 900.
    W.script.push(step([["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], "Consigo R$ 900,00."));
    await runTurn(1);
    expect(W.script).toHaveLength(1);                                   // o modelo não foi chamado
    expect(W.sent).toEqual(["O Item a sai por R$ 1.000,00."]);          // nada novo ao cliente
    expect(W.actions).toEqual([]);
    const st = stateOf();
    expect((st.presented?.a ?? []).map((c: any) => c.finalPrice)).toEqual([1000]);
    expect(st.pending ?? null).toBeNull();
    expect(gw.rows.size).toBe(0);
  });
});
