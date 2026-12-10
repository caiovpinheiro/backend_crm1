import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 1º atendimento por agente v2: conversa sem dono vai para o agente do
 * canal, salvo quando é de pessoa (transferida e aberta, pendente na fila,
 * humano que já falou ou foi atribuído nela). Sem regra de produto.
 * Assumir a conversa não tira dono humano do contato nem do negócio.
 */

type User = { id: string; name: string; type: "AI" | "HUMAN" };
type Deal = { id: string; status: "OPEN" | "WON" | "LOST"; ownerId: string | null; updatedAt: number };
type Db = {
  users: Record<string, User>;
  conversation: { assignedToId: string | null };
  contact: { name: string; assignedToId: string | null };
  deals: Deal[];
  dealEvents: Array<Record<string, unknown>>;
  activityEvents: Array<Record<string, unknown>>;
};

const freshDb = (): Db => ({
  users: {
    "ai-1": { id: "ai-1", name: "Agente Comercial", type: "AI" },
    "ai-old": { id: "ai-old", name: "Agente Antigo", type: "AI" },
    "h-1": { id: "h-1", name: "Vendedor", type: "HUMAN" },
  },
  conversation: { assignedToId: null },
  contact: { name: "Cliente", assignedToId: null },
  deals: [],
  dealEvents: [],
  activityEvents: [],
});

const mocks = vi.hoisted(() => {
  const state = { db: null as unknown as Db };
  const ownerOf = (id: string | null) => (id ? (state.db.users[id] ?? null) : null);
  const withOwner = (d: Deal) => ({ id: d.id, status: d.status, ownerId: d.ownerId, owner: ownerOf(d.ownerId) });
  const tx = {
    conversation: {
      update: vi.fn(async (a: { data: { assignedToId: string } }) => {
        state.db.conversation.assignedToId = a.data.assignedToId;
        return { id: "conv-1" };
      }),
    },
    contact: {
      findUnique: vi.fn(async () => ({
        name: state.db.contact.name,
        assignedToId: state.db.contact.assignedToId,
        assignedTo: ownerOf(state.db.contact.assignedToId),
      })),
      update: vi.fn(async (a: { data: { assignedToId: string } }) => {
        state.db.contact.assignedToId = a.data.assignedToId;
        return { id: "ct-1" };
      }),
    },
    deal: {
      findMany: vi.fn(async (a: { take: number }) =>
        state.db.deals
          .filter((d) => d.status !== "LOST")
          .sort((x, y) => y.updatedAt - x.updatedAt)
          .slice(0, a.take)
          .map(withOwner)),
      findFirst: vi.fn(async (a: { where: { id: { not: string } } }) => {
        const hit = state.db.deals.find((d) =>
          d.status === "OPEN" && d.id !== a.where.id.not && (d.ownerId == null || ownerOf(d.ownerId)?.type === "AI"));
        return hit ? { id: hit.id } : null;
      }),
      update: vi.fn(async (a: { where: { id: string }; data: { ownerId: string } }) => {
        const d = state.db.deals.find((x) => x.id === a.where.id)!;
        d.ownerId = a.data.ownerId;
        return { id: d.id };
      }),
      updateMany: vi.fn(),
    },
    dealEvent: {
      create: vi.fn(async (a: { data: Record<string, unknown> }) => {
        state.db.dealEvents.push(a.data);
        return { id: "ev" };
      }),
    },
    activityEvent: {
      create: vi.fn(async (a: { data: Record<string, unknown> }) => {
        state.db.activityEvents.push(a.data);
        return { id: "ae" };
      }),
    },
  };
  return {
    state,
    tx,
    // Transação de verdade no essencial: falhou no meio, nada fica gravado.
    transaction: async <T,>(fn: (t: typeof tx) => Promise<T>): Promise<T> => {
      const snapshot = structuredClone(state.db);
      try {
        return await fn(tx);
      } catch (e) {
        state.db = snapshot;
        throw e;
      }
    },
    convFindUnique: vi.fn(),
    pendingFindFirst: vi.fn(),
    userFindMany: vi.fn(),
    logInfo: vi.fn(),
    aiEnabled: vi.fn(async () => true),
    release: vi.fn(async () => false),
    handedOff: vi.fn(async () => false),
    assignedHere: vi.fn(async () => false),
    activeContexts: vi.fn(async (): Promise<unknown[]> => []),
    orgSetting: vi.fn(async (_key: string): Promise<string | null> => null),
    idleInbound: vi.fn(async () => false),
    allowed: vi.fn(async () => true),
    keepHuman: vi.fn(async (): Promise<string | null> => null),
    retired: vi.fn(() => false),
    pickAgent: vi.fn((agents: Array<{ id: string }>, _channelId: string | null, _phone: string | null): { id: string } | null => agents[0] ?? null),
    distribute: vi.fn(async () => undefined),
    baseConvFind: vi.fn(async (): Promise<unknown> => ({ organizationId: "org-1", assignedTo: null })),
    recordSkip: vi.fn(),
  };
});

