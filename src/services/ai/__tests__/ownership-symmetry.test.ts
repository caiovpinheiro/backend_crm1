/**
 * Simetria da posse: depois que uma pessoa assume, o agente não responde nem
 * retoma; e conversa de pessoa não recebe turno de IA. Sem depender da chave
 * `ai.ownershipProtection` (vale ligada e desligada). O predicado falso para
 * conversa de pessoa (`not_ai_owner`) está em ownership-protection.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  conv: null as null | Record<string, unknown>,
  humanOut: null as null | { id: string },
  updateMany: vi.fn(async () => ({ count: 1 })),
  attendance: vi.fn(async () => true),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    conversation: { findUnique: async () => m.conv, updateMany: m.updateMany },
    user: { findMany: async () => [], findFirst: async () => null },
    aISimpleConversationState: { findUnique: async () => null },
    distributionPending: { findFirst: async () => null },
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: async () => m.conv },
    message: { findFirst: async () => m.humanOut },
  },
}));
vi.mock("@/lib/cache", () => ({ cache: { get: async () => null, set: async () => undefined } }));
vi.mock("@/services/ai/attendance-gate", () => ({ isAiAttendanceEnabled: m.attendance }));
vi.mock("@/services/post-close-return", () => ({ isReturnToHumanTicket: async () => false }));
vi.mock("@/services/ai/phone-allowlist", () => ({
  normalizePhoneDigits: (s: string) => s,
  phoneMatchesAllowlist: () => true,
}));

const { resolveV2AgentForConversation } = await import("@/services/ai-v2/agent-resolver");
const { assertAiStillAuthorized } = await import("@/services/ai/send-agent-message");

const AGENT_ID = "agente_sint";
const PERSON_ID = "pessoa_sint";

beforeEach(() => {
  vi.clearAllMocks();
  m.humanOut = null;
  m.conv = null;
});

describe("simetria: pessoa assumiu", () => {
  it("o resolvedor de agente não devolve agente para conversa de pessoa (nenhum turno de IA)", async () => {
    m.conv = {
      id: "conv_sint", organizationId: "org_sint", assignedToId: PERSON_ID, closedAt: null, channelId: null,
      contact: { phone: "5500000000000" },
      assignedTo: { id: PERSON_ID, aiAgentConfig: null },
    };
    expect(await resolveV2AgentForConversation("conv_sint")).toBeNull();
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it("o agente em andamento não envia: responsável mudou para pessoa", async () => {
    m.conv = { assignedToId: PERSON_ID, hasHumanReply: false, assignedTo: { type: "HUMAN" } };
    expect(await assertAiStillAuthorized({ conversationId: "conv_sint", expectedAgentUserId: AGENT_ID })).toEqual({ ok: false, reason: "assignee_changed" });
  });

  it("o agente em andamento não envia: pessoa respondeu durante o turno", async () => {
    m.conv = { assignedToId: AGENT_ID, hasHumanReply: true, assignedTo: { type: "AI" } };
    m.humanOut = { id: "msg_sint" };
    expect(await assertAiStillAuthorized({ conversationId: "conv_sint", expectedAgentUserId: AGENT_ID, since: new Date(Date.now() - 1000) })).toEqual({ ok: false, reason: "human_replied_during_run" });
  });

  it("conversa solta (sem responsável): o agente não envia", async () => {
    m.conv = { assignedToId: null, hasHumanReply: false, assignedTo: null };
    expect(await assertAiStillAuthorized({ conversationId: "conv_sint", expectedAgentUserId: AGENT_ID })).toEqual({ ok: false, reason: "unassigned" });
  });
});
