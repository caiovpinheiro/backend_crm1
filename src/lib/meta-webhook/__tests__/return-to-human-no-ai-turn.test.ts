/**
 * Webhook Meta (WhatsApp): ticket novo que voltou de um atendimento de pessoa
 * (`resolvePostCloseInbound` kind return_to_human) é da equipe. Não pode abrir
 * turno do agente de IA — sem pessoa disponível o resolvedor atribuiria o
 * agente ao ticket sem dono. Ticket comum continua abrindo o turno.
 * Sem banco/Redis reais: tudo mockado.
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
    resolvePostCloseInbound: vi.fn(),
    isReturnToHumanTicket: vi.fn(),
    recordUnrouted: vi.fn(),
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
vi.mock("@/services/post-close-return", () => ({
  resolvePostCloseInbound: mocks.resolvePostCloseInbound,
  isReturnToHumanTicket: mocks.isReturnToHumanTicket,
}));
vi.mock("@/services/distribution/return-route", () => ({
  recordPostCloseReturnUnrouted: mocks.recordUnrouted,
}));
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
vi.mock("@/services/ai-v2/inbound-skip", () => ({ recordAiInboundSkip: vi.fn() }));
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
function textBody(text: string) {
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
                  id: `wamid.retorno-${seq}`,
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
  mocks.contactHasPausedAutomation.mockResolvedValue(false);
  mocks.pausedAutomationConversationId.mockResolvedValue(null);
  mocks.processSalesbotMessage.mockResolvedValue({ handled: false, replied: false });
  mocks.handleProductButtonClick.mockResolvedValue({ handled: true, actionsRun: [], errors: [] });
  mocks.notifyInboundMessage.mockResolvedValue(undefined);
  mocks.touchInbound.mockResolvedValue(undefined);
  mocks.fireTrigger.mockResolvedValue(undefined);
  mocks.ensureInboundAiAttendance.mockResolvedValue(undefined);
  mocks.maybeDistribute.mockResolvedValue(undefined);
  mocks.isReturnToHumanTicket.mockResolvedValue(false);
});

beforeEach(() => {
  mocks.prisma.conversation.findFirst.mockResolvedValue(null);
  mocks.prisma.conversation.create.mockResolvedValue({ ...CONVERSATION, id: "conv-new" });
});

describe("webhook Meta — ticket que voltou de atendimento de pessoa", () => {
  it("return_to_human: ticket sem dono vai à fila humana, 0 turno de IA e 0 1º atendimento", async () => {
    mocks.resolvePostCloseInbound.mockResolvedValue({
      kind: "return_to_human",
      conversation: { id: "conv-old", organizationId: "org-1", channelId: "ch-1", closedAt: new Date(), hasHumanReply: true },
      windowMinutes: 60,
    });

    await processMetaWebhookPayload(textBody("A solicitação foi aberta?"), { metaWebhookEventId: null });

    expect(mocks.maybeDistribute).toHaveBeenCalledWith({
      conversationId: "conv-new",
      contactId: "contact-1",
      assignedToId: null,
      skipAiFirstAttendance: true,
      returnToHuman: true,
    });
    expect(mocks.ensureInboundAiAttendance).not.toHaveBeenCalled();
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
  });

  it("return_to_human_unrouted (org sem rota humana): a IA atende como antes e o evento fica registrado", async () => {
    mocks.resolvePostCloseInbound.mockResolvedValue({
      kind: "return_to_human_unrouted",
      conversation: { id: "conv-old", organizationId: "org-1", channelId: "ch-1", closedAt: new Date(), hasHumanReply: true },
      windowMinutes: 60,
    });

    await processMetaWebhookPayload(textBody("A solicitação foi aberta?"), { metaWebhookEventId: null });

    expect(mocks.maybeDistribute).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-new", skipAiFirstAttendance: false }));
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

  it("return_to_human com rota humana ok: nada muda (sem registro de unrouted)", async () => {
    mocks.resolvePostCloseInbound.mockResolvedValue({
      kind: "return_to_human",
      conversation: { id: "conv-old", organizationId: "org-1", channelId: "ch-1", closedAt: new Date(), hasHumanReply: true },
      windowMinutes: 60,
    });
    await processMetaWebhookPayload(textBody("Oi"), { metaWebhookEventId: null });
    expect(mocks.recordUnrouted).not.toHaveBeenCalled();
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
  });

  it("ticket novo comum (sem pós-encerramento): o turno de IA abre como antes", async () => {
    mocks.resolvePostCloseInbound.mockResolvedValue(null);

    await processMetaWebhookPayload(textBody("Quero saber o preço"), { metaWebhookEventId: null });

    expect(mocks.maybeDistribute).toHaveBeenCalledWith(expect.objectContaining({ skipAiFirstAttendance: false }));
    expect(mocks.ensureInboundAiAttendance).toHaveBeenCalledTimes(1);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "conv-new", channel: "meta", userMessage: "Quero saber o preço" }),
    );
  });

  // 2ª e N-ésima mensagem: o ticket já existe (sem a marca da criação). O estado
  // persistido (`isReturnToHumanTicket`) decide, com ou sem pessoa disponível
  // (assignedToId nulo = fila sem dono; preenchido = pessoa da equipe).
  describe.each([
    ["sem pessoa disponível", null],
    ["com pessoa disponível", "user-humano"],
  ])("mensagens seguintes do mesmo ticket — %s", (_nome, assignedToId) => {
    beforeEach(() => {
      mocks.resolvePostCloseInbound.mockResolvedValue(null);
      mocks.prisma.conversation.findFirst.mockResolvedValue({ ...CONVERSATION, assignedToId });
    });

    it.each([2, 3, 7])("%ia mensagem: retorno ao humano persistido, 0 turno de IA e 0 1º atendimento", async (n) => {
      mocks.isReturnToHumanTicket.mockResolvedValue(true);
      for (let i = 1; i < n; i += 1) await processMetaWebhookPayload(textBody(`msg ${i}`), { metaWebhookEventId: null });
      mocks.ensureInboundAiAttendance.mockClear();
      mocks.onInboundMessageForAi.mockClear();

      await processMetaWebhookPayload(textBody("Alguma novidade?"), { metaWebhookEventId: null });

      expect(mocks.isReturnToHumanTicket).toHaveBeenCalledWith("conv-1");
      expect(mocks.ensureInboundAiAttendance).not.toHaveBeenCalled();
      expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
    });

    it("pessoa assumiu ou prazo expirou (estado persistido falso): a IA volta ao normal", async () => {
      mocks.isReturnToHumanTicket.mockResolvedValue(false);

      await processMetaWebhookPayload(textBody("Quero outra coisa"), { metaWebhookEventId: null });

      expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    });
  });
});
