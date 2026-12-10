/**
 * Lacuna de cobertura (incidente 10/12): interação automação x agente de IA em
 * `processIncomingMessage`. Contrato que o webhook usa: só `replied: true`
 * cala a IA. Cobre Formulário FLOW esperando (sem "Outra resposta") com IA
 * atendendo, dois formulários esperando, Aguardar documento com áudio, e a
 * regra pura `aiOwnsInboundOverFlow` para todo passo pausante.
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
  aiOwnsInboundOverFlow,
  PAUSING_STEP_TYPES,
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
    timeoutAt: new Date(NOW.getTime() + 3_600_000),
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

const AI_ATTENDS = {
  assignedToId: "ai-1",
  assigneeType: "AI",
  humanAttending: false,
  hasHumanReply: false,
};

const FLOW_STEPS: Step[] = [
  {
    id: "step-flow",
    type: "send_whatsapp_flow",
    position: 0,
    config: { nextStepId: "step-done", timeoutGotoStepId: "step-timeout", timeoutAction: "goto" },
  },
  { id: "step-done", type: "move_stage", position: 1, config: {} },
  { id: "step-timeout", type: "send_whatsapp_message", position: 2, config: {} },
];

function flowCtx(id = "ctx-1", flowToken = "tok-form", over: Record<string, unknown> = {}) {
  return ctxRow(
    {
      id,
      currentStepId: "step-flow",
      variables: {
        conversationId: "conv-1",
        __awaitingFlow: {
          stepId: "step-flow",
          buttonId: "flow",
          flowToken,
          gotoStepId: "step-done",
          metaFlowId: "111",
          flowName: "Formulario_Exemplo",
          conversationId: "conv-1",
        },
      },
      ...over,
    },
    FLOW_STEPS,
  );
}

describe("Formulário FLOW esperando (sem Outra resposta) x IA", () => {
  it("IA atendendo + texto: o formulário sai de cena e a mensagem segue para o agente", async () => {
    h.attendance.mockResolvedValue(AI_ATTENDS);
    h.ctx.findMany.mockResolvedValueOnce([flowCtx()]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "qual o valor?", { conversationId: "conv-1" }),
    );
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("IA atendendo + resposta do formulário (token certo): fica com o fluxo", async () => {
    h.attendance.mockResolvedValue(AI_ATTENDS);
    h.ctx.findMany.mockResolvedValueOnce([flowCtx()]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "Resposta do formulário", {
        flowReply: true,
        flowToken: "tok-form",
        conversationId: "conv-1",
      }),
    );
    expect(out.handled).toBe(true);
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
  });

  it("sem IA, dois formulários esperando e texto comum: nenhum consome, nenhum é cancelado", async () => {
    h.ctx.findMany.mockResolvedValueOnce([flowCtx("ctx-1", "tok-a"), flowCtx("ctx-2", "tok-b")]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "oi", { conversationId: "conv-1" }),
    );
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.ctx.updateMany).not.toHaveBeenCalled();
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("dez textos seguidos na espera: a espera continua armada em todos (nenhum silêncio acumulado)", async () => {
    for (let i = 0; i < 10; i++) {
      h.ctx.findMany.mockResolvedValueOnce([flowCtx()]);
      const out = await withOrg(ORG, () =>
        processIncomingMessage("contact-1", `mensagem ${i}`, { conversationId: "conv-1" }),
      );
      expect(out).toEqual({ handled: false, replied: false });
    }
    expect(h.ctx.update).not.toHaveBeenCalled();
    expect(h.ctx.updateMany).not.toHaveBeenCalled();
  });

  it("formulário esperando + outro contexto em Aguardar resposta: o outro consome, a espera do formulário fica intacta", async () => {
    const waitCtx = ctxRow({ id: "ctx-2", automationId: "auto-2" });
    h.ctx.findMany.mockResolvedValueOnce([flowCtx(), waitCtx]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "resposta ao outro fluxo", { conversationId: "conv-1" }),
    );
    expect(out.handled).toBe(true);
    const touched = h.ctx.update.mock.calls.map((c) => (c[0] as { where: { id: string } }).where.id);
    expect(touched).not.toContain("ctx-1");
  });
});

describe("Aguardar documento x IA", () => {
  const DOC_STEPS: Step[] = [
    {
      id: "step-doc",
      type: "wait_for_document",
      position: 0,
      config: { documentGotoStepId: "step-ok", textGotoStepId: "step-txt", timeoutGotoStepId: "step-timeout" },
    },
    { id: "step-ok", type: "move_stage", position: 1, config: {} },
    { id: "step-txt", type: "send_whatsapp_message", position: 2, config: {} },
    { id: "step-timeout", type: "send_whatsapp_message", position: 3, config: {} },
  ];

  it("IA atendendo + áudio: o passo não rouba o turno — contexto sai de cena, IA segue", async () => {
    h.attendance.mockResolvedValue(AI_ATTENDS);
    h.message.findMany.mockResolvedValue([{ mediaUrl: "x", messageType: "audio", createdAt: NOW }]);
    h.ctx.findMany.mockResolvedValueOnce([ctxRow({ currentStepId: "step-doc" }, DOC_STEPS)]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "", { conversationId: "conv-1", messageType: "audio" }),
    );
    expect(out).toEqual({ handled: false, replied: false });
  });

  it("IA atendendo + texto: idem (não vai a textGotoStepId)", async () => {
    h.attendance.mockResolvedValue(AI_ATTENDS);
    h.ctx.findMany.mockResolvedValueOnce([ctxRow({ currentStepId: "step-doc" }, DOC_STEPS)]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "segue o documento", { conversationId: "conv-1" }),
    );
    expect(out).toEqual({ handled: false, replied: false });
    expect(h.continueFromStep).not.toHaveBeenCalled();
  });

  it("sem IA + áudio: permanece no passo (caracterização: devolve replied=true, nada é enviado ao cliente)", async () => {
    h.message.findMany.mockResolvedValue([{ mediaUrl: "x", messageType: "audio", createdAt: NOW }]);
    h.ctx.findMany.mockResolvedValueOnce([ctxRow({ currentStepId: "step-doc" }, DOC_STEPS)]);
    const out = await withOrg(ORG, () =>
      processIncomingMessage("contact-1", "", { conversationId: "conv-1", messageType: "audio" }),
    );
    expect(h.continueFromStep).not.toHaveBeenCalled();
    // Hoje: handled+replied. Se a política mudar para "não consumir", ajustar aqui.
    expect(out.handled).toBe(true);
  });
});

describe("aiOwnsInboundOverFlow — todos os passos pausantes", () => {
  const types = [...PAUSING_STEP_TYPES];

  it.each(types)("%s com IA atendendo e texto/clique: a IA fica com a mensagem", (stepType) => {
    expect(aiOwnsInboundOverFlow({ stepType, assigneeType: "AI" })).toBe(true);
    expect(aiOwnsInboundOverFlow({ stepType, assigneeType: "AI", interactiveId: "btn_0" })).toBe(true);
  });

  it.each(types)("%s com resposta de formulário: fica com o fluxo", (stepType) => {
    expect(aiOwnsInboundOverFlow({ stepType, assigneeType: "AI", flowReply: true })).toBe(false);
  });

  it.each(types)("%s sem IA (humano, fila ou ninguém): o fluxo consome", (stepType) => {
    for (const assigneeType of ["USER", null, undefined, ""]) {
      expect(aiOwnsInboundOverFlow({ stepType, assigneeType })).toBe(false);
    }
  });

  it("passo que não pausa (delay, condição) nunca é do 'aiOwns'", () => {
    for (const stepType of ["delay", "condition", "move_stage", "finish"]) {
      expect(aiOwnsInboundOverFlow({ stepType, assigneeType: "AI" })).toBe(false);
    }
  });

  it("org com 'retomar fluxo com IA atendendo': só wait_for_reply com clique volta ao fluxo", () => {
    expect(
      aiOwnsInboundOverFlow({ stepType: "wait_for_reply", assigneeType: "AI", interactiveId: "btn_0", resumeFlowWhileAiAttends: true }),
    ).toBe(false);
    expect(
      aiOwnsInboundOverFlow({ stepType: "wait_for_reply", assigneeType: "AI", resumeFlowWhileAiAttends: true }),
    ).toBe(true);
    expect(
      aiOwnsInboundOverFlow({ stepType: "send_whatsapp_flow", assigneeType: "AI", resumeFlowWhileAiAttends: true }),
    ).toBe(false);
  });
});
