/**
 * Webhook Meta (WhatsApp): mensagem de texto devolvida pela espera de
 * automação (`released_silent` / `released_stale`). Sem banco/Redis reais.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop, child: () => logger };
  return {
    logger,
    empty: () => ({}),
    prisma: {
      channel: { findMany: vi.fn() },
      contact: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), findMany: vi.fn() },
      conversation: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn(), findUnique: vi.fn() },
      message: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
      deal: { findFirst: vi.fn() },
      $transaction: vi.fn(),
    },
    handleProductButtonClick: vi.fn(),
    processSalesbotMessage: vi.fn(),
    contactHasPausedAutomation: vi.fn(),
    pausedAutomationConversationId: vi.fn(),
    ensureInboundAiAttendance: vi.fn(),
    fireTrigger: vi.fn(),
    onInboundMessageForAi: vi.fn(),
    notifyInboundMessage: vi.fn(),
    publishNewMessage: vi.fn(),
    touchInbound: vi.fn(),
    maybeDistribute: vi.fn(),
    emitConversationCreated: vi.fn(),
  };
});



vi.mock("next/server", () => ({ NextResponse: { json: (b: unknown) => b } }));
vi.mock("@prisma/client", () => ({ Prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => mocks.logger }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: (_org: string, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/phone", () => ({
  phoneMatchVariants: (p: string) => [p],
  normalizePhone: (p: string) => p,
}));
vi.mock("@/lib/meta-constants", () => ({ CRM_META_APP_SECRET: "" }));
vi.mock("@/services/contacts", () => ({
  insertContactWithNextNumber: vi.fn(),
  isContactBsuidUniqueViolation: () => false,
}));
vi.mock("@/services/conversations", () => ({
  activeConversationOnAccountWhere: (a: unknown) => a,
  isActiveConversationUniqueViolation: () => false,
  withConversationNumberRetry: (fn: (n: number) => Promise<unknown>) => fn(1),
}));
vi.mock("@/services/distribution", () => ({
  maybeDistributeNewInboundTicket: mocks.maybeDistribute,
}));
vi.mock("@/services/ai/attendance-gate", () => ({
  inheritContactAssigneeForNewTicket: async () => null,
}));
vi.mock("@/lib/meta-webhook-signature", mocks.empty);
vi.mock("@/lib/crypto/secrets", mocks.empty);
vi.mock("@/lib/storage/local", mocks.empty);
vi.mock("@/lib/queue", mocks.empty);
vi.mock("@/lib/cache", () => ({ cache: {} }));
vi.mock("@/lib/cache/keys", () => ({
  metaWebhookPhoneKey: (k: string) => k,
  metaWebhookSecretsKey: (k: string) => k,
  wrapChannelLookup: (_k: string, loader: () => unknown) => loader(),
}));
vi.mock("@/lib/conversation-inbound", () => ({
  touchInbound: mocks.touchInbound,
  warnTouchInboundFailed: vi.fn(),
}));
vi.mock("@/lib/conversation-last-message", () => ({
  isListChatMessage: () => false,
  touchConversationLastMessageAt: vi.fn(async () => {}),
}));
vi.mock("@/lib/whatsapp-catalog-order", mocks.empty);
vi.mock("@/lib/cache/message-versions", () => ({
  noteMessageChange: vi.fn(),
  noteMessageRowChange: vi.fn(),
}));
vi.mock("@/lib/realtime-events", () => ({
  publishContactUpdated: vi.fn(),
  publishConversationUpdated: vi.fn(),
  publishMessageStatus: vi.fn(),
  publishNewMessage: mocks.publishNewMessage,
}));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org-1" }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/message-dedup", () => ({
  createMessageDedup: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/services/whatsapp-call-consent-webhook", () => ({
  maybeGrantWhatsappCallConsent: vi.fn(async () => false),
  maybeDenyWhatsappCallConsent: vi.fn(async () => false),
}));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: mocks.fireTrigger,
  buildMessageTriggerData: (d: unknown) => d,
  emitConversationCreated: mocks.emitConversationCreated,
  openingMessageTriggerExtra: () => ({}),
}));
vi.mock("@/services/meta-ad-resolver", mocks.empty);
vi.mock("@/services/ai/turn-manager", () => ({
  onInboundMessageForAi: mocks.onInboundMessageForAi,
}));
vi.mock("@/services/post-close-return", () => ({ resolvePostCloseInbound: async () => null, isReturnToHumanTicket: async () => false }));
vi.mock("@/services/ai-v2/first-attendance", () => ({
  ensureInboundAiAttendance: mocks.ensureInboundAiAttendance,
}));
vi.mock("@/services/auto-deals", () => ({
  ensureOpenDealForContact: vi.fn(async () => {}),
  findExistingContactOnPhone: async () => ({ contactId: "contact-1" }),
}));
vi.mock("@/lib/display-name", () => ({ sanitizeContactName: (n: string) => n }));
vi.mock("@/lib/pii-mask", () => ({ maskPhone: (p: string) => p }));
vi.mock("@/lib/channels/retired-whatsapp", () => ({ isRetiredMetaPhoneNumberId: () => false }));
vi.mock("@/services/meta-whatsapp-calls-webhook", mocks.empty);
vi.mock("@/services/automation-context", () => ({
  processIncomingMessage: mocks.processSalesbotMessage,
  contactHasPausedAutomation: mocks.contactHasPausedAutomation,
  pausedAutomationConversationId: mocks.pausedAutomationConversationId,
  pausedAutomationWaitIsStaleRelease: async () => false,
}));
vi.mock("@/services/activity-log", () => ({
  logEvent: vi.fn(async () => {}),
  logMessageFailed: vi.fn(),
  logMessageRead: vi.fn(),
}));
vi.mock("@/lib/meta-whatsapp/error-catalog", mocks.empty);
vi.mock("@/lib/web-push", () => ({ notifyInboundMessage: mocks.notifyInboundMessage }));
vi.mock("@/lib/meta-webhook/messaging-handler", () => ({
  handleMessagingWebhookPost: vi.fn(),
  processMessagingWebhookPayload: vi.fn(),
}));
vi.mock("@/lib/meta-webhook/messaging-payload", () => ({
  asMetaId: (v: unknown) => (typeof v === "string" ? v : ""),
  configMetaIds: () => new Set(),
}));
vi.mock("@/services/scheduled-messages", () => ({
  cancelPendingForConversation: vi.fn(async () => {}),
}));
vi.mock("@/services/campaigns", () => ({
  markCampaignReplyByContact: vi.fn(async () => {}),
}));
vi.mock("@/lib/campaign-counters", mocks.empty);
vi.mock("@/lib/status-write-buffer", () => ({
  bufferMessageStatus: vi.fn(),
  bufferRecipientStatus: vi.fn(),
  isStatusWriteBufferEnabled: () => false,
}));
vi.mock("@/lib/meta-whatsapp/parse-flow-response", () => ({
  formatWhatsappFlowResponse: () => "",
  parseWhatsappFlowResponsePayload: () => null,
}));
vi.mock("@/services/whatsapp-flow-response", () => ({
  applyWhatsappFlowResponseToContact: vi.fn(async () => ({ alerts: [] })),
}));
vi.mock("@/lib/meta-referral", () => ({
  buildMessageReferral: async () => null,
  parseReferral: () => null,
}));
vi.mock("@/lib/shared-contact", () => ({
  formatSharedContactsText: () => "",
  parseMetaSharedContacts: () => null,
}));
vi.mock("@/services/product-button-click", () => ({
  handleProductButtonClick: mocks.handleProductButtonClick,
}));

import { processMetaWebhookPayload } from "@/lib/meta-webhook/handler";

const PHONE_NUMBER_ID = "pn-1";
const CONTACT = { id: "contact-1", name: "Maria", phone: "5511999990000" };
const CONVERSATION = {
  id: "conv-1",
  status: "OPEN",
  channelId: "ch-1",
  organizationId: "org-1",
  assignedToId: null,
};

let seq = 0;
function textBody(text = "oi") {
  seq += 1;
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-1",
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: PHONE_NUMBER_ID },
              contacts: [{ wa_id: CONTACT.phone, profile: { name: "Maria" } }],
              messages: [
                {
                  id: `wamid.rel-test-${seq}`,
                  from: CONTACT.phone,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

const messageReceivedCall = () =>
  mocks.fireTrigger.mock.calls.find((c) => c[0] === "message_received");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prisma.channel.findMany.mockResolvedValue([
    { id: "ch-1", name: "Canal", status: "CONNECTED", phoneNumber: PHONE_NUMBER_ID, config: {} },
  ]);
  mocks.prisma.contact.findFirst.mockResolvedValue(null);
  mocks.prisma.contact.findMany.mockResolvedValue([]);
  mocks.prisma.contact.findUnique.mockResolvedValue({
    ...CONTACT,
    whatsappBsuid: null,
    whatsappUsername: null,
  });
  mocks.prisma.contact.update.mockResolvedValue({});
  mocks.prisma.conversation.findFirst.mockResolvedValue(CONVERSATION);
  mocks.prisma.conversation.findUnique.mockResolvedValue({ assignedToId: "user-flow" });
  mocks.prisma.conversation.update.mockResolvedValue({});
  mocks.prisma.message.findFirst.mockResolvedValue(null);
  mocks.prisma.deal.findFirst.mockResolvedValue(null);
  mocks.prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({
      message: {
        findFirst: async () => null,
        create: async () => ({ id: "msg-1", createdAt: new Date() }),
      },
    }),
  );
  // Automação pausada: a distribuição fica adiada para depois do salesbot.
  mocks.contactHasPausedAutomation.mockResolvedValue(true);
  mocks.pausedAutomationConversationId.mockResolvedValue(null);
  mocks.processSalesbotMessage.mockResolvedValue({ handled: false, replied: false });
  mocks.notifyInboundMessage.mockResolvedValue(undefined);
  mocks.touchInbound.mockResolvedValue(undefined);
  mocks.fireTrigger.mockResolvedValue(undefined);
  mocks.ensureInboundAiAttendance.mockResolvedValue(undefined);
  mocks.maybeDistribute.mockResolvedValue(undefined);
});

describe("webhook Meta: mensagem devolvida pela espera", () => {
  it("released_silent: gatilho com a automação de origem, responsável relido e IA chamada", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({
      handled: false,
      replied: false,
      consumed: true,
      outcome: "released_silent",
      automationId: "auto-1",
      contextId: "ctx-1",
    });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(messageReceivedCall()?.[1]).toMatchObject({
      data: { extra: { releasedFromAutomationId: "auto-1" } },
    });
    expect(mocks.maybeDistribute).toHaveBeenCalledTimes(1);
    expect(mocks.maybeDistribute).toHaveBeenCalledWith({
      conversationId: "conv-1",
      contactId: "contact-1",
      assignedToId: "user-flow",
    });
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    // 1º atendimento IA só roda antes do salesbot, não de novo.
    expect(mocks.ensureInboundAiAttendance).toHaveBeenCalledTimes(1);
  });

  it("released_silent com passo de roteamento: distribuição não entrega ao 1º atendimento IA", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({
      handled: false,
      replied: false,
      consumed: true,
      outcome: "released_silent",
      automationId: "auto-1",
      routed: true,
    });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(mocks.maybeDistribute).toHaveBeenCalledWith({
      conversationId: "conv-1",
      contactId: "contact-1",
      assignedToId: "user-flow",
      skipAiFirstAttendance: true,
    });
    expect(mocks.ensureInboundAiAttendance).toHaveBeenCalledTimes(1);
    // A IA não assume depois do roteamento silencioso (o resolvedor atribuiria).
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    expect(mocks.onInboundMessageForAi.mock.calls[0][0]).toMatchObject({ eligible: false });
  });

  it("released_silent sem roteamento: IA segue elegível (sem eligible:false)", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({
      handled: false,
      replied: false,
      consumed: true,
      outcome: "released_silent",
      automationId: "auto-1",
    });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(mocks.onInboundMessageForAi.mock.calls[0][0]).not.toHaveProperty("eligible");
  });

  it("released_stale: automação de origem pode disparar na conversa nova; 1º atendimento IA roda de novo", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({
      handled: false,
      replied: false,
      consumed: false,
      outcome: "released_stale",
      automationId: "auto-1",
      contextId: "ctx-1",
    });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    const call = messageReceivedCall();
    expect(call).toBeDefined();
    expect((call![1] as { data: { extra: Record<string, unknown> } }).data.extra).not.toHaveProperty(
      "releasedFromAutomationId",
    );
    expect(mocks.ensureInboundAiAttendance).toHaveBeenCalledTimes(2);
    expect(mocks.maybeDistribute).toHaveBeenCalledTimes(1);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  const STALE = {
    handled: false,
    replied: false,
    consumed: false,
    outcome: "released_stale",
    automationId: "auto-1",
    contextId: "ctx-1",
  };

  it("released_stale com IA ligada: IA atribui, responsável relido depois e 1 só distribuição (nenhuma)", async () => {
    mocks.processSalesbotMessage.mockResolvedValue(STALE);
    mocks.ensureInboundAiAttendance.mockResolvedValueOnce(null).mockResolvedValueOnce("ai-user");
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(mocks.ensureInboundAiAttendance).toHaveBeenCalledTimes(2);
    expect(mocks.maybeDistribute).not.toHaveBeenCalled();
    // Releitura do responsável acontece depois do 1º atendimento IA.
    const reread = mocks.prisma.conversation.findUnique.mock.invocationCallOrder[0];
    const lastEnsure = mocks.ensureInboundAiAttendance.mock.invocationCallOrder[1];
    expect(reread).toBeGreaterThan(lastEnsure);
  });

  it("released_stale com IA desligada: o 1º atendimento já distribuiu; distribuição adiada não repete", async () => {
    mocks.processSalesbotMessage.mockResolvedValue(STALE);
    let call = 0;
    mocks.ensureInboundAiAttendance.mockImplementation(
      async (args: { conversationId: string; contactId: string; onDistributed?: () => void }) => {
        call += 1;
        if (call === 2) {
          await mocks.maybeDistribute({
            conversationId: args.conversationId,
            contactId: args.contactId,
            assignedToId: null,
          });
          args.onDistributed?.();
        }
        return null;
      },
    );
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(mocks.maybeDistribute).toHaveBeenCalledTimes(1);
  });

  it("released_stale com IA ligada mas sem atribuir: distribuição adiada roda 1 vez com responsável relido", async () => {
    mocks.processSalesbotMessage.mockResolvedValue(STALE);
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(mocks.maybeDistribute).toHaveBeenCalledTimes(1);
    expect(mocks.maybeDistribute).toHaveBeenCalledWith({
      conversationId: "conv-1",
      contactId: "contact-1",
      assignedToId: "user-flow",
    });
  });

  it("sem desfecho de liberação (legado): sem releasedFromAutomationId e sem reler a conversa", async () => {
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect((messageReceivedCall()![1] as { data: { extra: Record<string, unknown> } }).data.extra).not.toHaveProperty(
      "releasedFromAutomationId",
    );
    expect(mocks.prisma.conversation.findUnique).not.toHaveBeenCalled();
    expect(mocks.maybeDistribute).toHaveBeenCalledWith({
      conversationId: "conv-1",
      contactId: "contact-1",
      assignedToId: null,
    });
  });

  it("espera consumiu e falou (replied): nada é devolvido", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({
      handled: true,
      replied: true,
      consumed: true,
      outcome: "replied",
      automationId: "auto-1",
    });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(messageReceivedCall()).toBeUndefined();
    expect(mocks.maybeDistribute).not.toHaveBeenCalled();
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
  });
});
