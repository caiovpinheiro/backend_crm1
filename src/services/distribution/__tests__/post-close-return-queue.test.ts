/**
 * Retorno após atendimento de pessoa com `distribution.autoOnInbound` desligado:
 * o inbound do sistema não distribuía nem enfileirava e o ticket ficava sem dono
 * (a IA está fora). Agora vai para a fila humana, visível para a equipe.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  autoOnInbound: true,
  ensureWaiting: vi.fn(async (..._a: unknown[]) => {}),
  execute: vi.fn(async (..._a: unknown[]) => ({ success: false })),
  tryAssignFirstAttendanceAi: vi.fn(async (..._a: unknown[]): Promise<string | null> => null),
  skips: [] as Array<Record<string, unknown>>,
  org: "org1" as string | null,
  isReturn: false,
  alreadyQueued: false,
}));

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/debug-log", () => ({ debugInfo: vi.fn(), debugWarn: vi.fn() }));
vi.mock("@/lib/inbox-queue-membership", () => ({ activeInboxQueueGuardWhere: () => ({ status: "OPEN" }) }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => h.org }));
vi.mock("@/services/organization-widgets", () => ({ hasOrganizationWidget: vi.fn(async () => true) }));
vi.mock("@/services/ai/attendance-gate", () => ({ isAiAttendanceEnabled: vi.fn(async () => true) }));
vi.mock("@/services/ai-v2/first-attendance", () => ({
  tryAssignFirstAttendanceAi: (...a: unknown[]) => h.tryAssignFirstAttendanceAi(...a),
}));
vi.mock("@/services/ai-v2/inbound-skip", () => ({ recordAiInboundSkip: (i: Record<string, unknown>) => h.skips.push(i) }));
vi.mock("@/lib/channels/retired-whatsapp", () => ({ isRetiredWhatsAppChannel: vi.fn(() => false) }));
vi.mock("@/services/distribution/assignee-eligibility", () => ({
  clearOwnershipForRedistribution: vi.fn(async () => {}),
  isAssigneeCurrentlyEligible: vi.fn(async () => ({ eligible: true, isAi: false })),
  shouldClearOwnershipOnIneligible: vi.fn(() => false),
  shouldKeepAssigneeInAttendance: vi.fn(() => false),
}));
vi.mock("@/services/distribution/human-assignment-history", () => ({ humanWasAssignedInThisConversation: vi.fn(async () => false) }));
vi.mock("@/services/distribution/return-after-close", () => ({ keepHumanAfterAutomationClose: vi.fn(async () => null) }));
vi.mock("@/services/post-close-return", () => ({ isReturnToHumanTicket: vi.fn(async () => h.isReturn) }));
vi.mock("@/services/distribution/engine", () => ({ executeDistribution: (...a: unknown[]) => h.execute(...a) }));
vi.mock("@/services/distribution/enabled", () => ({ isDistributionEnabled: vi.fn(async () => true) }));
vi.mock("@/services/distribution/mode", () => ({
  ASSIGN_OWNER_VIA: "assign_owner",
  getOrgDistributionModeFresh: vi.fn(async () => "smart"),
}));
vi.mock("@/services/distribution/pending-shared", () => ({
  ensureConversationInWaitingQueue: (...a: unknown[]) => h.ensureWaiting(...a),
  isDistributionAutoOnInbound: async () => h.autoOnInbound,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: {
      findUnique: vi.fn(async () => ({
        assignedVia: null,
        routeMode: null,
        departmentId: null,
        channelRef: null,
        hasHumanReply: false,
        assignedTo: null,
      })),
    },
    department: { findUnique: vi.fn(async () => ({ distributionMode: "smart" })) },
    distributionPending: { findFirst: vi.fn(async () => (h.alreadyQueued ? { id: "p1" } : null)), update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 0 })) },
  },
}));

import { maybeDistributeNewInboundTicket } from "../pending-inbound";

const input = { conversationId: "c1", contactId: "ct1", assignedToId: null };

describe("retorno após atendimento de pessoa — fila humana", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.autoOnInbound = true;
    h.org = "org1";
    h.skips.length = 0;
    h.isReturn = false;
    h.alreadyQueued = false;
    h.execute.mockImplementation(async () => ({ success: false }));
  });

  it("autoOnInbound=false: conversa enfileirada com origem que a fila aceita, sem IA, com registro auditável", async () => {
    h.autoOnInbound = false;
    await maybeDistributeNewInboundTicket({ ...input, skipAiFirstAttendance: true, returnToHuman: true });

    expect(h.ensureWaiting).toHaveBeenCalledTimes(1);
    const arg = h.ensureWaiting.mock.calls[0][0] as { conversationId: string; triggerSource: string };
    expect(arg).toMatchObject({ conversationId: "c1", contactId: "ct1" });
    // A fila só mostra origem pedida (automação, IA ou pessoa); `SYSTEM` sozinho não aparece.
    const { requestedDistributionSource } = await vi.importActual<typeof import("../pending-shared")>("../pending-shared");
    expect(requestedDistributionSource(arg.triggerSource)).not.toBeNull();
    expect(requestedDistributionSource("SYSTEM")).toBeNull();
    // IA fora: nem o 1º atendimento foi tentado.
    expect(h.tryAssignFirstAttendanceAi).not.toHaveBeenCalled();
    expect(h.skips).toEqual([
      expect.objectContaining({
        organizationId: "org1",
        conversationId: "c1",
        reason: "post_close_return_unrouted",
        detail: expect.objectContaining({ outcome: "queued", cause: "auto_on_inbound_off" }),
      }),
    ]);
  });

  it("cross-org: o registro vai para a org do contexto", async () => {
    h.autoOnInbound = false;
    h.org = "org-B";
    await maybeDistributeNewInboundTicket({ ...input, skipAiFirstAttendance: true, returnToHuman: true });
    expect(h.skips[0]).toMatchObject({ organizationId: "org-B" });
  });

  it("rota humana ok (autoOnInbound ligado): nada muda, o motor distribui e nada é enfileirado à parte", async () => {
    h.execute.mockImplementation(async () => ({ success: true }));
    await maybeDistributeNewInboundTicket({ ...input, skipAiFirstAttendance: true, returnToHuman: true });
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.ensureWaiting).not.toHaveBeenCalled();
    expect(h.skips).toEqual([]);
    expect(h.tryAssignFirstAttendanceAi).not.toHaveBeenCalled();
  });

  it("ticket comum com autoOnInbound=false: segue na Entrada, como antes", async () => {
    h.autoOnInbound = false;
    await maybeDistributeNewInboundTicket(input);
    expect(h.ensureWaiting).not.toHaveBeenCalled();
    expect(h.execute).not.toHaveBeenCalled();
    expect(h.skips).toEqual([]);
  });

  it("autoOnInbound ligado, ninguém elegível (noite): o retorno vai para a fila com AUTOMATION", async () => {
    await maybeDistributeNewInboundTicket({ ...input, skipAiFirstAttendance: true, returnToHuman: true });
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.ensureWaiting).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "c1", triggerSource: "AUTOMATION" }));
    expect(h.tryAssignFirstAttendanceAi).not.toHaveBeenCalled();
    expect(h.skips[0]).toMatchObject({ detail: expect.objectContaining({ outcome: "queued", cause: "no_eligible_responsible" }) });
  });

  it("2ª mensagem do ticket de retorno (sem flag, pendência SYSTEM já existe): promove para AUTOMATION", async () => {
    h.isReturn = true;
    h.alreadyQueued = true;
    await maybeDistributeNewInboundTicket(input);
    expect(h.ensureWaiting).toHaveBeenCalledWith(expect.objectContaining({ triggerSource: "AUTOMATION" }));
    expect(h.execute).not.toHaveBeenCalled();
  });

  it("2ª mensagem do ticket de retorno sem pendência: motor falha e vai para a fila com AUTOMATION", async () => {
    h.isReturn = true;
    await maybeDistributeNewInboundTicket(input);
    expect(h.ensureWaiting).toHaveBeenCalledWith(expect.objectContaining({ triggerSource: "AUTOMATION" }));
  });

  it("ticket comum sem elegível: nada é enfileirado à parte", async () => {
    await maybeDistributeNewInboundTicket(input);
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(h.ensureWaiting).not.toHaveBeenCalled();
  });
});

describe("skipAiFirstAttendance sem returnToHuman (clique em produto, fluxo roteado)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.autoOnInbound = true;
    h.org = "org1";
    h.skips.length = 0;
    h.isReturn = false;
    h.alreadyQueued = false;
    h.execute.mockImplementation(async () => ({ success: false }));
  });

  it("autoOnInbound=false: segue na Entrada, sem fila nem evento", async () => {
    h.autoOnInbound = false;
    await maybeDistributeNewInboundTicket({ ...input, skipAiFirstAttendance: true });
    expect(h.ensureWaiting).not.toHaveBeenCalled();
    expect(h.skips).toEqual([]);
  });

  it("autoOnInbound=false, sem sinal mas estado gravado de retorno: enfileira com AUTOMATION", async () => {
    h.autoOnInbound = false;
    h.isReturn = true;
    await maybeDistributeNewInboundTicket({ ...input, skipAiFirstAttendance: true });
    expect(h.ensureWaiting).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "c1", triggerSource: "AUTOMATION" }));
    expect(h.skips[0]).toMatchObject({ detail: expect.objectContaining({ outcome: "queued", cause: "auto_on_inbound_off" }) });
  });

  it("autoOnInbound=true sem elegível: não promove para AUTOMATION nem grava evento", async () => {
    await maybeDistributeNewInboundTicket({ ...input, skipAiFirstAttendance: true });
    expect(h.ensureWaiting).not.toHaveBeenCalled();
    expect(h.skips).toEqual([]);
  });
});
