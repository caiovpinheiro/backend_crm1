/**
 * Lacuna de cobertura (incidente 10/12): contrato do webhook Meta entre o
 * salesbot (automação), o gatilho `message_received` e o agente de IA, para
 * mensagem de TEXTO. Só `replied: true` cala a IA; `handled: true` sem
 * resposta cala o gatilho mas NÃO a IA. Falha no salesbot ou no 1º
 * atendimento não pode calar a IA. Sem banco/Redis: tudo mockado.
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
    recordSkip: vi.fn(),
    prismaBase: {} as Record<string, unknown>,
    resolveAgent: vi.fn(),
    idleSkip: vi.fn(),
    contactAllowed: vi.fn(),
  };
});



vi.mock("next/server", () => ({ NextResponse: { json: (b: unknown) => b } }));
vi.mock("@prisma/client", () => ({ Prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => mocks.logger }));
vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: mocks.prismaBase }));
vi.mock("@/services/ai-v2/agent-resolver", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveV2AgentForConversation: mocks.resolveAgent,
}));
vi.mock("@/services/ai/idle-inbound", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  shouldSkipNewAiForIdleInbound: mocks.idleSkip,
}));
vi.mock("@/services/ai/phone-allowlist", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isContactAllowedForAi: mocks.contactAllowed,
}));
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
  isAiAttendanceEnabled: async () => true,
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
}));

import { processMetaWebhookPayload } from "@/lib/meta-webhook/handler";
import { resetAutomationPrecedenceCache } from "@/services/ai/automation-precedence";

const PHONE_NUMBER_ID = "pn-1";
const CONTACT = { id: "contact-1", name: "Maria", phone: "5511999990000" };
const CONVERSATION = {
  id: "conv-1",
  status: "OPEN",
  channelId: "ch-1",
  organizationId: "org-1",
  assignedToId: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  resetAutomationPrecedenceCache();
  delete mocks.prismaBase.organizationSetting;
  delete mocks.prismaBase.automationStep;
  delete mocks.prismaBase.aIAgentConfig;
  mocks.resolveAgent.mockResolvedValue({ userId: "ai-1", agentConfigId: "cfg-1", wasAssigned: false });
  mocks.idleSkip.mockResolvedValue(false);
  mocks.contactAllowed.mockResolvedValue(true);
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
});

let tseq = 0;
function textBody(text = "quero saber mais") {
  tseq += 1;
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
              contacts: [{ wa_id: CONTACT.phone, profile: { name: "Cliente Teste" } }],
              messages: [
                {
                  id: `wamid.gap-text-${tseq}`,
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

const firedMessageReceived = () =>
  mocks.fireTrigger.mock.calls.filter((c) => c[0] === "message_received").length;

describe("webhook Meta — texto: quem fala depois do salesbot", () => {
  it("automação não consumiu (handled=false, replied=false): gatilho message_received e IA rodam", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({ handled: false, replied: false });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(firedMessageReceived()).toBe(1);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("automação tratou sem responder (handled=true, replied=false): gatilho calado, IA ainda roda", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({ handled: true, replied: false });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(firedMessageReceived()).toBe(0);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("automação respondeu (replied=true): nem gatilho nem IA", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({ handled: true, replied: true });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(firedMessageReceived()).toBe(0);
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
  });

  it("espera consumida pelo fluxo (replied=true): exatamente [automation_replied] em ai_inbound_skips", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({ handled: true, replied: true });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.recordSkip.mock.calls.map((c) => c[0].reason)).toEqual(["automation_replied"]);
  });

  it("fluxo consumiu mas ficou calado (keptSilent): grava automation_consumed_silent, nunca automation_replied", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({ handled: true, replied: true, keptSilent: true });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.recordSkip.mock.calls.map((c) => c[0].reason)).toEqual(["automation_consumed_silent"]);
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
  });

  it("skip silencioso grava automationId e contextId no detail (a soltura só espera esse contexto)", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({
      handled: true,
      replied: true,
      keptSilent: true,
      automationId: "au-1",
      contextId: "cx-1",
    });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.recordSkip.mock.calls[0][0].detail).toMatchObject({ automationId: "au-1", contextId: "cx-1" });
    expect(mocks.recordSkip.mock.calls[0][0].alwaysRecord).toBe(true);
  });

  it("espera solta e a IA faz o turno: 0 linhas em ai_inbound_skips", async () => {
    mocks.processSalesbotMessage.mockResolvedValue({ handled: false, replied: false });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    expect(mocks.recordSkip).not.toHaveBeenCalled();
  });

  it("salesbot lança erro: a mensagem não fica sem IA nem sem gatilho", async () => {
    mocks.processSalesbotMessage.mockRejectedValue(new Error("falha simulada"));
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(firedMessageReceived()).toBe(1);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("1º atendimento (ensureInboundAiAttendance) lança erro: salesbot e IA seguem", async () => {
    mocks.ensureInboundAiAttendance.mockRejectedValue(new Error("falha simulada"));
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.processSalesbotMessage).toHaveBeenCalledTimes(1);
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("1º atendimento roda ANTES do salesbot e a IA agenda DEPOIS dele", async () => {
    const order: string[] = [];
    mocks.ensureInboundAiAttendance.mockImplementation(async () => void order.push("1o-atendimento"));
    mocks.processSalesbotMessage.mockImplementation(async () => {
      order.push("salesbot");
      return { handled: false, replied: false };
    });
    mocks.onInboundMessageForAi.mockImplementation(() => void order.push("ia"));
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(order).toEqual(["1o-atendimento", "salesbot", "ia"]);
  });

  it("falha no gatilho message_received não impede a IA", async () => {
    mocks.fireTrigger.mockRejectedValue(new Error("falha simulada"));
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });
});

function setPrecedence(mode: string | null, automationSends = true) {
  mocks.prismaBase.organizationSetting = {
    findFirst: vi.fn(async () => (mode ? { value: mode } : null)),
  };
  mocks.prismaBase.automationStep = { findMany: vi.fn(async () => (automationSends ? [{ type: "send_whatsapp_message" }] : [{ type: "add_tag" }])) };
  mocks.prismaBase.aIAgentConfig = { findUnique: vi.fn(async () => ({ simpleConfig: { name: "x", autonomyMode: "auto" } })) };
}

describe("webhook Meta — precedência IA x automação (ai.automationPrecedence)", () => {
  it("sem configuração: idêntico ao atual (gatilho sem política, IA roda, nenhuma consulta de elegibilidade)", async () => {
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger).toHaveBeenCalledTimes(1);
    expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    expect(mocks.recordSkip).not.toHaveBeenCalled();
    expect(mocks.resolveAgent).not.toHaveBeenCalled();
  });

  it("valor 'both' explícito e valor inválido: iguais ao padrão", async () => {
    for (const v of ["both", "qualquer_coisa"]) {
      vi.clearAllMocks();
      resetAutomationPrecedenceCache();
      setPrecedence(v);
      mocks.fireTrigger.mockResolvedValue({ enqueued: 1, sendingEnqueued: 1, suppressedSending: 0 });
      await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
      expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
      expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    }
  });

  it("ai_first com IA elegível: gatilho recebe política suppress e a IA roda", async () => {
    setPrecedence("ai_first");
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).toMatchObject({ sendingPolicy: "suppress" });
    expect(mocks.resolveAgent).toHaveBeenCalledWith("conv-1", { dryRun: true });
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("ai_first com agente em modo sugestão (rascunho): a automação dispara, ninguém fica sem resposta", async () => {
    setPrecedence("ai_first");
    mocks.prismaBase.aIAgentConfig = { findUnique: vi.fn(async () => ({ simpleConfig: { autonomyMode: "suggest" } })) };
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
  });

  it("ai_first sem agente de IA para a conversa: automações disparam normalmente (alguém responde)", async () => {
    setPrecedence("ai_first");
    mocks.resolveAgent.mockResolvedValue(null);
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
  });

  it("ai_first com agente só de aviso de fila: automações disparam", async () => {
    setPrecedence("ai_first");
    mocks.resolveAgent.mockResolvedValue({ userId: "ai-1", agentConfigId: "cfg-1", wasAssigned: false, queueOnly: true });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
  });

  it("ai_first com contato fora da lista de teste ou mensagem ociosa: automações disparam", async () => {
    setPrecedence("ai_first");
    mocks.contactAllowed.mockResolvedValue(false);
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
    vi.clearAllMocks();
    resetAutomationPrecedenceCache();
    setPrecedence("ai_first");
    mocks.contactAllowed.mockResolvedValue(true);
    mocks.idleSkip.mockResolvedValue(true);
    await processMetaWebhookPayload(textBody("ok"), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
  });

  it("ai_first: erro ao consultar a elegibilidade não cala a automação", async () => {
    setPrecedence("ai_first");
    mocks.resolveAgent.mockRejectedValue(new Error("falha simulada"));
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("automation_first com automação de envio disparada: IA não abre turno e o motivo fica registrado", async () => {
    setPrecedence("automation_first");
    mocks.fireTrigger.mockResolvedValue({ enqueued: 1, sendingEnqueued: 1, suppressedSending: 0 });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).toMatchObject({ sendingPolicy: "detect" });
    expect(mocks.onInboundMessageForAi).not.toHaveBeenCalled();
    expect(mocks.recordSkip.mock.calls.map((c) => c[0].reason)).toEqual(["automation_precedence"]);
    const rec = JSON.stringify(mocks.recordSkip.mock.calls);
    expect(rec).not.toContain("quero saber mais");
  });

  it("automation_first com automação só de etiqueta (sem envio): IA responde", async () => {
    setPrecedence("automation_first");
    mocks.fireTrigger.mockResolvedValue({ enqueued: 1, sendingEnqueued: 0, suppressedSending: 0 });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
    expect(mocks.recordSkip).not.toHaveBeenCalled();
  });

  it("automation_first sem automação casada: IA responde", async () => {
    setPrecedence("automation_first");
    mocks.fireTrigger.mockResolvedValue({ enqueued: 0, sendingEnqueued: 0, suppressedSending: 0 });
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("automation_first com falha no gatilho: IA responde (ninguém fica sem resposta)", async () => {
    setPrecedence("automation_first");
    mocks.fireTrigger.mockRejectedValue(new Error("falha simulada"));
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });

  it("falha ao ler a política: comportamento atual", async () => {
    mocks.prismaBase.organizationSetting = { findFirst: vi.fn(async () => { throw new Error("falha simulada"); }) };
    await processMetaWebhookPayload(textBody(), { metaWebhookEventId: null });
    expect(mocks.fireTrigger.mock.calls[0][1]).not.toHaveProperty("sendingPolicy");
    expect(mocks.onInboundMessageForAi).toHaveBeenCalledTimes(1);
  });
});