vi.mock("@/lib/prisma-base", () => ({ prismaBase: { conversation: { findUnique: mocks.baseConvFind } } }));
vi.mock("@/services/ai-v2/inbound-skip", () => ({ recordAiInboundSkip: mocks.recordSkip }));

vi.mock("@/lib/org-settings", () => ({ getOrgSetting: mocks.orgSetting }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: mocks.convFindUnique },
    distributionPending: { findFirst: mocks.pendingFindFirst },
    user: { findMany: mocks.userFindMany },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrg: (d: object, organizationId: string) => ({ ...d, organizationId }) }));
vi.mock("@/services/activity-log", () => ({
  runLogEvent: async (t: typeof mocks.tx, input: Record<string, unknown>) => t.activityEvent.create({ data: input }),
}));
vi.mock("@/lib/channels/retired-whatsapp", () => ({ isRetiredWhatsAppChannel: mocks.retired }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: mocks.logInfo, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/services/ai/attendance-gate", () => ({
  isAiAttendanceEnabled: mocks.aiEnabled,
  releaseAiAssigneeIfDisabled: mocks.release,
}));
vi.mock("@/services/ai/phone-allowlist", () => ({ isContactAllowedForAi: mocks.allowed }));
vi.mock("@/services/ai-v2/agent-resolver", () => ({
  conversationHandedOffToHuman: mocks.handedOff,
  pickAgentForConversation: mocks.pickAgent,
}));
vi.mock("@/services/distribution/human-assignment-history", () => ({ humanWasAssignedInThisConversation: mocks.assignedHere }));
vi.mock("@/services/distribution/return-after-close", () => ({ keepHumanAfterAutomationClose: mocks.keepHuman }));
vi.mock("@/services/ai/idle-inbound", () => ({ shouldSkipIdleInboundAutomation: mocks.idleInbound }));
vi.mock("@/services/automation-context", () => ({ getContactActiveContexts: mocks.activeContexts }));
vi.mock("@/services/distribution", () => ({ maybeDistributeNewInboundTicket: mocks.distribute }));

import { ensureInboundAiAttendance, tryAssignFirstAttendanceAi } from "../first-attendance";

const conv = (over: Record<string, unknown> = {}) => ({
  id: "conv-1",
  organizationId: "org-1",
  assignedToId: null,
  contactId: "ct-1",
  hasHumanReply: false,
  closedAt: null,
  channelId: "ch-1",
  contact: { phone: "5511988887777" },
  channelRef: { status: "CONNECTED", name: "Canal", phoneNumber: null, config: null },
  assignedTo: null,
  ...over,
});

const assigned = () => mocks.tx.conversation.update.mock.calls.length > 0;

