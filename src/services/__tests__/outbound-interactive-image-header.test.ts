/**
 * `sendInteractiveButtonsToConversation` com imagem no cabeçalho (produto).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    messageCreate: vi.fn(),
    messageCount: vi.fn().mockResolvedValue(1),
    messageUpdateMany: vi.fn().mockResolvedValue({ count: 1 }),
    conversationUpdate: vi.fn().mockResolvedValue({}),
    executeRaw: vi.fn().mockResolvedValue(1),
    conversationFindUnique: vi.fn(),
    templateConfigFindFirst: vi.fn().mockResolvedValue(null),
    getConversationLite: vi.fn(),
    reopenResolvedAsNewTicket: vi.fn(),
    requireChannelScope: vi.fn().mockResolvedValue(null as Response | null),
    resolveOutboundChannel: vi.fn(),
    metaConfigured: vi.fn().mockReturnValue(true),
    isBaileysChannel: vi.fn().mockReturnValue(false),
    sendWhatsAppText: vi.fn(),
    getContactWhatsAppTargets: vi.fn().mockResolvedValue({ to: "5511987654321", recipient: undefined }),
    enqueueMetaOutbound: vi.fn(),
    ssePublish: vi.fn(),
    logEvent: vi.fn().mockResolvedValue(undefined),
    cancelActiveContexts: vi.fn().mockResolvedValue(0),
    fireTrigger: vi.fn().mockResolvedValue(undefined),
    cancelPending: vi.fn().mockResolvedValue(undefined),
    createConversationEvent: vi.fn().mockResolvedValue(undefined),
    uploadMedia: vi.fn(),
    sendInteractiveButtons: vi.fn(),
    readStored: vi.fn(),
    assertSafeOutboundUrl: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: {
      create: h.messageCreate,
      count: h.messageCount,
      updateMany: h.messageUpdateMany,
      update: vi.fn().mockResolvedValue({}),
    },
    conversation: { update: h.conversationUpdate, findUnique: h.conversationFindUnique },
    $executeRaw: h.executeRaw,
    whatsAppTemplateConfig: { findFirst: h.templateConfigFindFirst },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: h.ssePublish } }));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingFor: vi.fn().mockResolvedValue(null),
  getOrgSetting: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/authz/resource-policy", () => ({ requireChannelScope: h.requireChannelScope }));
vi.mock("@/lib/contact-whatsapp-target", () => ({
  getContactWhatsAppTargets: h.getContactWhatsAppTargets,
}));
vi.mock("@/lib/meta-whatsapp/client", () => ({
  metaClientFromConfig: () => ({
    configured: h.metaConfigured(),
    uploadMedia: h.uploadMedia,
    sendInteractiveButtons: h.sendInteractiveButtons,
  }),
}));
vi.mock("@/lib/storage/read-for-send", async (orig) => ({
  ...(await orig<typeof import("@/lib/storage/read-for-send")>()),
  readStoredMediaForSend: h.readStored,
}));
vi.mock("@/lib/safe-outbound-url", () => ({ assertSafeOutboundUrl: h.assertSafeOutboundUrl }));
vi.mock("@/lib/queue", () => ({ enqueueMetaOutbound: h.enqueueMetaOutbound }));
vi.mock("@/lib/outbound-channel", () => ({ resolveOutboundChannel: h.resolveOutboundChannel }));
vi.mock("@/lib/send-whatsapp", () => ({
  sendWhatsAppText: h.sendWhatsAppText,
  isBaileysChannel: h.isBaileysChannel,
}));
vi.mock("@/lib/whatsapp-outbound-template-label", () => ({
  buildOutboundTemplateMessageContent: (name: string) => `[template] ${name}`,
}));
vi.mock("@/lib/human-actor-name", () => ({
  formatHumanActorDisplayName: (n?: string | null, e?: string | null) => n ?? e ?? null,
}));
vi.mock("@/services/activity-log", () => ({ logEvent: h.logEvent }));
vi.mock("@/services/automation-context", () => ({
  cancelActiveContextsForContactIfAny: h.cancelActiveContexts,
}));
vi.mock("@/services/whatsapp-flow-definitions", () => ({
  getPublishedFlowForSend: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/services/conversation-events", () => ({
  createConversationEvent: h.createConversationEvent,
}));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: h.fireTrigger,
  buildMessageTriggerData: (d: unknown) => d,
}));
vi.mock("@/services/conversations", () => ({
  getConversationLite: h.getConversationLite,
  reopenResolvedAsNewTicket: h.reopenResolvedAsNewTicket,
}));
vi.mock("@/services/scheduled-messages", () => ({
  cancelPendingForConversation: h.cancelPending,
}));

import { HUMAN_OUTBOUND_REPLY_MARK } from "@/lib/conversation-reply-marking";
import { runWithContext } from "@/lib/request-context";
import { sendInteractiveButtonsToConversation } from "@/services/outbound-messaging";

const ORG = "org-a";
/** `createdAt` da mensagem gravada — vira `conversations.lastMessageAt` no mesmo update. */
const MESSAGE_CREATED_AT = new Date("2026-09-30T10:00:00Z");
const ACTOR = { id: "user-1", name: "Ana", email: "ana@x.com", role: "MEMBER", organizationId: ORG };

