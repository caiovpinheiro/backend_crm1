/**
 * Caminho direto da IA no Meta × trava de última milha: envio retido (texto ou
 * interativo) vira `skipped/outbound_guard`, sem texto de reserva, sem rascunho
 * e sem marcar falha de provedor.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  metaClientFromConfig: vi.fn(),
  conversationFindUnique: vi.fn(),
  conversationUpdate: vi.fn(async () => ({})),
  messageCreate: vi.fn(),
  messageFindMany: vi.fn(async () => []),
  messageFindFirst: vi.fn(async (): Promise<unknown> => null),
  isContactAllowedForAi: vi.fn(async () => true),
  publishNewMessage: vi.fn(),
  markTyping: vi.fn(async () => {}),
  cacheGet: vi.fn(async (): Promise<unknown> => undefined),
  notifyStatus: vi.fn(),
}));
vi.mock("@/lib/webchat/s2s/callback", () => ({ notifyWebchatConversationStatus: h.notifyStatus }));

vi.mock("@/lib/meta-whatsapp/client", () => ({ metaClientFromConfig: h.metaClientFromConfig }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: h.conversationFindUnique, update: h.conversationUpdate },
    message: { create: h.messageCreate, findMany: h.messageFindMany, findFirst: h.messageFindFirst },
    contact: { findUnique: vi.fn(async () => ({ phone: "+5500000000000" })) },
    user: { findUnique: vi.fn(async () => ({ name: "Assistente" })) },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org-1", getRequestContext: () => undefined }));
vi.mock("@/lib/realtime-events", () => ({
  publishNewMessage: h.publishNewMessage,
  publishConversationAssignment: vi.fn(),
}));
vi.mock("@/lib/cache", () => ({ cache: { get: h.cacheGet, set: vi.fn(async () => {}) } }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageChange: vi.fn(async () => {}) }));
vi.mock("@/lib/conversation-reply-marking", () => ({
  botOutboundReplyMark: vi.fn(async () => ({ lastMessageDirection: "out", hasAgentReply: true })),
}));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: vi.fn(async () => {}) }));
vi.mock("@/lib/webchat/agent-typing", () => ({
  markWebchatAgentTyping: h.markTyping,
  WEBCHAT_AGENT_TYPING_TTL_SEC: 6,
}));
vi.mock("@/services/ai/phone-allowlist", () => ({ isContactAllowedForAi: h.isContactAllowedForAi }));
vi.mock("@/services/ai/replay-sandbox", () => ({
  isReplaySandboxActive: () => false,
  recordBlockedEffect: vi.fn(),
}));
vi.mock("@/services/conversation-events", () => ({ createConversationEvent: vi.fn(async () => null) }));

import { sendAgentMessage } from "@/services/ai/send-agent-message";

const blocked = () =>
  Object.assign(new Error("Retida pela trava de envio"), { name: "UnrecoverableError", code: "OUTBOUND_GUARD_BLOCKED", reason: "duplicate", origin: "inactivity" });

const META_CONV = {
  channel: "meta",
  channelId: "ch-1",
  channelRef: { id: "ch-1", status: "CONNECTED", name: "Meta", provider: "META", config: {} },
  assignedToId: "ai-1",
  hasHumanReply: false,
  assignedTo: { type: "AI" },
  waJid: null,
};
const BASE = { conversationId: "conv-1", contactId: "ct-1", agentUserId: "ai-1", text: "Lembrete", autonomyMode: "AUTONOMOUS", channel: "meta" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  h.messageFindMany.mockResolvedValue([]);
  h.messageFindFirst.mockResolvedValue(null);
  h.conversationFindUnique.mockResolvedValue(META_CONV);
});

describe("sendAgentMessage × trava de última milha (Meta)", () => {
  it("texto retido: skipped/outbound_guard, sem rascunho e sem mensagem gravada", async () => {
    const sendText = vi.fn(async () => { throw blocked(); });
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText });
    const res = await sendAgentMessage({ ...BASE });
    expect(res).toEqual({ status: "skipped", reason: "outbound_guard" });
    expect(h.messageCreate).not.toHaveBeenCalled();
  });

  it("interativo retido: não reenvia como texto e não cria rascunho", async () => {
    const sendText = vi.fn(async () => ({ messages: [{ id: "w" }] }));
    const sendInteractiveButtons = vi.fn(async () => { throw blocked(); });
    h.metaClientFromConfig.mockReturnValue({ configured: true, sendText, sendInteractiveButtons });
    const res = await sendAgentMessage({
      ...BASE,
      text: "Escolha:\n1. A\n2. B",
      interactive: { kind: "buttons", body: "Escolha:", options: [{ id: "a", title: "A" }, { id: "b", title: "B" }], listButton: "Ver", displayContent: "Escolha" },
    });
    expect(res).toEqual({ status: "skipped", reason: "outbound_guard" });
    expect(sendText).not.toHaveBeenCalled();
    expect(h.messageCreate).not.toHaveBeenCalled();
  });
});
