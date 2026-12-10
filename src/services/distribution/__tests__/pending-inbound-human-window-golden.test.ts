/**
 * GOLDEN MASTER do ramo da IA no inbound pendente, SEM a chave
 * `inboxPolicy.queueWindowSource`: a decisão de fila é a do main
 * (`isHumanAttendanceWindowOpen(now)`), mesmo que o agente tenha
 * `simpleConfig.businessHours` e `humanAttendanceHours` preenchidos.
 * Cobre `keep_ai_assignee` e `first_attendance_ai`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ensureWaiting = vi.fn(async (..._a: unknown[]) => {});
const tryAssignFirstAttendanceAi = vi.fn(async (..._a: unknown[]): Promise<string | null> => null);
let aiEligible = true;

const slots = (start: string, end: string) => ({
  enabled: true,
  timezone: "America/Sao_Paulo",
  weekdays: [1, 2, 3, 4, 5].map((day) => ({ day, start, end })),
});
// Agente com horários preenchidos que divergem do legado — e SEM opt-in.
const agentRow = {
  type: "AI",
  aiAgentConfig: {
    simpleConfig: { name: "x", tone: "t", businessHours: slots("10:00", "12:00") },
    inboxPolicy: { humanAttendanceHours: slots("10:00", "12:00") },
    businessHours: slots("10:00", "12:00"),
  },
};

vi.mock("@/lib/debug-log", () => ({ debugInfo: vi.fn(), debugWarn: vi.fn() }));
vi.mock("@/lib/inbox-queue-membership", () => ({ activeInboxQueueGuardWhere: () => ({ status: "OPEN" }) }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org1" }));
vi.mock("@/services/organization-widgets", () => ({ hasOrganizationWidget: vi.fn(async () => true) }));
vi.mock("@/services/ai/attendance-gate", () => ({ isAiAttendanceEnabled: vi.fn(async () => true) }));
vi.mock("@/services/ai-v2/first-attendance", () => ({
  tryAssignFirstAttendanceAi: (...a: unknown[]) => tryAssignFirstAttendanceAi(...a),
}));
vi.mock("@/lib/channels/retired-whatsapp", () => ({ isRetiredWhatsAppChannel: vi.fn(() => false) }));
vi.mock("@/services/distribution/assignee-eligibility", () => ({
  clearOwnershipForRedistribution: vi.fn(async () => {}),
  isAssigneeCurrentlyEligible: vi.fn(async () => ({ eligible: aiEligible, isAi: true })),
  shouldClearOwnershipOnIneligible: vi.fn(() => false),
  shouldKeepAssigneeInAttendance: vi.fn(() => false),
}));
vi.mock("@/services/distribution/human-assignment-history", () => ({ humanWasAssignedInThisConversation: vi.fn(async () => false) }));
vi.mock("@/services/distribution/return-after-close", () => ({ keepHumanAfterAutomationClose: vi.fn(async () => null) }));
vi.mock("@/services/distribution/engine", () => ({ executeDistribution: vi.fn(async () => ({ success: false })) }));
vi.mock("@/services/distribution/enabled", () => ({ isDistributionEnabled: vi.fn(async () => true) }));
vi.mock("@/services/distribution/mode", () => ({
  ASSIGN_OWNER_VIA: "assign_owner",
  getOrgDistributionModeFresh: vi.fn(async () => "smart"),
}));
vi.mock("@/services/distribution/pending-shared", () => ({
  ensureConversationInWaitingQueue: (...a: unknown[]) => ensureWaiting(...a),
  isDistributionAutoOnInbound: vi.fn(async () => true),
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
    distributionPending: { findFirst: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 0 })) },
    user: { findUnique: vi.fn(async () => agentRow) },
  },
}));

import { isHumanAttendanceWindowOpen } from "@/services/ai/human-queue-policy";
import { maybeDistributeNewInboundTicket } from "../pending-inbound";

// Instantes (Brasília = UTC-3): quarta 2026-12-09 e sábado 2026-12-12.
const at = (day: number, h: number, m: number) => new Date(Date.UTC(2026, 11, day, h + 3, m));
const INSTANTS: Array<[string, Date]> = [
  ["qua 07:59", at(9, 7, 59)],
  ["qua 08:00", at(9, 8, 0)],
  ["qua 11:00 (dentro do legado e do agente)", at(9, 11, 0)],
  ["qua 14:00 (dentro do legado, fora do agente)", at(9, 14, 0)],
  ["qua 18:29", at(9, 18, 29)],
  ["qua 18:30", at(9, 18, 30)],
  ["qua 18:45", at(9, 18, 45)],
  ["qua 19:00", at(9, 19, 0)],
  ["qua 22:00", at(9, 22, 0)],
  ["sáb 09:00", at(12, 9, 0)],
  ["sáb 15:29", at(12, 15, 29)],
  ["sáb 15:30", at(12, 15, 30)],
  ["sáb 15:45", at(12, 15, 45)],
  ["sáb 16:00", at(12, 16, 0)],
  ["dom 12:00", at(13, 12, 0)],
];

describe("golden master: ramo da IA no inbound pendente sem queueWindowSource", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    aiEligible = true;
    tryAssignFirstAttendanceAi.mockResolvedValue(null);
  });
  afterEach(() => vi.useRealTimers());

  for (const [label, when] of INSTANTS) {
    it(`keep_ai_assignee — ${label}: fila igual ao main`, async () => {
      vi.setSystemTime(when);
      await maybeDistributeNewInboundTicket({ conversationId: "c1", contactId: "ct1", assignedToId: "ai1" });
      expect(ensureWaiting).toHaveBeenCalledTimes(isHumanAttendanceWindowOpen(when) ? 0 : 1);
      if (!isHumanAttendanceWindowOpen(when)) {
        expect(ensureWaiting).toHaveBeenCalledWith({ conversationId: "c1", contactId: "ct1", triggerSource: "SYSTEM" });
      }
    });

    it(`first_attendance_ai — ${label}: fila igual ao main`, async () => {
      vi.setSystemTime(when);
      tryAssignFirstAttendanceAi.mockResolvedValue("ai1");
      await maybeDistributeNewInboundTicket({ conversationId: "c1", contactId: "ct1", assignedToId: null });
      expect(ensureWaiting).toHaveBeenCalledTimes(isHumanAttendanceWindowOpen(when) ? 0 : 1);
    });
  }
});
