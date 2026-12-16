/**
 * T-V6: a linha do áudio guarda o texto da resposta. Sem `dedupeExcludeMessageIds`,
 * o texto de contingência depois de um áudio que FALHOU seria barrado como
 * `near_duplicate` (dentro de 5 min). Com o id do áudio na lista, passa; uma
 * mensagem de texto real igual continua barrando.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  conv: vi.fn(),
  findMany: vi.fn(async (): Promise<Array<{ id: string; content: string | null }>> => []),
  create: vi.fn(async () => ({ id: "m-new", createdAt: new Date() })),
}));
vi.mock("@/lib/webchat/s2s/callback", () => ({ notifyWebchatConversationStatus: vi.fn() }));
vi.mock("@/lib/meta-whatsapp/client", () => ({ metaClientFromConfig: () => ({ configured: true, sendText: vi.fn(async () => ({ messages: [{ id: "w" }] })) }) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: h.conv, update: vi.fn(async () => ({})) },
    message: { create: h.create, findMany: h.findMany, findFirst: vi.fn(async () => null), update: vi.fn(async () => ({})) },
    contact: { findUnique: vi.fn(async () => ({ phone: "+5500000000000" })) },
    user: { findUnique: vi.fn(async () => ({ name: "Assistente" })) },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org-1", getRequestContext: () => undefined }));
vi.mock("@/lib/realtime-events", () => ({ publishNewMessage: vi.fn(), publishConversationAssignment: vi.fn() }));
vi.mock("@/lib/cache", () => ({ cache: { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) } }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageChange: vi.fn(async () => {}) }));
vi.mock("@/lib/conversation-reply-marking", () => ({ botOutboundReplyMark: vi.fn(async () => ({ lastMessageDirection: "out", hasAgentReply: true })) }));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: vi.fn(async () => {}) }));
vi.mock("@/lib/webchat/agent-typing", () => ({ markWebchatAgentTyping: vi.fn(async () => {}), WEBCHAT_AGENT_TYPING_TTL_SEC: 6 }));
vi.mock("@/services/ai/phone-allowlist", () => ({ isContactAllowedForAi: vi.fn(async () => true) }));
vi.mock("@/services/ai/replay-sandbox", () => ({ isReplaySandboxActive: () => false, recordBlockedEffect: vi.fn() }));
vi.mock("@/services/conversation-events", () => ({ createConversationEvent: vi.fn(async () => null) }));

import { sendAgentMessage } from "@/services/ai/send-agent-message";

const TEXT = "Segue a explicação completa sobre o prazo de matrícula e o valor do curso.";
const BASE = { conversationId: "conv-1", contactId: "ct-1", agentUserId: "ai-1", text: TEXT, autonomyMode: "AUTONOMOUS", channel: "meta" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  h.conv.mockResolvedValue({
    channel: "meta", channelId: "ch-1", channelRef: { id: "ch-1", status: "CONNECTED", name: "Meta", provider: "META", config: {} },
    assignedToId: "ai-1", hasHumanReply: false, assignedTo: { type: "AI" }, waJid: null,
  });
});

describe("near_duplicate × áudio que falhou (T-V6)", () => {
  it("sem a exclusão: o áudio falho (mesmo texto) barra o texto de contingência", async () => {
    h.findMany.mockResolvedValue([{ id: "audio-1", content: TEXT }]);
    expect(await sendAgentMessage({ ...BASE })).toMatchObject({ status: "skipped", reason: "near_duplicate" });
  });

  it("com o id do áudio na exclusão: o texto passa", async () => {
    h.findMany.mockResolvedValue([{ id: "audio-1", content: TEXT }]);
    const r = await sendAgentMessage({ ...BASE, dedupeExcludeMessageIds: ["audio-1"] });
    expect(r).not.toMatchObject({ reason: "near_duplicate" });
  });

  it("a exclusão vale só para o id informado: outra mensagem igual continua barrando", async () => {
    h.findMany.mockResolvedValue([{ id: "audio-1", content: TEXT }, { id: "txt-9", content: TEXT }]);
    expect(await sendAgentMessage({ ...BASE, dedupeExcludeMessageIds: ["audio-1"] })).toMatchObject({ status: "skipped", reason: "near_duplicate" });
  });
});
