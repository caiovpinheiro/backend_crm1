import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  conversationFindUnique: vi.fn(),
  conversationUpdateMany: vi.fn(),
  userFindFirst: vi.fn(),
  stateFindUnique: vi.fn(),
  attendanceEnabled: vi.fn(),
  returnToHuman: vi.fn(async (_id: string) => false),
  pendingFindFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    conversation: { findUnique: mocks.conversationFindUnique, updateMany: mocks.conversationUpdateMany },
    user: {
      findFirst: mocks.userFindFirst,
      findMany: async (args: unknown) => {
        const r = await mocks.userFindFirst(args);
        return Array.isArray(r) ? r : r ? [r] : [];
      },
    },
    aISimpleConversationState: { findUnique: mocks.stateFindUnique },
    distributionPending: { findFirst: mocks.pendingFindFirst },
  },
}));

// Mesmas regras de `phone-allowlist` (o módulo real importa org-settings/prisma).
vi.mock("@/services/ai/phone-allowlist", () => {
  const normalizePhoneDigits = (raw: string | null | undefined) => {
    let d = String(raw ?? "").replace(/\D/g, "");
    if (d.startsWith("55") && d.length >= 12) d = d.slice(2);
    return d;
  };
  return {
    normalizePhoneDigits,
    phoneMatchesAllowlist: (phone: string, allow: Set<string>) => {
      const n = normalizePhoneDigits(phone);
      return [...allow].some((p) => p && (n === p || n.endsWith(p) || p.endsWith(n)));
    },
  };
});

vi.mock("@/services/ai/attendance-gate", () => ({
  isAiAttendanceEnabled: mocks.attendanceEnabled,
}));

vi.mock("@/services/post-close-return", () => ({ isReturnToHumanTicket: mocks.returnToHuman }));

import { conversationHandedOffToHuman, resolveV2AgentForConversation } from "../agent-resolver";

const UNASSIGNED = {
  id: "conv-1",
  organizationId: "org-1",
  assignedToId: null,
  closedAt: null,
  contact: { phone: "5511988887777" },
  assignedTo: null,
};

function agent(simpleConfig: Record<string, unknown> = {}) {
  return { id: "ai-user-1", aiAgentConfig: { id: "agent-1", simpleConfig } };
}

