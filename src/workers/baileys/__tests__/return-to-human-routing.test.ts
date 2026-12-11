/**
 * Baileys: ticket novo que voltou de um atendimento de pessoa.
 *  - com rota humana: fila humana (sem 1º atendimento da IA, sem turno de IA);
 *  - sem rota humana (`return_to_human_unrouted`): a IA atende como antes e o
 *    evento `post_close_return_unrouted` fica registrado.
 * Sem banco/Redis/socket reais: tudo mockado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop, child: () => logger };
  return {
    logger,
    prisma: {
      channel: { findUnique: vi.fn() },
      contact: { findUnique: vi.fn(), update: vi.fn() },
      conversation: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
      message: { findFirst: vi.fn(), create: vi.fn() },
      $transaction: vi.fn(),
    },
    maybeDistribute: vi.fn(),
    ensureInboundAiAttendance: vi.fn(),
    onInboundMessageForAi: vi.fn(),
    resolvePostCloseInbound: vi.fn(),
    isReturnToHumanTicket: vi.fn(),
    recordUnrouted: vi.fn(),
    recordAiInboundSkip: vi.fn(),
  };
});

vi.mock("@whiskeysockets/baileys", () => ({
  downloadMediaMessage: vi.fn(),
  getContentType: (m: Record<string, unknown>) => Object.keys(m)[0],
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => mocks.logger }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/message-dedup", () => ({ createMessageDedup: (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/storage/local", () => ({ generateFileName: vi.fn(), saveFile: vi.fn() }));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: vi.fn(async () => undefined),
  buildMessageTriggerData: (d: unknown) => d,
  emitConversationCreated: vi.fn(),
  openingMessageTriggerExtra: () => ({}),
}));
vi.mock("@/services/auto-deals", () => ({
  ensureOpenDealForContact: vi.fn(async () => {}),
  findExistingContactOnPhone: async () => ({ contactId: "contact-1" }),
}));
vi.mock("@/services/contacts", () => ({
  insertContactWithNextNumber: vi.fn(),
  isPrismaUniqueViolation: () => false,
}));
vi.mock("@/services/conversations", () => ({
  activeConversationOnAccountWhere: (a: unknown) => a,
  isActiveConversationUniqueViolation: () => false,
  withConversationNumberRetry: (fn: (n: number) => Promise<unknown>) => fn(1),
}));
vi.mock("@/services/distribution", () => ({ maybeDistributeNewInboundTicket: mocks.maybeDistribute }));
vi.mock("@/services/ai/attendance-gate", () => ({ inheritContactAssigneeForNewTicket: async () => "ia-herdada" }));
vi.mock("@/services/ai/turn-manager", () => ({ onInboundMessageForAi: mocks.onInboundMessageForAi }));
vi.mock("@/services/ai/automation-precedence", () => ({
  AUTOMATION_PRECEDENCE_SKIP_REASON: "automation_precedence",
  fireMessageReceivedWithPrecedence: async () => ({ aiBlocked: false }),
}));
vi.mock("@/services/post-close-return", () => ({
  resolvePostCloseInbound: mocks.resolvePostCloseInbound,
  isReturnToHumanTicket: mocks.isReturnToHumanTicket,
}));
vi.mock("@/services/distribution/return-route", () => ({ recordPostCloseReturnUnrouted: mocks.recordUnrouted }));
vi.mock("@/services/ai-v2/first-attendance", () => ({ ensureInboundAiAttendance: mocks.ensureInboundAiAttendance }));
vi.mock("@/services/ai-v2/inbound-skip", () => ({ recordAiInboundSkip: mocks.recordAiInboundSkip }));
vi.mock("@/services/automation-context", () => ({ processIncomingMessage: vi.fn(async () => ({ handled: false })) }));
vi.mock("@/lib/web-push", () => ({ notifyInboundMessage: vi.fn(async () => undefined) }));
vi.mock("@/services/scheduled-messages", () => ({ cancelPendingForConversation: vi.fn(async () => {}) }));
vi.mock("@/lib/conversation-inbound", () => ({ touchInbound: vi.fn(async () => {}), warnTouchInboundFailed: vi.fn() }));
vi.mock("@/lib/outbound-guard", () => ({ noteInboundFromContact: vi.fn(async () => {}) }));
vi.mock("@/lib/pii-mask", () => ({ maskPhone: (p: string) => p }));
vi.mock("@/lib/safe-fetch", () => ({ safeFetchBytes: vi.fn() }));
vi.mock("@/lib/realtime-events", () => ({ publishContactUpdated: vi.fn(), publishNewMessage: vi.fn() }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org-1" }));
vi.mock("@/lib/shared-contact", () => ({ formatSharedContactsText: () => "", parseBaileysSharedContacts: () => [] }));
vi.mock("../lid-resolver", () => ({ isLidJid: () => false, resolveLidJid: vi.fn() }));
vi.mock("../contact-typing", () => ({ noteContactActivity: vi.fn() }));
vi.mock("@/services/whatsapp-groups", () => ({
  appendWhatsAppGroupMessage: vi.fn(),
  applyGroupMessageReaction: vi.fn(),
  findGroupMessageByWaId: vi.fn(),
  findWhatsAppGroupByJid: vi.fn(),
  groupQuoteAuthor: vi.fn(),
  GROUP_MEDIA_TYPES: new Set(),
  learnGroupMemberName: vi.fn(),
}));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageRowChange: vi.fn() }));

import type { WAMessage, WASocket } from "@whiskeysockets/baileys";

import { handleBaileysMessage } from "../message-handler";

const NEW_CONV = { id: "conv-new", status: "OPEN", channelId: "ch-1", waJid: "5511999990000@s.whatsapp.net", assignedToId: null };
const OLD = { id: "conv-old", organizationId: "org-1", channelId: "ch-1", closedAt: new Date(), hasHumanReply: true };

let seq = 0;
const msg = (text: string) =>
  ({ key: { remoteJid: "5511999990000@s.whatsapp.net", id: `wa-${++seq}` }, message: { conversation: text }, pushName: "Maria" }) as unknown as WAMessage;
const sock = {} as WASocket;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.channel.findUnique.mockResolvedValue({ organizationId: "org-1" });
  mocks.prisma.contact.findUnique.mockResolvedValue({ id: "contact-1", name: "Maria", phone: "+5511999990000", avatarUrl: "x?v=" + Date.now(), organizationId: "org-1" });
  mocks.prisma.contact.update.mockResolvedValue({});
  mocks.prisma.message.findFirst.mockResolvedValue(null);
  mocks.prisma.conversation.findFirst.mockResolvedValue(null);
  mocks.prisma.conversation.update.mockResolvedValue({});
  mocks.prisma.conversation.create.mockResolvedValue(NEW_CONV);
  mocks.prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({ message: { findFirst: async () => null, create: async () => ({ id: "msg-1", createdAt: new Date() }) } }),
  );
  mocks.maybeDistribute.mockResolvedValue(undefined);
  mocks.ensureInboundAiAttendance.mockResolvedValue(undefined);
  mocks.isReturnToHumanTicket.mockResolvedValue(false);
});

describe("Baileys — ticket que voltou de atendimento de pessoa", () => {
  it("com rota humana: fila humana, 0 1º atendimento e 0 turno de IA (nada muda)", async () => {
    mocks.resolvePostCloseInbound.mockResolvedValue({ kind: "return_to_human", conversation: OLD, windowMinutes: 60 });

    await handleBaileysMessage("ch-1", msg("A solicitação foi aberta?"), sock);

    expect(mocks.maybeDistribute).toHaveBeenCalledWith({
      conversationId: "conv-new",
      contactId: "contact-1",
      assignedToId: null,
      skipAiFirstAttendance: true,
      returnToHuman: true,
    });
    expect(mocks.ensureInboundAiAttendance).not.toHaveBeenCalled();
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
    expect(mocks.recordUnrouted).not.toHaveBeenCalled();
  });

  it("sem rota humana: a IA atende como antes e o evento fica registrado", async () => {
    mocks.resolvePostCloseInbound.mockResolvedValue({ kind: "return_to_human_unrouted", conversation: OLD, windowMinutes: 60 });

    await handleBaileysMessage("ch-1", msg("A solicitação foi aberta?"), sock);

    expect(mocks.maybeDistribute).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-new", assignedToId: "ia-herdada", skipAiFirstAttendance: false }));
    expect(mocks.ensureInboundAiAttendance).toHaveBeenCalledTimes(1);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    expect(mocks.recordUnrouted).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-1",
        conversationId: "conv-new",
        outcome: "released_to_ai",
        cause: "no_human_route",
        previousConversationId: "conv-old",
      }),
    );
  });
});
