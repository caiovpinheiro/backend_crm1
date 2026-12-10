/**
 * Precedência IA x automação no `fireTrigger("message_received")`:
 * sem política = comportamento de sempre; `suppress` não dispara automação
 * com passo de envio (e registra SKIPPED sem texto); `detect` dispara e conta.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { enqueueAutomation, prismaMock, stepFindFirst, convFind, orgSettingFor } = vi.hoisted(() => ({
  convFind: vi.fn(),
  orgSettingFor: vi.fn(async (): Promise<string | null> => null),
  enqueueAutomation: vi.fn(async () => undefined),
  stepFindFirst: vi.fn(),
  prismaMock: {
    automation: { findFirst: vi.fn(), findMany: vi.fn() },
    automationContext: { findFirst: vi.fn() },
    automationLog: { create: vi.fn(async () => ({})) },
    integrationWebhook: { findFirst: vi.fn(), findMany: vi.fn() },
    deal: { findFirst: vi.fn(), findMany: vi.fn(async () => []) },
    organizationSetting: { findUnique: vi.fn(async () => null) },
  },
}));

vi.mock("@/lib/request-context", () => ({
  getOrgIdOrNull: () => "org-1",
  getOrgIdOrThrow: () => "org-1",
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { automationStep: { findMany: stepFindFirst }, conversation: { findUnique: convFind } },
}));
vi.mock("@/lib/org-settings", async (orig) => ({ ...(await orig<object>()), getOrgSettingFor: orgSettingFor }));
vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: async (_c: unknown, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/services/attendance-guards", () => ({ getHumanAttendanceForContact: vi.fn(async () => null) }));
vi.mock("@/services/automations", () => ({ enqueueAutomation, evaluateTrigger: vi.fn(() => true) }));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

import { fireTrigger, resetTriggerExistenceCachesForTests } from "@/services/automation-triggers";
import { resetWebhookExistsCacheForTests } from "@/services/integration-webhooks";

const DATA = { channel: "WhatsApp", conversationId: "conv-1", channelId: "ch-1", content: "texto do cliente" };

beforeEach(() => {
  vi.clearAllMocks();
  convFind.mockResolvedValue({ organizationId: "org-1", status: "OPEN", channelRef: { provider: "META_CLOUD_API" }, assignedTo: null });
  orgSettingFor.mockResolvedValue(null);
  resetTriggerExistenceCachesForTests();
  resetWebhookExistsCacheForTests();
  prismaMock.integrationWebhook.findFirst.mockResolvedValue(null);
  prismaMock.automation.findFirst.mockResolvedValue({ id: "a-envia" });
  prismaMock.automation.findMany.mockResolvedValue([
    { id: "a-envia", name: "Saudação", triggerType: "message_received", triggerConfig: {} },
    { id: "a-etiqueta", name: "Etiqueta", triggerType: "message_received", triggerConfig: {} },
  ]);
  prismaMock.automationContext.findFirst.mockResolvedValue(null);
  stepFindFirst.mockImplementation(async (args: { where: { automationId: string } }) =>
    args.where.automationId === "a-envia" ? [{ id: "s1", type: "send_whatsapp_message", config: { content: "oi" } }] : [{ type: "add_tag" }],
  );
});

describe("fireTrigger message_received com precedência", () => {
  it("sem política: dispara as duas e não consulta passos (comportamento atual)", async () => {
    const r = await fireTrigger("message_received", { contactId: "c1", data: DATA });
    expect(enqueueAutomation).toHaveBeenCalledTimes(2);
    expect(stepFindFirst).not.toHaveBeenCalled();
    expect(r).toEqual({ enqueued: 2, sendingEnqueued: 0, suppressedSending: 0 });
    expect(prismaMock.automationLog.create).not.toHaveBeenCalled();
  });

  it("suppress: não dispara a que envia, dispara a que só etiqueta, registra SKIPPED sem texto", async () => {
    const r = await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "suppress" });
    expect(enqueueAutomation).toHaveBeenCalledTimes(1);
    expect(enqueueAutomation).toHaveBeenCalledWith("a-etiqueta", expect.anything());
    expect(r).toEqual({ enqueued: 1, sendingEnqueued: 0, suppressedSending: 1 });
    const logged = JSON.stringify(prismaMock.automationLog.create.mock.calls);
    expect(logged).toContain("automation_precedence");
    expect(logged).toContain("SKIPPED");
    expect(logged).not.toContain("texto do cliente");
  });

  it("detect: dispara as duas e conta só a que envia", async () => {
    const r = await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "detect" });
    expect(enqueueAutomation).toHaveBeenCalledTimes(2);
    expect(r).toEqual({ enqueued: 2, sendingEnqueued: 1, suppressedSending: 0 });
  });

  it("detect: reentrada bloqueada (execução ativa) não conta como automação que respondeu", async () => {
    prismaMock.automationContext.findFirst.mockImplementation(async (args: { where: { automationId: string } }) =>
      args.where.automationId === "a-envia" ? { id: "ctx" } : null,
    );
    const r = await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "detect" });
    expect(r.sendingEnqueued).toBe(0);
    expect(enqueueAutomation).toHaveBeenCalledTimes(1);
  });

  it("detect: falha ao enfileirar a de envio não conta (a IA continua)", async () => {
    enqueueAutomation.mockRejectedValueOnce(new Error("falha simulada"));
    const r = await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "detect" });
    expect(r.sendingEnqueued).toBe(0);
  });

  it("erro ao consultar os passos: trata como sem envio (nunca cala por dúvida)", async () => {
    stepFindFirst.mockRejectedValue(new Error("falha simulada"));
    const r = await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "suppress" });
    expect(enqueueAutomation).toHaveBeenCalledTimes(2);
    expect(r.suppressedSending).toBe(0);
  });

  it("política ignorada em outros gatilhos", async () => {
    const r = await fireTrigger("stage_changed", { contactId: "c1", data: { fromStageId: "a", toStageId: "b" }, sendingPolicy: "suppress" });
    expect(stepFindFirst).not.toHaveBeenCalled();
    expect(r.suppressedSending).toBe(0);
  });

  it("detect: conversa com agente de IA e automação sem a opção ligada: executor descarta, não conta", async () => {
    convFind.mockResolvedValue({ organizationId: "org-1", status: "OPEN", channelRef: { provider: "META_CLOUD_API" }, assignedTo: { type: "AI" } });
    const r = await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "detect" });
    expect(r.sendingEnqueued).toBe(0);
  });

  it("detect: com agente de IA, conta se a automação ligou startWhileAiAttends ou a org ligou a chave", async () => {
    convFind.mockResolvedValue({ organizationId: "org-1", status: "OPEN", channelRef: { provider: "META_CLOUD_API" }, assignedTo: { type: "AI" } });
    prismaMock.automation.findMany.mockResolvedValue([
      { id: "a-envia", name: "Saudação", triggerType: "message_received", triggerConfig: { startWhileAiAttends: true } },
    ]);
    expect((await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "detect" })).sendingEnqueued).toBe(1);
    prismaMock.automation.findMany.mockResolvedValue([
      { id: "a-envia", name: "Saudação", triggerType: "message_received", triggerConfig: {} },
    ]);
    orgSettingFor.mockResolvedValue("true");
    expect((await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "detect" })).sendingEnqueued).toBe(1);
  });

  it("detect: canal sem envio por automação (webchat, Baileys, Messenger) não conta", async () => {
    for (const provider of ["WEBCHAT", "BAILEYS_MD", "META_INSTAGRAM_LOGIN"]) {
      convFind.mockResolvedValue({ organizationId: "org-1", status: "OPEN", channelRef: { provider }, assignedTo: null });
      const r = await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "detect" });
      expect(r.sendingEnqueued).toBe(0);
    }
  });

  it("detect: erro ao ler a conversa = não conta", async () => {
    convFind.mockRejectedValue(new Error("falha simulada"));
    const r = await fireTrigger("message_received", { contactId: "c1", data: DATA, sendingPolicy: "detect" });
    expect(r.sendingEnqueued).toBe(0);
  });
});