const CHANNEL = {
  id: "ch-1",
  provider: "META_CLOUD",
  config: { accessToken: "t", phoneNumberId: "p" },
  name: "Principal",
  phoneNumber: "+5511999990000",
  type: "WHATSAPP",
  status: "CONNECTED",
};

function convLite(over: Record<string, unknown> = {}) {
  return {
    id: "conv-1",
    externalId: null,
    contactId: "contact-1",
    status: "OPEN",
    channel: "whatsapp",
    channelId: "ch-1",
    waJid: null,
    organizationId: ORG,
    number: 10,
    createdAt: new Date("2026-09-30T09:00:00Z"),
    lastInboundAt: new Date("2026-09-30T09:30:00Z"),
    assignedToId: null,
    assignedTo: null,
    pinnedNoteId: null,
    channelRef: { ...CHANNEL },
    ...over,
  };
}

function withOrg<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  return runWithContext(
    { organizationId: orgId, userId: "user-1", isSuperAdmin: false },
    fn,
  ) as Promise<T>;
}

function createdMessageData(): Record<string, unknown> {
  return (h.messageCreate.mock.calls[0]![0] as { data: Record<string, unknown> }).data;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getConversationLite.mockResolvedValue(convLite());
  h.resolveOutboundChannel.mockImplementation(
    async (args: { conv: { channelRef: unknown; channelId: string | null } }) => ({
      ok: true,
      channelRef: args.conv.channelRef,
      channelId: args.conv.channelId,
    }),
  );
  h.requireChannelScope.mockResolvedValue(null);
  h.metaConfigured.mockReturnValue(true);
  h.isBaileysChannel.mockReturnValue(false);
  h.messageCreate.mockImplementation(async (args: { data: Record<string, unknown> }) => ({
    id: "msg-1",
    createdAt: MESSAGE_CREATED_AT,
    ...args.data,
  }));
  h.sendInteractiveButtons.mockResolvedValue({ messages: [{ id: "wamid.9" }] });
  h.uploadMedia.mockResolvedValue("m1");
  h.readStored.mockResolvedValue({ buffer: Buffer.from("img"), mimeType: "image/jpeg", fileName: "a.jpg" });
  h.assertSafeOutboundUrl.mockResolvedValue(undefined);
});

const base = {
  conversationId: "conv-1",
  actor: ACTOR,
  body: "Curso X",
  buttons: [{ id: "b1", title: "Quero" }],
};

