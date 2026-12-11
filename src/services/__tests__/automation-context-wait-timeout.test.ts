/**
 * `services/automation-context` — espera de resposta e sweeper de timeout
 * sem Postgres/Redis (CL-15). Timers falsos.
 *
 * Cobre:
 *  - `pauseContext` (PAUSED + SSE `automation_state` com organizationId).
 *  - `processIncomingMessage` em `wait_for_reply`: retoma pelo
 *    `receivedGotoStepId` salvando a resposta na variável; ao cair num
 *    passo pausante arma `timeoutAt` (TTL de segurança ou `timeoutMs` do
 *    autor); handoff (IA atendendo, consultor falou depois da pausa, passo
 *    que não espera resposta) cancela; envio in-flight não é consumido.
 *  - `processTimeout` / `sweepExpiredTimeouts`: só contextos RUNNING com
 *    `timeoutAt <= agora`, cada um na org do próprio contexto; TTL sintético
 *    encerra sem seguir aresta; inbound novo aborta o timeout.
 *  - `startTimeoutSweeper` / `stopTimeoutSweeper`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    ctx: {
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([] as unknown[]),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    step: { findUnique: vi.fn() },
    message: {
      findFirst: vi.fn().mockResolvedValue(null as { createdAt: Date } | null),
      findMany: vi.fn().mockResolvedValue([] as unknown[]),
    },
    conversation: {
      findFirst: vi.fn(),
      findMany: vi.fn().mockResolvedValue([] as unknown[]),
    },
    baseCtxFindMany: vi.fn().mockResolvedValue([] as unknown[]),
    ssePublish: vi.fn(),
    attendance: vi.fn(),
    continueFromStep: vi.fn().mockResolvedValue(undefined),
    automationLogCreate: vi.fn().mockResolvedValue({ id: "log-1" }),
    updateOrgSeen: [] as Array<{ id: string; org: string | null }>,
    orgBool: vi.fn((_key: string, fallback: boolean) => Promise.resolve(fallback)),
  };
});

vi.mock("@/lib/org-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-settings")>()),
  getOrgSettingBool: (key: string, fallback: boolean) => h.orgBool(key, fallback),
}));

const { logError } = vi.hoisted(() => ({ logError: vi.fn() }));

// O log saiu do `console` e foi para o logger estruturado: o teste espiona
// o logger e mantém a mesma garantia (o erro de um contexto é logado).
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: logError }),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    automationContext: h.ctx,
    automationStep: h.step,
    message: h.message,
    conversation: h.conversation,
    automationLog: { create: h.automationLogCreate },
  },
}));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { automationContext: { findMany: h.baseCtxFindMany } },
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: h.ssePublish } }));
vi.mock("@/services/attendance-guards", () => ({
  getHumanAttendanceForContact: h.attendance,
}));
vi.mock("@/services/automation-executor", () => ({
  continueFromStep: h.continueFromStep,
}));
vi.mock("@/lib/ai-agents/tabulation-classify-policy", () => ({
  messageHasMedia: (msg: { messageType?: string | null } | null | undefined) => {
    const type = (msg?.messageType ?? "").toLowerCase();
    return type === "image" || type === "document" || type === "audio" || type === "video" || type === "sticker";
  },
  isIdleClosingText: () => false,
}));

import { getOrgIdOrNull, runWithContext } from "@/lib/request-context";
import {
  isInFlightPlainSend,
  markPausedTtl,
  PAUSED_CONTEXT_TTL_MS,
  pauseContext,
  pausedStepTimeoutMs,
  processIncomingMessage,
  processTimeout,
  startTimeoutSweeper,
  stopTimeoutSweeper,
  sweepExpiredTimeouts,
  waitForReplyHijacksAiTurn,
} from "@/services/automation-context";

const ORG = "org-a";
const NOW = new Date("2026-09-30T12:00:00Z");
const PAUSED_AT = new Date("2026-09-30T11:00:00Z");

type Step = { id: string; type: string; position: number; config: Record<string, unknown> };

const STEPS: Step[] = [
  { id: "step-send", type: "send_whatsapp_message", position: 0, config: {} },
  {
    id: "step-wait",
    type: "wait_for_reply",
    position: 1,
    config: {
      saveToVariable: "resposta",
      receivedGotoStepId: "step-next",
      timeoutGotoStepId: "step-timeout",
    },
  },
  { id: "step-next", type: "move_stage", position: 2, config: {} },
  { id: "step-timeout", type: "send_whatsapp_message", position: 3, config: {} },
  { id: "step-q", type: "question", position: 4, config: { timeoutMs: 60_000 } },
  { id: "step-delay", type: "delay", position: 5, config: {} },
  { id: "step-finish", type: "finish", position: 6, config: {} },
];

function withSteps(patch: Partial<Record<string, Partial<Step>>>): Step[] {
  return STEPS.map((s) => (patch[s.id] ? { ...s, ...patch[s.id], config: { ...s.config, ...(patch[s.id]!.config ?? {}) } } : s));
}

function ctxRow(over: Record<string, unknown> = {}, steps: Step[] = STEPS) {
  return {
    id: "ctx-1",
    organizationId: ORG,
    automationId: "auto-1",
    contactId: "contact-1",
    currentStepId: "step-wait",
    status: "RUNNING",
    // Vencido por padrão: `processTimeout` só age em contexto vencido.
    timeoutAt: new Date(NOW.getTime() - 1_000),
    variables: { conversationId: "conv-1" },
    createdAt: PAUSED_AT,
    updatedAt: PAUSED_AT,
    automation: { id: "auto-1", name: "Fluxo", steps },
    ...over,
  };
}

function withOrg<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  return runWithContext(
    { organizationId: orgId, userId: "user-1", isSuperAdmin: false },
    fn,
  ) as Promise<T>;
}

function updateData(callIndex = 0): Record<string, unknown> {
  return (h.ctx.update.mock.calls[callIndex]![0] as { data: Record<string, unknown> }).data;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW });
  h.updateOrgSeen.length = 0;
  h.ctx.findMany.mockResolvedValue([]);
  h.ctx.update.mockImplementation(
    async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      h.updateOrgSeen.push({ id: args.where.id, org: getOrgIdOrNull() });
      return { ...ctxRow(), id: args.where.id, ...args.data };
    },
  );
  h.ctx.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
    args.where.id === "ctx-1" ? { id: "ctx-1", status: "RUNNING" } : null,
  );
  h.attendance.mockResolvedValue({
    assignedToId: null,
    assigneeType: null,
    humanAttending: false,
    hasHumanReply: false,
  });
  h.message.findFirst.mockResolvedValue(null);
  h.message.findMany.mockResolvedValue([]);
  h.conversation.findFirst.mockResolvedValue({
    status: "OPEN",
    lastInboundAt: null,
    assignedToId: null,
    assignedTo: null,
    closedAt: null,
  });
  h.conversation.findMany.mockResolvedValue([]);
  h.baseCtxFindMany.mockResolvedValue([]);
});

afterEach(() => {
  stopTimeoutSweeper();
  vi.useRealTimers();
});

describe("pauseContext", () => {
  it("marca PAUSED e avisa o inbox (automation_state) com a org do contexto", async () => {
    const row = await withOrg(ORG, () => pauseContext("ctx-1"));
    expect(h.ctx.update).toHaveBeenCalledWith({ where: { id: "ctx-1" }, data: { status: "PAUSED" } });
    expect(row.status).toBe("PAUSED");
    expect(h.ssePublish).toHaveBeenCalledWith(
      "automation_state",
      expect.objectContaining({
        organizationId: ORG,
        contactId: "contact-1",
        automationId: "auto-1",
        status: "PAUSED",
        active: true,
      }),
    );
  });
});

describe("processIncomingMessage — wait_for_reply", () => {
  it("resposta do cliente retoma pelo receivedGotoStepId, salva a variável e continua a execução", async () => {
    h.ctx.findMany.mockResolvedValueOnce([ctxRow()]);

    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "sim, quero", { conversationId: "conv-1" }),
    );

    expect(out).toMatchObject({ handled: true, replied: true, automationId: "auto-1", contextId: "ctx-1" });
    expect(h.ctx.update).toHaveBeenCalledTimes(1);
    expect(h.ctx.update.mock.calls[0]![0]).toEqual({
      where: { id: "ctx-1" },
      data: {
        currentStepId: "step-next",
        variables: { conversationId: "conv-1", resposta: "sim, quero" },
        timeoutAt: null,
      },
    });
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "step-next", {
      conversationId: "conv-1",
      resposta: "sim, quero",
    });
    expect(h.ssePublish).toHaveBeenCalledWith(
      "automation_state",
      expect.objectContaining({ organizationId: ORG, status: "RUNNING", active: true }),
    );
  });

  it("ao cair num passo pausante SEM timeout do autor arma o TTL de segurança e marca a variável", async () => {
    h.ctx.findMany.mockResolvedValueOnce([
      ctxRow({}, withSteps({ "step-wait": { config: { receivedGotoStepId: "step-timeout" } } })),
    ]);

    await withOrg(ORG, () => processIncomingMessage("contact-1", "ok"));

    const data = updateData();
    expect(data.currentStepId).toBe("step-timeout");
    expect(data.timeoutAt).toEqual(new Date(NOW.getTime() + PAUSED_CONTEXT_TTL_MS));
    expect(data.variables).toMatchObject({ __pausedTtlStepId: "step-timeout", resposta: "ok" });
    // o executor recebe as variáveis SEM o marcador interno
    expect(h.continueFromStep.mock.calls[0]![3]).not.toHaveProperty("__pausedTtlStepId");
  });

  it("passo pausante COM timeoutMs do autor usa o timeout dele, sem marcador de TTL", async () => {
    h.ctx.findMany.mockResolvedValueOnce([
      ctxRow(
        { variables: { conversationId: "conv-1", __pausedTtlStepId: "step-wait" } },
        withSteps({ "step-wait": { config: { receivedGotoStepId: "step-q" } } }),
      ),
    ]);

    await withOrg(ORG, () => processIncomingMessage("contact-1", "ok"));

    const data = updateData();
    expect(data.currentStepId).toBe("step-q");
    expect(data.timeoutAt).toEqual(new Date(NOW.getTime() + 60_000));
    expect(data.variables).not.toHaveProperty("__pausedTtlStepId");
  });

  it("wait_for_reply encadeado: a mesma resposta atravessa a cascata até um passo que executa", async () => {
    const steps = withSteps({
      "step-wait": { config: { receivedGotoStepId: "step-wait-2" } },
    });
    steps.push({
      id: "step-wait-2",
      type: "wait_for_reply",
      position: 7,
      config: { receivedGotoStepId: "step-next" },
    });
    h.ctx.findMany.mockResolvedValueOnce([ctxRow({}, steps)]);

    await withOrg(ORG, () => processIncomingMessage("contact-1", "ok"));
    expect(updateData().currentStepId).toBe("step-next");
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "step-next", expect.anything());
  });

  it("resposta recebida leva a `finish` → contexto COMPLETED sem executar nada", async () => {
    h.ctx.findMany.mockResolvedValueOnce([
      ctxRow({}, withSteps({ "step-wait": { config: { receivedGotoStepId: "step-finish" } } })),
    ]);
    const out = await withOrg(ORG, () => processIncomingMessage("contact-1", "ok"));
    expect(out.handled).toBe(true);
    expect(updateData()).toMatchObject({ status: "COMPLETED", currentStepId: null, timeoutAt: null });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("IA atendendo + texto livre: não rouba o turno do agente — cancela o contexto (handoff)", async () => {
    h.attendance.mockResolvedValue({
      assignedToId: "ai-1",
      assigneeType: "AI",
      humanAttending: false,
      hasHumanReply: false,
    });
    h.ctx.findMany.mockResolvedValueOnce([ctxRow()]);

    const out = await withOrg(ORG, () => processIncomingMessage("contact-1", "qual o valor?"));

    expect(out).toEqual({ handled: false, replied: false });
    expect(updateData()).toEqual({ status: "COMPLETED", currentStepId: null, timeoutAt: null });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("IA atendendo + clique nos botões do agente: o fluxo parado não consome — segue para o agente", async () => {
    h.attendance.mockResolvedValue({
      assignedToId: "ai-1",
      assigneeType: "AI",
      humanAttending: false,
      hasHumanReply: false,
    });
    h.ctx.findMany.mockResolvedValueOnce([ctxRow()]);

    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Preciso de ajuda", { interactiveId: "v2opt_3" }),
    );

    // Antes: o fluxo andava, terminava sem responder e `replied: true`
    // calava a IA.
    expect(out).toEqual({ handled: false, replied: false });
    expect(updateData()).toEqual({ status: "COMPLETED", currentStepId: null, timeoutAt: null });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("IA atendendo + resposta de formulário: fica com o fluxo", async () => {
    h.attendance.mockResolvedValue({
      assignedToId: "ai-1",
      assigneeType: "AI",
      humanAttending: false,
      hasHumanReply: false,
    });
    h.ctx.findMany.mockResolvedValueOnce([ctxRow()]);

    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "[formulário]", { flowReply: true }),
    );
    expect(out.handled).toBe(true);
    expect(updateData().currentStepId).toBe("step-next");
  });

  it("org com o comportamento anterior ligado: clique retoma o fluxo", async () => {
    h.orgBool.mockImplementation((key: string, fallback: boolean) =>
      Promise.resolve(key === "automations.resumeWhileAiAttends" ? true : fallback),
    );
    h.attendance.mockResolvedValue({
      assignedToId: "ai-1",
      assigneeType: "AI",
      humanAttending: false,
      hasHumanReply: false,
    });
    h.ctx.findMany.mockResolvedValueOnce([ctxRow()]);

    try {
      const out = await withOrg(ORG, () =>
        processIncomingMessage("contact-1", "Sim", { interactiveId: "btn_0" }),
      );
      expect(out.handled).toBe(true);
      expect(updateData().currentStepId).toBe("step-next");
    } finally {
      h.orgBool.mockImplementation((_key: string, fallback: boolean) => Promise.resolve(fallback));
    }
  });

  it("consultor falou DEPOIS da pausa cancela; reply humano anterior (flag sticky) não cancela", async () => {
    h.attendance.mockResolvedValue({
      assignedToId: "u-1",
      assigneeType: "HUMAN",
      humanAttending: true,
      hasHumanReply: true,
    });

    h.message.findFirst.mockResolvedValueOnce({ createdAt: new Date(PAUSED_AT.getTime() + 60_000) });
    h.ctx.findMany.mockResolvedValueOnce([ctxRow()]);
    const cancelled = await withOrg(ORG, () => processIncomingMessage("contact-1", "oi"));
    expect(cancelled.handled).toBe(false);
    expect(updateData()).toMatchObject({ status: "COMPLETED" });
    expect(h.continueFromStep).not.toHaveBeenCalled();

    vi.clearAllMocks();
    h.message.findFirst.mockResolvedValueOnce({ createdAt: new Date(PAUSED_AT.getTime() - 60_000) });
    h.ctx.findMany.mockResolvedValueOnce([ctxRow()]);
    const resumed = await withOrg(ORG, () => processIncomingMessage("contact-1", "oi"));
    expect(resumed.handled).toBe(true);
    expect(updateData().currentStepId).toBe("step-next");
  });

  it("texto puro in-flight (sem timeoutAt) não é consumido nem cancelado", async () => {
    h.ctx.findMany.mockResolvedValueOnce([ctxRow({ currentStepId: "step-send", timeoutAt: null })]);
    const out = await withOrg(ORG, () => processIncomingMessage("contact-1", "oi"));
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("2º inbound com a execução ainda no 1º passo (sem timer, recém-criada) não cancela o fluxo", async () => {
    h.ctx.findMany.mockResolvedValueOnce([
      ctxRow({ currentStepId: "step-next", timeoutAt: null, updatedAt: new Date(NOW.getTime() - 3_000) }),
    ]);
    const out = await withOrg(ORG, () => processIncomingMessage("contact-1", "Tudo bem?"));
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.ctx.updateMany).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("mesmo ponteiro sem timer, mas velho (vazado): cancela", async () => {
    h.ctx.findMany.mockResolvedValueOnce([
      ctxRow({ currentStepId: "step-next", timeoutAt: null, updatedAt: new Date(NOW.getTime() - 5 * 60_000) }),
    ]);
    await withOrg(ORG, () => processIncomingMessage("contact-1", "oi"));
    expect(updateData()).toEqual({ status: "COMPLETED", currentStepId: null, timeoutAt: null });
  });

  it("passo que não espera resposta (delay) ou ponteiro morto: cancela para o card sair de Automação", async () => {
    h.ctx.findMany.mockResolvedValueOnce([ctxRow({ currentStepId: "step-delay" })]);
    expect((await withOrg(ORG, () => processIncomingMessage("contact-1", "oi"))).handled).toBe(false);
    expect(updateData()).toEqual({ status: "COMPLETED", currentStepId: null, timeoutAt: null });

    vi.clearAllMocks();
    h.ctx.findMany.mockResolvedValueOnce([ctxRow({ currentStepId: null })]);
    expect((await withOrg(ORG, () => processIncomingMessage("contact-1", "oi"))).handled).toBe(false);
    expect(updateData()).toMatchObject({ status: "COMPLETED" });
  });

  it("sem contexto ativo: nada a fazer", async () => {
    const out = await withOrg(ORG, () => processIncomingMessage("contact-1", "oi"));
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.ctx.update).not.toHaveBeenCalled();
  });
});

describe("processTimeout / sweepExpiredTimeouts", () => {
  it("varre só RUNNING com timeoutAt vencido, processa cada contexto na org DELE e ignora os não-RUNNING", async () => {
    h.baseCtxFindMany.mockImplementation(async (args: { where: { timeoutAt: unknown } }) =>
      args.where.timeoutAt === null
        ? []
        : [
            { id: "ctx-1", organizationId: ORG },
            { id: "ctx-2", organizationId: "org-b" },
          ],
    );
    h.ctx.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
      args.where.id === "ctx-1"
        ? ctxRow()
        : ctxRow({ id: "ctx-2", organizationId: "org-b", status: "PAUSED" }),
    );

    const n = await sweepExpiredTimeouts();

    expect(n).toBe(2);
    expect(h.baseCtxFindMany).toHaveBeenCalledTimes(2);
    expect(h.baseCtxFindMany.mock.calls[0]![0]).toEqual({
      where: { status: "RUNNING", timeoutAt: { not: null, lte: NOW } },
      select: { id: true, organizationId: true },
      take: 100,
    });
    // segunda varredura: RUNNING sem timer, parado há mais de 2 min
    expect(h.baseCtxFindMany.mock.calls[1]![0]).toMatchObject({
      where: { status: "RUNNING", timeoutAt: null, updatedAt: { lte: new Date(NOW.getTime() - 120_000) } },
    });

    // ctx-1 (vencido, RUNNING) seguiu a aresta de timeout dentro da org dele
    expect(h.updateOrgSeen).toEqual([{ id: "ctx-1", org: ORG }]);
    expect(updateData()).toMatchObject({
      currentStepId: "step-timeout",
      timeoutAt: new Date(NOW.getTime() + PAUSED_CONTEXT_TTL_MS),
      variables: { conversationId: "conv-1", __pausedTtlStepId: "step-timeout" },
    });
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "step-timeout", {
      conversationId: "conv-1",
    });
    // ctx-2 (PAUSED) não foi avançado
    expect(h.ctx.update.mock.calls.map((c) => (c[0] as { where: { id: string } }).where.id)).toEqual(["ctx-1"]);
  });

  it("um erro num contexto não impede os demais", async () => {
    h.baseCtxFindMany.mockImplementation(async (args: { where: { timeoutAt: unknown } }) =>
      args.where.timeoutAt === null
        ? []
        : [
            { id: "ctx-err", organizationId: ORG },
            { id: "ctx-1", organizationId: ORG },
          ],
    );
    h.ctx.findUnique.mockImplementation(async (args: { where: { id: string } }) => {
      if (args.where.id === "ctx-err") throw new Error("db down");
      return ctxRow();
    });
    logError.mockClear();

    const n = await sweepExpiredTimeouts();
    expect(n).toBe(1);
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalled();
  });

  it("contextos RUNNING sem timer e parados há mais de 2 min são fechados (vazamento)", async () => {
    h.baseCtxFindMany.mockImplementation(async (args: { where: { timeoutAt: unknown } }) =>
      args.where.timeoutAt === null ? [{ id: "ctx-stale", organizationId: "org-s" }] : [],
    );
    const n = await sweepExpiredTimeouts();
    expect(n).toBe(1);
    expect(h.updateOrgSeen).toEqual([{ id: "ctx-stale", org: "org-s" }]);
    expect(updateData()).toEqual({ status: "COMPLETED", currentStepId: null, timeoutAt: null });
  });

  it("processTimeout ignora contexto inexistente / não-RUNNING / sem step", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(null);
    await withOrg(ORG, () => processTimeout("nope"));
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow({ status: "COMPLETED" }));
    await withOrg(ORG, () => processTimeout("ctx-1"));
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow({ currentStepId: null }));
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("TTL sintético expirado só encerra o contexto — não segue aresta de timeout", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(
      ctxRow({ variables: { conversationId: "conv-1", __pausedTtlStepId: "step-wait" } }),
    );
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(updateData()).toEqual({
      status: "COMPLETED",
      variables: { conversationId: "conv-1", __pausedTtlStepId: "step-wait" },
      currentStepId: null,
      timeoutAt: null,
    });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("lista sem resposta: falha na retomada regrava a espera e registra o erro", async () => {
    const steps = withSteps({
      "step-wait": {
        type: "send_whatsapp_list",
        config: {
          rows: [{ id: "r1", title: "Vaga", gotoStepId: "step-next" }],
          timeoutMs: 3_600_000,
          timeoutAction: "goto",
          timeoutGotoStepId: "step-timeout",
        },
      },
      "step-timeout": {
        type: "remove_tag",
        config: { tagName: "varias vagas enviadas", nextStepId: "step-next" },
      },
    });
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow({ currentStepId: "step-wait" }, steps));
    h.continueFromStep.mockRejectedValueOnce(new Error("db down"));

    await withOrg(ORG, () => processTimeout("ctx-1"));

    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "step-timeout", {
      conversationId: "conv-1",
    });
    expect(updateData(1)).toMatchObject({
      currentStepId: "step-wait",
      timeoutAt: new Date(NOW.getTime() + 60_000),
      variables: {
        conversationId: "conv-1",
        __timeoutResumeRetries: { stepId: "step-wait", n: 1 },
      },
    });
    expect(updateData(1)).not.toHaveProperty("status");
    expect(h.automationLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: ORG,
        automationId: "auto-1",
        contactId: "contact-1",
        stepId: "step-wait",
        stepType: "send_whatsapp_list",
        status: "FAILED",
        message: expect.stringContaining("Nova tentativa em 1 min"),
      }),
    });
  });

  it("lista sem resposta: depois de 5 falhas encerra o fluxo e registra", async () => {
    const steps = withSteps({
      "step-wait": {
        type: "send_whatsapp_list",
        config: {
          rows: [{ id: "r1", title: "Vaga", gotoStepId: "step-next" }],
          timeoutMs: 3_600_000,
          timeoutAction: "goto",
          timeoutGotoStepId: "step-timeout",
        },
      },
      "step-timeout": {
        type: "remove_tag",
        config: { tagName: "varias vagas enviadas" },
      },
    });
    h.ctx.findUnique.mockResolvedValueOnce(
      ctxRow(
        {
          currentStepId: "step-wait",
          variables: {
            conversationId: "conv-1",
            __timeoutResumeRetries: { stepId: "step-wait", n: 5 },
          },
        },
        steps,
      ),
    );
    h.continueFromStep.mockRejectedValueOnce(new Error("db down"));

    await withOrg(ORG, () => processTimeout("ctx-1"));

    expect(updateData(1)).toMatchObject({
      status: "COMPLETED",
      currentStepId: null,
      timeoutAt: null,
    });
    expect(h.automationLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: "FAILED",
        message: expect.stringContaining("Fluxo encerrado"),
      }),
    });
  });

  it("wait_for_reply sem timeoutGotoStepId fecha o contexto", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(
      ctxRow({}, withSteps({ "step-wait": { config: { timeoutGotoStepId: null } } })),
    );
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(updateData()).toMatchObject({ status: "COMPLETED", currentStepId: null });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("inbound novo depois da pausa aborta o timeout (não segue a aresta 'sem resposta')", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow());
    h.conversation.findFirst.mockResolvedValueOnce({
      status: "OPEN",
      lastInboundAt: new Date(PAUSED_AT.getTime() + 5_000),
      assignedToId: null,
      assignedTo: null,
      closedAt: null,
    });
    h.message.findFirst.mockResolvedValueOnce({ id: "in-1" });
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.conversation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "conv-1" } }),
    );
    expect(updateData()).toMatchObject({ status: "COMPLETED", currentStepId: null });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("lastInboundAt novo sem mensagem depois da pausa segue a aresta", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow());
    h.conversation.findFirst.mockResolvedValueOnce({
      status: "OPEN",
      lastInboundAt: new Date(PAUSED_AT.getTime() + 5_000),
      assignedToId: null,
      assignedTo: null,
      closedAt: null,
    });
    h.message.findFirst.mockResolvedValueOnce(null);
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(updateData().currentStepId).toBe("step-timeout");
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
  });

  it("mídia ignorada pelo menu não aborta a aresta de timeout", async () => {
    const steps = withSteps({
      "step-wait": {
        type: "send_whatsapp_interactive",
        config: {
          buttons: [{ id: "btn_0", title: "CLT", gotoStepId: "step-next" }],
          timeoutGotoStepId: "step-timeout",
          onNonText: "stay",
        },
      },
    });
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow({ currentStepId: "step-wait" }, steps));
    h.conversation.findFirst.mockResolvedValueOnce({
      status: "OPEN",
      lastInboundAt: new Date(PAUSED_AT.getTime() + 5_000),
      assignedToId: null,
      assignedTo: null,
      closedAt: null,
    });
    h.message.findFirst.mockResolvedValueOnce({ id: "in-media" });
    h.message.findMany.mockResolvedValueOnce([
      { content: "curriculo.pdf", messageType: "document" },
    ]);
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(updateData().currentStepId).toBe("step-timeout");
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "step-timeout", {
      conversationId: "conv-1",
    });
  });

  it("texto livre depois da pausa ainda aborta o timeout do menu", async () => {
    const steps = withSteps({
      "step-wait": {
        type: "send_whatsapp_interactive",
        config: {
          buttons: [{ id: "btn_0", title: "CLT", gotoStepId: "step-next" }],
          timeoutGotoStepId: "step-timeout",
        },
      },
    });
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow({ currentStepId: "step-wait" }, steps));
    h.conversation.findFirst.mockResolvedValueOnce({
      status: "OPEN",
      lastInboundAt: new Date(PAUSED_AT.getTime() + 5_000),
      assignedToId: null,
      assignedTo: null,
      closedAt: null,
    });
    h.message.findFirst.mockResolvedValueOnce({ id: "in-1" });
    h.message.findMany.mockResolvedValueOnce([
      { content: "quero falar com alguém", messageType: "text" },
    ]);
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(updateData()).toMatchObject({ status: "COMPLETED", currentStepId: null });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("ticket encerrado DURANTE a espera aborta; encerrado ANTES da pausa (reativação) segue", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow());
    h.conversation.findFirst.mockResolvedValueOnce({
      status: "RESOLVED",
      lastInboundAt: null,
      assignedToId: null,
      assignedTo: null,
      closedAt: new Date(PAUSED_AT.getTime() + 1_000),
    });
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(updateData()).toMatchObject({ status: "COMPLETED" });
    expect(h.continueFromStep).not.toHaveBeenCalled();

    vi.clearAllMocks();
    h.ctx.findUnique.mockResolvedValueOnce(ctxRow());
    h.conversation.findFirst.mockResolvedValueOnce({
      status: "RESOLVED",
      lastInboundAt: null,
      assignedToId: null,
      assignedTo: null,
      closedAt: new Date(PAUSED_AT.getTime() - 1_000),
    });
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(updateData().currentStepId).toBe("step-timeout");
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
  });

  it("startTimeoutSweeper agenda varreduras periódicas (idempotente) e stop cancela", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    startTimeoutSweeper(1_000);
    startTimeoutSweeper(1_000);
    await vi.advanceTimersByTimeAsync(2_500);
    // cada varredura = 2 consultas (vencidos + vazados)
    expect(h.baseCtxFindMany).toHaveBeenCalledTimes(4);

    stopTimeoutSweeper();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.baseCtxFindMany).toHaveBeenCalledTimes(4);
    info.mockRestore();
  });
});

describe("helpers puros", () => {
  it("pausedStepTimeoutMs / markPausedTtl", () => {
    expect(pausedStepTimeoutMs(undefined)).toBe(PAUSED_CONTEXT_TTL_MS);
    expect(pausedStepTimeoutMs(0)).toBe(PAUSED_CONTEXT_TTL_MS);
    expect(pausedStepTimeoutMs(5_000)).toBe(5_000);
    expect(markPausedTtl({ a: 1 }, "s1", undefined)).toEqual({ a: 1, __pausedTtlStepId: "s1" });
    expect(markPausedTtl({ a: 1, __pausedTtlStepId: "s0" }, "s1", 5_000)).toEqual({ a: 1 });
  });

  it("waitForReplyHijacksAiTurn / isInFlightPlainSend", () => {
    expect(waitForReplyHijacksAiTurn({ stepType: "wait_for_reply", assigneeType: "AI" })).toBe(true);
    expect(waitForReplyHijacksAiTurn({ stepType: "wait_for_reply", assigneeType: "AI", interactiveId: "btn_0" })).toBe(false);
    expect(waitForReplyHijacksAiTurn({ stepType: "wait_for_reply", assigneeType: "HUMAN" })).toBe(false);
    expect(waitForReplyHijacksAiTurn({ stepType: "question", assigneeType: "AI" })).toBe(false);
    expect(isInFlightPlainSend({ stepType: "send_whatsapp_message", timeoutAt: null })).toBe(true);
    expect(isInFlightPlainSend({ stepType: "send_whatsapp_message", timeoutAt: NOW })).toBe(false);
    expect(isInFlightPlainSend({ stepType: "wait_for_reply", timeoutAt: null })).toBe(false);
  });
});

describe("send_whatsapp_flow — uma saída por espera", () => {
  const FLOW_STEPS: Step[] = [
    {
      id: "step-flow",
      type: "send_whatsapp_flow",
      position: 0,
      config: {
        nextStepId: "step-done",
        elseGotoStepId: "step-else",
        timeoutGotoStepId: "step-timeout",
        timeoutAction: "goto",
        saveToVariable: "formulario",
      },
    },
    { id: "step-done", type: "move_stage", position: 1, config: {} },
    { id: "step-else", type: "send_whatsapp_message", position: 2, config: {} },
    { id: "step-timeout", type: "send_whatsapp_message", position: 3, config: {} },
  ];

  function flowCtx(over: Record<string, unknown> = {}) {
    return ctxRow(
      {
        currentStepId: "step-flow",
        variables: {
          conversationId: "conv-1",
          __awaitingFlow: {
            stepId: "step-flow",
            buttonId: "flow",
            flowToken: "tok-form",
            gotoStepId: "step-done",
            metaFlowId: "111",
            flowName: "Formulario_Redacao",
            conversationId: "conv-1",
          },
        },
        ...over,
      },
      FLOW_STEPS,
    );
  }

  it("mensagem comum segue só Outra resposta", async () => {
    h.ctx.findMany.mockResolvedValueOnce([flowCtx()]);
    const out = await withOrg(ORG, () => processIncomingMessage("contact-1", "quero saber o preço"));
    expect(out.handled).toBe(true);
    expect(h.ctx.updateMany).toHaveBeenCalled();
    expect(h.continueFromStep).toHaveBeenCalledWith(
      "auto-1",
      "contact-1",
      "step-else",
      expect.objectContaining({ lastResponse: "quero saber o preço" }),
    );
  });

  it("token certo conclui o Flow", async () => {
    h.ctx.findMany.mockResolvedValueOnce([flowCtx()]);
    await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Resposta do formulário", {
        flowReply: true,
        flowToken: "tok-form",
        flowPayload: { nome: "Ana" },
        conversationId: "conv-1",
      }),
    );
    expect(h.continueFromStep).toHaveBeenCalledWith(
      "auto-1",
      "contact-1",
      "step-done",
      expect.objectContaining({ formulario: { nome: "Ana" }, flowResponse: { nome: "Ana" } }),
    );
  });

  it("token de outro formulário não conclui este e conclui o Flow que espera esse token", async () => {
    const other = flowCtx({
      id: "ctx-2",
      automationId: "auto-2",
      variables: {
        __awaitingFlow: {
          stepId: "step-flow",
          buttonId: "flow",
          flowToken: "tok-outro",
          gotoStepId: "step-done",
          metaFlowId: "222",
          flowName: "Outro",
          conversationId: "conv-1",
        },
      },
    });
    h.ctx.findMany.mockResolvedValueOnce([flowCtx(), other]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Resposta do formulário", {
        flowReply: true,
        flowToken: "tok-outro",
        conversationId: "conv-1",
      }),
    );
    expect(out.handled).toBe(true);
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.continueFromStep).toHaveBeenCalledWith(
      "auto-2",
      "contact-1",
      "step-done",
      expect.anything(),
    );
  });

  it("token de outro formulário não avança", async () => {
    h.ctx.findMany.mockResolvedValueOnce([flowCtx()]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Resposta do formulário", {
        flowReply: true,
        flowToken: "tok-outro",
        conversationId: "conv-1",
      }),
    );
    expect(out.handled).toBe(true);
    expect(h.ctx.updateMany).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("webhook duplicado não avança de novo", async () => {
    h.ctx.updateMany.mockResolvedValueOnce({ count: 0 });
    h.ctx.findMany.mockResolvedValueOnce([flowCtx()]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Resposta do formulário", {
        flowReply: true,
        flowToken: "tok-form",
        conversationId: "conv-1",
      }),
    );
    expect(out.handled).toBe(true);
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("timeout segue só a saída de prazo e a resposta simultânea não entra", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(flowCtx());
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).toHaveBeenCalledWith(
      "auto-1",
      "contact-1",
      "step-timeout",
      expect.anything(),
    );

    h.ctx.updateMany.mockResolvedValueOnce({ count: 0 });
    h.ctx.findMany.mockResolvedValueOnce([flowCtx()]);
    const late = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Resposta do formulário", {
        flowReply: true,
        flowToken: "tok-form",
        conversationId: "conv-1",
      }),
    );
    expect(late.handled).toBe(true);
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
  });
});

// DNAWORK "Perdido" (06/nov/26, negócio #67210): Formulário FLOW →
// (Flow respondido) Aguardar resposta 1h → condição do currículo;
// (Outra resposta) "é necessário preencher o formulário". A candidata
// respondeu em texto e seguiu o caminho de quem preencheu.
describe("send_whatsapp_flow seguido de Aguardar resposta — as quatro saídas do node", () => {
  const DNA_STEPS: Step[] = [
    {
      id: "flow",
      type: "send_whatsapp_flow",
      position: 0,
      config: {
        __hasExplicitEdges: true,
        nextStepId: "wait",
        elseGotoStepId: "pede-form",
        timeoutGotoStepId: "sem-resposta",
        timeoutAction: "goto",
        timeoutMs: 900_000,
      },
    },
    {
      id: "wait",
      type: "wait_for_reply",
      position: 1,
      config: {
        __hasExplicitEdges: true,
        timeoutMs: 3_600_000,
        receivedGotoStepId: "checa-curriculo",
        timeoutGotoStepId: "encerrada",
      },
    },
    { id: "checa-curriculo", type: "condition", position: 2, config: { __hasExplicitEdges: true } },
    { id: "pede-form", type: "send_whatsapp_message", position: 3, config: { __hasExplicitEdges: true } },
    { id: "sem-resposta", type: "send_whatsapp_message", position: 4, config: { __hasExplicitEdges: true } },
    { id: "encerrada", type: "send_whatsapp_message", position: 5, config: { __hasExplicitEdges: true } },
  ];

  function dnaCtx(configPatch: Record<string, unknown> = {}) {
    const steps = DNA_STEPS.map((s) =>
      s.id === "flow" ? { ...s, config: { ...s.config, ...configPatch } } : s,
    );
    return ctxRow(
      {
        currentStepId: "flow",
        variables: {
          conversationId: "conv-1",
          __awaitingFlow: {
            stepId: "flow",
            buttonId: "flow",
            flowToken: "tok-form",
            gotoStepId: "wait",
            metaFlowId: "111",
            flowName: "Estágio definitivo",
            conversationId: "conv-1",
          },
        },
      },
      steps,
    );
  }

  it("texto no lugar do formulário segue Outra resposta, não o Aguardar resposta", async () => {
    h.ctx.findMany.mockResolvedValueOnce([dnaCtx()]);
    await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Não quero passar meus dados por WhatsApp", {
        conversationId: "conv-1",
      }),
    );
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "pede-form", expect.anything());
  });

  it("formulário respondido passa pelo Aguardar resposta e segue Quando responder", async () => {
    h.ctx.findMany.mockResolvedValueOnce([dnaCtx()]);
    await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Resposta do formulário", {
        flowReply: true,
        flowToken: "tok-form",
        flowPayload: { curriculo: "" },
        conversationId: "conv-1",
      }),
    );
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.continueFromStep).toHaveBeenCalledWith(
      "auto-1",
      "contact-1",
      "checa-curriculo",
      expect.objectContaining({ flowResponse: { curriculo: "" } }),
    );
  });

  it("sem Outra resposta ligada, texto não avança: continua esperando o formulário", async () => {
    h.ctx.findMany.mockResolvedValueOnce([dnaCtx({ elseGotoStepId: "" })]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "oi", { conversationId: "conv-1" }),
    );
    // A mensagem não é da automação: gatilhos e IA seguem no webhook.
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.ctx.updateMany).not.toHaveBeenCalled();
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("sem resposta no prazo do node segue Caso o contato não responda do formulário", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(dnaCtx());
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "sem-resposta", expect.anything());
  });
});

function routedLogs(): Array<Record<string, unknown>> {
  return h.automationLogCreate.mock.calls
    .map((c) => (c[0] as { data: Record<string, unknown> }).data)
    .filter((d) => d.status === "ROUTED");
}

// Cruzeiro Comercial (dez/26): automações de inscrição com Formulário FLOW e
// "Outra resposta" vazia. O passo devolvia `handled: true` para qualquer
// mensagem na espera e o webhook não disparava "mensagem recebida" (a #14
// rodou em 1 de 103 mensagens) nem chamava a IA.
describe("Formulário FLOW sem Outra resposta — mensagem comum não é da automação", () => {
  const STEPS_NO_ELSE: Step[] = [
    {
      id: "flow",
      type: "send_whatsapp_flow",
      position: 0,
      config: {
        __hasExplicitEdges: true,
        nextStepId: "inscricao",
        timeoutGotoStepId: "fim",
        timeoutAction: "goto",
        timeoutMs: 86_400_000,
      },
    },
    { id: "inscricao", type: "move_stage", position: 1, config: { __hasExplicitEdges: true } },
    { id: "fim", type: "finish", position: 2, config: {} },
  ];

  function waitingCtx(over: Record<string, unknown> = {}) {
    return ctxRow(
      {
        currentStepId: "flow",
        variables: {
          conversationId: "conv-1",
          __awaitingFlow: {
            stepId: "flow",
            buttonId: "flow",
            flowToken: "tok-form",
            gotoStepId: "inscricao",
            metaFlowId: "111",
            flowName: "Formulario",
            conversationId: "conv-1",
          },
        },
        ...over,
      },
      STEPS_NO_ELSE,
    );
  }

  it("texto na espera não consome; o formulário preenchido depois ainda conclui", async () => {
    const ctx = waitingCtx();
    h.ctx.findMany.mockResolvedValueOnce([ctx]);
    const first = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "não achei o botão", { conversationId: "conv-1" }),
    );
    expect(first).toEqual({ handled: false, replied: false });
    // Espera intacta: nada reivindica, avança, cancela ou grava rota.
    expect(h.ctx.updateMany).not.toHaveBeenCalled();
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(routedLogs()).toEqual([]);

    h.ctx.findMany.mockResolvedValueOnce([ctx]);
    const second = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Resposta do formulário", {
        flowReply: true,
        flowToken: "tok-form",
        flowPayload: { cpf: "1" },
        conversationId: "conv-1",
      }),
    );
    expect(second.handled).toBe(true);
    expect(second.replied).toBe(true);
    expect(h.ctx.updateMany).toHaveBeenCalledTimes(1);
    expect(h.continueFromStep).toHaveBeenCalledWith(
      "auto-1",
      "contact-1",
      "inscricao",
      expect.objectContaining({ flowResponse: { cpf: "1" } }),
    );
    expect(routedLogs()).toEqual([expect.objectContaining({ stepId: "flow", message: "next" })]);
  });

  it("áudio ou foto na espera também não consome", async () => {
    h.ctx.findMany.mockResolvedValueOnce([waitingCtx()]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "[audio]", { conversationId: "conv-1", messageType: "audio" }),
    );
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.ctx.update).not.toHaveBeenCalled();
  });

  it("outro fluxo do contato esperando resposta recebe a mensagem", async () => {
    const other = ctxRow({
      id: "ctx-2",
      automationId: "auto-2",
      automation: { id: "auto-2", name: "Outro", steps: STEPS },
    });
    h.ctx.findMany.mockResolvedValueOnce([waitingCtx(), other]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "oi", { conversationId: "conv-1" }),
    );
    expect(out).toMatchObject({ handled: true, replied: true, contextId: "ctx-2" });
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.continueFromStep).toHaveBeenCalledWith(
      "auto-2",
      "contact-1",
      "step-next",
      expect.objectContaining({ resposta: "oi" }),
    );
    const touched = h.ctx.update.mock.calls.map((c) => (c[0] as { where: { id: string } }).where.id);
    expect(touched).not.toContain("ctx-1");
  });

  it("timer já vencido e ainda não varrido: a mensagem não encerra a espera", async () => {
    h.ctx.findMany.mockResolvedValueOnce([
      waitingCtx({ timeoutAt: new Date(NOW.getTime() - 60_000) }),
    ]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "oi", { conversationId: "conv-1" }),
    );
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.ctx.update).not.toHaveBeenCalled();
  });

  it("timeout para Finalizar fecha o fluxo e grava a saída timeout", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(waitingCtx());
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(updateData()).toMatchObject({ status: "COMPLETED", currentStepId: null });
    expect(routedLogs()).toEqual([
      expect.objectContaining({
        organizationId: ORG,
        automationId: "auto-1",
        stepId: "flow",
        stepType: "send_whatsapp_flow",
        message: "timeout",
      }),
    ]);
  });
});

describe("Formulário FLOW — saídas gravadas para o % do canvas", () => {
  it("Outra resposta grava a rota else", async () => {
    h.ctx.findMany.mockResolvedValueOnce([
      ctxRow(
        {
          currentStepId: "flow",
          variables: {
            conversationId: "conv-1",
            __awaitingFlow: { stepId: "flow", buttonId: "flow", flowToken: "tok-form", conversationId: "conv-1" },
          },
        },
        [
          {
            id: "flow",
            type: "send_whatsapp_flow",
            position: 0,
            config: { __hasExplicitEdges: true, nextStepId: "ok", elseGotoStepId: "pede-form" },
          },
          { id: "ok", type: "move_stage", position: 1, config: { __hasExplicitEdges: true } },
          { id: "pede-form", type: "send_whatsapp_message", position: 2, config: { __hasExplicitEdges: true } },
        ],
      ),
    ]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "quero falar com alguém", { conversationId: "conv-1" }),
    );
    expect(out.handled).toBe(true);
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "pede-form", expect.anything());
    expect(routedLogs()).toEqual([
      expect.objectContaining({ stepId: "flow", stepType: "send_whatsapp_flow", message: "else" }),
    ]);
  });

  it("timeout com destino grava a rota timeout", async () => {
    h.ctx.findUnique.mockResolvedValueOnce(
      ctxRow(
        {
          currentStepId: "flow",
          variables: {
            conversationId: "conv-1",
            __awaitingFlow: { stepId: "flow", buttonId: "flow", flowToken: "tok-form", conversationId: "conv-1" },
          },
        },
        [
          {
            id: "flow",
            type: "send_whatsapp_flow",
            position: 0,
            config: { __hasExplicitEdges: true, timeoutGotoStepId: "lembrete", timeoutAction: "goto" },
          },
          { id: "lembrete", type: "send_whatsapp_message", position: 1, config: { __hasExplicitEdges: true } },
        ],
      ),
    );
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "lembrete", expect.anything());
    expect(routedLogs()).toEqual([expect.objectContaining({ stepId: "flow", message: "timeout" })]);
  });

  it("timeout que perdeu a corrida para a resposta não grava rota", async () => {
    h.ctx.updateMany.mockResolvedValueOnce({ count: 0 });
    h.ctx.findUnique.mockResolvedValueOnce(
      ctxRow(
        { currentStepId: "flow", variables: { conversationId: "conv-1" } },
        [
          {
            id: "flow",
            type: "send_whatsapp_flow",
            position: 0,
            config: { timeoutGotoStepId: "lembrete", timeoutAction: "goto" },
          },
          { id: "lembrete", type: "send_whatsapp_message", position: 1, config: {} },
        ],
      ),
    );
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(routedLogs()).toEqual([]);
  });
});

describe("kill switch de envio proativo (E0.1) — passo retido", () => {
  const heldVars = { conversationId: "conv-1", __proactiveHoldStepId: "step-send" };

  it("vencido o timer do passo retido, executa o MESMO passo de novo, sem o marcador", async () => {
    h.ctx.findUnique.mockResolvedValue(ctxRow({ currentStepId: "step-send", variables: heldVars, timeoutAt: NOW }));
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(updateData()).toMatchObject({ currentStepId: "step-send" });
    expect((updateData().variables as Record<string, unknown>).__proactiveHoldStepId).toBeUndefined();
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "step-send", { conversationId: "conv-1" });
  });

  it("marcador de outro passo não vale (ponteiro já andou)", async () => {
    h.ctx.findUnique.mockResolvedValue(
      ctxRow({ currentStepId: "step-wait", variables: { ...heldVars }, timeoutAt: NOW }),
    );
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).not.toHaveBeenCalledWith("auto-1", "contact-1", "step-send", expect.anything());
  });

  it("o sweeper roda a retomada por tempo dentro do escopo proativo \"automation\"", async () => {
    const { currentProactiveSendScope } = await import("@/lib/proactive-send-guard");
    let seen: unknown = null;
    h.continueFromStep.mockImplementationOnce(async () => {
      seen = currentProactiveSendScope();
    });
    h.baseCtxFindMany.mockImplementation(async (args: { where: { timeoutAt: unknown } }) =>
      args.where.timeoutAt === null ? [] : [{ id: "ctx-1", organizationId: ORG }],
    );
    h.ctx.findUnique.mockResolvedValue(ctxRow({ currentStepId: "step-send", variables: heldVars, timeoutAt: NOW }));
    await sweepExpiredTimeouts();
    expect(seen).toEqual({ origin: "automation", organizationId: ORG });
  });

  it("mensagem do cliente com o passo retido não é resposta a ele: não consome nem cancela", async () => {
    h.ctx.findMany.mockResolvedValueOnce([ctxRow({ currentStepId: "step-send", variables: heldVars })]);
    const out = await withOrg(ORG, () => processIncomingMessage("contact-1", "oi"));
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });
});

describe("kill switch (E0.1) — validade do passo retido na retomada", () => {
  const HOUR = 3_600_000;
  it("liberada a chave, passo retido há mais de 24 h NÃO é executado: contexto encerrado", async () => {
    h.ctx.findUnique.mockResolvedValue(
      ctxRow({
        currentStepId: "step-send",
        variables: { conversationId: "conv-1", __proactiveHoldStepId: "step-send", __proactiveHoldSince: new Date(NOW.getTime() - 25 * HOUR).toISOString() },
        timeoutAt: NOW,
      }),
    );
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(updateData()).toMatchObject({ currentStepId: null });
  });

  it("dentro da validade: retoma o mesmo passo, guardando o início", async () => {
    const since = new Date(NOW.getTime() - 2 * HOUR).toISOString();
    h.ctx.findUnique.mockResolvedValue(
      ctxRow({ currentStepId: "step-send", variables: { conversationId: "conv-1", __proactiveHoldStepId: "step-send", __proactiveHoldSince: since }, timeoutAt: NOW }),
    );
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "step-send", { conversationId: "conv-1", __proactiveHoldSince: since });
  });
});

// Acúmulo do sweeper (11/12): passadas sobrepostas processavam o mesmo
// contexto duas vezes e a 2ª tratava um template recém-enviado (timeoutAt
// no futuro) como "Sem resposta". Reserva atômica em `processTimeout`.
describe("processTimeout — reserva atômica do timeout vencido", () => {
  const TEMPLATE_STEPS: Step[] = [
    {
      id: "tpl",
      type: "send_whatsapp_template",
      position: 0,
      config: { timeoutMs: 7_200_000, timeoutAction: "goto", timeoutGotoStepId: "proximo" },
    },
    { id: "proximo", type: "send_whatsapp_message", position: 1, config: {} },
  ];

  /** Linha em memória com compare-and-set no `updateMany`, como o banco. */
  function installStore(initial: Record<string, unknown>, steps: Step[]) {
    const row = { ...ctxRow({}, steps), ...initial } as Record<string, unknown> & {
      timeoutAt: Date | null;
      currentStepId: string | null;
      status: string;
    };
    h.ctx.findUnique.mockImplementation(async () => ({
      ...ctxRow({}, steps),
      ...row,
    }));
    h.ctx.updateMany.mockImplementation(
      async (args: {
        where: { currentStepId: string; timeoutAt: { lte: Date } };
        data: { timeoutAt: Date | null };
      }) => {
        const ok =
          row.status === "RUNNING" &&
          row.currentStepId === args.where.currentStepId &&
          row.timeoutAt !== null &&
          row.timeoutAt.getTime() <= args.where.timeoutAt.lte.getTime();
        if (!ok) return { count: 0 };
        row.timeoutAt = args.data.timeoutAt;
        return { count: 1 };
      },
    );
    h.ctx.update.mockImplementation(
      async (args: { data: Record<string, unknown> }) => {
        Object.assign(row, args.data);
        return { ...ctxRow({}, steps), ...row };
      },
    );
    return row;
  }

  it("2 chamadas em paralelo sobre o mesmo vencido: 1 despacho e 1 ROUTED", async () => {
    installStore(
      { currentStepId: "tpl", variables: { conversationId: "conv-1" } },
      TEMPLATE_STEPS,
    );
    await Promise.all([
      withOrg(ORG, () => processTimeout("ctx-1")),
      withOrg(ORG, () => processTimeout("ctx-1")),
    ]);
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "proximo", expect.anything());
    expect(routedLogs()).toHaveLength(1);
  });

  it("a reserva usa lease (não null) e só olha vencido do passo lido", async () => {
    installStore({ currentStepId: "tpl", variables: {} }, TEMPLATE_STEPS);
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.ctx.updateMany).toHaveBeenCalledWith({
      where: {
        id: "ctx-1",
        status: "RUNNING",
        currentStepId: "tpl",
        timeoutAt: { lte: NOW },
      },
      data: { timeoutAt: new Date(NOW.getTime() + 10 * 60_000) },
    });
  });

  it("contexto não vencido (timeoutAt no futuro) não faz nada", async () => {
    installStore(
      { currentStepId: "tpl", timeoutAt: new Date(NOW.getTime() + 7_200_000) },
      TEMPLATE_STEPS,
    );
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.ctx.updateMany).not.toHaveBeenCalled();
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(routedLogs()).toEqual([]);
  });

  it("perdeu a reserva (count 0): retorna sem efeito", async () => {
    h.ctx.findUnique.mockResolvedValue(ctxRow({ currentStepId: "tpl" }, TEMPLATE_STEPS));
    h.ctx.updateMany.mockResolvedValueOnce({ count: 0 });
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(routedLogs()).toEqual([]);
  });

  it("retido liberado executa uma vez e o 'Sem resposta' só vence depois do timeoutMs", async () => {
    const steps: Step[] = [
      { ...TEMPLATE_STEPS[0]!, id: "tpl" },
      TEMPLATE_STEPS[1]!,
    ];
    const row = installStore(
      {
        currentStepId: "tpl",
        variables: { conversationId: "conv-1", __proactiveHoldStepId: "tpl" },
      },
      steps,
    );
    await Promise.all([
      withOrg(ORG, () => processTimeout("ctx-1")),
      withOrg(ORG, () => processTimeout("ctx-1")),
    ]);
    // reexecutou o MESMO passo, uma vez
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "tpl", expect.anything());
    // timer novo = agora + timeoutMs; nada de ROUTED ainda
    expect(row.timeoutAt).toEqual(new Date(NOW.getTime() + 7_200_000));
    expect(routedLogs()).toEqual([]);

    // outra passada logo depois (+1 min): ainda não venceu
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(routedLogs()).toEqual([]);

    // passado o timeoutMs, aí sim "Sem resposta"
    vi.setSystemTime(new Date(NOW.getTime() + 7_200_001));
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(h.continueFromStep).toHaveBeenCalledTimes(2);
    expect(h.continueFromStep).toHaveBeenLastCalledWith("auto-1", "contact-1", "proximo", expect.anything());
    expect(routedLogs()).toHaveLength(1);
  });

  it("delay persistido com 2 chamadas avança uma vez", async () => {
    installStore(
      { currentStepId: "step-delay", variables: { conversationId: "conv-1" } },
      withSteps({ "step-delay": { config: { nextStepId: "step-timeout" } } }),
    );
    await Promise.all([
      withOrg(ORG, () => processTimeout("ctx-1")),
      withOrg(ORG, () => processTimeout("ctx-1")),
    ]);
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.continueFromStep).toHaveBeenCalledWith("auto-1", "contact-1", "step-timeout", expect.anything());
  });

  it("erro na retomada mantém o rearme (substitui o lease por agora + 1 min)", async () => {
    const row = installStore(
      { currentStepId: "tpl", variables: { conversationId: "conv-1" } },
      TEMPLATE_STEPS,
    );
    h.continueFromStep.mockRejectedValueOnce(new Error("meta lenta"));
    await withOrg(ORG, () => processTimeout("ctx-1"));
    expect(row.currentStepId).toBe("tpl");
    expect(row.status).toBe("RUNNING");
    expect(row.timeoutAt).toEqual(new Date(NOW.getTime() + 60_000));
    expect(row.variables).toMatchObject({
      __timeoutResumeRetries: { stepId: "tpl", n: 1 },
    });
  });

  it("tick do sweeper é pulado enquanto a passada anterior roda", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    // 1ª passada trava na consulta de vencidos
    h.baseCtxFindMany.mockImplementationOnce(async () => {
      await gate;
      return [];
    });
    startTimeoutSweeper(1_000);
    await vi.advanceTimersByTimeAsync(3_500); // 3 ticks com a passada presa
    expect(h.baseCtxFindMany).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    // passada terminou (2ª consulta = vazados); próximo tick roda de novo
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.baseCtxFindMany.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
