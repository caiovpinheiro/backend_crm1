/**
 * Passo `transfer_to_ai_agent` com `resumeIfIdle` (caso 3.5; critérios A e E):
 * retomada quando não há mensagem sem resposta; sem a opção, como antes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    userFindUnique: vi.fn(),
    convFindUnique: vi.fn(),
    messageFindFirst: vi.fn(),
    noteFindMany: vi.fn(),
    sendFindFirst: vi.fn(),
    sendCreate: vi.fn(),
    sendUpdateMany: vi.fn(async () => ({ count: 0 })),
    assignDealOwner: vi.fn(async () => ({})),
    assignConversationOnly: vi.fn(async () => null),
    enqueueTurn: vi.fn(async (_id: string): Promise<string | null> => null),
    createAgentTask: vi.fn(async (_input: Record<string, unknown>) => ({ id: "task-1" })),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: h.userFindUnique },
    conversation: { findFirst: vi.fn(), findUnique: h.convFindUnique },
    message: { findFirst: h.messageFindFirst },
    note: { findMany: h.noteFindMany },
    deal: { findUnique: vi.fn(async () => ({ stageId: "stage-1" })) },
    aIV2ScheduledSend: { findFirst: h.sendFindFirst, create: h.sendCreate, updateMany: h.sendUpdateMany },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: object) => ({ ...d, organizationId: "org-1" }) }));
vi.mock("@/services/deals", () => ({
  assignDealOwner: h.assignDealOwner,
  propagateOwnerToContactAndChat: vi.fn(),
  createDealEvent: vi.fn(),
  logConversationAssigneeChanges: vi.fn(),
}));
vi.mock("@/services/distribution/deal-owner-scope", () => ({ assignConversationOnly: h.assignConversationOnly }));
vi.mock("@/services/ai/turn-manager", () => ({ enqueueTurnForUnansweredInbound: h.enqueueTurn }));
vi.mock("@/services/ai-v2/agent-task", () => ({ createAgentTask: h.createAgentTask }));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: vi.fn(async () => undefined),
  notifyDealStageChanged: vi.fn(),
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { blankPreset } from "@/lib/ai-v2/config";
import { executeStep } from "@/services/automation-executor";

const rt = {
  automationId: "auto-1",
  automationName: "Fluxo",
  contactId: "c1",
  dealId: "deal-1",
  event: "tag_added",
  data: {},
  contact: null,
  deal: null,
  conversation: { id: "conv-1", assignedToId: null },
  contactTagIds: [],
  contactTagNames: [],
  dealTagIds: [],
  dealTagNames: [],
  contactCustomFields: {},
  dealCustomFields: {},
  depth: 0,
} as unknown as Parameters<typeof executeStep>[2];

const agent = (simpleConfig: unknown) => ({
  id: "ai-1",
  type: "AI",
  name: "Agente",
  aiAgentConfig: { id: "cfg-1", active: true, archetype: null, enabledTools: [], simpleConfig },
});
const on = { ...blankPreset(), resume: { enabled: true, notePrefixes: ["Retorno:"] } };
const step = (over: Record<string, unknown> = {}) => ({
  agentUserId: "ai-1",
  ownership: "conversation_only",
  replyNow: true,
  resumeIfIdle: true,
  resumeReason: "Etapa devolvida",
  __stepId: "step-1",
  ...over,
});
const run = (over: Record<string, unknown> = {}) => executeStep("transfer_to_ai_agent", step(over), rt);

/** Conversa antes (equipe ou ninguém) e depois da atribuição (o agente). */
const conversation = (assignedTo: { type: string } | null) =>
  h.convFindUnique.mockImplementation(async (a: { select: Record<string, unknown> }) =>
    a.select.assignedTo ? { contactId: "c1", lastInboundAt: new Date(), assignedTo } : { assignedToId: "ai-1" },
  );

let rows: Array<{ id: string; key: string }>;
beforeEach(() => {
  vi.clearAllMocks();
  rows = [];
  h.userFindUnique.mockResolvedValue(agent(on));
  conversation(null);
  h.enqueueTurn.mockResolvedValue(null);
  h.messageFindFirst.mockImplementation(async (a: { where: { direction: string } }) =>
    a.where.direction === "out" ? { createdAt: new Date() } : null,
  );
  h.noteFindMany.mockResolvedValue([]);
  h.sendFindFirst.mockImplementation(async (a: { where: { idempotencyKey: string } }) =>
    rows.find((r) => r.key === a.where.idempotencyKey) ?? null,
  );
  h.sendCreate.mockImplementation(async (a: { data: { idempotencyKey: string } }) => {
    const row = { id: `send-${rows.length + 1}`, key: a.data.idempotencyKey };
    rows.push(row);
    return row;
  });
});