describe("resolveV2AgentForConversation — atribuição automática", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.conversationFindUnique.mockResolvedValue(UNASSIGNED);
    mocks.conversationUpdateMany.mockResolvedValue({ count: 1 });
    mocks.userFindFirst.mockResolvedValue(agent());
    mocks.stateFindUnique.mockResolvedValue(null);
    mocks.attendanceEnabled.mockResolvedValue(true);
    mocks.returnToHuman.mockResolvedValue(false);
  });

  it("ticket que voltou de atendimento de pessoa, sem dono: a IA não assume (qualquer mensagem do ticket)", async () => {
    mocks.returnToHuman.mockResolvedValue(true);
    expect(await resolveV2AgentForConversation("conv-1")).toBeNull();
    expect(await resolveV2AgentForConversation("conv-1")).toBeNull();
    expect(mocks.conversationUpdateMany).not.toHaveBeenCalled();
  });

  it("retorno ao humano expirado ou pessoa assumiu: volta a atribuir o agente", async () => {
    mocks.returnToHuman.mockResolvedValue(false);
    expect(await resolveV2AgentForConversation("conv-1")).toMatchObject({ wasAssigned: true });
  });

  it("conversa atribuída a agente de IA desligado é solta e vai para o agente ativo", async () => {
    mocks.conversationFindUnique.mockResolvedValue({
      ...UNASSIGNED,
      assignedToId: "ai-off",
      assignedTo: { id: "ai-off", aiAgentConfig: { id: "agent-off", engine: "legacy", active: false } },
    });
    const r = await resolveV2AgentForConversation("conv-1");
    expect(mocks.conversationUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "conv-1", assignedToId: "ai-off" },
      data: { assignedToId: null },
    }));
    expect(r).toMatchObject({ userId: "ai-user-1", agentConfigId: "agent-1", wasAssigned: true });
  });

  it("agente v2 desligado atribuído também não responde: solta a conversa", async () => {
    mocks.conversationFindUnique.mockResolvedValue({
      ...UNASSIGNED,
      assignedToId: "ai-off",
      assignedTo: { id: "ai-off", aiAgentConfig: { id: "agent-off", engine: "simple", active: false } },
    });
    const r = await resolveV2AgentForConversation("conv-1");
    expect(r?.agentConfigId).toBe("agent-1");
  });

  it("agente do motor antigo ativo continua com a conversa (não é do v2)", async () => {
    mocks.conversationFindUnique.mockResolvedValue({
      ...UNASSIGNED,
      assignedToId: "ai-old",
      assignedTo: { id: "ai-old", aiAgentConfig: { id: "agent-old", engine: "legacy", active: true } },
    });
    expect(await resolveV2AgentForConversation("conv-1")).toBeNull();
    expect(mocks.conversationUpdateMany).not.toHaveBeenCalled();
  });

  it("conversa nova sem responsável vai para o agente v2", async () => {
    const r = await resolveV2AgentForConversation("conv-1");
    expect(r).toMatchObject({ userId: "ai-user-1", agentConfigId: "agent-1", wasAssigned: true });
    expect(mocks.conversationUpdateMany).toHaveBeenCalled();
  });

  it("dryRun (precedência IA x automação): diz quem assumiria sem atribuir nem soltar nada", async () => {
    const r = await resolveV2AgentForConversation("conv-1", { dryRun: true });
    expect(r).toMatchObject({ userId: "ai-user-1", agentConfigId: "agent-1", wasAssigned: false });
    expect(mocks.conversationUpdateMany).not.toHaveBeenCalled();
    mocks.conversationFindUnique.mockResolvedValue({
      ...UNASSIGNED,
      assignedToId: "ai-off",
      assignedTo: { id: "ai-off", aiAgentConfig: { id: "agent-off", engine: "legacy", active: false } },
    });
    const r2 = await resolveV2AgentForConversation("conv-1", { dryRun: true });
    expect(r2?.agentConfigId).toBe("agent-1");
    expect(mocks.conversationUpdateMany).not.toHaveBeenCalled();
  });

  it("conversa transferida para humano (owner=pessoa) e ainda aberta não volta para a IA", async () => {
    mocks.stateFindUnique.mockResolvedValue({ owner: "pessoa", updatedAt: new Date() });

    const r = await resolveV2AgentForConversation("conv-1");

    expect(r).toBeNull();
    expect(mocks.conversationUpdateMany).not.toHaveBeenCalled();
  });

  it("conversationHandedOffToHuman: transferida e aberta → de pessoa; encerrada depois → não", async () => {
    mocks.stateFindUnique.mockResolvedValue({ owner: "pessoa", updatedAt: new Date("2026-10-10T10:00:00Z") });
    expect(await conversationHandedOffToHuman({ id: "conv-1", closedAt: null })).toBe(true);
    expect(await conversationHandedOffToHuman({ id: "conv-1", closedAt: new Date("2026-10-10T11:00:00Z") })).toBe(false);
    mocks.stateFindUnique.mockResolvedValue({ owner: "agente", updatedAt: new Date() });
    expect(await conversationHandedOffToHuman({ id: "conv-1", closedAt: null })).toBe(false);
  });

  it("encerrada depois do handoff: pode voltar para a IA", async () => {
    const handoffAt = new Date(Date.now() - 60_000);
    mocks.stateFindUnique.mockResolvedValue({ owner: "pessoa", updatedAt: handoffAt });
    mocks.conversationFindUnique.mockResolvedValue({ ...UNASSIGNED, closedAt: new Date() });

    const r = await resolveV2AgentForConversation("conv-1");

    expect(r?.wasAssigned).toBe(true);
  });

  it("agente com lista de números de teste não assume número de fora", async () => {
    mocks.userFindFirst.mockResolvedValue(agent({ allowedPhoneNumbers: ["5511911112222"] }));

    const r = await resolveV2AgentForConversation("conv-1");

    expect(r).toBeNull();
    expect(mocks.conversationUpdateMany).not.toHaveBeenCalled();
  });

  it("número dentro da lista de teste é atribuído", async () => {
    mocks.userFindFirst.mockResolvedValue(agent({ allowedPhoneNumbers: ["+55 11 98888-7777"] }));

    const r = await resolveV2AgentForConversation("conv-1");

    expect(r?.wasAssigned).toBe(true);
  });

  it("atendimento IA desligado na org: não atribui", async () => {
    mocks.attendanceEnabled.mockResolvedValue(false);

    const r = await resolveV2AgentForConversation("conv-1");

    expect(r).toBeNull();
    expect(mocks.userFindFirst).not.toHaveBeenCalled();
  });

  it("conversa já do agente v2 segue com ele (não depende do kill-switch)", async () => {
    mocks.attendanceEnabled.mockResolvedValue(false);
    mocks.conversationFindUnique.mockResolvedValue({
      ...UNASSIGNED,
      assignedToId: "ai-user-1",
      assignedTo: { id: "ai-user-1", aiAgentConfig: { id: "agent-1", engine: "simple" } },
    });

    const r = await resolveV2AgentForConversation("conv-1");

    expect(r).toMatchObject({ userId: "ai-user-1", wasAssigned: false });
  });
});

