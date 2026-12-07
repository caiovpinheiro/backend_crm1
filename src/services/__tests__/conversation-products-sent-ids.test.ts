import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    product: { findMany: vi.fn() },
    message: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    conversation: { update: vi.fn() },
  },
  client: {
    configured: true,
    findCatalogProductByRetailerId: vi.fn(),
    sendCatalogProduct: vi.fn(),
    sendCatalogProductList: vi.fn(),
  },
  format: "catalog_product" as string,
}));

vi.mock("@/lib/authz/resource-policy", () => ({ requireChannelScope: async () => null }));
vi.mock("@/lib/contact-whatsapp-target", () => ({
  getContactWhatsAppTargets: async () => ({ to: "5511", recipient: undefined }),
}));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: async () => undefined }));
vi.mock("@/lib/meta-whatsapp/client", () => ({
  formatMetaSendError: (e: unknown) => String(e),
  metaClientFromConfig: () => m.client,
}));
vi.mock("@/services/meta-catalog", () => ({ publishProductToMetaCatalog: vi.fn() }));
vi.mock("@/lib/org-settings", () => ({ getOrgSetting: async () => "meta" }));
vi.mock("@/lib/prisma", () => ({ prisma: m.prisma }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/product-whatsapp-send-mode", () => ({
  parseProductWhatsAppSendMode: () => "meta",
  PRODUCT_WHATSAPP_SEND_MODE_KEY: "k",
  resolveProductSendFormat: () => ({ needsChoice: false, format: m.format }),
}));
vi.mock("@/lib/send-whatsapp", () => ({ isBaileysChannel: () => false }));
vi.mock("@/lib/realtime-events", () => ({ publishOutboundNewMessage: vi.fn() }));
vi.mock("@/lib/outbound-channel", () => ({
  resolveOutboundChannel: async () => ({
    ok: true,
    channelRef: { id: "ch1", status: "CONNECTED", config: {} },
    channelId: "ch1",
  }),
}));
vi.mock("@/services/activity-log", () => ({ logEvent: vi.fn() }));
vi.mock("@/services/automation-context", () => ({ cancelActiveContextsForContactIfAny: async () => undefined }));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: async () => undefined,
  buildMessageTriggerData: () => ({}),
}));
vi.mock("@/services/conversations", () => ({
  getConversationLite: async () => ({
    id: "c1",
    status: "OPEN",
    channel: "whatsapp",
    channelId: "ch1",
    contactId: "ct1",
    organizationId: "o1",
    channelRef: { id: "ch1", status: "CONNECTED", config: {} },
  }),
  reopenResolvedAsNewTicket: vi.fn(),
}));
vi.mock("@/services/scheduled-messages", () => ({ cancelPendingForConversation: async () => undefined }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageChange: vi.fn() }));

import { sendProductsToConversation } from "../conversation-products";

const link = (id: string) => ({
  id,
  name: id.toUpperCase(),
  description: null,
  price: null,
  imageUrl: null,
  metaLinks: [{ metaCatalogId: "cat", productRetailerId: `r-${id}` }],
});

const run = (ids: string[]) =>
  sendProductsToConversation({
    conversationId: "c1",
    actor: { id: "u1", organizationId: "o1" },
    productIds: ids,
  });

beforeEach(() => {
  vi.clearAllMocks();
  m.prisma.product.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
    where.id.in.map(link),
  );
  m.prisma.message.create.mockImplementation(async ({ data }: { data: object }) => ({
    id: "msg1",
    organizationId: "o1",
    conversationId: "c1",
    externalId: null,
    createdAt: new Date(),
    ...data,
  }));
  m.prisma.message.update.mockResolvedValue({});
  m.prisma.conversation.update.mockResolvedValue({});
  m.client.findCatalogProductByRetailerId.mockImplementation(async () => ({ id: "x" }));
  m.client.sendCatalogProduct.mockResolvedValue({ messages: [{ id: "w1" }] });
  m.client.sendCatalogProductList.mockResolvedValue({ messages: [{ id: "w2" }] });
});

describe("sendProductsToConversation — sentProductIds", () => {
  it("card único com 2 ids: só o primeiro foi enviado", async () => {
    m.format = "catalog_product";
    const r = await run(["p1", "p2"]);
    expect(r).toMatchObject({ ok: true, used: "catalog", sentProductIds: ["p1"] });
  });

  it("carrossel com ids repetidos: cada produto uma vez", async () => {
    m.format = "catalog_product_list";
    const r = await run(["p1", "p2", "p1"]);
    expect(r).toMatchObject({ ok: true, used: "catalog", sentProductIds: ["p1", "p2"] });
  });
});