describe("transfer_to_ai_agent — resumeIfIdle (3.5; A, E)", () => {
  it("3.5/A sem mensagem pendente: um evento com o motivo resolvido", async () => {
    const r = await run({ resumeReason: "Etapa devolvida {{contactId}}" });
    expect(h.sendCreate).toHaveBeenCalledTimes(1);
    const data = h.sendCreate.mock.calls[0]![0].data;
    expect(data).toMatchObject({ kind: "event", conversationId: "conv-1", agentId: "cfg-1", agentUserId: "ai-1", dealId: "deal-1", reason: "Etapa devolvida c1" });
    expect(data.idempotencyKey).toMatch(/^evt:conv-1:step-1:\d{4}-\d{2}-\d{2}$/);
    expect(h.createAgentTask).not.toHaveBeenCalled();
    expect(r.note).toMatch(/agenda/);
  });

  it("3.5/A com nota de prefixo liberado: a chave usa o id da nota", async () => {
    h.noteFindMany.mockResolvedValue([{ id: "note-9", content: "Retorno: falta um item", createdAt: new Date() }]);
    await run();
    expect(rows[0]!.key).toBe("evt:conv-1:step-1:note-9");
  });

  it("3.5/A com mensagem pendente: turno, sem evento", async () => {
    h.enqueueTurn.mockResolvedValue("turn-1");
    const r = await run();
    expect(h.enqueueTurn).toHaveBeenCalledWith("conv-1");
    expect(h.sendCreate).not.toHaveBeenCalled();
    expect(r.note).toMatch(/responder agora/);
  });

  it("3.5/A mensagem pendente com turno já em andamento: sem evento", async () => {
    h.messageFindFirst.mockResolvedValue({ id: "m1", createdAt: new Date() });
    await run();
    expect(h.sendCreate).not.toHaveBeenCalled();
    expect(h.createAgentTask).not.toHaveBeenCalled();
  });

  it("3.5/A gatilho repetido: um evento só", async () => {
    await run();
    const r = await run();
    expect(h.sendCreate).toHaveBeenCalledTimes(1);
    expect(r.note).toMatch(/já registrada/);
  });

  it("E conversa com a equipe: tarefa, sem transferência e sem envio", async () => {
    conversation({ type: "HUMAN" });
    await run();
    expect(h.createAgentTask).toHaveBeenCalledWith(
      expect.objectContaining({ contactId: "c1", dealId: "deal-1", agentUserId: "ai-1", content: expect.stringContaining("Etapa devolvida") }),
    );
    expect(h.assignConversationOnly).not.toHaveBeenCalled();
    expect(h.assignDealOwner).not.toHaveBeenCalled();
    expect(h.enqueueTurn).not.toHaveBeenCalled();
    expect(h.sendCreate).not.toHaveBeenCalled();
  });

  it("E event_busy: tarefa para a equipe", async () => {
    h.sendCreate.mockRejectedValue(Object.assign(new Error("dup"), { code: "P2002" }));
    const r = await run();
    expect(h.createAgentTask).toHaveBeenCalledTimes(1);
    expect(r.note).toMatch(/tarefa criada/);
  });

  it("E conversa não ficou com o agente: tarefa, sem evento", async () => {
    h.convFindUnique.mockResolvedValue({ contactId: "c1", lastInboundAt: null, assignedTo: null, assignedToId: null });
    await run();
    expect(h.createAgentTask).toHaveBeenCalledTimes(1);
    expect(h.sendCreate).not.toHaveBeenCalled();
  });

  it("agente sem a retomada ligada: como hoje, com a linha no log", async () => {
    h.userFindUnique.mockResolvedValue(agent(blankPreset()));
    conversation({ type: "HUMAN" });
    const r = await run({ replyNow: false });
    expect(h.assignConversationOnly).toHaveBeenCalledWith({ conversationId: "conv-1", userId: "ai-1" });
    expect(r).toEqual({ note: "Retomada não está ligada neste agente." });
    expect(h.enqueueTurn).not.toHaveBeenCalled();
    expect(h.sendCreate).not.toHaveBeenCalled();
    expect(h.createAgentTask).not.toHaveBeenCalled();
  });

  it.each([undefined, false])("opção %s: como hoje, mesmo com a retomada ligada no agente", async (resumeIfIdle) => {
    const r = await run({ resumeIfIdle });
    expect(r).toEqual({ note: "Nenhuma mensagem do cliente sem resposta: o agente fala na próxima." });
    expect(h.assignConversationOnly).toHaveBeenCalledTimes(1);
    expect(h.convFindUnique).toHaveBeenCalledTimes(1);
    expect(h.messageFindFirst).not.toHaveBeenCalled();
    expect(h.sendCreate).not.toHaveBeenCalled();
    expect(h.createAgentTask).not.toHaveBeenCalled();
    expect(await run({ resumeIfIdle, replyNow: false })).toEqual({});
  });
});
