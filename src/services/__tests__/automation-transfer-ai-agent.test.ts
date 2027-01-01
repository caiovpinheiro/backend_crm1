/**
 * Passo `transfer_to_ai_agent`:
 *  - padrão (sem opções novas): mesmo comportamento de antes — dono do
 *    negócio ou do contato, sem turno de IA agora;
 *  - `replyNow`: depois de atribuir, o agente responde já as mensagens do
 *    cliente sem resposta (turno pelo caminho do inbound);
 *  - `ownership: "conversation_only"`: só o responsável da conversa;
 *  - agente inativo ou que não é IA: passo ignorado, como antes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    userFindUnique: vi.fn(),
    convFindFirst: vi.fn(),
    convFindUnique: vi.fn(),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({})),
    assignDealOwner: vi.fn(async () => ({})),
    propagateOwnerToContactAndChat: vi.fn(async () => []),
    assignConversationOnly: vi.fn(async () => null),
    enqueueTurn: vi.fn(async (_conversationId: string): Promise<string | null> => "turn-1"),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: h.userFindUnique },
    conversation: { findFirst: h.convFindFirst, findUnique: h.convFindUnique },
    $transaction: h.transaction,
  },
}));
vi.mock("@/services/deals", () => ({
  assignDealOwner: h.assignDealOwner,
  propagateOwnerToContactAndChat: h.propagateOwnerToContactAndChat,
  createDealEvent: vi.fn(),
  logConversationAssigneeChanges: vi.fn(),
}));
vi.mock("@/services/distribution/deal-owner-scope", () => ({
  assignConversationOnly: h.assignConversationOnly,
}));
vi.mock("@/services/ai/turn-manager", () => ({
  enqueueTurnForUnansweredInbound: h.enqueueTurn,
}));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: vi.fn(async () => undefined),
  notifyDealStageChanged: vi.fn(),
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { executeStep } from "@/services/automation-executor";

const baseRt = {
  automationId: "auto-1",
  automationName: "Fluxo",
  contactId: "c1",
  dealId: "deal-1" as string | undefined,
  event: "message_received",
  data: {},
  contact: null,
  deal: null,
  conversation: { id: "conv-1", assignedToId: null } as { id: string; assignedToId: string | null } | null,
  contactTagIds: [],
  contactTagNames: [],
  dealTagIds: [],
  dealTagNames: [],
  contactCustomFields: {},
  dealCustomFields: {},
  depth: 0,
};
type Rt = Parameters<typeof executeStep>[2];
const rt = (over: Partial<typeof baseRt> = {}) => ({ ...baseRt, ...over }) as unknown as Rt;

const activeAgent = { id: "ai-1", type: "AI", name: "Agente", aiAgentConfig: { active: true, archetype: null, enabledTools: [] } };

beforeEach(() => {
  vi.clearAllMocks();
  h.userFindUnique.mockResolvedValue(activeAgent);
  h.convFindUnique.mockResolvedValue({ assignedToId: "ai-1" });
  h.convFindFirst.mockResolvedValue({ id: "conv-open" });
  h.enqueueTurn.mockResolvedValue("turn-1");
});

describe("transfer_to_ai_agent — padrão sem mudança", () => {
  it("com negócio: dono do negócio; sem turno novo, sem tocar só a conversa", async () => {
    expect(await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1" }, rt())).toEqual({});
    expect(h.assignDealOwner).toHaveBeenCalledWith("deal-1", "ai-1");
    expect(h.propagateOwnerToContactAndChat).not.toHaveBeenCalled();
    expect(h.assignConversationOnly).not.toHaveBeenCalled();
    expect(h.enqueueTurn).not.toHaveBeenCalled();
    expect(h.convFindFirst).not.toHaveBeenCalled();
  });

  it("target contact (config salva hoje, replyNow false): contato + conversas; sem turno", async () => {
    await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", target: "contact", ownership: "", replyNow: false }, rt());
    expect(h.propagateOwnerToContactAndChat).toHaveBeenCalledWith(expect.anything(), "c1", "ai-1");
    expect(h.assignDealOwner).not.toHaveBeenCalled();
    expect(h.enqueueTurn).not.toHaveBeenCalled();
  });
});

describe("transfer_to_ai_agent — replyNow", () => {
  it("depois de atribuir, enfileira turno para a conversa do evento", async () => {
    const r = await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", target: "contact", replyNow: true }, rt());
    expect(h.propagateOwnerToContactAndChat).toHaveBeenCalled();
    expect(h.enqueueTurn).toHaveBeenCalledWith("conv-1");
    const assignOrder = h.propagateOwnerToContactAndChat.mock.invocationCallOrder[0]!;
    expect(h.enqueueTurn.mock.invocationCallOrder[0]!).toBeGreaterThan(assignOrder);
    expect(r.note).toMatch(/responder agora/);
  });

  it("sem conversa no evento: usa a aberta mais recente do contato", async () => {
    await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", replyNow: true }, rt({ conversation: null }));
    expect(h.convFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { contactId: "c1", status: { not: "RESOLVED" } } }));
    expect(h.enqueueTurn).toHaveBeenCalledWith("conv-open");
  });

  it("conversa não ficou com o agente: não enfileira", async () => {
    h.convFindUnique.mockResolvedValue({ assignedToId: "h-1" });
    await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", replyNow: true }, rt());
    expect(h.enqueueTurn).not.toHaveBeenCalled();
  });

  it("nada sem resposta: segue sem erro, com nota", async () => {
    h.enqueueTurn.mockResolvedValue(null);
    const r = await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", replyNow: true }, rt());
    expect(r.note).toMatch(/próxima/);
  });
});

describe("transfer_to_ai_agent — só a conversa", () => {
  it("troca só o responsável da conversa; contato e negócio intactos", async () => {
    await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", target: "deal", ownership: "conversation_only" }, rt());
    expect(h.assignConversationOnly).toHaveBeenCalledWith({ conversationId: "conv-1", userId: "ai-1" });
    expect(h.assignDealOwner).not.toHaveBeenCalled();
    expect(h.propagateOwnerToContactAndChat).not.toHaveBeenCalled();
    expect(h.enqueueTurn).not.toHaveBeenCalled();
  });

  it("com replyNow: só a conversa e turno agora", async () => {
    await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", ownership: "conversation_only", replyNow: true }, rt());
    expect(h.assignConversationOnly).toHaveBeenCalledTimes(1);
    expect(h.enqueueTurn).toHaveBeenCalledWith("conv-1");
  });

  it("conversa do evento já encerrada e o contato tem outra aberta: o agente recebe a aberta", async () => {
    const closed = { id: "conv-velha", assignedToId: null, isClosed: true } as unknown as typeof baseRt.conversation;
    await executeStep(
      "transfer_to_ai_agent",
      { agentUserId: "ai-1", ownership: "conversation_only", replyNow: true },
      rt({ event: "stage_changed", conversation: closed }),
    );
    expect(h.convFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { contactId: "c1", status: { not: "RESOLVED" } } }));
    expect(h.assignConversationOnly).toHaveBeenCalledWith({ conversationId: "conv-open", userId: "ai-1" });
    expect(h.enqueueTurn).toHaveBeenCalledWith("conv-open");
  });

  it("conversa do evento encerrada e nenhuma aberta: fica a do evento, como antes", async () => {
    h.convFindFirst.mockResolvedValue(null);
    const closed = { id: "conv-velha", assignedToId: null, isClosed: true } as unknown as typeof baseRt.conversation;
    await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", ownership: "conversation_only" }, rt({ conversation: closed }));
    expect(h.assignConversationOnly).toHaveBeenCalledWith({ conversationId: "conv-velha", userId: "ai-1" });
  });

  it("conversa do evento aberta: não procura outra", async () => {
    const open = { id: "conv-1", assignedToId: null, isClosed: false } as unknown as typeof baseRt.conversation;
    await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", ownership: "conversation_only" }, rt({ conversation: open }));
    expect(h.convFindFirst).not.toHaveBeenCalled();
    expect(h.assignConversationOnly).toHaveBeenCalledWith({ conversationId: "conv-1", userId: "ai-1" });
  });

  it("sem conversa resolvível: falha o passo (não cai para contato/negócio)", async () => {
    h.convFindFirst.mockResolvedValue(null);
    await expect(
      executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", ownership: "conversation_only" }, rt({ conversation: null })),
    ).rejects.toThrow(/conversa ausente/);
    expect(h.assignDealOwner).not.toHaveBeenCalled();
    expect(h.propagateOwnerToContactAndChat).not.toHaveBeenCalled();
  });
});

describe("transfer_to_ai_agent — agente inválido continua ignorado", () => {
  it("agente inativo: nada muda, nenhum turno, mesmo com as opções novas", async () => {
    h.userFindUnique.mockResolvedValue({ ...activeAgent, aiAgentConfig: { ...activeAgent.aiAgentConfig, active: false } });
    expect(
      await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", ownership: "conversation_only", replyNow: true }, rt()),
    ).toEqual({});
    expect(h.assignConversationOnly).not.toHaveBeenCalled();
    expect(h.assignDealOwner).not.toHaveBeenCalled();
    expect(h.enqueueTurn).not.toHaveBeenCalled();
  });

  it("usuário que não é IA: ignorado", async () => {
    h.userFindUnique.mockResolvedValue({ ...activeAgent, type: "HUMAN" });
    expect(await executeStep("transfer_to_ai_agent", { agentUserId: "ai-1", replyNow: true }, rt())).toEqual({});
    expect(h.enqueueTurn).not.toHaveBeenCalled();
  });
});