describe("1º atendimento por agente v2", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.db = freshDb();
    mocks.aiEnabled.mockResolvedValue(true);
    mocks.handedOff.mockResolvedValue(false);
    mocks.assignedHere.mockResolvedValue(false);
    mocks.activeContexts.mockResolvedValue([]);
    mocks.orgSetting.mockResolvedValue(null);
    mocks.idleInbound.mockResolvedValue(false);
    mocks.allowed.mockResolvedValue(true);
    mocks.keepHuman.mockResolvedValue(null);
    mocks.retired.mockReturnValue(false);
    mocks.pickAgent.mockImplementation((agents: Array<{ id: string }>) => agents[0] ?? null);
    mocks.convFindUnique.mockResolvedValue(conv());
    mocks.pendingFindFirst.mockResolvedValue(null);
    mocks.userFindMany.mockResolvedValue([{ id: "ai-1", name: "Agente Comercial", aiAgentConfig: { id: "agent-1", simpleConfig: {} } }]);
  });

  it("sem dono, canal conectado, sem fila: atribui conversa e contato sem dono ao agente", async () => {
    const r = await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1", assignedToId: null });
    expect(r).toBe("ai-1");
    expect(mocks.tx.conversation.update).toHaveBeenCalledWith(expect.objectContaining({ data: { assignedToId: "ai-1" } }));
    expect(mocks.tx.contact.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "ct-1" }, data: { assignedToId: "ai-1" } }));
    // Nunca mais em massa nos negócios do contato.
    expect(mocks.tx.deal.updateMany).not.toHaveBeenCalled();
    expect(mocks.state.db.activityEvents).toEqual([
      expect.objectContaining({ type: "CONTACT_OWNER_CHANGED", contactId: "ct-1", organizationId: "org-1" }),
    ]);
    // Só agentes ativos do motor v2 entram na escolha, pelo canal e telefone da conversa.
    expect(mocks.userFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId: "org-1", type: "AI", aiAgentConfig: { is: { active: true, engine: "simple" } } },
    }));
    expect(mocks.pickAgent).toHaveBeenCalledWith(expect.any(Array), "ch-1", "5511988887777");
  });

  it("transferida por um agente para pessoa e aberta: fica de pessoa, em qualquer horário", async () => {
    mocks.handedOff.mockResolvedValue(true);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    expect(assigned()).toBe(false);
  });

  it("pendente na fila de pessoas: não assume, sem exceções", async () => {
    mocks.pendingFindFirst.mockResolvedValue({ id: "pend-1", triggerSource: "AI_AGENT" });
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    expect(assigned()).toBe(false);
    expect(mocks.pendingFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { status: "PENDING", OR: [{ conversationId: "conv-1" }, { contactId: "ct-1" }] },
    }));
  });

  it("humano: já falou ou foi atribuído nesta conversa → fica; herança antiga sem fala → a IA assume", async () => {
    mocks.convFindUnique.mockResolvedValue(conv({ assignedToId: "h-1", assignedTo: { type: "HUMAN" }, hasHumanReply: true }));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    mocks.convFindUnique.mockResolvedValue(conv({ assignedToId: "h-1", assignedTo: { type: "HUMAN" } }));
    mocks.assignedHere.mockResolvedValue(true);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    mocks.assignedHere.mockResolvedValue(false);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBe("ai-1");
  });

  it("já está com um agente de IA: devolve o mesmo, sem mexer; fluxo pausado aguardando resposta: não assume", async () => {
    mocks.convFindUnique.mockResolvedValue(conv({ assignedToId: "ai-9", assignedTo: { type: "AI" } }));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBe("ai-9");
    expect(assigned()).toBe(false);
    mocks.convFindUnique.mockResolvedValue(conv());
    mocks.activeContexts.mockResolvedValue([{ id: "ctx-1" }]);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
  });

  it("consulta dos fluxos falhou: não assume (em vez de atropelar um fluxo que pode estar esperando)", async () => {
    mocks.activeContexts.mockRejectedValue(new Error("db"));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    expect(assigned()).toBe(false);
  });

  it("atendimento por IA desligado na org: solta a IA e não atribui", async () => {
    mocks.aiEnabled.mockResolvedValue(false);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    expect(mocks.release).toHaveBeenCalled();
    expect(mocks.userFindMany).not.toHaveBeenCalled();
  });

  it("1º atendimento desligado pela chave da org (false/0/off/no): não atribui; vazio ou outro valor: ligado", async () => {
    for (const v of ["false", "0", "off", "NO", " false "]) {
      mocks.orgSetting.mockResolvedValue(v);
      expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    }
    expect(mocks.convFindUnique).not.toHaveBeenCalled();
    for (const v of ["", "true", "1", "sim"]) {
      mocks.orgSetting.mockResolvedValue(v);
      expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBe("ai-1");
    }
    expect(mocks.orgSetting).toHaveBeenCalledWith("ai.firstAttendanceEnabled");
    // Falha ao ler a chave: fica ligado.
    mocks.orgSetting.mockRejectedValue(new Error("db"));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBe("ai-1");
  });

  it("mensagem solta de cortesia (ok, obrigado): não abre atendimento de IA; sem mensagem, não consulta", async () => {
    mocks.idleInbound.mockResolvedValue(true);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1", userMessage: "ok" })).toBeNull();
    expect(mocks.convFindUnique).not.toHaveBeenCalled();
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1", userMessage: "  " })).toBe("ai-1");
    expect(mocks.idleInbound).toHaveBeenCalledTimes(1);
    // Falha na checagem não impede o atendimento.
    mocks.idleInbound.mockRejectedValue(new Error("x"));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1", userMessage: "oi" })).toBe("ai-1");
  });

  it("contato fora da lista permitida para IA (ou lista indisponível): não assume", async () => {
    mocks.allowed.mockResolvedValue(false);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    mocks.allowed.mockRejectedValue(new Error("x"));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    expect(mocks.convFindUnique).not.toHaveBeenCalled();
  });

  it("pessoa mantida após encerramento por fluxo de automação: não assume; falha nessa checagem não impede", async () => {
    mocks.keepHuman.mockResolvedValue("h-5");
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    expect(mocks.convFindUnique).not.toHaveBeenCalled();
    mocks.keepHuman.mockRejectedValue(new Error("x"));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBe("ai-1");
  });

  it("conversa inexistente ou sem contato: nada", async () => {
    mocks.convFindUnique.mockResolvedValue(null);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-x", contactId: "ct-1" })).toBeNull();
    mocks.convFindUnique.mockResolvedValue(conv({ contactId: null }));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "" })).toBeNull();
    expect(assigned()).toBe(false);
  });

  it("canal aposentado ou desconectado: não assume", async () => {
    mocks.retired.mockReturnValue(true);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    mocks.retired.mockReturnValue(false);
    mocks.convFindUnique.mockResolvedValue(conv({ channelRef: { status: "DISCONNECTED", name: "Canal", phoneNumber: null, config: null } }));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    // Sem canal vinculado (conversa antiga): segue.
    mocks.convFindUnique.mockResolvedValue(conv({ channelRef: null, channelId: null }));
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBe("ai-1");
    expect(mocks.pickAgent).toHaveBeenLastCalledWith(expect.any(Array), null, "5511988887777");
  });

  it("nenhum agente v2 ativo para o canal: não atribui", async () => {
    mocks.pickAgent.mockReturnValue(null);
    expect(await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    expect(assigned()).toBe(false);
  });
});

