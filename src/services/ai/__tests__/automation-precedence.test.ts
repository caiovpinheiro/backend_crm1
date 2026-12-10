import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settingFindFirst: vi.fn(),
  stepFindMany: vi.fn(),
  agentConfigFind: vi.fn(),
  resolveAgent: vi.fn(),
  idleSkip: vi.fn(),
  allowed: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: { findFirst: mocks.settingFindFirst },
    automationStep: { findMany: mocks.stepFindMany },
    aIAgentConfig: { findUnique: mocks.agentConfigFind },
  },
}));
vi.mock("@/services/ai-v2/agent-resolver", () => ({ resolveV2AgentForConversation: mocks.resolveAgent }));
vi.mock("@/services/ai/idle-inbound", () => ({ shouldSkipNewAiForIdleInbound: mocks.idleSkip }));
vi.mock("@/services/ai/phone-allowlist", () => ({ isContactAllowedForAi: mocks.allowed }));

import {
  AUTOMATION_PRECEDENCE_KEY,
  MESSAGE_SENDING_STEP_TYPES,
  aiWillAnswerInbound,
  automationSendsMessage,
  hasImmediateSend,
  fireMessageReceivedWithPrecedence,
  parseAutomationPrecedence,
  readAutomationPrecedence,
  resetAutomationPrecedenceCache,
} from "../automation-precedence";

beforeEach(() => {
  vi.clearAllMocks();
  resetAutomationPrecedenceCache();
  mocks.settingFindFirst.mockResolvedValue(null);
  mocks.resolveAgent.mockResolvedValue({ userId: "u", agentConfigId: "a", wasAssigned: false });
  mocks.idleSkip.mockResolvedValue(false);
  mocks.allowed.mockResolvedValue(true);
  mocks.agentConfigFind.mockResolvedValue({ simpleConfig: { name: "x", autonomyMode: "auto" } });
});

const base = { organizationId: "org-1", conversationId: "cv", contactId: "ct", userMessage: "x", aiCandidate: true };

describe("política de precedência", () => {
  it("chave e valores", () => {
    expect(AUTOMATION_PRECEDENCE_KEY).toBe("ai.automationPrecedence");
    expect(parseAutomationPrecedence(null)).toBe("both");
    expect(parseAutomationPrecedence("")).toBe("both");
    expect(parseAutomationPrecedence("lixo")).toBe("both");
    expect(parseAutomationPrecedence(" AI_FIRST ")).toBe("ai_first");
    expect(parseAutomationPrecedence("automation_first")).toBe("automation_first");
  });

  it("lista fechada de passos de envio: não inclui etiqueta, mover, atribuir, e-mail, espera", () => {
    for (const t of ["add_tag", "remove_tag", "move_stage", "assign_owner", "update_field", "send_email", "delay", "wait_for_reply", "webhook", "create_activity"]) {
      expect(MESSAGE_SENDING_STEP_TYPES).not.toContain(t);
    }
    for (const t of ["send_whatsapp_message", "send_whatsapp_template", "send_whatsapp_media", "send_whatsapp_interactive", "send_whatsapp_list", "send_whatsapp_flow", "send_product", "question"]) {
      expect(MESSAGE_SENDING_STEP_TYPES).toContain(t);
    }
  });

  it("sem linha, sem org ou com erro: both", async () => {
    expect(await readAutomationPrecedence("org-1")).toBe("both");
    expect(await readAutomationPrecedence(null)).toBe("both");
    resetAutomationPrecedenceCache();
    mocks.settingFindFirst.mockRejectedValue(new Error("falha simulada"));
    expect(await readAutomationPrecedence("org-1")).toBe("both");
  });

  it("hasImmediateSend: só envio alcançável de imediato", () => {
    expect(hasImmediateSend(["send_whatsapp_message"])).toBe(true);
    expect(hasImmediateSend(["add_tag", "move_stage", "send_whatsapp_template"])).toBe(true);
    expect(hasImmediateSend(["business_hours", "send_whatsapp_message"])).toBe(false);
    expect(hasImmediateSend(["condition", "send_whatsapp_message"])).toBe(false);
    expect(hasImmediateSend(["delay", "send_whatsapp_message"])).toBe(false);
    expect(hasImmediateSend(["wait_for_reply", "send_whatsapp_message"])).toBe(false);
    expect(hasImmediateSend(["add_tag", "goto", "send_whatsapp_message"])).toBe(false);
    expect(hasImmediateSend(["tipo_desconhecido", "send_whatsapp_message"])).toBe(false);
    expect(hasImmediateSend(["add_tag", "webhook"])).toBe(false);
    expect(hasImmediateSend([])).toBe(false);
  });

  it("automationSendsMessage lê passos em ordem de posição; erro = não", async () => {
    mocks.stepFindMany.mockResolvedValue([{ type: "add_tag" }, { type: "send_whatsapp_message" }]);
    expect(await automationSendsMessage("a1")).toBe(true);
    expect(mocks.stepFindMany.mock.calls[0][0].orderBy).toEqual({ position: "asc" });
    mocks.stepFindMany.mockResolvedValue([{ type: "business_hours" }, { type: "send_whatsapp_message" }]);
    expect(await automationSendsMessage("a1")).toBe(false);
    mocks.stepFindMany.mockResolvedValue([]);
    expect(await automationSendsMessage("a1")).toBe(false);
    mocks.stepFindMany.mockRejectedValue(new Error("falha simulada"));
    expect(await automationSendsMessage("a1")).toBe(false);
  });
});

