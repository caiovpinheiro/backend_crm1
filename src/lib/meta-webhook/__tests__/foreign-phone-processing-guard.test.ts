/**
 * Etapa 1.1 — defesa no loop do webhook WhatsApp: change cujo número tem dono
 * conhecido em OUTRA org não é processada no contexto da org atual (cobre o
 * env legado META_WHATSAPP_PHONE_NUMBER_ID e eventos gravados antes da
 * divisão do lote por org).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const noop = () => {};
  const logger = { info: noop, warn: noop, error: noop, debug: noop, child: () => logger };
  return {
    logger,
    empty: () => ({}),
    org: { value: "org-a" as string | null },
    processMessaging: vi.fn(async () => {}),
    withSystemContext: vi.fn(async (_org: string, fn: () => unknown) => fn()),
    scopedFindMany: vi.fn(async () => []),
    prismaBase: {
      channel: { findMany: vi.fn() },
      metaWebhookEvent: { findUnique: vi.fn(), update: vi.fn(async () => ({})) },
    },
  };
});

vi.mock("next/server", () => ({ NextResponse: { json: (b: unknown) => b } }));
vi.mock("@prisma/client", () => ({ Prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => mocks.logger }));
vi.mock("@/lib/prisma", () => ({ prisma: { channel: { findMany: mocks.scopedFindMany } } }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: mocks.prismaBase }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: mocks.withSystemContext }));
vi.mock("@/lib/meta-webhook/messaging-handler", () => ({
  handleMessagingWebhookPost: vi.fn(),
  processMessagingWebhookPayload: mocks.processMessaging,
}));
vi.mock("@/lib/meta-webhook/messaging-payload", () => ({
  asMetaId: (v: unknown) => (typeof v === "string" ? v : ""),
  configMetaIds: () => new Set(),
}));
vi.mock("@/lib/phone", mocks.empty);
vi.mock("@/lib/meta-constants", () => ({ CRM_META_APP_SECRET: "" }));
vi.mock("@/services/contacts", mocks.empty);
vi.mock("@/services/conversations", mocks.empty);
vi.mock("@/services/distribution", mocks.empty);
vi.mock("@/services/ai/attendance-gate", mocks.empty);
vi.mock("@/lib/meta-webhook-signature", mocks.empty);
vi.mock("@/lib/crypto/secrets", mocks.empty);
vi.mock("@/lib/storage/local", mocks.empty);
vi.mock("@/lib/queue", mocks.empty);
vi.mock("@/lib/cache", () => ({ cache: {} }));
vi.mock("@/lib/conversation-inbound", mocks.empty);
vi.mock("@/lib/whatsapp-catalog-order", mocks.empty);
vi.mock("@/lib/sse-bus", () => ({ sseBus: {} }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => mocks.org.value }));
vi.mock("@/lib/prisma-helpers", mocks.empty);
vi.mock("@/lib/message-dedup", mocks.empty);
vi.mock("@/services/whatsapp-call-consent-webhook", mocks.empty);
vi.mock("@/services/automation-triggers", mocks.empty);
vi.mock("@/services/meta-ad-resolver", mocks.empty);
vi.mock("@/services/ai/turn-manager", mocks.empty);
vi.mock("@/services/ai-v2/first-attendance", mocks.empty);
vi.mock("@/services/auto-deals", mocks.empty);
vi.mock("@/lib/display-name", mocks.empty);
vi.mock("@/lib/channels/retired-whatsapp", () => ({ isRetiredMetaPhoneNumberId: () => false }));
vi.mock("@/services/meta-whatsapp-calls-webhook", mocks.empty);
vi.mock("@/services/automation-context", mocks.empty);
vi.mock("@/services/activity-log", mocks.empty);
vi.mock("@/lib/meta-whatsapp/error-catalog", mocks.empty);
vi.mock("@/lib/web-push", mocks.empty);
vi.mock("@/services/scheduled-messages", mocks.empty);
vi.mock("@/services/campaigns", mocks.empty);
vi.mock("@/lib/campaign-counters", mocks.empty);
vi.mock("@/lib/status-write-buffer", mocks.empty);
vi.mock("@/lib/meta-whatsapp/parse-flow-response", mocks.empty);
vi.mock("@/services/whatsapp-flow-response", mocks.empty);
vi.mock("@/services/product-message-buttons", mocks.empty);
vi.mock("@/services/product-button-click", mocks.empty);

vi.mock("@/lib/cache/keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache/keys")>()),
  channelAnyOrgStamp: async () => "1",
}));
import { processMetaWebhookPayload, resetPhoneOwnerCacheForTests } from "@/lib/meta-webhook/handler";

const body = (pid: string) => ({
  object: "whatsapp_business_account",
  entry: [{ id: "w", changes: [{ field: "messages", value: { metadata: { phone_number_id: pid } } }] }],
});

beforeEach(() => {
  vi.clearAllMocks();
  resetPhoneOwnerCacheForTests();
  mocks.org.value = "org-a";
  mocks.prismaBase.channel.findMany.mockResolvedValue([
    { organizationId: "org-b", config: { phoneNumberId: "pn-b" }, phoneNumber: null },
  ]);
});

describe("processMetaWebhookPayload — número de outra org", () => {
  it("é ignorado (foreign_phone) sem consultar canal nem processar", async () => {
    await processMetaWebhookPayload(body("pn-b"), { metaWebhookEventId: "evt-1" });
    expect(mocks.scopedFindMany).not.toHaveBeenCalled();
    expect(mocks.prismaBase.metaWebhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "evt-1" },
        data: expect.objectContaining({ processingError: "foreign_phone pn-b" }),
      }),
    );
  });

  it("número da própria org segue o fluxo normal (consulta o canal)", async () => {
    mocks.prismaBase.channel.findMany.mockResolvedValue([
      { organizationId: "org-a", config: { phoneNumberId: "pn-a" }, phoneNumber: null },
    ]);
    await processMetaWebhookPayload(body("pn-a"), { metaWebhookEventId: "evt-2" });
    expect(mocks.scopedFindMany).toHaveBeenCalled();
  });

  it("número sem dono conhecido segue o fluxo de sempre", async () => {
    mocks.prismaBase.channel.findMany.mockResolvedValue([]);
    await processMetaWebhookPayload(body("pn-x"), { metaWebhookEventId: "evt-3" });
    expect(mocks.scopedFindMany).toHaveBeenCalled();
  });
});