describe("garantia do 1º atendimento a cada mensagem recebida", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.db = freshDb();
    mocks.aiEnabled.mockResolvedValue(true);
    mocks.handedOff.mockResolvedValue(false);
    mocks.assignedHere.mockResolvedValue(false);
    mocks.activeContexts.mockResolvedValue([]);
    mocks.orgSetting.mockResolvedValue(null);
    mocks.idleInbound.mockResolvedValue(false);
    mocks.allowed.mockResolvedValue(true);
    mocks.keepHuman.mockResolvedValue(null);
    mocks.retired.mockReturnValue(false);
    mocks.pickAgent.mockImplementation((agents: Array<{ id: string }>) => agents[0] ?? null);
    mocks.convFindUnique.mockResolvedValue(conv());
    mocks.pendingFindFirst.mockResolvedValue(null);
    mocks.userFindMany.mockResolvedValue([{ id: "ai-1", name: "Agente Comercial", aiAgentConfig: { id: "agent-1", simpleConfig: {} } }]);
  });

  it("com a IA ligada: mesmo caminho do 1º atendimento, com a mensagem recebida", async () => {
    expect(await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", userMessage: "oi" })).toBe("ai-1");
    expect(mocks.idleInbound).toHaveBeenCalledWith({ content: "oi" });
    expect(mocks.distribute).not.toHaveBeenCalled();
  });

  it("com a IA desligada na org: solta a IA e manda o ticket para a distribuição de pessoas", async () => {
    mocks.aiEnabled.mockResolvedValue(false);
    expect(await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1" })).toBeNull();
    expect(mocks.release).toHaveBeenCalledWith({ conversationId: "conv-1", contactId: "ct-1" });
    expect(mocks.distribute).toHaveBeenCalledWith({ conversationId: "conv-1", contactId: "ct-1", assignedToId: null });
  });

  it("erro inesperado não derruba o recebimento da mensagem", async () => {
    mocks.convFindUnique.mockRejectedValue(new Error("db"));
    await expect(ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1" })).resolves.toBeNull();
  });
});

describe("1º atendimento: dono do contato e do negócio", () => {
  const db = () => mocks.state.db;
  const ownerEvents = () => db().dealEvents.filter((e) => e.type === "OWNER_CHANGED");
  const run = () => tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1", userMessage: "texto-do-cliente-42" });
  const dealOwner = (id: string) => db().deals.find((d) => d.id === id)?.ownerId;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.db = freshDb();
    mocks.aiEnabled.mockResolvedValue(true);
    mocks.handedOff.mockResolvedValue(false);
    mocks.assignedHere.mockResolvedValue(false);
    mocks.activeContexts.mockResolvedValue([]);
    mocks.orgSetting.mockResolvedValue(null);
    mocks.idleInbound.mockResolvedValue(false);
    mocks.allowed.mockResolvedValue(true);
    mocks.keepHuman.mockResolvedValue(null);
    mocks.retired.mockReturnValue(false);
    mocks.pickAgent.mockImplementation((agents: Array<{ id: string }>) => agents[0] ?? null);
    mocks.convFindUnique.mockResolvedValue(conv());
    mocks.pendingFindFirst.mockResolvedValue(null);
    mocks.userFindMany.mockResolvedValue([{ id: "ai-1", name: "Agente Comercial", aiAgentConfig: { id: "agent-1", simpleConfig: {} } }]);
  });

  it("negócio único com dono humano: a conversa vai ao agente; contato e negócio ficam com o humano; sem OWNER_CHANGED", async () => {
    db().contact.assignedToId = "h-1";
    db().deals = [{ id: "d-1", status: "OPEN", ownerId: "h-1", updatedAt: 1 }];
    expect(await run()).toBe("ai-1");
    expect(db().conversation.assignedToId).toBe("ai-1");
    expect(db().contact.assignedToId).toBe("h-1");
    expect(dealOwner("d-1")).toBe("h-1");
    expect(ownerEvents()).toHaveLength(0);
    expect(db().activityEvents).toHaveLength(0);
    expect(mocks.tx.contact.update).not.toHaveBeenCalled();
    expect(mocks.tx.deal.update).not.toHaveBeenCalled();
  });

  it("negócio único sem dono: passa ao agente, com OWNER_CHANGED de origem identificável e sem conteúdo de mensagem", async () => {
    db().deals = [{ id: "d-1", status: "OPEN", ownerId: null, updatedAt: 1 }];
    expect(await run()).toBe("ai-1");
    expect(dealOwner("d-1")).toBe("ai-1");
    expect(ownerEvents()).toEqual([
      expect.objectContaining({
        dealId: "d-1",
        organizationId: "org-1",
        meta: { from: null, to: { id: "ai-1", name: "Agente Comercial" }, via: "first_attendance", conversationId: "conv-1" },
      }),
    ]);
    const feed = db().activityEvents.find((e) => e.type === "OWNER_CHANGED");
    expect(feed).toEqual(expect.objectContaining({ dealId: "d-1", field: "ownerId", newValue: "Agente Comercial", actor: expect.objectContaining({ type: "AI" }) }));
    expect(JSON.stringify(db().dealEvents) + JSON.stringify(db().activityEvents)).not.toContain("texto-do-cliente-42");
  });

  it("negócio único com dono IA antigo: passa ao agente atual, com evento", async () => {
    db().contact.assignedToId = "ai-old";
    db().deals = [{ id: "d-1", status: "OPEN", ownerId: "ai-old", updatedAt: 1 }];
    expect(await run()).toBe("ai-1");
    expect(dealOwner("d-1")).toBe("ai-1");
    expect(db().contact.assignedToId).toBe("ai-1");
    expect(ownerEvents()).toEqual([
      expect.objectContaining({ dealId: "d-1", meta: expect.objectContaining({ from: { id: "ai-old", name: "Agente Antigo" }, to: { id: "ai-1", name: "Agente Comercial" } }) }),
    ]);
    expect(db().activityEvents.map((e) => e.type).sort()).toEqual(["CONTACT_OWNER_CHANGED", "OWNER_CHANGED"]);
  });

  it("contato com dono humano e negócio sem dono: o contato fica e o negócio muda", async () => {
    db().contact.assignedToId = "h-1";
    db().deals = [{ id: "d-1", status: "OPEN", ownerId: null, updatedAt: 1 }];
    expect(await run()).toBe("ai-1");
    expect(db().contact.assignedToId).toBe("h-1");
    expect(dealOwner("d-1")).toBe("ai-1");
    expect(ownerEvents()).toHaveLength(1);
    expect(db().activityEvents.map((e) => e.type)).toEqual(["OWNER_CHANGED"]);
  });

  it("dois negócios abertos sem dono: nenhum muda e o skip fica registrado", async () => {
    db().deals = [
      { id: "d-1", status: "OPEN", ownerId: null, updatedAt: 2 },
      { id: "d-2", status: "OPEN", ownerId: null, updatedAt: 1 },
    ];
    expect(await run()).toBe("ai-1");
    expect(db().conversation.assignedToId).toBe("ai-1");
    expect(dealOwner("d-1")).toBeNull();
    expect(dealOwner("d-2")).toBeNull();
    expect(ownerEvents()).toHaveLength(0);
    expect(mocks.logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ event: "first_attendance_deal_owner_skip_ambiguous", dealId: "d-1", contactId: "ct-1" }),
      expect.any(String),
    );
  });

  it("um negócio humano e um sem dono (o selecionado): só o sem dono muda", async () => {
    db().deals = [
      { id: "d-free", status: "OPEN", ownerId: null, updatedAt: 2 },
      { id: "d-human", status: "OPEN", ownerId: "h-1", updatedAt: 1 },
    ];
    expect(await run()).toBe("ai-1");
    expect(dealOwner("d-free")).toBe("ai-1");
    expect(dealOwner("d-human")).toBe("h-1");
    expect(ownerEvents()).toEqual([expect.objectContaining({ dealId: "d-free" })]);
  });

  it("negócio mais recente é humano: ele é o selecionado e nada muda, nem o mais antigo sem dono", async () => {
    db().deals = [
      { id: "d-human", status: "OPEN", ownerId: "h-1", updatedAt: 2 },
      { id: "d-free", status: "OPEN", ownerId: null, updatedAt: 1 },
    ];
    expect(await run()).toBe("ai-1");
    expect(dealOwner("d-human")).toBe("h-1");
    expect(dealOwner("d-free")).toBeNull();
    expect(ownerEvents()).toHaveLength(0);
  });

  it("agente em modo perguntar com mais de um negócio: não há negócio em escopo, nada muda", async () => {
    mocks.userFindMany.mockResolvedValue([{ id: "ai-1", name: "Agente Comercial", aiAgentConfig: { id: "agent-1", simpleConfig: { dealSelection: "ask" } } }]);
    db().deals = [
      { id: "d-free", status: "OPEN", ownerId: null, updatedAt: 2 },
      { id: "d-human", status: "OPEN", ownerId: "h-1", updatedAt: 1 },
    ];
    expect(await run()).toBe("ai-1");
    expect(dealOwner("d-free")).toBeNull();
    expect(ownerEvents()).toHaveLength(0);
  });

  it("falha ao gravar o evento: rollback da transação inteira, nenhum dono muda", async () => {
    db().deals = [{ id: "d-1", status: "OPEN", ownerId: null, updatedAt: 1 }];
    mocks.tx.dealEvent.create.mockRejectedValueOnce(new Error("db"));
    await expect(run()).rejects.toThrow("db");
    expect(db().conversation.assignedToId).toBeNull();
    expect(db().contact.assignedToId).toBeNull();
    expect(dealOwner("d-1")).toBeNull();
    expect(db().activityEvents).toHaveLength(0);
    // Pelo caminho do recebimento, o erro não derruba a mensagem.
    mocks.tx.dealEvent.create.mockRejectedValueOnce(new Error("db"));
    await expect(ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1" })).resolves.toBeNull();
    expect(dealOwner("d-1")).toBeNull();
  });
});

