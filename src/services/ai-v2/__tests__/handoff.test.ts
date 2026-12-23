import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Transferência da v2: um destino por tipo (departamento, pessoa, agente de
 * IA, regra de distribuição) e a saída quando o destino falha. Sem regra de
 * produto: a rota é só a da configuração.
 */

const mocks = vi.hoisted(() => ({
  executeDistribution: vi.fn(async (_args: Record<string, unknown>) => undefined),
  conversationUpdateMany: vi.fn(async (_args: { where: unknown; data: { assignedToId: unknown } }) => ({ count: 1 })),
  conversationUpdate: vi.fn(async (_args: unknown) => ({})),
  agentFindUnique: vi.fn(async (_args: unknown): Promise<unknown> => null),
  ruleFindUnique: vi.fn(async (_args: unknown): Promise<unknown> => null),
  ruleUpdate: vi.fn(async (_args: unknown) => ({})),
  isAgentAvailable: vi.fn(async (_userId: string) => true),
  requeueTurn: vi.fn(async (_turnId: string) => undefined),
  traceStep: vi.fn((_step: string, _detail: string) => undefined),
  enqueue: vi.fn(async (_a: Record<string, unknown>): Promise<void> => undefined),
  logEvent: vi.fn(async (_a: Record<string, unknown>): Promise<void> => undefined),
  dealFindUnique: vi.fn(async (_args: unknown): Promise<{ stageId: string; contactId: string | null } | null> => null),
  updateDeal: vi.fn(async (_id: string, _data: unknown) => ({})),
  notifyStage: vi.fn(
    async (
      _dealId: string,
      _fromStageId: string | null,
      _toStageId: string,
      _extra: { contactId?: string | null; depth: number },
    ) => undefined,
  ),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { updateMany: mocks.conversationUpdateMany, update: mocks.conversationUpdate },
    aIAgentConfig: { findUnique: mocks.agentFindUnique },
    distributionRule: { findUnique: mocks.ruleFindUnique, update: mocks.ruleUpdate },
    deal: { findUnique: mocks.dealFindUnique },
  },
}));
vi.mock("@/services/deals", () => ({
  updateDeal: (id: string, data: { stageId: string }) => mocks.updateDeal(id, data),
}));
vi.mock("@/services/automation-triggers", () => ({
  notifyDealStageChanged: (
    dealId: string,
    fromStageId: string | null,
    toStageId: string,
    extra: { contactId?: string | null; depth: number },
  ) => mocks.notifyStage(dealId, fromStageId, toStageId, extra),
}));
vi.mock("@/services/distribution/pending-shared", () => ({ ensureConversationInWaitingQueue: mocks.enqueue }));
vi.mock("@/services/activity-log", () => ({ logEvent: mocks.logEvent }));
vi.mock("@/services/distribution", () => ({ executeDistribution: mocks.executeDistribution }));
vi.mock("@/services/lead-distribution", () => ({ isAgentAvailable: mocks.isAgentAvailable }));
vi.mock("@/services/ai/turn-manager", () => ({ requeueTurnForAssignee: mocks.requeueTurn }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("../trace", () => ({ traceStep: mocks.traceStep }));

import { simpleHandoff } from "../handoff";

const released = () => mocks.conversationUpdateMany.mock.calls.some((c) => c[0].data.assignedToId === null);

describe("transferência resiliente", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isAgentAvailable.mockResolvedValue(true);
    mocks.executeDistribution.mockResolvedValue(undefined);
    mocks.enqueue.mockResolvedValue(undefined);
  });

  it("distribuição fora do ar: fila da equipe pela rota padrão, falha registrada, sem ok falso", async () => {
    mocks.executeDistribution.mockRejectedValue(new Error("distribuição indisponível"));
    const out = await simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", destination: { type: "department", id: "dep-1" } });
    expect(out).toEqual({ ok: false, error: "handoff_failed", queued: true, keptWithAi: false });
    expect(mocks.enqueue).toHaveBeenCalledWith({ conversationId: "conv-1", contactId: "ct-1", triggerSource: "AI_AGENT" });
    expect(mocks.conversationUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "conv-1" }), data: { assignedToId: null } }));
    expect(mocks.traceStep).toHaveBeenCalledWith("transferência", expect.stringContaining("falhou"));
    // Evento auditável handoff_failed.
    expect(mocks.logEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: "AI_AGENT_HANDOFF_FAILED",
      conversationId: "conv-1",
      meta: expect.objectContaining({ code: "handoff_failed", queued: true, keptWithAi: false, destinationType: "department" }),
    }));
  });

  it("destino sem id (usuário apagado da configuração): mesma saída, sem exceção", async () => {
    const out = await simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", destination: { type: "user" } });
    expect(out).toMatchObject({ ok: false, queued: true });
    expect(mocks.conversationUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.executeDistribution).not.toHaveBeenCalled();
  });

  it("sem rota humana (sem contato): a IA segue com a conversa, não solta nem enfileira, e a falha fica registrada", async () => {
    mocks.executeDistribution.mockRejectedValue(new Error("fora do ar"));
    const out = await simpleHandoff({ conversationId: "conv-1", destination: { type: "department", id: "dep-1" } });
    expect(out).toEqual({ ok: false, error: "handoff_failed", queued: false, keptWithAi: true });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(released()).toBe(false);
    expect(mocks.logEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "AI_AGENT_HANDOFF_FAILED", meta: expect.objectContaining({ keptWithAi: true, queued: false }) }));
  });

  it("fila indisponível também: a IA segue (soltar deixaria a conversa órfã)", async () => {
    mocks.executeDistribution.mockRejectedValue(new Error("fora do ar"));
    mocks.enqueue.mockRejectedValue(new Error("fila fora"));
    const out = await simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", destination: { type: "department", id: "dep-1" } });
    expect(out).toMatchObject({ ok: false, queued: false, keptWithAi: true });
    expect(released()).toBe(false);
  });

  it("transferência que deu certo: ok, sem fila e sem evento de falha", async () => {
    const out = await simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", destination: { type: "department", id: "dep-1" } });
    expect(out).toEqual({ ok: true });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.logEvent).not.toHaveBeenCalled();
  });

  it("caminho normal: distribui e libera a conversa da IA", async () => {
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "department", id: "dep-1" } });
    expect(mocks.executeDistribution).toHaveBeenCalledTimes(1);
    expect(mocks.conversationUpdateMany).toHaveBeenCalledTimes(1);
  });
});

