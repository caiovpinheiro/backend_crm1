/**
 * Ponta a ponta (webhook Meta + automation-context REAL, banco falso): espera
 * PAUSADA vinculada a conversa encerrada por pessoa. Com política "release" o
 * webhook NÃO reabre a conversa velha (zerava o closedAt e a espera nunca
 * parecia velha); com "consume" o legado se mantém. Sem banco/Redis reais.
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
      automationContext: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
      activityEvent: { findFirst: vi.fn() },
      automationLog: { create: vi.fn() },
      $transaction: vi.fn(),
    },
    attendance: vi.fn(),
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
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { automationContext: { findMany: vi.fn() } } }));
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
vi.mock("@/services/attendance-guards", () => ({ getHumanAttendanceForContact: mocks.attendance }));
vi.mock("@/services/automation-executor", () => ({ continueFromStep: vi.fn(async () => {}) }));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingBool: (_k: string, fallback: boolean) => Promise.resolve(fallback),
  getOrgSettingOrDefault: (_k: string, fallback: string) => Promise.resolve(fallback),
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/lib/ai-agents/tabulation-classify-policy", () => ({
  messageHasMedia: () => false,
  isIdleClosingText: () => false,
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
const ARMED_AT = new Date("2026-12-08T10:00:00Z");
const CLOSED_AT = new Date("2026-12-08T10:30:00Z");

let oldConv: Record<string, unknown>;

const NEW_CONV = {
  id: "conv-new",
  status: "OPEN",
  channelId: "ch-1",
  organizationId: "org-1",
  assignedToId: null,
};

function pausedCtx(stepConfig: Record<string, unknown>) {
  return {
    id: "ctx-1",
    organizationId: "org-1",
    automationId: "auto-1",
    contactId: "contact-1",
    currentStepId: "w",
    status: "PAUSED",
    timeoutAt: new Date("2026-12-09T10:00:00Z"),
    variables: { conversationId: "conv-old" },
    createdAt: ARMED_AT,
    updatedAt: ARMED_AT,
    automation: {
      id: "auto-1",
      name: "Fluxo",
      keepRunningOnAgentReply: false,
      steps: [{ id: "w", type: "wait_for_reply", position: 0, config: stepConfig }],
    },
  };
}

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
                  id: `wamid.stale-e2e-${seq}`,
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

const createdMessageConversationIds: string[] = [];

function setup(stepConfig: Record<string, unknown>) {
  const ctx = pausedCtx(stepConfig);
  mocks.prisma.automationContext.findFirst.mockResolvedValue(ctx);
  mocks.prisma.automationContext.findMany.mockResolvedValue([ctx]);
  mocks.prisma.automationContext.findUnique.mockResolvedValue({ id: ctx.id, status: "PAUSED" });
  mocks.prisma.automationContext.update.mockImplementation(async (a: { where: { id: string }; data: object }) => ({
    ...ctx,
    ...a.data,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  createdMessageConversationIds.length = 0;
  oldConv = {
    id: "conv-old",
    status: "RESOLVED",
    channelId: "ch-1",
    organizationId: "org-1",
    assignedToId: null,
    closedAt: CLOSED_AT,
  };
  mocks.prisma.channel.findMany.mockResolvedValue([
    { id: "ch-1", name: "Canal", status: "CONNECTED", phoneNumber: PHONE_NUMBER_ID, config: {} },
  ]);
  mocks.prisma.contact.findFirst.mockResolvedValue(null);
  mocks.prisma.contact.findMany.mockResolvedValue([]);
  mocks.prisma.contact.findUnique.mockResolvedValue({ ...CONTACT, whatsappBsuid: null, whatsappUsername: null });
  mocks.prisma.contact.update.mockResolvedValue({});
  // Conversa vinculada é lida por id; qualquer outra busca (abrir/achar a
  // conversa do contato) devolve a conversa nova.
  mocks.prisma.conversation.findFirst.mockImplementation(async (a: { where?: { id?: string } }) =>
    a?.where?.id === "conv-old" ? { ...oldConv } : NEW_CONV,
  );
  mocks.prisma.conversation.findUnique.mockResolvedValue({ assignedToId: null });
  mocks.prisma.conversation.update.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => {
    if (a.where.id === "conv-old") oldConv = { ...oldConv, ...a.data };
    return {};
  });
  mocks.prisma.message.findFirst.mockResolvedValue(null);
  mocks.prisma.deal.findFirst.mockResolvedValue(null);
  mocks.prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({
      message: {
        findFirst: async () => null,
        create: async (a: { data: { conversationId?: string } }) => {
          if (a?.data?.conversationId) createdMessageConversationIds.push(a.data.conversationId);
          return { id: "msg-1", createdAt: new Date() };
        },
      },
    }),
  );
  mocks.prisma.activityEvent.findFirst.mockResolvedValue({ actorType: "HUMAN" });
  mocks.prisma.automationLog.create.mockResolvedValue({ id: "log-1" });
  mocks.attendance.mockResolvedValue({
    assignedToId: null,
    assigneeType: null,
    humanAttending: false,
    hasHumanReply: false,
  });
  mocks.notifyInboundMessage.mockResolvedValue(undefined);
  mocks.touchInbound.mockResolvedValue(undefined);
  mocks.fireTrigger.mockResolvedValue(undefined);
  mocks.ensureInboundAiAttendance.mockResolvedValue(undefined);
  mocks.maybeDistribute.mockResolvedValue(undefined);
});

const oldConvReopened = () =>
  mocks.prisma.conversation.update.mock.calls.some((c) => (c[0] as { where: { id: string } }).where.id === "conv-old");

describe("webhook Meta x espera PAUSADA de conversa encerrada por pessoa", () => {
  it("staleConversationPolicy=release: não reabre a conversa velha, devolve a espera e segue na conversa atual", async () => {
    setup({ staleConversationPolicy: "release" });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    // Conversa velha continua encerrada (closedAt preservado).
    expect(oldConvReopened()).toBe(false);
    expect(oldConv.closedAt).toEqual(CLOSED_AT);
    // Espera cancelada (released_stale) e desfecho gravado.
    expect(mocks.prisma.automationContext.update).toHaveBeenCalled();
    const logged = mocks.prisma.automationLog.create.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data);
    expect(logged.some((d) => d.status === "INBOUND" && d.message === "released_stale")).toBe(true);
    // A mensagem e o 1º atendimento IA vão para a conversa NOVA.
    expect(createdMessageConversationIds).toEqual(["conv-new"]);
    expect(mocks.ensureInboundAiAttendance).toHaveBeenCalledTimes(2);
    expect(mocks.ensureInboundAiAttendance.mock.calls.every((c) => c[0].conversationId === "conv-new")).toBe(true);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    expect(mocks.onInboundMessageForAi.mock.calls[0][0]).toMatchObject({ conversationId: "conv-new" });
  });

  it("staleConversationPolicy=consume (legado): reabre a conversa vinculada e a espera consome", async () => {
    setup({ staleConversationPolicy: "consume" });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(oldConvReopened()).toBe(true);
    expect(oldConv.closedAt).toBeNull();
    expect(createdMessageConversationIds).toEqual(["conv-old"]);
    const logged = mocks.prisma.automationLog.create.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data);
    expect(logged.some((d) => d.message === "released_stale")).toBe(false);
  });

  it("sem política configurada (padrão do código = consume): legado", async () => {
    setup({});
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(oldConvReopened()).toBe(true);
    expect(createdMessageConversationIds).toEqual(["conv-old"]);
  });

  it("release, mas encerrada pelo robô (não por pessoa): não é velha, reabre como antes", async () => {
    setup({ staleConversationPolicy: "release" });
    mocks.prisma.activityEvent.findFirst.mockResolvedValue({ actorType: "SYSTEM" });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });

    expect(oldConvReopened()).toBe(true);
    expect(createdMessageConversationIds).toEqual(["conv-old"]);
  });
});
