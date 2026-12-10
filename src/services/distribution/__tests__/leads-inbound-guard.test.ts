/**
 * Guardas do modo leads no inbound (maybeDistributeNewInboundTicket):
 *
 * - Conversa em departamento com distributionMode="leads" NÃO é distribuída
 *   pelo smart (fica para o bloco mode="leads").
 * - Conversa marcada (routeMode="leads") sem dono: idem.
 * - Dono humano com assignedVia="leads" ou "assign_owner" NÃO é reavaliado
 *   (offline/expediente não removem) — permanece.
 * - Org com distribution.mode=leads: o inbound inteligente não roda
 *   (não lê expediente, não tira responsável, não sorteia).
 * - LIMITAÇÃO REGISTRADA (decisão de produto): primeira mensagem de conversa
 *   NOVA, ainda sem departamento, com as configurações globais atuais
 *   (autoOnInbound=true) → o smart distribui antes da automação rotear. O
 *   modo leads redistribui esse dono quando o bloco mode="leads" rodar.
 *   Quem precisa da captura desde o primeiro inbound usa
 *   `distribution.autoOnInbound=false` e distribui tudo via blocos. Nada
 *   aqui desliga configs globais.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const executeDistribution = vi.fn(async (..._a: unknown[]) => ({
  success: true,
  reason: "ASSIGNED",
  selectedUserId: "uSmart",
  selectedUserName: "Smart",
  evaluated: [],
}));
const keepHumanAfterAutomationClose = vi.fn(async (..._a: unknown[]) => null);
const tryAssignFirstAttendanceAi = vi.fn(async (..._a: unknown[]) => null);
const humanWasAssignedInThisConversation = vi.fn(async (..._a: unknown[]) => false);
const isDistributionAutoOnInbound = vi.fn(async (..._a: unknown[]) => true);
const hasOrganizationWidget = vi.fn(async (..._a: unknown[]) => true);
const isDistributionEnabled = vi.fn(async (..._a: unknown[]) => true);
const getOrgDistributionModeFresh = vi.fn(async (): Promise<"smart" | "leads"> => "smart");

vi.mock("@/lib/debug-log", () => ({
  debugInfo: vi.fn(),
  debugWarn: vi.fn(),
}));
vi.mock("@/lib/inbox-queue-membership", () => ({
  activeInboxQueueGuardWhere: () => ({ status: "OPEN" }),
}));
vi.mock("@/lib/request-context", () => ({
  getOrgIdOrNull: () => "org1",
}));
vi.mock("@/services/organization-widgets", () => ({
  hasOrganizationWidget: (...a: unknown[]) => hasOrganizationWidget(...a),
}));
vi.mock("@/services/ai/attendance-gate", () => ({
  isAiAttendanceEnabled: vi.fn(async () => false),
}));
vi.mock("@/services/ai-v2/first-attendance", () => ({
  tryAssignFirstAttendanceAi: (...a: unknown[]) =>
    tryAssignFirstAttendanceAi(...a),
}));
vi.mock("@/services/distribution/human-window", () => ({
  isHumanWindowOpenForConversation: vi.fn(async () => true),
}));
vi.mock("@/services/ai/human-queue-policy", () => ({
  isHumanAttendanceWindowOpen: vi.fn(() => true),
}));
vi.mock("@/lib/channels/retired-whatsapp", () => ({
  isRetiredWhatsAppChannel: vi.fn(() => false),
}));
vi.mock("@/services/distribution/assignee-eligibility", () => ({
  clearOwnershipForRedistribution: vi.fn(async () => {}),
  isAssigneeCurrentlyEligible: vi.fn(async () => ({ eligible: true, isAi: false })),
  shouldClearOwnershipOnIneligible: vi.fn(() => false),
  shouldKeepAssigneeInAttendance: vi.fn(() => false),
}));
vi.mock("@/services/distribution/human-assignment-history", () => ({
  humanWasAssignedInThisConversation: (...a: unknown[]) =>
    humanWasAssignedInThisConversation(...a),
}));
vi.mock("@/services/distribution/return-after-close", () => ({
  keepHumanAfterAutomationClose: (...a: unknown[]) =>
    keepHumanAfterAutomationClose(...a),
}));
vi.mock("@/services/distribution/engine", () => ({
  executeDistribution: (...a: unknown[]) => executeDistribution(...a),
}));
vi.mock("@/services/distribution/enabled", () => ({
  isDistributionEnabled: (...a: unknown[]) =>
    (isDistributionEnabled as (...args: unknown[]) => unknown)(...a),
}));
vi.mock("@/services/distribution/mode", () => ({
  ASSIGN_OWNER_VIA: "assign_owner",
  getOrgDistributionModeFresh: () => getOrgDistributionModeFresh(),
}));
vi.mock("@/services/distribution/pending-shared", () => ({
  ensureConversationInWaitingQueue: vi.fn(async () => {}),
  isDistributionAutoOnInbound: (...a: unknown[]) =>
    isDistributionAutoOnInbound(...a),
}));

// ── prisma fake ──
type ConvRow = {
  id: string;
  contactId: string;
  assignedToId: string | null;
  assignedVia: string | null;
  routeMode: string | null;
  departmentId: string | null;
  assigneeType: "HUMAN" | "AI";
};
let conversations: Map<string, ConvRow>;
let departmentModes: Map<string, string>;

vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const c = conversations.get(where.id);
        if (!c) return null;
        return {
          id: c.id,
          contactId: c.contactId,
          assignedToId: c.assignedToId,
          assignedVia: c.assignedVia,
          routeMode: c.routeMode,
          departmentId: c.departmentId,
          channelRef: null,
          hasHumanReply: false,
          assignedTo: c.assignedToId ? { type: c.assigneeType } : null,
        };
      }),
      update: vi.fn(async () => ({})),
    },
    department: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        distributionMode: departmentModes.get(where.id) ?? "smart",
      })),
    },
    distributionPending: {
      findFirst: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
  },
}));

import { maybeDistributeNewInboundTicket } from "../pending-inbound";

describe("maybeDistributeNewInboundTicket — guardas do modo leads", () => {
  beforeEach(() => {
    conversations = new Map();
    departmentModes = new Map();
    vi.clearAllMocks();
    isDistributionAutoOnInbound.mockResolvedValue(true);
    hasOrganizationWidget.mockResolvedValue(true);
    isDistributionEnabled.mockResolvedValue(true);
    getOrgDistributionModeFresh.mockResolvedValue("smart");
  });

  it("conversa NOVA sem departamento: smart distribui (limitação registrada — leads não troca esse dono depois)", async () => {
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: null,
      assignedVia: null,
      routeMode: null,
      departmentId: null, // ainda sem departamento — ordem real do fluxo
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: null,
    });

    // Comportamento atual preservado: o smart distribui no inbound. Se a
    // automação rotear depois para um depto leads e o bloco leads executar,
    // o dono é redistribuído pelo rodízio do modo leads.
    expect(executeDistribution).toHaveBeenCalledTimes(1);
  });

  it("ticket que voltou de atendimento de pessoa (Regra 0) não passa pelo 1º atendimento da IA", async () => {
    conversations.set("c0", {
      id: "c0",
      contactId: "ct0",
      assignedToId: null,
      assignedVia: null,
      routeMode: null,
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c0",
      contactId: "ct0",
      assignedToId: null,
      skipAiFirstAttendance: true,
    });

    expect(tryAssignFirstAttendanceAi).not.toHaveBeenCalled();
    expect(executeDistribution).toHaveBeenCalledTimes(1);
  });

  it("conversa em departamento leads: smart NÃO distribui", async () => {
    departmentModes.set("dep1", "leads");
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: null,
      assignedVia: null,
      routeMode: null,
      departmentId: "dep1",
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: null,
    });

    expect(executeDistribution).not.toHaveBeenCalled();
  });

  it("conversa marcada (routeMode=leads) sem dono: smart NÃO distribui", async () => {
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: null,
      assignedVia: null,
      routeMode: "leads",
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: null,
    });

    expect(executeDistribution).not.toHaveBeenCalled();
  });

  it("dono humano com assignedVia=leads: não reavalia nem remove (offline/expediente)", async () => {
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: "uLeads",
      assignedVia: "leads",
      routeMode: null,
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: "uLeads",
    });

    expect(executeDistribution).not.toHaveBeenCalled();
    // Nenhuma limpeza de ownership foi chamada.
    const { clearOwnershipForRedistribution } = await import(
      "@/services/distribution/assignee-eligibility"
    );
    expect(clearOwnershipForRedistribution).not.toHaveBeenCalled();
  });

  it("dono humano smart (assignedVia!=leads) NÃO é interceptado pela guarda leads", async () => {
    // Humano atribuído NESTA conversa → o fluxo atual o mantém (sem motor).
    humanWasAssignedInThisConversation.mockResolvedValue(true);
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: "uSmart",
      assignedVia: "smart",
      routeMode: null,
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: "uSmart",
    });

    // A guarda leads não interceptou: a reavaliação normal do smart rodou
    // (isAssigneeCurrentlyEligible foi consultado) e manteve o dono.
    const { isAssigneeCurrentlyEligible } = await import(
      "@/services/distribution/assignee-eligibility"
    );
    expect(isAssigneeCurrentlyEligible).toHaveBeenCalled();
    expect(executeDistribution).not.toHaveBeenCalled();
  });

  it("autoOnInbound=false não distribui inbound sem passo na automação", async () => {
    isDistributionAutoOnInbound.mockResolvedValue(false);
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: null,
      assignedVia: null,
      routeMode: null,
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: null,
    });

    expect(executeDistribution).not.toHaveBeenCalled();
  });

  it("widget desinstalado não distribui nem tira o responsável", async () => {
    hasOrganizationWidget.mockResolvedValue(false);
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: "uSabrina",
      assignedVia: null,
      routeMode: null,
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: "uSabrina",
    });

    const { clearOwnershipForRedistribution, isAssigneeCurrentlyEligible } =
      await import("@/services/distribution/assignee-eligibility");
    expect(clearOwnershipForRedistribution).not.toHaveBeenCalled();
    expect(isAssigneeCurrentlyEligible).not.toHaveBeenCalled();
    expect(tryAssignFirstAttendanceAi).not.toHaveBeenCalled();
    expect(executeDistribution).not.toHaveBeenCalled();
  });

  it("modo da org por leads: não reavalia expediente nem tira o responsável da atribuição direta", async () => {
    getOrgDistributionModeFresh.mockResolvedValue("leads");
    const { isAssigneeCurrentlyEligible, shouldClearOwnershipOnIneligible } =
      await import("@/services/distribution/assignee-eligibility");
    vi.mocked(isAssigneeCurrentlyEligible).mockResolvedValue({
      eligible: false,
      isAi: false,
      reason: "OUTSIDE_WORKING_HOURS",
      blockedReasons: ["OUTSIDE_WORKING_HOURS"],
    });
    vi.mocked(shouldClearOwnershipOnIneligible).mockReturnValue(true);
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: "uEduardo",
      assignedVia: null,
      routeMode: null,
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: "uEduardo",
    });

    const { prisma } = await import("@/lib/prisma");
    const { clearOwnershipForRedistribution } = await import(
      "@/services/distribution/assignee-eligibility"
    );
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
    expect(isAssigneeCurrentlyEligible).not.toHaveBeenCalled();
    expect(clearOwnershipForRedistribution).not.toHaveBeenCalled();
    expect(tryAssignFirstAttendanceAi).not.toHaveBeenCalled();
    expect(executeDistribution).not.toHaveBeenCalled();
  });

  it("bloco atribuir responsável (assignedVia=assign_owner) não entra na reavaliação do motor inteligente", async () => {
    const { isAssigneeCurrentlyEligible, shouldClearOwnershipOnIneligible } =
      await import("@/services/distribution/assignee-eligibility");
    vi.mocked(isAssigneeCurrentlyEligible).mockResolvedValue({
      eligible: false,
      isAi: false,
      reason: "OUTSIDE_WORKING_HOURS",
      blockedReasons: ["OUTSIDE_WORKING_HOURS"],
    });
    vi.mocked(shouldClearOwnershipOnIneligible).mockReturnValue(true);
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: "uEduardo",
      assignedVia: "assign_owner",
      routeMode: null,
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: "uEduardo",
    });

    const { clearOwnershipForRedistribution } = await import(
      "@/services/distribution/assignee-eligibility"
    );
    expect(isAssigneeCurrentlyEligible).not.toHaveBeenCalled();
    expect(clearOwnershipForRedistribution).not.toHaveBeenCalled();
    expect(executeDistribution).not.toHaveBeenCalled();
  });

  it("distribuição desligada não lê a conversa nem tira o responsável, mesmo com o widget instalado", async () => {
    isDistributionEnabled.mockResolvedValue(false);
    const { isAssigneeCurrentlyEligible, shouldClearOwnershipOnIneligible } =
      await import("@/services/distribution/assignee-eligibility");
    vi.mocked(isAssigneeCurrentlyEligible).mockResolvedValue({
      eligible: false,
      isAi: false,
      reason: "OUTSIDE_WORKING_HOURS",
      blockedReasons: ["OUTSIDE_WORKING_HOURS"],
    });
    vi.mocked(shouldClearOwnershipOnIneligible).mockReturnValue(true);
    conversations.set("c1", {
      id: "c1",
      contactId: "ct1",
      assignedToId: "uEmanuel",
      assignedVia: null,
      routeMode: null,
      departmentId: null,
      assigneeType: "HUMAN",
    });

    await maybeDistributeNewInboundTicket({
      conversationId: "c1",
      contactId: "ct1",
      assignedToId: "uEmanuel",
    });

    const { prisma } = await import("@/lib/prisma");
    const { clearOwnershipForRedistribution } = await import(
      "@/services/distribution/assignee-eligibility"
    );
    expect(prisma.conversation.findUnique).not.toHaveBeenCalled();
    expect(clearOwnershipForRedistribution).not.toHaveBeenCalled();
    expect(isAssigneeCurrentlyEligible).not.toHaveBeenCalled();
    expect(tryAssignFirstAttendanceAi).not.toHaveBeenCalled();
    expect(executeDistribution).not.toHaveBeenCalled();
  });
});
