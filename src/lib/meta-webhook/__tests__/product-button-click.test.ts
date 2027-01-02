/**
 * Webhook Meta (WhatsApp): clique em botão da mensagem de produto
 * (`pm:<botão>:<produto>:<negócio>`) é gravado e notificado como qualquer
 * inbound, mas só aciona `handleProductButtonClick` — nunca IA, salesbot
 * (nem retomada de automação pausada), `message_received` ou turno do agente.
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
    noteCardButtonFailure: vi.fn(),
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
    agentReplies: vi.fn(),
    recordSkip: vi.fn(),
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
vi.mock("@/services/ai-v2/card-button-reply", () => ({ agentRepliesAfterProductButton: mocks.agentReplies }));
vi.mock("@/services/ai-v2/inbound-skip", () => ({ recordAiInboundSkip: mocks.recordSkip }));
vi.mock("@/services/post-close-return", () => ({
  resolvePostCloseInbound: async () => null,
  isReturnToHumanTicket: async () => false,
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
  noteCardButtonFailure: mocks.noteCardButtonFailure,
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
function interactiveBody(replyId: string, kind: "button_reply" | "list_reply" = "button_reply") {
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
                  id: `wamid.pm-test-${seq}`,
                  from: CONTACT.phone,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "interactive",
                  interactive: {
                    type: kind,
                    [kind]: { id: replyId, title: "Ver grade curricular" },
                  },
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
  mocks.agentReplies.mockResolvedValue(false);
});

describe("webhook Meta — clique em botão de produto (pm:)", () => {
  it("grava, conta não lida, publica e notifica; chama handleProductButtonClick e pula IA/automação/gatilho", async () => {
    await processMetaWebhookPayload(interactiveBody("pm:b1:p1:d1"), { metaWebhookEventId: null });

    // Persistência e efeitos de inbound normais continuam.
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(1);
    const unreadUpdate = mocks.prisma.conversation.update.mock.calls.find(
      (c) => (c[0] as { data?: { unreadCount?: unknown } }).data?.unreadCount,
    );
    expect(unreadUpdate?.[0]).toMatchObject({
      where: { id: "conv-1" },
      data: { unreadCount: { increment: 1 } },
    });
    expect(mocks.touchInbound).toHaveBeenCalledTimes(1);
    expect(mocks.publishNewMessage).toHaveBeenCalledTimes(1);
    expect(mocks.notifyInboundMessage).toHaveBeenCalledTimes(1);

    // Ação do botão.
    expect(mocks.handleProductButtonClick).toHaveBeenCalledTimes(1);
    expect(mocks.handleProductButtonClick).toHaveBeenCalledWith({
      organizationId: "org-1",
      conversationId: "conv-1",
      contactId: "contact-1",
      replyId: "pm:b1:p1:d1",
      buttonTitle: "Ver grade curricular",
    });

    // Nada de IA, salesbot, gatilho ou agente.
    expect(mocks.ensureInboundAiAttendance).not.toHaveBeenCalled();
    expect(mocks.processSalesbotMessage).not.toHaveBeenCalled();
    expect(mocks.fireTrigger).not.toHaveBeenCalledWith("message_received", expect.anything());
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
  });

  describe("opção do agente: responder depois do documento do botão", () => {
    const click = (r: unknown) => mocks.handleProductButtonClick.mockResolvedValue(r);
    const run = () => processMetaWebhookPayload(interactiveBody("pm:b1:p1:d1"), { metaWebhookEventId: null });
    const expectSkipped = () => {
      expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
      expect(mocks.recordSkip).toHaveBeenCalledTimes(1);
      expect(mocks.recordSkip.mock.calls[0][0]).toMatchObject({ messageId: "msg-1", reason: "product_button" });
    };

    it("ligada: depois do documento, o clique vira um turno do agente e nenhum skip é gravado", async () => {
      const order: string[] = [];
      mocks.agentReplies.mockResolvedValue(true);
      mocks.handleProductButtonClick.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 5));
        order.push("documento");
        return { handled: true, actionsRun: ["grade"], errors: [], documentSent: true };
      });
      mocks.onInboundMessageForAi.mockImplementationOnce(() => { order.push("turno"); });
      await run();
      expect(order).toEqual(["documento", "turno"]);
      expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
      expect(mocks.onInboundMessageForAi).toHaveBeenCalledWith({
        organizationId: "org-1",
        conversationId: "conv-1",
        contactId: "contact-1",
        messageId: "msg-1",
        userMessage: expect.stringContaining("Ver grade curricular"),
        channel: "meta",
      });
      expect(mocks.recordSkip).not.toHaveBeenCalled();
      expect(mocks.fireTrigger).not.toHaveBeenCalledWith("message_received", expect.anything());
      expect(mocks.processSalesbotMessage).not.toHaveBeenCalled();
    });

    it("nada saiu pelo toque: grava o fato e só então abre o turno do agente", async () => {
      const order: string[] = [];
      const failure = { buttonLabel: "Ver", productName: "Item X", document: true, unconfirmed: false };
      mocks.agentReplies.mockResolvedValue(true);
      click({ handled: true, actionsRun: [], errors: ["grade: falhou"], failure });
      mocks.noteCardButtonFailure.mockImplementationOnce(async () => { order.push("fato"); });
      mocks.onInboundMessageForAi.mockImplementationOnce(() => { order.push("turno"); });
      await run();
      expect(order).toEqual(["fato", "turno"]);
      expect(mocks.noteCardButtonFailure).toHaveBeenCalledWith({ organizationId: "org-1", conversationId: "conv-1", failure });
      expect(mocks.recordSkip).not.toHaveBeenCalled();
    });

    it("nada saiu e não há agente que responda: como antes, sem nota", async () => {
      click({ handled: true, actionsRun: [], errors: [], failure: { buttonLabel: "Ver", productName: "", document: false, unconfirmed: false } });
      await run();
      expect(mocks.noteCardButtonFailure).not.toHaveBeenCalled();
      expectSkipped();
    });

    it("desligada: skip product_button, agente não chamado", async () => {
      click({ handled: true, actionsRun: ["grade"], errors: [], documentSent: true });
      await run();
      expect(mocks.agentReplies).toHaveBeenCalledWith("conv-1");
      expectSkipped();
    });

    it("ligada, com automação do contato em espera (ou sem conseguir saber): não abre turno", async () => {
      mocks.agentReplies.mockResolvedValue(true);
      click({ handled: true, actionsRun: ["grade"], errors: [], documentSent: true });
      mocks.contactHasPausedAutomation.mockResolvedValue(true);
      await run();
      expect(mocks.contactHasPausedAutomation).toHaveBeenCalledWith("contact-1");
      expectSkipped();
      mocks.recordSkip.mockClear();
      mocks.contactHasPausedAutomation.mockRejectedValue(new Error("banco"));
      await run();
      expectSkipped();
    });

    it("ligada, mas o botão é de ação customizada, o envio falhou ou o clique deu erro: comportamento de sempre", async () => {
      mocks.agentReplies.mockResolvedValue(true);
      for (const r of [
        { handled: true, actionsRun: ["move_queue", "add_tag"], errors: [] },
        { handled: true, actionsRun: [], errors: ["grade: falhou"] },
        { handled: true, actionsRun: ["grade"], errors: [] }, // aviso de indisponível, sem documento
        { handled: false, actionsRun: [], errors: [] },
      ]) {
        mocks.recordSkip.mockClear();
        click(r);
        await run();
        expectSkipped();
      }
      mocks.recordSkip.mockClear();
      mocks.handleProductButtonClick.mockRejectedValue(new Error("x"));
      await run();
      expectSkipped();
    });
  });

  it("automação pausada em outro canal: não é retomada nem reaberta; clique vai ao ticket do canal que recebeu", async () => {
    mocks.contactHasPausedAutomation.mockResolvedValue(true);
    mocks.pausedAutomationConversationId.mockResolvedValue("conv-paused");
    mocks.prisma.conversation.findFirst.mockImplementation(
      async (args: { where?: { id?: string } }) =>
        args?.where?.id === "conv-paused"
          ? { ...CONVERSATION, id: "conv-paused", channelId: "ch-other", status: "RESOLVED" }
          : CONVERSATION,
    );

    await processMetaWebhookPayload(interactiveBody("pm:b1:p1:d1"), { metaWebhookEventId: null });

    expect(mocks.handleProductButtonClick).toHaveBeenCalledTimes(1);
    expect(mocks.handleProductButtonClick.mock.calls[0][0]).toMatchObject({
      conversationId: "conv-1",
    });
    expect(
      mocks.prisma.conversation.update.mock.calls.some(
        (c) => (c[0] as { where?: { id?: string } }).where?.id === "conv-paused",
      ),
    ).toBe(false);
    expect(mocks.processSalesbotMessage).not.toHaveBeenCalled();
    expect(mocks.ensureInboundAiAttendance).not.toHaveBeenCalled();
    expect(mocks.fireTrigger).not.toHaveBeenCalledWith("message_received", expect.anything());
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
  });

  it("distribuição adiada roda depois do clique", async () => {
    mocks.contactHasPausedAutomation.mockResolvedValue(true);
    const order: string[] = [];
    mocks.handleProductButtonClick.mockImplementation(async () => {
      order.push("click");
      return { handled: true, actionsRun: [], errors: [] };
    });
    mocks.maybeDistribute.mockImplementation(async () => {
      order.push("distribute");
    });

    await processMetaWebhookPayload(interactiveBody("pm:b1:p1:d1"), { metaWebhookEventId: null });

    expect(order).toEqual(["click", "distribute"]);
    expect(mocks.maybeDistribute).toHaveBeenCalledTimes(1);
    expect(mocks.maybeDistribute).toHaveBeenCalledWith({
      conversationId: "conv-1",
      contactId: "contact-1",
      assignedToId: null,
      skipAiFirstAttendance: true,
    });
  });

  describe("ticket encerrado (RESOLVED): clique abre ticket novo", () => {
    const CREATED = { ...CONVERSATION, id: "conv-new" };
    beforeEach(() => {
      // Nenhum ticket ativo no canal (o anterior está RESOLVED) → cria um novo.
      mocks.prisma.conversation.findFirst.mockResolvedValue(null);
      mocks.prisma.conversation.create.mockResolvedValue(CREATED);
    });

    it("sem conversation_created nem 1º atendimento IA; distribuição humana roda depois do clique", async () => {
      const order: string[] = [];
      mocks.handleProductButtonClick.mockImplementation(async () => {
        order.push("click");
        return { handled: true, actionsRun: ["grade"], errors: [] };
      });
      mocks.maybeDistribute.mockImplementation(async () => {
        order.push("distribute");
      });

      await processMetaWebhookPayload(interactiveBody("pm:b1:p1:d1"), { metaWebhookEventId: null });

      expect(mocks.prisma.conversation.create).toHaveBeenCalledTimes(1);
      expect(mocks.emitConversationCreated).not.toHaveBeenCalled();
      expect(mocks.ensureInboundAiAttendance).not.toHaveBeenCalled();
      expect(mocks.handleProductButtonClick).toHaveBeenCalledTimes(1);
      expect(mocks.handleProductButtonClick.mock.calls[0][0]).toMatchObject({ conversationId: "conv-new" });
      expect(order).toEqual(["click", "distribute"]);
      expect(mocks.maybeDistribute).toHaveBeenCalledTimes(1);
      expect(mocks.maybeDistribute).toHaveBeenCalledWith({
        conversationId: "conv-new",
        contactId: "contact-1",
        assignedToId: null,
        skipAiFirstAttendance: true,
      });
    });

    it("botão com move_queue já distribuiu: não distribui de novo depois do clique", async () => {
      mocks.handleProductButtonClick.mockResolvedValue({ handled: true, actionsRun: ["move_queue"], errors: [] });

      await processMetaWebhookPayload(interactiveBody("pm:b1:p1:d1"), { metaWebhookEventId: null });

      expect(mocks.emitConversationCreated).not.toHaveBeenCalled();
      expect(mocks.maybeDistribute).not.toHaveBeenCalled();
    });

    it("mensagem comum (não pm:) segue o caminho antigo: distribui na criação e emite conversation_created", async () => {
      await processMetaWebhookPayload(interactiveBody("auto_1"), { metaWebhookEventId: null });

      expect(mocks.handleProductButtonClick).not.toHaveBeenCalled();
      expect(mocks.maybeDistribute).toHaveBeenCalledTimes(1);
      expect(mocks.maybeDistribute).toHaveBeenCalledWith({
        conversationId: "conv-new",
        contactId: "contact-1",
        assignedToId: null,
        skipAiFirstAttendance: false,
        returnToHuman: false,
      });
      expect(mocks.emitConversationCreated).toHaveBeenCalledTimes(1);
      expect(mocks.emitConversationCreated.mock.calls[0][0]).toMatchObject({
        conversationId: "conv-new",
        source: "inbound_meta",
      });
      expect(mocks.ensureInboundAiAttendance).toHaveBeenCalledTimes(1);
    });
  });

  it("quick-reply de template (type button) com payload pm: não é interceptado", async () => {
    const body = interactiveBody("x");
    const msg = body.entry[0].changes[0].value.messages[0] as Record<string, unknown>;
    msg.type = "button";
    delete msg.interactive;
    msg.button = { payload: "pm:a:b:c", text: "Ver" };

    await processMetaWebhookPayload(body, { metaWebhookEventId: null });

    expect(mocks.handleProductButtonClick).not.toHaveBeenCalled();
    expect(mocks.processSalesbotMessage).toHaveBeenCalledTimes(1);
  });

  it("list_reply com id pm: não é interceptado", async () => {
    await processMetaWebhookPayload(interactiveBody("pm:a:b:c", "list_reply"), {
      metaWebhookEventId: null,
    });
    expect(mocks.handleProductButtonClick).not.toHaveBeenCalled();
  });

  it("falha em handleProductButtonClick não derruba o processamento do webhook", async () => {
    mocks.handleProductButtonClick.mockRejectedValue(new Error("boom"));

    await expect(
      processMetaWebhookPayload(interactiveBody("pm:b1:p1:d1"), { metaWebhookEventId: null }),
    ).resolves.toBeDefined();

    expect(mocks.handleProductButtonClick).toHaveBeenCalledTimes(1);
    expect(mocks.processSalesbotMessage).not.toHaveBeenCalled();
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
  });

  it("id de botão que não é pm: (automação) segue o fluxo atual", async () => {
    await processMetaWebhookPayload(interactiveBody("auto_1"), { metaWebhookEventId: null });

    expect(mocks.handleProductButtonClick).not.toHaveBeenCalled();
    expect(mocks.processSalesbotMessage).toHaveBeenCalledTimes(1);
    expect(mocks.processSalesbotMessage.mock.calls[0][2]).toMatchObject({
      interactiveId: "auto_1",
    });
    expect(mocks.fireTrigger).toHaveBeenCalledWith("message_received", expect.anything());
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("pm: malformado (partes faltando) não é interceptado", async () => {
    await processMetaWebhookPayload(interactiveBody("pm:b1:p1"), { metaWebhookEventId: null });

    expect(mocks.handleProductButtonClick).not.toHaveBeenCalled();
    expect(mocks.processSalesbotMessage).toHaveBeenCalledTimes(1);
  });
});
