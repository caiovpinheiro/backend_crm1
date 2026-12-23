/**
 * Motor inteligente x conversa conduzida por agente de IA (`ai.ownershipProtection`).
 *
 * Mesmo cenário em todos os casos: a conversa é do agente de IA, que já respondeu,
 * e um caminho pede a distribuição. Chave desligada = o motor tira a conversa do
 * agente, como sempre fez (o teste prova a saída de hoje). Chave ligada = origem
 * automática não tira; pessoa, agente e passo com `take` passam.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT, CONTACT, CONV, addMessage, addTurn, db, resetDb } from "@/services/ai/__tests__/ownership-protection.fixture";
import { resetOwnershipProtectionCache } from "@/services/ai/ownership-protection";

const DEPT = "dept_sint";
const HUMAN = "pessoa_elegivel";
const assignDealOwner = vi.fn(async (..._a: unknown[]) => undefined);
const assignConversationOnly = vi.fn(async (..._a: unknown[]) => null);
const convUpdate = vi.fn(async (..._a: unknown[]) => ({ id: CONV }));
const pendingCreate = vi.fn(async (..._a: unknown[]) => ({}));
const logRows: Array<{ conversationId?: string; reason: string }> = [];
const logUpdate = vi.fn(async (..._a: unknown[]) => ({}));
const logCreate = vi.fn(async (a: unknown) => {
  logRows.push((a as { data: { conversationId?: string; reason: string } }).data);
  return { id: "log" };
});
const txConversationUpdate = vi.fn(async (..._a: unknown[]) => ({ id: CONV }));
const txContactUpdate = vi.fn(async (..._a: unknown[]) => ({}));
const txDealUpdateMany = vi.fn(async (..._a: unknown[]) => ({ count: 1 }));
const tx = {
  conversation: { update: (...a: unknown[]) => txConversationUpdate(...a) },
  contact: { update: (...a: unknown[]) => txContactUpdate(...a) },
  deal: { updateMany: (...a: unknown[]) => txDealUpdateMany(...a) },
};
const getDistributionResponsibles = vi.fn();

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/prisma-base", async () => ({ prismaBase: (await import("@/services/ai/__tests__/ownership-protection.fixture")).fakePrismaBase }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: {
      findUnique: async (args: { select?: Record<string, unknown> }) => {
        const keys = Object.keys(args.select ?? {}).sort().join(",");
        if (keys === "channelRef") return { channelRef: null };
        return { id: CONV, assignedToId: AGENT, departmentId: DEPT, contactId: CONTACT, assignedVia: null, assignedTo: { type: "AI" }, channel: "WHATSAPP", channelId: null, lastInboundAt: null };
      },
      findFirst: vi.fn(async () => null),
      update: (...a: unknown[]) => convUpdate(...a),
    },
    department: {
      findUnique: vi.fn(async () => ({ id: DEPT, distributionEnabled: true, distributionMode: "smart" })),
      findMany: vi.fn(async () => [{ id: DEPT, distributionMode: "smart" }]),
    },
    deal: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => [{ id: "deal_sint" }]),
      findUnique: vi.fn(async () => ({ contactId: CONTACT })),
    },
    distributionLog: {
      findFirst: vi.fn(async ({ where }: { where: { conversationId?: string; reason?: string } }) =>
        [...logRows].reverse().find((r) => r.conversationId === where.conversationId && (!where.reason || r.reason === where.reason)) ?? null,
      ), create: (a: unknown) => logCreate(a), update: (a: unknown) => logUpdate(a) },
    distributionPending: {
      findFirst: vi.fn(async () => null),
      create: (...a: unknown[]) => pendingCreate(...a),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    activityEvent: { findFirst: vi.fn(async () => null) },
    user: { findUnique: vi.fn(async () => ({ id: AGENT, type: "AI" })) },
    distributionResponsible: { upsert: vi.fn(async () => ({})) },
    contact: { findUnique: vi.fn(async () => ({ assignedTo: { type: "AI" } })), update: vi.fn(async () => ({})) },
    $transaction: vi.fn(async (fn: (t: unknown) => unknown) => (typeof fn === "function" ? fn(tx) : undefined)),
  },
}));
vi.mock("@/lib/org-settings", () => ({ getOrgSettingBool: vi.fn(async () => false), getOrgSetting: vi.fn(async () => null) }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org_sint", getOrgIdOrNull: () => "org_sint", getRequestContext: () => undefined }));
vi.mock("@/services/organization-widgets", () => ({ hasOrganizationWidget: async () => true }));
vi.mock("../enabled", () => ({ isDistributionEnabled: async () => true }));
vi.mock("../responsibles", () => ({ getDistributionResponsibles: (...a: unknown[]) => getDistributionResponsibles(...a) }));
vi.mock("@/services/activity-log", () => ({ logEvent: async () => undefined }));
vi.mock("@/services/ai/replay-sandbox", () => ({ isReplaySandboxActive: () => false, recordBlockedEffect: () => undefined }));
vi.mock("@/lib/channels/retired-whatsapp", () => ({ isRetiredWhatsAppChannel: () => false }));
vi.mock("@/services/deals", () => ({
  assignDealOwner: (...a: unknown[]) => assignDealOwner(...a),
  propagateOwnerToContactAndChat: async () => undefined,
  syncOwnershipForContact: async () => null,
  assignOwnerToContactClusterTx: async () => ({ dealIds: [], pipelineIds: [] }),
  invalidateBoardsForPipelines: async () => undefined,
}));
vi.mock("@/lib/channel-session", () => ({ getConversationSession: async () => ({ active: false }) }));
vi.mock("../deal-owner-scope", () => ({
  resolveKeepDealOwner: vi.fn(async () => false),
  assignConversationOnly: (...a: unknown[]) => assignConversationOnly(...a),
}));
vi.mock("@/services/attendance-guards", () => ({ getHumanAttendanceForConversation: async () => null }));

const { executeDistribution } = await import("../engine");

const base = { conversationId: CONV, contactId: CONTACT, dealId: "deal_sint", departmentIds: [DEPT] };

/** O motor trocou o responsável (ou limpou o do agente para redistribuir)? */
function tookFromAgent(): boolean {
  return assignDealOwner.mock.calls.length > 0 || assignConversationOnly.mock.calls.length > 0 || txConversationUpdate.mock.calls.length > 0;
}

