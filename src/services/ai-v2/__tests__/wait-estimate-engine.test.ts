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
  // Sonda da posse da conversa (resposta humana depois do início do turno): fora do `messageFindFirst` dos outros testes.
  humanOutFindFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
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

const waitMocks = vi.hoisted(() => ({ gate: vi.fn(), later: vi.fn(), note: vi.fn(), noDest: vi.fn() }));
vi.mock("../wait-estimate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wait-estimate")>()),
  gateWaitEstimate: waitMocks.gate,
  runLaterEffects: waitMocks.later,
  writeWaitNote: waitMocks.note,
}));
vi.mock("../handoff-readiness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../handoff-readiness")>()),
  gateHandoffDestination: waitMocks.noDest,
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

vi.mock("@/lib/prisma", () => ({
  prisma: {
    aIAgentConfig: { findUnique: mocks.prismaAIAgentFindUnique },
    aIAgentConfigVersion: { findFirst: mocks.versionFindFirst },
    conversation: { findUnique: mocks.prismaConversationFindUnique, updateMany: mocks.conversationUpdateMany },
    distributionPending: { findFirst: mocks.pendingFindFirst },
    aISimpleConversationState: { updateMany: mocks.stateUpdateMany },
    aISimpleTurnLog: { findFirst: mocks.turnLogFindFirst },
    message: { findMany: mocks.messageFindMany, findFirst: (args: { where?: { authorType?: string } }) => (args?.where?.authorType === "human" ? mocks.humanOutFindFirst() : (mocks.messageFindFirst as unknown as (a?: unknown) => Promise<unknown>)(args)) },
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
  isAiAttendanceEnabledFresh: mocks.attendanceEnabled,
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

function makeState(stage: string, owner = "agente", counters: Record<string, unknown> = {}) {
  return { id: "state-1", conversationId: "conv-1", agentId: "agent-1", stage, owner, themeId: null, counters, versionId: null, postCloseWindowEndAt: null, closeReason: null } as any;
}

function llmHandoff(): { output: V2LLMOutput; inputTokens: number; outputTokens: number; latencyMs: number } {
  return {
    output: { reply: "Vou transferir.", confirmed: null, handoff: true, concluded: false, outOfScope: false, sentiment: "neutral", collected: {}, reason: "Pedido humano", actions: [] } as unknown as V2LLMOutput,
    inputTokens: 10, outputTokens: 5, latencyMs: 100,
  };
}

const POLICY_BUSY = {
  policy: {} as never,
  result: { state: "busy", method: "B", position: 4, ahead: 3, agents: 2, concurrent: 1, samples: 0, windowMinutes: 60, raw: 20, minutes: 20, overMax: false, range: "entre 20 e 30 min", origin: "db" },
};

function withWait(waitEstimate?: Record<string, unknown>) {
  return baseConfig({ handoff: { defaultDestination: { type: "department", id: "dep-1" }, message: "Vou transferir.", humanRequestKeywords: ["humano"], whileQueued: "notify", ...(waitEstimate ? { waitEstimate } : {}) } } as unknown as Partial<V2AgentConfig>);
}

describe("previsão de espera no motor", () => {
  beforeAll(async () => { await import("../engine"); }, 60_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.resolveAgent.mockResolvedValue({ userId: "user-1", agentConfigId: "agent-1", wasAssigned: true });
    mocks.prismaConversationFindUnique.mockResolvedValue({ assignedToId: "user-1", contactId: "contact-1", departmentId: "dep-1" });
    mocks.loadBridge.mockResolvedValue({ variables: {} });
    mocks.mapBridgeVars.mockReturnValue({});
    mocks.getState.mockResolvedValue(makeState("active"));
    mocks.executeActions.mockResolvedValue({ results: [], anyHandoff: false, anyClose: false });
    mocks.sendText.mockResolvedValue({ sent: true });
    mocks.simpleHandoff.mockResolvedValue({ ok: true });
    mocks.upsertState.mockResolvedValue(undefined);
    mocks.logTurn.mockResolvedValue(undefined);
    mocks.attendanceEnabled.mockResolvedValue(true);
    mocks.findInherited.mockResolvedValue(null);
    mocks.writeSummary.mockResolvedValue(null);
    mocks.loadPriorSummary.mockResolvedValue(null);
    mocks.appliedRules.mockResolvedValue(new Set());
    mocks.messageFindMany.mockResolvedValue([]);
    mocks.resolveInline.mockResolvedValue({ updated: 1, missing: 0 });
    mocks.loadContext.mockResolvedValue({ contact: { name: "Pessoa" }, deals: [{ id: "deal-1" }], selectedDeal: { id: "deal-1" }, dealId: "deal-1" });
    mocks.callLLM.mockResolvedValue(llmHandoff());
    waitMocks.noDest.mockResolvedValue({ decision: { kind: "proceed" } });
    waitMocks.gate.mockImplementation(async (input: { config: V2AgentConfig }) => {
      const { readWaitEstimatePolicy } = await import("../wait-estimate");
      const policy = readWaitEstimatePolicy(input.config);
      return policy ? { ...POLICY_BUSY, policy } : null;
    });
    waitMocks.later.mockResolvedValue({});
    waitMocks.note.mockResolvedValue(undefined);
  });

  async function run(userMessage: string, extra: Record<string, unknown> = {}) {
    const { processV2Turn } = await import("../engine");
    return processV2Turn({ conversationId: "conv-1", channel: "meta", userMessage, ...extra });
  }
  const setConfig = (c: V2AgentConfig) => mocks.prismaAIAgentFindUnique.mockResolvedValue({ id: "agent-1", simpleConfig: c, active: true });
  const sentTexts = () => mocks.sendText.mock.calls.map((c) => c[0] as { text: string; interactive?: { kind: string; options: Array<{ title: string }> } | null; bypassDuplicateGuard?: boolean });

  describe("desligado = igual ao main", () => {
    it("sem a opção: mensagem de transferência de sempre, sem botões, sem consulta, sem marca no estado", async () => {
      setConfig(withWait());
      const r = await run("Quero falar com humano");
      expect(r.handoff).toBe(true);
      expect(waitMocks.gate).not.toHaveBeenCalled();
      expect(waitMocks.note).not.toHaveBeenCalled();
      const sent = sentTexts();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toBe("Vou transferir.");
      expect(sent[0].interactive ?? null).toBeNull();
      expect(sent[0].bypassDuplicateGuard).toBe(true);
      expect(mocks.upsertState.mock.calls.every((c) => c[0].counters?.waitOffer === undefined)).toBe(true);
    });

    it("mode=off: idêntico", async () => {
      setConfig(withWait({ mode: "off", busyMessage: "Previsão {faixa}" }));
      await run("Quero falar com humano");
      expect(waitMocks.gate).not.toHaveBeenCalled();
      expect(sentTexts()[0].text).toBe("Vou transferir.");
    });
  });

  describe("oferta na transferência", () => {
    it("substitui a mensagem de transferência pela previsão, com os dois botões, e transfere na hora", async () => {
      setConfig(withWait({ mode: "always" }));
      const r = await run("Quero falar com humano");
      expect(r.handoff).toBe(true);
      expect(mocks.simpleHandoff).toHaveBeenCalledTimes(1);
      const sent = sentTexts();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain("entre 20 e 30 min");
      expect(sent[0].text).not.toContain("Vou transferir.");
      expect(sent[0].interactive?.kind).toBe("buttons");
      expect(sent[0].interactive?.options.map((o) => o.title)).toEqual(["Quero aguardar", "Chamar depois"]);
      expect(sent[0].bypassDuplicateGuard).toBe(true);
      const saved = mocks.upsertState.mock.calls.map((c) => c[0].counters?.waitOffer).filter(Boolean)[0];
      expect(saved).toMatchObject({ labels: ["Quero aguardar", "Chamar depois"], minutes: 20, state: "busy" });
      // nota privada só com números, sem dado pessoal
      const note = waitMocks.note.mock.calls[0][0].content as string;
      expect(note).toBe("Previsão informada: entre 20 e 30 min (3 à frente, 2 disponíveis, 0 atendimentos na janela de 60 min).");
      expect(note).not.toMatch(/Pessoa|\d{8,}/);
      // a ordem: aviso, depois transferência
      expect(mocks.sendText.mock.invocationCallOrder[0]).toBeLessThan(mocks.simpleHandoff.mock.invocationCallOrder[0]);
    });

    it("pedido de pessoa em duas etapas (humanRequestPending): a previsão também sai, com botões e marca no estado", async () => {
      setConfig(withWait({ mode: "always" }));
      mocks.getState.mockResolvedValue(makeState("active", "agente", { humanRequestPending: true }));
      const r = await run("Preciso resolver um problema com a minha conta");
      expect(r.handoff).toBe(true);
      expect(mocks.callLLM).not.toHaveBeenCalled();
      expect(waitMocks.gate).toHaveBeenCalledTimes(1);
      const sent = sentTexts();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain("entre 20 e 30 min");
      expect(sent[0].interactive?.options.map((o) => o.title)).toEqual(["Quero aguardar", "Chamar depois"]);
      const saved = mocks.upsertState.mock.calls.map((c) => c[0].counters?.waitOffer).filter(Boolean)[0];
      expect(saved).toMatchObject({ labels: ["Quero aguardar", "Chamar depois"], state: "busy" });
      expect(waitMocks.note).toHaveBeenCalledTimes(1);
      expect(mocks.sendText.mock.invocationCallOrder[0]).toBeLessThan(mocks.simpleHandoff.mock.invocationCallOrder[0]);
    });

    it("pedido de pessoa em duas etapas com a opção desligada: aviso de sempre", async () => {
      setConfig(withWait());
      mocks.getState.mockResolvedValue(makeState("active", "agente", { humanRequestPending: true }));
      await run("Preciso resolver um problema com a minha conta");
      expect(waitMocks.gate).not.toHaveBeenCalled();
      expect(sentTexts()[0].text).toBe("Vou transferir.");
      expect(sentTexts()[0].interactive ?? null).toBeNull();
    });

    it("abaixo do limite: aviso de sempre", async () => {
      setConfig(withWait({ mode: "above_threshold", thresholdMinutes: 30 }));
      await run("Quero falar com humano");
      expect(waitMocks.gate).toHaveBeenCalledTimes(1);
      expect(sentTexts()[0].text).toBe("Vou transferir.");
      expect(sentTexts()[0].interactive ?? null).toBeNull();
    });

    it("acima do limite: oferece", async () => {
      setConfig(withWait({ mode: "above_threshold", thresholdMinutes: 10 }));
      await run("Quero falar com humano");
      expect(sentTexts()[0].text).toContain("Você quer aguardar");
    });

    it("sem previsão (erro/destino sem cálculo): aviso de sempre", async () => {
      waitMocks.gate.mockResolvedValue(null);
      setConfig(withWait({ mode: "always" }));
      const r = await run("Quero falar com humano");
      expect(r.handoff).toBe(true);
      expect(sentTexts()[0].text).toBe("Vou transferir.");
    });

    it("plano 'sem destino' com aviso de fila decide antes: a previsão não sai", async () => {
      waitMocks.noDest.mockResolvedValue({ decision: { kind: "queue_notice", notice: "Seu pedido foi anotado." }, fact: { policy: "queue_with_notice", reason: "no_one_online", outcome: "queue_notice", destinationType: "department" } });
      setConfig(withWait({ mode: "always" }));
      await run("Quero falar com humano");
      expect(waitMocks.gate).not.toHaveBeenCalled();
      expect(sentTexts()[0].text).toBe("Seu pedido foi anotado.");
    });

    it("plano com destino alternativo: a previsão é calculada para o destino novo", async () => {
      waitMocks.noDest.mockResolvedValue({ decision: { kind: "redirect", destination: { type: "department", id: "dep-2" } } });
      setConfig(withWait({ mode: "always" }));
      await run("Quero falar com humano");
      expect(waitMocks.gate.mock.calls[0][0].destination).toEqual({ type: "department", id: "dep-2" });
    });

    it("não repete a oferta no mesmo ciclo (ainda na fila)", async () => {
      setConfig(withWait({ mode: "always" }));
      mocks.resolveAgent.mockResolvedValue({ userId: "user-1", agentConfigId: "agent-1", wasAssigned: false, queueOnly: true });
      mocks.getState.mockResolvedValue(makeState("active", "pessoa", { waitOffer: { at: new Date().toISOString(), labels: ["Quero aguardar", "Chamar depois"], state: "busy", answered: "wait" } }));
      await run("Quero falar com humano");
      expect(sentTexts().every((t) => !t.text.includes("Você quer aguardar"))).toBe(true);
    });

    it("novo ciclo: a IA retomou (fora da fila), a oferta antiga é zerada e a nova sai", async () => {
      setConfig(withWait({ mode: "always" }));
      mocks.getState.mockResolvedValue(makeState("active", "agente", { waitOffer: { at: new Date().toISOString(), labels: ["Quero aguardar", "Chamar depois"], state: "busy", answered: "wait" } }));
      await run("Quero falar com humano");
      expect(sentTexts()[0].text).toContain("Você quer aguardar");
    });
  });

  describe("resposta do cliente na fila", () => {
    const offered = { waitOffer: { at: new Date().toISOString(), labels: ["Quero aguardar", "Chamar depois"], minutes: 20, state: "busy" } };
    function inQueue(cfg: V2AgentConfig, counters: Record<string, unknown> = offered) {
      setConfig(cfg);
      mocks.resolveAgent.mockResolvedValue({ userId: "user-1", agentConfigId: "agent-1", wasAssigned: false, queueOnly: true });
      mocks.getState.mockResolvedValue(makeState("active", "pessoa", counters));
    }

    it("aguardar: confirmação curta, segue na fila, sem modelo e sem nova transferência", async () => {
      inQueue(withWait({ mode: "always" }));
      const r = await run("Quero aguardar");
      expect(r.handoff).toBe(false);
      expect(mocks.callLLM).not.toHaveBeenCalled();
      expect(mocks.simpleHandoff).not.toHaveBeenCalled();
      expect(sentTexts()).toHaveLength(1);
      expect(sentTexts()[0].text).toContain("segue na fila");
      expect(mocks.resolveInline).not.toHaveBeenCalled();
      expect(mocks.conversationUpdateMany).toHaveBeenCalled(); // volta à fila
      const saved = mocks.upsertState.mock.calls.map((c) => c[0].counters?.waitOffer).filter(Boolean).pop();
      expect(saved.answered).toBe("wait");
      expect(waitMocks.note.mock.calls[0][0].content).toContain("Escolha: aguardar");
    });

    it("chamar depois (padrão keep_queue): confirma e mantém na fila", async () => {
      inQueue(withWait({ mode: "always" }));
      await run("Chamar depois");
      expect(sentTexts()[0].text).toContain("lugar na fila foi mantido");
      expect(waitMocks.later).not.toHaveBeenCalled();
      expect(mocks.resolveInline).not.toHaveBeenCalled();
    });

    it("chamar depois pelo número da opção (fallback sem botões)", async () => {
      inQueue(withWait({ mode: "always" }));
      await run("2");
      expect(sentTexts()[0].text).toContain("lugar na fila foi mantido");
    });

    it("chamar depois + callback_task: cria a tarefa para o destino e mantém na fila", async () => {
      inQueue(withWait({ mode: "always", laterAction: "callback_task" }));
      await run("Chamar depois");
      expect(waitMocks.later).toHaveBeenCalledWith(expect.objectContaining({ action: "callback_task", contactId: "contact-1" }));
      expect(sentTexts()[0].text).toContain("Registramos o seu pedido");
      expect(mocks.resolveInline).not.toHaveBeenCalled();
    });

    it("chamar depois + close: tabula, cancela a espera, despede e encerra", async () => {
      waitMocks.later.mockResolvedValue({ tabulated: true });
      inQueue(withWait({ mode: "always", laterAction: "close", laterTabulationId: "tab-1" }));
      const r = await run("Chamar depois");
      expect(waitMocks.later).toHaveBeenCalledWith(expect.objectContaining({ action: "close", tabulationId: "tab-1" }));
      expect(sentTexts()[0].text).toContain("é só nos chamar novamente");
      expect(mocks.resolveInline).toHaveBeenCalledTimes(1);
      expect(r.closed).toBe(true);
      // a despedida sai antes de encerrar
      expect(mocks.sendText.mock.invocationCallOrder[0]).toBeLessThan(mocks.resolveInline.mock.invocationCallOrder[0]);
    });

    it("N3 adversarial: alguém pega a conversa da fila durante tabulação/resumo → a IA NÃO resolve", async () => {
      waitMocks.later.mockResolvedValue({ tabulated: true });
      mocks.writeSummary.mockImplementation(async () => {
        mocks.prismaConversationFindUnique.mockResolvedValue({ assignedToId: "pessoa-9", contactId: "contact-1", departmentId: "dep-1" });
        return null;
      });
      inQueue(withWait({ mode: "always", laterAction: "close", laterTabulationId: "tab-1" }));
      const r = await run("Chamar depois");
      expect(mocks.resolveInline).not.toHaveBeenCalled();
      expect(r.closed).toBe(false);
    });

    it("N3: leitura de posse falha ANTES dos efeitos → não tabula, não cancela a distribuição, não diz 'encerrado' e segue na fila", async () => {
      waitMocks.later.mockResolvedValue({ tabulated: true });
      // Só a leitura da posse (select só do responsável) falha; as demais leituras seguem.
      mocks.prismaConversationFindUnique.mockImplementation(async (a: { select?: Record<string, unknown> }) => {
        const keys = Object.keys(a?.select ?? {});
        if (keys.length === 1 && keys[0] === "assignedToId") throw new Error("leitura falhou");
        return { assignedToId: "user-1", contactId: "contact-1", departmentId: "dep-1" };
      });
      inQueue(withWait({ mode: "always", laterAction: "close", laterTabulationId: "tab-1" }));
      const r = await run("Chamar depois");
      expect(waitMocks.later).not.toHaveBeenCalled();
      expect(mocks.resolveInline).not.toHaveBeenCalled();
      expect(r.closed).toBe(false);
      expect(sentTexts()[0].text).toContain("lugar na fila foi mantido");
      expect(sentTexts()[0].text).not.toContain("é só nos chamar novamente");
    });

    // Leituras de posse (select só do responsável): 1ª antes dos efeitos, 2ª (stillQueued) antes do encerramento,
    // 3ª dentro de closeState (depois da tabulação e do resumo). Depois que os efeitos rodaram, erro de leitura
    // não impede encerrar (como origin/main); só pessoa que assumiu impede.
    const ownerReads = (plan: Array<"ok" | "erro" | "pessoa">) => {
      let n = 0;
      mocks.prismaConversationFindUnique.mockImplementation(async (a: { select?: Record<string, unknown> }) => {
        const keys = Object.keys(a?.select ?? {});
        if (keys.length === 1 && keys[0] === "assignedToId") {
          const step = plan[Math.min(n, plan.length - 1)];
          n += 1;
          if (step === "erro") throw new Error("leitura falhou");
          if (step === "pessoa") return { assignedToId: "pessoa-9" };
          return { assignedToId: "user-1" };
        }
        return { assignedToId: "user-1", contactId: "contact-1", departmentId: "dep-1" };
      });
    };
    const closeWithReads = async (plan: Array<"ok" | "erro" | "pessoa">) => {
      waitMocks.later.mockResolvedValue({ tabulated: true });
      ownerReads(plan);
      inQueue(withWait({ mode: "always", laterAction: "close", laterTabulationId: "tab-1" }));
      return run("Chamar depois");
    };

    it("B1: erro na 2ª leitura (depois dos efeitos) → encerra como origin/main (nunca aberta, sem dono e sem pendência)", async () => {
      const r = await closeWithReads(["ok", "erro", "ok"]);
      expect(waitMocks.later).toHaveBeenCalledTimes(1);
      expect(mocks.resolveInline).toHaveBeenCalledTimes(1);
      expect(r.closed).toBe(true);
    });

    it("B2: erro na 3ª leitura (dentro de closeState) → encerra", async () => {
      const r = await closeWithReads(["ok", "ok", "erro"]);
      expect(waitMocks.later).toHaveBeenCalledTimes(1);
      expect(mocks.resolveInline).toHaveBeenCalledTimes(1);
      expect(r.closed).toBe(true);
    });

    it("B2b: erro em todas as leituras depois da 1ª → encerra", async () => {
      const r = await closeWithReads(["ok", "erro"]);
      expect(mocks.resolveInline).toHaveBeenCalledTimes(1);
      expect(r.closed).toBe(true);
    });

    it("B3: pessoa assume entre a 1ª e a 2ª leitura → não encerra (a conversa tem dono)", async () => {
      const r = await closeWithReads(["ok", "pessoa"]);
      expect(mocks.resolveInline).not.toHaveBeenCalled();
      expect(r.closed).toBe(false);
    });

    it("B4: pessoa assume entre a 2ª e a 3ª leitura → não encerra (a conversa tem dono)", async () => {
      const r = await closeWithReads(["ok", "ok", "pessoa"]);
      expect(mocks.resolveInline).not.toHaveBeenCalled();
      expect(r.closed).toBe(false);
    });

    it("B5: falha de leitura ANTES dos efeitos segue mantendo na fila (nada foi tabulado nem cancelado)", async () => {
      const r = await closeWithReads(["erro"]);
      expect(waitMocks.later).not.toHaveBeenCalled();
      expect(mocks.resolveInline).not.toHaveBeenCalled();
      expect(r.closed).toBe(false);
    });

    it("close com tabulação não aplicada (ok:false): mantém na fila", async () => {
      waitMocks.later.mockResolvedValue({ tabulated: false });
      inQueue(withWait({ mode: "always", laterAction: "close", laterTabulationId: "tab-1" }));
      const r = await run("Chamar depois");
      expect(r.closed).toBe(false);
      expect(mocks.resolveInline).not.toHaveBeenCalled();
      expect(sentTexts()[0].text).toContain("lugar na fila foi mantido");
    });

    it("oferta velha (fora da validade): '2' vira texto comum, não escolha", async () => {
      inQueue(withWait({ mode: "always", laterAction: "close", laterTabulationId: "tab-1" }), { waitOffer: { ...offered.waitOffer, at: "2020-01-01T00:00:00Z" } });
      const r = await run("2");
      expect(waitMocks.later).not.toHaveBeenCalled();
      expect(r.closed).toBe(false);
    });

    it("callback_task usa o destino planejado guardado na oferta", async () => {
      inQueue(withWait({ mode: "always", laterAction: "callback_task" }), { waitOffer: { ...offered.waitOffer, planned: { type: "department", id: "dep-9" } } });
      await run("Chamar depois");
      expect(waitMocks.later).toHaveBeenCalledWith(expect.objectContaining({ destination: { type: "department", id: "dep-9" } }));
    });

    it("close com falha nos efeitos: mantém na fila (nunca encerra às cegas)", async () => {
      waitMocks.later.mockResolvedValue({ error: "falhou" });
      inQueue(withWait({ mode: "always", laterAction: "close", laterTabulationId: "tab-1" }));
      const r = await run("Chamar depois");
      expect(r.closed).toBe(false);
      expect(mocks.resolveInline).not.toHaveBeenCalled();
      expect(sentTexts()[0].text).toContain("lugar na fila foi mantido");
    });

    it("sem resposta ou outra mensagem: segue o aviso de fila de sempre (sem timer, sem envio proativo)", async () => {
      inQueue(withWait({ mode: "always" }));
      await run("Quero saber a data prevista");
      expect(waitMocks.later).not.toHaveBeenCalled();
      expect(sentTexts().map((s) => s.text).join("|")).toContain("fila");
      expect(sentTexts().map((s) => s.text).join("|")).not.toContain("Combinado");
    });

    it("oferta já respondida não é tratada de novo", async () => {
      inQueue(withWait({ mode: "always" }), { waitOffer: { ...offered.waitOffer, answered: "wait" } });
      await run("Quero aguardar");
      expect(sentTexts().map((s) => s.text).join("|")).not.toContain("Combinado");
    });

    describe("já na fila, modelo transfere para outro departamento (whileQueued answer)", () => {
      const QUEUED = "Você já está na fila de atendimento. Em instantes alguém da equipe continua com você por aqui.";
      const answerConfig = (waitEstimate?: Record<string, unknown>) =>
        baseConfig({ handoff: { defaultDestination: { type: "department", id: "dep-2" }, message: "Vou transferir.", humanRequestKeywords: ["humano"], whileQueued: "answer", ...(waitEstimate ? { waitEstimate } : {}) } } as unknown as Partial<V2AgentConfig>);

      it("opção ligada, oferta já feita: aviso de fila, sem nova oferta e sem a mensagem de transferência", async () => {
        inQueue(answerConfig({ mode: "always" }), { waitOffer: { at: new Date().toISOString(), labels: ["Quero aguardar", "Chamar depois"], state: "busy", minutes: 20 } });
        await run("Ainda estou esperando, alguém pode me atender?");
        const texts = sentTexts().map((t) => t.text);
        expect(texts.some((t) => t.includes(QUEUED))).toBe(true);
        expect(texts.every((t) => !t.includes("Você quer aguardar"))).toBe(true);
        expect(texts.every((t) => t !== "Vou transferir.")).toBe(true);
        expect(mocks.upsertState.mock.calls[mocks.upsertState.mock.calls.length - 1]?.[0].counters?.waitOffer).toBeTruthy();
      });

      it("opção desligada: mesmo resultado (aviso de fila)", async () => {
        inQueue(answerConfig(), {});
        await run("Ainda estou esperando, alguém pode me atender?");
        const texts = sentTexts().map((t) => t.text);
        expect(waitMocks.gate).not.toHaveBeenCalled();
        expect(texts.some((t) => t.includes(QUEUED))).toBe(true);
        expect(texts.every((t) => t !== "Vou transferir.")).toBe(true);
      });
    });
  });
});