describe("pickAgentForConversation", () => {
  const ag = (id: string, cfg: Record<string, unknown> = {}) => ({ id, aiAgentConfig: { id: `cfg-${id}`, simpleConfig: cfg } });

  it("vence o agente vinculado ao canal da conversa, mesmo não sendo o mais antigo", async () => {
    const { pickAgentForConversation } = await import("../agent-resolver");
    const agents = [ag("antigo", { channelIds: ["ch-a"] }), ag("novo", { channelIds: ["ch-b"] })];
    expect(pickAgentForConversation(agents, "ch-b", "5511999999999")?.id).toBe("novo");
  });

  it("sem agente do canal, fica com o primeiro que atende qualquer canal", async () => {
    const { pickAgentForConversation } = await import("../agent-resolver");
    const agents = [ag("a", { channelIds: ["ch-a"] }), ag("geral")];
    expect(pickAgentForConversation(agents, "ch-x", "5511999999999")?.id).toBe("geral");
    expect(pickAgentForConversation([ag("a", { channelIds: ["ch-a"] })], "ch-x", "5511999999999")).toBeNull();
  });

  it("lista de números de teste de cada agente continua valendo", async () => {
    const { pickAgentForConversation } = await import("../agent-resolver");
    const agents = [ag("teste", { allowedPhoneNumbers: ["5511911112222"] }), ag("geral")];
    expect(pickAgentForConversation(agents, null, "5511999999999")?.id).toBe("geral");
  });
});

describe("conversa transferida esperando na fila", () => {
  it("o agente que transferiu volta para a fila (aviso ou resposta), sem assumir", async () => {
    mocks.attendanceEnabled.mockResolvedValue(true);
    mocks.conversationUpdateMany.mockReset();
    mocks.conversationFindUnique.mockResolvedValue({ id: "conv-9", organizationId: "org-1", assignedToId: null, closedAt: null, channelId: null, contact: { phone: "5511900000000" }, assignedTo: null });
    mocks.stateFindUnique.mockResolvedValue({ owner: "pessoa", updatedAt: new Date(), agentId: "cfg-1" });
    mocks.pendingFindFirst.mockResolvedValueOnce({ id: "pend-1" });
    mocks.userFindFirst.mockResolvedValueOnce({ id: "ai-user-1", aiAgentConfig: { id: "cfg-1" } });
    const r = await resolveV2AgentForConversation("conv-9");
    expect(r).toEqual({ userId: "ai-user-1", agentConfigId: "cfg-1", wasAssigned: false, queueOnly: true });
    expect(mocks.conversationUpdateMany).not.toHaveBeenCalled();

    // Agente que transferiu foi desligado: ninguém.
    mocks.userFindFirst.mockResolvedValueOnce(null);
    expect(await resolveV2AgentForConversation("conv-9")).toBeNull();
  });

  it("transferência que não abriu pendência (distribuição desligada) ainda é fila: o cliente que escreve de novo tem quem atenda", async () => {
    // Caso real (25/11): transferência para o departamento soltou a conversa
    // na Entrada sem pendência; o segundo áudio do cliente não virou turno.
    mocks.attendanceEnabled.mockResolvedValue(true);
    mocks.conversationUpdateMany.mockReset();
    mocks.conversationFindUnique.mockResolvedValue({ id: "conv-9", organizationId: "org-1", assignedToId: null, closedAt: null, channelId: null, contact: { phone: "5511900000000" }, assignedTo: null });
    mocks.stateFindUnique.mockResolvedValue({ owner: "pessoa", updatedAt: new Date(), agentId: "cfg-1" });
    mocks.pendingFindFirst.mockResolvedValue(null);
    mocks.userFindFirst.mockResolvedValueOnce({ id: "ai-user-1", aiAgentConfig: { id: "cfg-1" } });
    const r = await resolveV2AgentForConversation("conv-9");
    expect(r).toEqual({ userId: "ai-user-1", agentConfigId: "cfg-1", wasAssigned: false, queueOnly: true });
    expect(mocks.conversationUpdateMany).not.toHaveBeenCalled();
  });

  it("conversa encerrada depois da transferência não é fila: volta ao fluxo normal", async () => {
    mocks.attendanceEnabled.mockResolvedValue(true);
    const handoffAt = new Date("2026-11-25T21:54:07Z");
    mocks.conversationFindUnique.mockResolvedValue({ id: "conv-9", organizationId: "org-1", assignedToId: null, closedAt: new Date("2026-11-25T22:30:00Z"), channelId: null, contact: { phone: "5511900000000" }, assignedTo: null });
    mocks.stateFindUnique.mockResolvedValue({ owner: "pessoa", updatedAt: handoffAt, agentId: "cfg-1" });
    const { queueOnlyV2Agent } = await import("../agent-resolver");
    expect(await queueOnlyV2Agent("conv-9")).toBeNull();
  });
});