beforeEach(() => {
  vi.clearAllMocks();
  logRows.length = 0;
  logUpdate.mockClear();
  resetOwnershipProtectionCache();
  resetDb();
  getDistributionResponsibles.mockResolvedValue([
    { userId: HUMAN, name: "Pessoa", eligible: true, blockedReasons: [], queueCount: 0, volume: 1 },
  ]);
});

describe("motor inteligente — chave desligada: comportamento de hoje", () => {
  it("automação tira a conversa do agente de IA (o conflito que a proteção existe para evitar)", async () => {
    resetDb({ protection: "off" });
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    expect(r).toMatchObject({ success: true, reason: "ASSIGNED", selectedUserId: HUMAN });
    expect(tookFromAgent()).toBe(true);
  });

  it("chave ausente = mesma saída; só a chave é consultada", async () => {
    resetDb({ protection: null });
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    expect(r.selectedUserId).toBe(HUMAN);
    expect(Object.keys(db.calls)).toEqual(["organizationSetting"]);
  });
});

describe("motor inteligente — chave ligada, agente conduzindo", () => {
  it("origem automação: barra, não troca ninguém, não enfileira, deixa registro legível", async () => {
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    expect(r).toMatchObject({ success: false, reason: "AI_ATTENDING_PROTECTED", selectedUserId: null });
    expect(tookFromAgent()).toBe(false);
    expect(convUpdate).not.toHaveBeenCalled();
    expect(pendingCreate).not.toHaveBeenCalled();
    expect(txContactUpdate).not.toHaveBeenCalled();
    expect(txDealUpdateMany).not.toHaveBeenCalled();
    expect(logCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ success: false, reason: "AI_ATTENDING_PROTECTED", conversationId: CONV }) }));
  });

  it("com reassign (passo 'tirar e redistribuir') também barra", async () => {
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION", reassign: true, reassignOnlyIfEligible: true });
    expect(r.reason).toBe("AI_ATTENDING_PROTECTED");
    expect(tookFromAgent()).toBe(false);
  });

  it("origem de pessoa (ação manual) passa e tira do agente", async () => {
    const r = await executeDistribution({ ...base, triggerSource: "MANUAL", reassign: true });
    expect(r).toMatchObject({ success: true, selectedUserId: HUMAN });
    expect(tookFromAgent()).toBe(true);
  });

  it("origem do próprio agente (handoff / ferramenta) passa", async () => {
    const r = await executeDistribution({ ...base, triggerSource: "AI_AGENT", reassign: true });
    expect(r).toMatchObject({ success: true, selectedUserId: HUMAN });
  });

  it("passo configurado com ifAiAttending take passa", async () => {
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION", ifAiAttending: "take" });
    expect(r).toMatchObject({ success: true, selectedUserId: HUMAN });
    expect(tookFromAgent()).toBe(true);
  });

  it("origem explícita de pessoa passa mesmo com triggerSource de automação", async () => {
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION", ownershipOrigin: "person" });
    expect(r.success).toBe(true);
  });

  it("agente em silêncio não protege: a conversa é redistribuída", async () => {
    db.messages = [];
    addMessage({ minutesAgo: 120 });
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 3_600_000);
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    expect(r).toMatchObject({ success: true, selectedUserId: HUMAN });
  });

  it("agente em falha não protege", async () => {
    db.messages = [];
    addMessage({ minutesAgo: 30 });
    addTurn("FAILED", 5);
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    expect(r.success).toBe(true);
  });

  it("corrida: distribuição entre a mensagem do cliente e a resposta do agente (turno em curso) é barrada", async () => {
    db.messages = [];
    addTurn("READY", 0);
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    expect(r.reason).toBe("AI_ATTENDING_PROTECTED");
    expect(tookFromAgent()).toBe(false);
  });

  it("agente que pediu transferência (pendência do agente) não é protegido do próprio pedido", async () => {
    db.pendings.push({ conversationId: CONV, status: "PENDING", triggerSource: "AI_AGENT" });
    const r = await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    expect(r.success).toBe(true);
  });

  it("alvo só com contato (sem conversa no pedido): acha a conversa do contato e barra", async () => {
    const r = await executeDistribution({ contactId: CONTACT, triggerSource: "AUTOMATION", departmentIds: [DEPT] });
    expect(r.reason).toBe("AI_ATTENDING_PROTECTED");
  });
});

describe("registro da distribuição barrada (passagens repetidas do dreno)", () => {
  it("N passagens enquanto o agente conduz gravam um registro só; mudando o estado, grava de novo", async () => {
    for (let i = 0; i < 5; i++) await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    expect(logRows.filter((r) => r.reason === "AI_ATTENDING_PROTECTED")).toHaveLength(1);
    logRows.push({ conversationId: CONV, reason: "ASSIGNED" }); // outra distribuição aconteceu na conversa
    await executeDistribution({ ...base, triggerSource: "AUTOMATION" });
    // O estado mudou: o barrado volta a ser registrado (junta ao registro recente da janela, sem pular).
    expect(logUpdate).toHaveBeenCalledTimes(1);
  });
});