describe("1º atendimento: entry.firstAttendanceOwnership", () => {
  const db = () => mocks.state.db;
  const run = () => tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" });
  const dealOwner = (id: string) => db().deals.find((d) => d.id === id)?.ownerId;
  // Três nichos fictícios: o comportamento não depende de nome de área nem de produto.
  const NICHOS = ["Clínica Sorriso Azul", "Escola de Idiomas Horizonte", "Oficina Roda Livre"];
  const agentWith = (nome: string, entry?: unknown) => [{
    id: "ai-1",
    name: nome,
    aiAgentConfig: { id: "agent-1", simpleConfig: entry === undefined ? {} : { entry } },
  }];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.db = freshDb();
    mocks.aiEnabled.mockResolvedValue(true);
    mocks.handedOff.mockResolvedValue(false);
    mocks.assignedHere.mockResolvedValue(false);
    mocks.activeContexts.mockResolvedValue([]);
    mocks.orgSetting.mockResolvedValue(null);
    mocks.idleInbound.mockResolvedValue(false);
    mocks.allowed.mockResolvedValue(true);
    mocks.keepHuman.mockResolvedValue(null);
    mocks.retired.mockReturnValue(false);
    mocks.pickAgent.mockImplementation((agents: Array<{ id: string }>) => agents[0] ?? null);
    mocks.convFindUnique.mockResolvedValue(conv());
    mocks.pendingFindFirst.mockResolvedValue(null);
  });

  it.each(NICHOS)("%s: ausente, take_unowned e valor desconhecido dão o mesmo resultado (negócio sem dono passa ao agente, com evento)", async (nome) => {
    const resultados: unknown[] = [];
    for (const entry of [undefined, {}, { firstAttendanceOwnership: "take_unowned" }, { firstAttendanceOwnership: "valor-que-nao-existe" }, { firstAttendanceOwnership: 7 }]) {
      mocks.state.db = freshDb();
      mocks.state.db.deals = [{ id: "d-1", status: "OPEN", ownerId: null, updatedAt: 1 }];
      mocks.userFindMany.mockResolvedValue(agentWith(nome, entry));
      expect(await run()).toBe("ai-1");
      resultados.push({
        conversa: db().conversation.assignedToId,
        contato: db().contact.assignedToId,
        negocio: dealOwner("d-1"),
        eventosNegocio: db().dealEvents.length,
        eventosAtividade: db().activityEvents.length,
      });
    }
    for (const r of resultados) expect(r).toEqual(resultados[0]);
    expect(resultados[0]).toEqual({ conversa: "ai-1", contato: "ai-1", negocio: "ai-1", eventosNegocio: 1, eventosAtividade: 2 });
  });

  it.each(NICHOS)("%s: conversation_only leva só a conversa; contato e negócio sem dono ficam sem dono e nada é gravado neles", async (nome) => {
    db().deals = [{ id: "d-1", status: "OPEN", ownerId: null, updatedAt: 1 }];
    mocks.userFindMany.mockResolvedValue(agentWith(nome, { firstAttendanceOwnership: "conversation_only" }));
    expect(await run()).toBe("ai-1");
    expect(db().conversation.assignedToId).toBe("ai-1");
    expect(db().contact.assignedToId).toBeNull();
    expect(dealOwner("d-1")).toBeNull();
    expect(mocks.tx.contact.update).not.toHaveBeenCalled();
    expect(mocks.tx.deal.update).not.toHaveBeenCalled();
    expect(db().dealEvents).toHaveLength(0);
    expect(db().activityEvents).toHaveLength(0);
  });

  it("conversation_only com dono IA antigo no contato e no negócio: também não troca", async () => {
    db().contact.assignedToId = "ai-old";
    db().deals = [{ id: "d-1", status: "OPEN", ownerId: "ai-old", updatedAt: 1 }];
    mocks.userFindMany.mockResolvedValue(agentWith("Escola de Idiomas Horizonte", { firstAttendanceOwnership: "conversation_only" }));
    expect(await run()).toBe("ai-1");
    expect(db().contact.assignedToId).toBe("ai-old");
    expect(dealOwner("d-1")).toBe("ai-old");
  });

  it("dono humano nunca sai, em nenhum dos dois modos", async () => {
    for (const entry of [undefined, { firstAttendanceOwnership: "conversation_only" }]) {
      mocks.state.db = freshDb();
      db().contact.assignedToId = "h-1";
      db().deals = [{ id: "d-1", status: "OPEN", ownerId: "h-1", updatedAt: 1 }];
      mocks.userFindMany.mockResolvedValue(agentWith("Oficina Roda Livre", entry));
      expect(await run()).toBe("ai-1");
      expect(db().contact.assignedToId).toBe("h-1");
      expect(dealOwner("d-1")).toBe("h-1");
    }
  });

  it("as demais proteções do 1º atendimento seguem valendo com conversation_only (humano que já falou fica com a conversa)", async () => {
    mocks.userFindMany.mockResolvedValue(agentWith("Clínica Sorriso Azul", { firstAttendanceOwnership: "conversation_only" }));
    mocks.convFindUnique.mockResolvedValue(conv({ assignedToId: "h-1", assignedTo: { type: "HUMAN" }, hasHumanReply: true }));
    expect(await run()).toBeNull();
    expect(mocks.tx.conversation.update).not.toHaveBeenCalled();
  });
});