describe("aiWillAnswerInbound", () => {
  const input = { conversationId: "cv", contactId: "ct", userMessage: "x" };
  it("consulta sem atribuir (dryRun)", async () => {
    expect(await aiWillAnswerInbound(input)).toBe(true);
    expect(mocks.resolveAgent).toHaveBeenCalledWith("cv", { dryRun: true });
  });
  it("agente em modo sugestão (rascunho, padrão), sem config ou config inválida: false", async () => {
    mocks.agentConfigFind.mockResolvedValueOnce({ simpleConfig: { name: "x" } });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.agentConfigFind.mockResolvedValueOnce({ simpleConfig: { name: "x", autonomyMode: "suggest" } });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.agentConfigFind.mockResolvedValueOnce({ simpleConfig: null });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.agentConfigFind.mockResolvedValueOnce(null);
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.agentConfigFind.mockRejectedValueOnce(new Error("falha simulada"));
    expect(await aiWillAnswerInbound(input)).toBe(false);
  });
  it("ocioso, fora da lista, sem agente, só aviso de fila ou erro: false", async () => {
    mocks.idleSkip.mockResolvedValueOnce(true);
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.allowed.mockResolvedValueOnce(false);
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.resolveAgent.mockResolvedValueOnce(null);
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.resolveAgent.mockResolvedValueOnce({ userId: "u", agentConfigId: "a", wasAssigned: false, queueOnly: true });
    expect(await aiWillAnswerInbound(input)).toBe(false);
    mocks.resolveAgent.mockRejectedValueOnce(new Error("falha simulada"));
    expect(await aiWillAnswerInbound(input)).toBe(false);
  });
});

describe("fireMessageReceivedWithPrecedence", () => {
  it("padrão: sem política, IA não cede, sem consulta de elegibilidade", async () => {
    const fire = vi.fn(async () => ({ enqueued: 1, sendingEnqueued: 1, suppressedSending: 0 }));
    const r = await fireMessageReceivedWithPrecedence({ ...base, fire });
    expect(fire).toHaveBeenCalledWith(undefined);
    expect(r).toMatchObject({ mode: "both", aiBlocked: false });
    expect(mocks.resolveAgent).not.toHaveBeenCalled();
  });

  it("ai_first: suppress só se a IA vai responder; IA nunca cede", async () => {
    mocks.settingFindFirst.mockResolvedValue({ value: "ai_first" });
    const fire = vi.fn(async () => undefined);
    let r = await fireMessageReceivedWithPrecedence({ ...base, fire });
    expect(fire).toHaveBeenLastCalledWith("suppress");
    expect(r.aiBlocked).toBe(false);
    mocks.resolveAgent.mockResolvedValue(null);
    r = await fireMessageReceivedWithPrecedence({ ...base, fire });
    expect(fire).toHaveBeenLastCalledWith(undefined);
    r = await fireMessageReceivedWithPrecedence({ ...base, aiCandidate: false, fire });
    expect(fire).toHaveBeenLastCalledWith(undefined);
  });

  it("automation_first: detect; só cede quando automação com envio disparou e a IA era candidata", async () => {
    mocks.settingFindFirst.mockResolvedValue({ value: "automation_first" });
    const sends = vi.fn(async () => ({ enqueued: 1, sendingEnqueued: 1, suppressedSending: 0 }));
    expect(await fireMessageReceivedWithPrecedence({ ...base, fire: sends })).toMatchObject({ aiBlocked: true, automationsSending: 1 });
    expect(sends).toHaveBeenCalledWith("detect");
    const tagOnly = vi.fn(async () => ({ enqueued: 1, sendingEnqueued: 0, suppressedSending: 0 }));
    expect((await fireMessageReceivedWithPrecedence({ ...base, fire: tagOnly })).aiBlocked).toBe(false);
    const none = vi.fn(async () => undefined);
    expect((await fireMessageReceivedWithPrecedence({ ...base, fire: none })).aiBlocked).toBe(false);
    expect((await fireMessageReceivedWithPrecedence({ ...base, aiCandidate: false, fire: sends })).aiBlocked).toBe(false);
  });

  it("erro do fire sobe ao chamador (que mantém a IA)", async () => {
    mocks.settingFindFirst.mockResolvedValue({ value: "automation_first" });
    await expect(fireMessageReceivedWithPrecedence({ ...base, fire: async () => { throw new Error("x"); } })).rejects.toThrow();
  });
});