describe("rota por tipo de destino", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isAgentAvailable.mockResolvedValue(true);
    mocks.executeDistribution.mockResolvedValue(undefined);
  });

  it("departamento: distribuição no departamento, origem AI_AGENT, sem cair em toda a organização", async () => {
    await simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", dealId: "deal-1", destination: { type: "department", id: "dep-1" } });
    expect(mocks.executeDistribution).toHaveBeenCalledWith({
      conversationId: "conv-1",
      contactId: "ct-1",
      dealId: "deal-1",
      triggerSource: "AI_AGENT",
      ownershipOrigin: "ai_agent",
      departmentId: "dep-1",
      reassign: true,
      allowOrgWideFallback: false,
    });
    expect(released()).toBe(true);
  });

  it("etapa ao chamar a equipe: move o negócio antes de distribuir", async () => {
    mocks.dealFindUnique.mockResolvedValue({ stageId: "etapa-atual", contactId: "ct-1" });
    await simpleHandoff({
      conversationId: "conv-1",
      contactId: "ct-1",
      dealId: "deal-1",
      destination: { type: "department", id: "dep-1" },
      moveToStageId: "etapa-equipe",
    });
    expect(mocks.updateDeal).toHaveBeenCalledWith("deal-1", { stageId: "etapa-equipe" });
    expect(mocks.notifyStage).toHaveBeenCalledWith("deal-1", "etapa-atual", "etapa-equipe", { contactId: "ct-1", depth: 0 });
    expect(mocks.updateDeal.mock.invocationCallOrder[0]).toBeLessThan(mocks.executeDistribution.mock.invocationCallOrder[0]);
  });

  it("mesma etapa ou destino agente de IA: não move o negócio", async () => {
    mocks.dealFindUnique.mockResolvedValue({ stageId: "etapa-equipe", contactId: "ct-1" });
    await simpleHandoff({
      conversationId: "conv-1",
      dealId: "deal-1",
      destination: { type: "department", id: "dep-1" },
      moveToStageId: "etapa-equipe",
    });
    mocks.agentFindUnique.mockResolvedValue({ userId: "ai-user-2", engine: "simple", active: true });
    await simpleHandoff({
      conversationId: "conv-1",
      dealId: "deal-1",
      destination: { type: "ai_agent", id: "agent-2" },
      moveToStageId: "etapa-equipe",
    });
    expect(mocks.updateDeal).not.toHaveBeenCalled();
  });

  it("pessoa: atribui direto e não passa pela distribuição", async () => {
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "user", id: "u-7" } });
    expect(mocks.conversationUpdate).toHaveBeenCalledWith({ where: { id: "conv-1" }, data: { assignedToId: "u-7" } });
    expect(mocks.executeDistribution).not.toHaveBeenCalled();
  });

  it("agente de IA: atribui ao usuário do agente, não solta da IA e reaproveita o turno em andamento", async () => {
    mocks.agentFindUnique.mockResolvedValue({ userId: "ai-user-2", engine: "simple", active: true });
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "ai_agent", id: "agent-2" }, turnId: "turn-9" });
    expect(mocks.agentFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "agent-2" } }));
    expect(mocks.conversationUpdate).toHaveBeenCalledWith({ where: { id: "conv-1" }, data: { assignedToId: "ai-user-2" } });
    expect(released()).toBe(false);
    expect(mocks.requeueTurn).toHaveBeenCalledWith("turn-9");
    expect(mocks.traceStep).not.toHaveBeenCalled();
  });

  it("agente de IA sem turno em andamento: não cria turno; falha ao reenfileirar não derruba", async () => {
    mocks.agentFindUnique.mockResolvedValue({ userId: "ai-user-2", engine: "simple", active: true });
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "ai_agent", id: "agent-2" } });
    expect(mocks.requeueTurn).not.toHaveBeenCalled();

    mocks.requeueTurn.mockRejectedValueOnce(new Error("fila indisponível"));
    await expect(simpleHandoff({ conversationId: "conv-1", destination: { type: "ai_agent", id: "agent-2" }, turnId: "turn-1" })).resolves.toEqual({ ok: true });
    expect(mocks.conversationUpdate).toHaveBeenCalledTimes(2);
  });

  it("agente de IA de destino desligado ou de outro motor: atribui, mas avisa no rastro", async () => {
    mocks.agentFindUnique.mockResolvedValue({ userId: "ai-user-3", engine: "legacy", active: false });
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "ai_agent", id: "agent-3" } });
    expect(mocks.conversationUpdate).toHaveBeenCalledWith({ where: { id: "conv-1" }, data: { assignedToId: "ai-user-3" } });
    const traces = mocks.traceStep.mock.calls.map((c) => String(c[1]));
    expect(traces.some((t) => t.includes("motor antigo"))).toBe(true);
    expect(traces.some((t) => t.includes("desligado"))).toBe(true);
  });

  it("agente de IA apagado: conversa vai para a fila da equipe, sem exceção", async () => {
    mocks.agentFindUnique.mockResolvedValue(null);
    await expect(simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", destination: { type: "ai_agent", id: "agent-x" } })).resolves.toMatchObject({ ok: false, queued: true });
    expect(mocks.conversationUpdate).not.toHaveBeenCalled();
    expect(released()).toBe(true);
    expect(mocks.traceStep).toHaveBeenCalledWith("transferência", expect.stringContaining("não encontrado"));
  });

  it("regra de distribuição em rodízio: pula quem está indisponível e grava a posição", async () => {
    mocks.ruleFindUnique.mockResolvedValue({
      id: "rule-1",
      mode: "ROUND_ROBIN",
      lastIndex: 0,
      members: [{ userId: "u-1" }, { userId: "u-2" }, { userId: "u-3" }],
    });
    mocks.isAgentAvailable.mockImplementation(async (userId: string) => userId === "u-3");
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "distribution_rule", id: "rule-1" } });
    expect(mocks.isAgentAvailable.mock.calls.map((c) => c[0])).toEqual(["u-2", "u-3"]);
    expect(mocks.ruleUpdate).toHaveBeenCalledWith({ where: { id: "rule-1" }, data: { lastIndex: 2 } });
    expect(mocks.conversationUpdate).toHaveBeenCalledWith({ where: { id: "conv-1" }, data: { assignedToId: "u-3" } });
    expect(mocks.executeDistribution).not.toHaveBeenCalled();
  });

  it("regra de distribuição em rodízio: dá a volta completa a partir da última posição", async () => {
    mocks.ruleFindUnique.mockResolvedValue({
      id: "rule-1",
      mode: "ROUND_ROBIN",
      lastIndex: 2,
      members: [{ userId: "u-1" }, { userId: "u-2" }, { userId: "u-3" }],
    });
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "distribution_rule", id: "rule-1" } });
    expect(mocks.ruleUpdate).toHaveBeenCalledWith({ where: { id: "rule-1" }, data: { lastIndex: 0 } });
    expect(mocks.conversationUpdate).toHaveBeenCalledWith({ where: { id: "conv-1" }, data: { assignedToId: "u-1" } });
  });

  it("regra de distribuição sem rodízio: primeiro membro disponível, sem gravar posição", async () => {
    mocks.ruleFindUnique.mockResolvedValue({
      id: "rule-2",
      mode: "FIRST_AVAILABLE",
      lastIndex: 5,
      members: [{ userId: "u-1" }, { userId: "u-2" }],
    });
    mocks.isAgentAvailable.mockImplementation(async (userId: string) => userId === "u-2");
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "distribution_rule", id: "rule-2" } });
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
    expect(mocks.conversationUpdate).toHaveBeenCalledWith({ where: { id: "conv-1" }, data: { assignedToId: "u-2" } });
  });

  it("regra de distribuição sem ninguém disponível (ou sem membros, ou apagada): fila da equipe sem departamento", async () => {
    mocks.ruleFindUnique.mockResolvedValue({ id: "rule-1", mode: "ROUND_ROBIN", lastIndex: 0, members: [{ userId: "u-1" }] });
    mocks.isAgentAvailable.mockResolvedValue(false);
    await simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", destination: { type: "distribution_rule", id: "rule-1" } });
    expect(mocks.conversationUpdate).not.toHaveBeenCalled();
    expect(mocks.executeDistribution).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-1", contactId: "ct-1", triggerSource: "AI_AGENT", reassign: true, allowOrgWideFallback: false }));
    expect(mocks.executeDistribution.mock.calls[0][0]).not.toHaveProperty("departmentId");

    mocks.ruleFindUnique.mockResolvedValue({ id: "rule-1", mode: "ROUND_ROBIN", lastIndex: 0, members: [] });
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "distribution_rule", id: "rule-1" } });
    mocks.ruleFindUnique.mockResolvedValue(null);
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "distribution_rule", id: "rule-1" } });
    expect(mocks.executeDistribution).toHaveBeenCalledTimes(3);
    expect(mocks.ruleUpdate).not.toHaveBeenCalled();
  });

  it("regra de distribuição sem id: fila da equipe sem exceção", async () => {
    await expect(simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", destination: { type: "distribution_rule" } })).resolves.toMatchObject({ ok: false, queued: true });
    expect(mocks.ruleFindUnique).not.toHaveBeenCalled();
    expect(released()).toBe(true);
  });

  it("tipo desconhecido (fluxo de automação, por exemplo): por segurança, fila da equipe", async () => {
    await simpleHandoff({ conversationId: "conv-1", destination: { type: "automation" as never, id: "auto-1" } });
    expect(mocks.executeDistribution).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-1", triggerSource: "AI_AGENT" }));
    expect(mocks.executeDistribution.mock.calls[0][0]).not.toHaveProperty("departmentId");
    expect(released()).toBe(true);
  });
});