describe("sendInteractiveButtonsToConversation — imagem no cabeçalho", () => {
  it("sobe a imagem e envia { imageMediaId }, gravando a URL como mídia", async () => {
    const out = await withOrg(ORG, () =>
      sendInteractiveButtonsToConversation({ ...base, headerImageUrl: "/api/storage/org-a/attachments/a.jpg" }),
    );
    expect(out.ok).toBe(true);
    expect(h.readStored).toHaveBeenCalledWith("/api/storage/org-a/attachments/a.jpg");
    expect(h.uploadMedia).toHaveBeenCalledWith(expect.any(Buffer), "image/jpeg", "a.jpg");
    expect(h.sendInteractiveButtons.mock.calls[0]![3]).toEqual({ imageMediaId: "m1" });
    expect(createdMessageData().mediaUrl).toBe("/api/storage/org-a/attachments/a.jpg");
  });

  it("falha ao ler a imagem: envia sem cabeçalho e retorna ok", async () => {
    h.readStored.mockRejectedValue(new Error("boom"));
    const out = await withOrg(ORG, () =>
      sendInteractiveButtonsToConversation({ ...base, headerImageUrl: "/api/storage/org-a/attachments/a.jpg" }),
    );
    expect(out.ok).toBe(true);
    expect(h.uploadMedia).not.toHaveBeenCalled();
    expect(h.sendInteractiveButtons.mock.calls[0]![3]).toBeUndefined();
    expect(createdMessageData()).not.toHaveProperty("mediaUrl");
  });

  it("imagem de outra org: não lê nem sobe, envia sem cabeçalho e retorna ok", async () => {
    const out = await withOrg(ORG, () =>
      sendInteractiveButtonsToConversation({ ...base, headerImageUrl: "/api/storage/org-b/attachments/a.jpg" }),
    );
    expect(out.ok).toBe(true);
    expect(h.readStored).not.toHaveBeenCalled();
    expect(h.uploadMedia).not.toHaveBeenCalled();
    expect(h.sendInteractiveButtons.mock.calls[0]![3]).toBeUndefined();
  });

  it("imagem https externa segura: envia { imageLink } sem ler/subir, gravando a URL como mídia", async () => {
    const url = "https://cdn.example.com/produtos/p.jpg";
    const out = await withOrg(ORG, () => sendInteractiveButtonsToConversation({ ...base, headerImageUrl: url }));
    expect(out.ok).toBe(true);
    expect(h.assertSafeOutboundUrl).toHaveBeenCalledWith(url);
    expect(h.readStored).not.toHaveBeenCalled();
    expect(h.uploadMedia).not.toHaveBeenCalled();
    expect(h.sendInteractiveButtons.mock.calls[0]![3]).toEqual({ imageLink: url });
    expect(createdMessageData().mediaUrl).toBe(url);
  });

  it("imagem https externa bloqueada (SSRF): envia sem cabeçalho e retorna ok", async () => {
    h.assertSafeOutboundUrl.mockRejectedValue(new Error("webhook: destino interno/privado bloqueado"));
    const out = await withOrg(ORG, () =>
      sendInteractiveButtonsToConversation({ ...base, headerImageUrl: "https://intranet.example.com/p.jpg" }),
    );
    expect(out.ok).toBe(true);
    expect(h.sendInteractiveButtons.mock.calls[0]![3]).toBeUndefined();
    expect(createdMessageData()).not.toHaveProperty("mediaUrl");
  });

  it("imagem http (não https) externa: envia sem cabeçalho", async () => {
    const out = await withOrg(ORG, () =>
      sendInteractiveButtonsToConversation({ ...base, headerImageUrl: "http://cdn.example.com/p.jpg" }),
    );
    expect(out.ok).toBe(true);
    expect(h.assertSafeOutboundUrl).not.toHaveBeenCalled();
    expect(h.sendInteractiveButtons.mock.calls[0]![3]).toBeUndefined();
  });

  it("storage de outra org em URL absoluta https continua rejeitado (não vira link)", async () => {
    const out = await withOrg(ORG, () =>
      sendInteractiveButtonsToConversation({
        ...base,
        headerImageUrl: "https://crm.example.com/api/storage/org-b/attachments/a.jpg",
      }),
    );
    expect(out.ok).toBe(true);
    expect(h.assertSafeOutboundUrl).not.toHaveBeenCalled();
    expect(h.readStored).not.toHaveBeenCalled();
    expect(h.sendInteractiveButtons.mock.calls[0]![3]).toBeUndefined();
  });
});
