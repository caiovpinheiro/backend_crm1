/**
 * Modo de propriedade explícito no motor inteligente e na fila de espera:
 * a fila guarda o modo, a drenagem o devolve ao motor, quem assumiu a conversa
 * enquanto ela esperava não é sobrescrito, e o plano do modo decide o que é
 * limpo na espera e como a entrega é feita.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const CONV = "conv_1";
const DEPT = "dept_1";

const h = vi.hoisted(() => ({
  conv: { assignedToId: null as string | null, type: null as string | null },
  pendingFindFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
  pendingCreate: vi.fn(async (..._a: unknown[]) => ({})),
  pendingUpdate: vi.fn(async (..._a: unknown[]) => ({})),
  pendingUpdateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
  contactUpdateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
  dealUpdateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
  txConvUpdate: vi.fn(async (..._a: unknown[]) => ({})),
  txContactUpdate: vi.fn(async (..._a: unknown[]) => ({})),
  txDealUpdateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
  eligible: true,
  resp: vi.fn(),
  assignWithOwnership: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ status: "assigned", conversationChanged: true })),
  assignDealOwner: vi.fn(async (..._a: unknown[]) => undefined),
  assignConversationOnly: vi.fn(async (..._a: unknown[]) => null),
  keep: vi.fn(async (..._a: unknown[]) => false),
}));

async function load() {
  vi.resetModules();
  vi.doMock("@/lib/prisma", () => ({
    prisma: {
      conversation: {
        findUnique: async (a: { select?: Record<string, unknown> }) => {
          const k = Object.keys(a.select ?? {}).sort().join(",");
          if (k === "channelRef") return { channelRef: null };
          if (k.includes("lastInboundAt") && !k.includes("assignedTo")) return { lastInboundAt: new Date(), id: CONV, contactId: "ct_1", channel: "x", channelId: null };
          return { assignedToId: h.conv.assignedToId, departmentId: DEPT, contactId: "ct_1", assignedTo: h.conv.type ? { type: h.conv.type } : null };
        },
        findFirst: async () => null,
        update: async () => ({ id: CONV }),
      },
      department: { findUnique: async () => ({ id: DEPT, distributionEnabled: true, distributionMode: "smart" }), findMany: async () => [{ id: DEPT, distributionMode: "smart" }] },
      deal: { findFirst: async () => null, findMany: async () => [{ id: "deal_1" }], findUnique: async () => ({ contactId: "ct_1" }), updateMany: (...a: unknown[]) => h.dealUpdateMany(...a) },
      distributionLog: { findFirst: async () => null, create: async () => ({ id: "l" }), update: async () => ({}) },
      distributionPending: { findFirst: (...a: unknown[]) => h.pendingFindFirst(...a), create: (...a: unknown[]) => h.pendingCreate(...a), update: (...a: unknown[]) => h.pendingUpdate(...a), updateMany: (...a: unknown[]) => h.pendingUpdateMany(...a) },
      activityEvent: { findFirst: async () => null },
      user: { findUnique: async () => ({ type: "HUMAN" }) },
      distributionResponsible: { upsert: async () => ({}) },
      contact: { findUnique: async () => ({ assignedTo: { type: "HUMAN" } }), updateMany: (...a: unknown[]) => h.contactUpdateMany(...a) },
      $transaction: async (fn: (t: unknown) => unknown) => fn({ conversation: { update: (...a: unknown[]) => h.txConvUpdate(...a) }, contact: { update: (...a: unknown[]) => h.txContactUpdate(...a) }, deal: { updateMany: (...a: unknown[]) => h.txDealUpdateMany(...a) } }),
    },
  }));
  vi.doMock("@/lib/org-settings", () => ({ getOrgSettingBool: async () => false, getOrgSetting: async () => null }));
  vi.doMock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org_teste", getRequestContext: () => undefined }));
  vi.doMock("@/services/organization-widgets", () => ({ hasOrganizationWidget: async () => true }));
  vi.doMock("../enabled", () => ({ isDistributionEnabled: async () => true }));
  vi.doMock("../responsibles", () => ({ getDistributionResponsibles: async () => h.resp() }));
  vi.doMock("@/services/activity-log", () => ({ logEvent: async () => undefined }));
  vi.doMock("@/services/ai/replay-sandbox", () => ({ isReplaySandboxActive: () => false, recordBlockedEffect: () => undefined }));
  vi.doMock("@/lib/channels/retired-whatsapp", () => ({ isRetiredWhatsAppChannel: () => false }));
  vi.doMock("@/services/deals", () => ({ assignDealOwner: (...a: unknown[]) => h.assignDealOwner(...a), propagateOwnerToContactAndChat: vi.fn(), syncOwnershipForContact: async () => null, assignOwnerToContactClusterTx: async () => ({ dealIds: [], pipelineIds: [] }), invalidateBoardsForPipelines: async () => undefined }));
  vi.doMock("@/lib/channel-session", () => ({ getConversationSession: async () => ({ active: false }) }));
  vi.doMock("../deal-owner-scope", () => ({ resolveKeepDealOwner: (...a: unknown[]) => h.keep(...a), assignConversationOnly: (...a: unknown[]) => h.assignConversationOnly(...a) }));
  vi.doMock("../ownership-apply", () => ({ assignWithOwnership: (...a: unknown[]) => h.assignWithOwnership(...a) }));
  vi.doMock("@/services/attendance-guards", () => ({ getHumanAttendanceForConversation: async () => null }));
  return (await import("../engine")).executeDistribution;
}

const input = (mode?: string) => ({ conversationId: CONV, contactId: "ct_1", dealId: "deal_1", departmentIds: [DEPT], reassign: true, allowOrgWideFallback: false, triggerSource: "AI_AGENT" as const, ...(mode ? { ownershipMode: mode as never } : {}) });

beforeEach(() => {
  vi.clearAllMocks();
  h.conv = { assignedToId: "ai-1", type: "AI" };
  h.pendingFindFirst.mockResolvedValue(null);
  h.resp.mockReturnValue([{ userId: "u-1", name: "Ana", eligible: true, blockedReasons: [], queueCount: 0, volume: 1 }]);
});

describe.each(["follow_department", "conversation_only", "take_over", "take_over_unless_human"])("fila inteligente com modo %s", (mode) => {
  it("ninguém elegível: a pendência nasce com o modo", async () => {
    h.resp.mockReturnValue([{ userId: "x", name: "X", eligible: false, blockedReasons: ["OFFLINE"], queueCount: 0, volume: 1 }]);
    const exec = await load();
    await exec(input(mode));
    expect((h.pendingCreate.mock.calls[0][0] as { data: Record<string, unknown> }).data.ownershipMode).toBe(mode);
  });

  it("pendência já aberta: o modo é gravado nela; sem modo na nova tentativa, o que estava fica", async () => {
    h.resp.mockReturnValue([]);
    h.pendingFindFirst.mockResolvedValue({ id: "p", attempts: 1, triggerSource: "AI_AGENT" });
    const exec = await load();
    await exec(input(mode));
    expect((h.pendingUpdate.mock.calls[0][0] as { data: Record<string, unknown> }).data.ownershipMode).toBe(mode);
    h.pendingUpdate.mockClear();
    await exec(input());
    expect((h.pendingUpdate.mock.calls[0][0] as { data: Record<string, unknown> }).data).not.toHaveProperty("ownershipMode");
  });

  it("humano assumiu a conversa enquanto ela esperava: nada é sobrescrito e a pendência sai como resolvida", async () => {
    h.conv = { assignedToId: "h-9", type: "HUMAN" };
    const exec = await load();
    const r = await exec(input(mode));
    expect(r.selectedUserId).toBe("h-9");
    expect(h.assignWithOwnership).not.toHaveBeenCalled();
    expect(h.txConvUpdate).not.toHaveBeenCalled();
    expect(h.assignDealOwner).not.toHaveBeenCalled();
    expect(h.assignConversationOnly).not.toHaveBeenCalled();
    expect(h.pendingUpdateMany).toHaveBeenCalledWith({ where: { conversationId: CONV, status: "PENDING" }, data: expect.objectContaining({ status: "RESOLVED", resolvedUserId: "h-9" }) });
  });
});

describe("entrega pelo modo", () => {
  it.each([["conversation_only", "conversation_only"], ["take_over", "take_over"], ["take_over_unless_human", "unless_human"]])("%s entrega pelo plano %s e não usa os caminhos antigos de dono", async (mode, plan) => {
    const exec = await load();
    await exec(input(mode));
    expect(h.assignWithOwnership).toHaveBeenCalledWith(expect.objectContaining({ plan, mode, conversationId: CONV, userId: "u-1", dealId: "deal_1", origin: "ai_handoff" }));
    expect(h.assignDealOwner).not.toHaveBeenCalled();
    expect(h.assignConversationOnly).not.toHaveBeenCalledWith(expect.objectContaining({ userId: "u-1" }));
  });

  it("follow_department: departamento que mantém dono humano → só conversa; senão assume", async () => {
    const exec = await load();
    h.keep.mockResolvedValue(true as never);
    await exec(input("follow_department"));
    expect(h.assignWithOwnership).toHaveBeenLastCalledWith(expect.objectContaining({ plan: "conversation_only" }));
    h.keep.mockResolvedValue(false as never);
    await exec(input("follow_department"));
    expect(h.assignWithOwnership).toHaveBeenLastCalledWith(expect.objectContaining({ plan: "take_over" }));
  });

  it("a pessoa assumiu entre a escolha e a escrita (compare-and-set perdeu): a pendência é resolvida para ela", async () => {
    h.assignWithOwnership.mockResolvedValueOnce({ status: "kept_human", humanUserId: "h-7" });
    const exec = await load();
    const r = await exec(input("take_over"));
    expect(r.selectedUserId).toBe("h-7");
    expect(h.pendingUpdateMany).toHaveBeenCalledWith({ where: { conversationId: CONV, status: "PENDING" }, data: expect.objectContaining({ resolvedUserId: "h-7" }) });
  });

  it("sem modo: o caminho antigo (assignDealOwner) segue valendo", async () => {
    const exec = await load();
    await exec(input());
    expect(h.assignWithOwnership).not.toHaveBeenCalled();
    expect(h.assignDealOwner).toHaveBeenCalledWith("deal_1", "u-1");
  });
});

describe("o que a espera limpa", () => {
  it("unless_human: só dono IA do contato e do negócio em escopo sai; humano nunca", async () => {
    h.resp.mockReturnValue([]);
    const exec = await load();
    await exec(input("take_over_unless_human"));
    expect(h.contactUpdateMany).toHaveBeenCalledWith({ where: { id: "ct_1", assignedTo: { type: "AI" } }, data: { assignedToId: null } });
    expect(h.dealUpdateMany).toHaveBeenCalledWith({ where: { id: "deal_1", owner: { type: "AI" } }, data: { ownerId: null, assignedVia: null } });
    expect(h.txContactUpdate).not.toHaveBeenCalled();
    expect(h.txDealUpdateMany).not.toHaveBeenCalled();
  });

  it("conversation_only: nada é limpo além da conversa", async () => {
    h.resp.mockReturnValue([]);
    const exec = await load();
    await exec(input("conversation_only"));
    expect(h.contactUpdateMany).not.toHaveBeenCalled();
    expect(h.dealUpdateMany).not.toHaveBeenCalled();
    expect(h.txContactUpdate).not.toHaveBeenCalled();
  });

  it("take_over: limpa como o responsável único de sempre (contato e negócios abertos)", async () => {
    h.resp.mockReturnValue([]);
    const exec = await load();
    await exec(input("take_over"));
    expect(h.txContactUpdate).toHaveBeenCalled();
    expect(h.txDealUpdateMany).toHaveBeenCalled();
  });
});

describe("modo guardado numa pendência que já existe", () => {
  const OLD = { id: "p", attempts: 1, triggerSource: "AI_AGENT", conversationId: CONV, ownershipMode: "conversation_only" };
  const updateData = () => (h.pendingUpdate.mock.calls[0][0] as { data: Record<string, unknown> }).data;
  beforeEach(() => h.resp.mockReturnValue([]));

  it("nova tentativa da drenagem da MESMA conversa (sem modo novo, sem decisão de pessoa) preserva o modo", async () => {
    h.pendingFindFirst.mockResolvedValue(OLD);
    const exec = await load();
    await exec(input());
    expect(updateData()).not.toHaveProperty("ownershipMode");
  });

  it("decisão explícita de pessoa (transferência manual) sem modo limpa o modo antigo", async () => {
    h.pendingFindFirst.mockResolvedValue(OLD);
    const exec = await load();
    await exec({ ...input(), triggerSource: "MANUAL" as never });
    expect(updateData().ownershipMode).toBeNull();
  });

  it("decisão explícita de pessoa ('só a conversa' / 'levar tudo' escolhido) limpa o modo antigo", async () => {
    h.pendingFindFirst.mockResolvedValue(OLD);
    const exec = await load();
    await exec({ ...input(), keepDealOwner: false } as never);
    expect(updateData().ownershipMode).toBeNull();
  });

  it("a pendência do contato passa a apontar para OUTRA conversa: o modo antigo é limpo", async () => {
    h.pendingFindFirst.mockResolvedValue({ ...OLD, conversationId: "outra_conversa" });
    const exec = await load();
    await exec(input());
    expect(updateData().ownershipMode).toBeNull();
    expect(updateData().conversationId).toBe(CONV);
  });

  it("modo novo explícito substitui o antigo", async () => {
    h.pendingFindFirst.mockResolvedValue(OLD);
    const exec = await load();
    await exec(input("take_over"));
    expect(updateData().ownershipMode).toBe("take_over");
  });

  it("pendência sem modo antigo: nada é escrito sobre o modo, mesmo com decisão de pessoa", async () => {
    h.pendingFindFirst.mockResolvedValue({ ...OLD, ownershipMode: null });
    const exec = await load();
    await exec({ ...input(), triggerSource: "MANUAL" as never });
    expect(updateData()).not.toHaveProperty("ownershipMode");
  });
});