describe("motivo gravado em ai_inbound_skips", () => {
  const flush = () => new Promise((r) => setTimeout(r, 0));
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.db = freshDb();
    mocks.aiEnabled.mockResolvedValue(true);
    mocks.orgSetting.mockResolvedValue(null);
    mocks.idleInbound.mockResolvedValue(false);
    mocks.allowed.mockResolvedValue(true);
    mocks.keepHuman.mockResolvedValue(null);
    mocks.handedOff.mockResolvedValue(false);
    mocks.assignedHere.mockResolvedValue(false);
    mocks.activeContexts.mockResolvedValue([]);
    mocks.retired.mockReturnValue(false);
    mocks.convFindUnique.mockResolvedValue(conv());
    mocks.pendingFindFirst.mockResolvedValue(null);
    mocks.baseConvFind.mockResolvedValue({ organizationId: "org-1", assignedTo: null });
  });

  it("pelo caminho de mensagem recebida (messageId): grava allowlist com a mensagem", async () => {
    mocks.allowed.mockResolvedValue(false);
    await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", messageId: "m-1" });
    await flush();
    expect(mocks.recordSkip).toHaveBeenCalledTimes(1);
    expect(mocks.recordSkip).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: "org-1", conversationId: "conv-1", contactId: "ct-1", messageId: "m-1", reason: "first_attendance_skip_allowlist",
    }));
  });

  it("sem messageId (distribuição/engine chamam direto): não grava", async () => {
    mocks.allowed.mockResolvedValue(false);
    await tryAssignFirstAttendanceAi({ conversationId: "conv-1", contactId: "ct-1" });
    await flush();
    expect(mocks.recordSkip).not.toHaveBeenCalled();
  });

  it("conversa que já é da IA: não grava", async () => {
    mocks.allowed.mockResolvedValue(false);
    mocks.baseConvFind.mockResolvedValue({ organizationId: "org-1", assignedTo: { type: "AI" } });
    await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", messageId: "m-1" });
    await flush();
    expect(mocks.recordSkip).not.toHaveBeenCalled();
  });

  it("conversa atribuída a pessoa: 0 linhas mesmo com allowlist/idle bloqueando", async () => {
    mocks.baseConvFind.mockResolvedValue({ organizationId: "org-1", assignedTo: { type: "HUMAN" } });
    mocks.allowed.mockResolvedValue(false);
    await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", messageId: "m-1" });
    mocks.allowed.mockResolvedValue(true);
    mocks.idleInbound.mockResolvedValue(true);
    await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", messageId: "m-2" });
    await flush();
    expect(mocks.recordSkip).not.toHaveBeenCalled();
  });

  it("desvios esperados de conversa com pessoa não gravam", async () => {
    mocks.convFindUnique.mockResolvedValue(conv({ assignedToId: "h-1", assignedTo: { type: "HUMAN" }, hasHumanReply: true }));
    await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", messageId: "m-1" });
    mocks.convFindUnique.mockResolvedValue(conv());
    mocks.handedOff.mockResolvedValue(true);
    await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", messageId: "m-2" });
    mocks.handedOff.mockResolvedValue(false);
    mocks.pendingFindFirst.mockResolvedValue({ id: "p", triggerSource: "AI_AGENT" });
    await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", messageId: "m-3" });
    await flush();
    expect(mocks.recordSkip).not.toHaveBeenCalled();
  });

  it("fluxo aguardando resposta grava com a contagem de contextos", async () => {
    mocks.activeContexts.mockResolvedValue([{ id: "x" }]);
    await ensureInboundAiAttendance({ conversationId: "conv-1", contactId: "ct-1", messageId: "m-1" });
    await flush();
    expect(mocks.recordSkip).toHaveBeenCalledWith(expect.objectContaining({
      messageId: "m-1", reason: "first_attendance_skip_automation_waiting", detail: { contexts: 1 },
    }));
  });
});
