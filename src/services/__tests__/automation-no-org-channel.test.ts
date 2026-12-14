/**
 * Falha fechada: org sem canal Meta próprio não envia pelo número das
 * variáveis de ambiente (que é de outra org). Registra `no_org_channel`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// Empresas destes testes não são "só credenciais próprias" (piloto).
vi.mock("@/lib/platform/platform-resources", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform/platform-resources")>()),
  isOwnCredentialsOnly: vi.fn(async () => false),
  platformFallbackAllowed: vi.fn(async () => true),
}));

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  process.env.META_WHATSAPP_ACCESS_TOKEN = "env-token-ORG-A";
  process.env.META_WHATSAPP_PHONE_NUMBER_ID = "env-phone-ORG-A";
  delete process.env.META_ENV_FALLBACK_ORG_IDS;
  return {
    channelFindFirst: vi.fn(),
    conversationFindUnique: vi.fn(),
    conversationFindFirst: vi.fn(),
    messageCreate: vi.fn(),
    logAudit: vi.fn(async () => undefined),
    fetch: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    channel: { findFirst: h.channelFindFirst, findUnique: vi.fn(async () => null) },
    conversation: {
      findUnique: h.conversationFindUnique,
      findFirst: h.conversationFindFirst,
      findMany: vi.fn(async () => []),
      update: vi.fn(async () => ({})),
    },
    message: { create: h.messageCreate, findFirst: vi.fn(async () => null) },
    contact: { findUnique: vi.fn(async () => ({ organizationId: "org-B" })) },
  },
}));
vi.mock("@/lib/audit/log", () => ({ logAudit: h.logAudit }));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: vi.fn(async () => undefined),
  notifyDealStageChanged: vi.fn(),
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { MetaSendFailureError, executeStep } from "@/services/automation-executor";

const rt = {
  automationId: "auto-1",
  automationName: "Boas-vindas",
  contactId: "ct-1",
  dealId: null,
  event: "message_received",
  data: { channel: "whatsapp", conversationId: "conv-B", content: "Oi" },
  contact: { id: "ct-1", name: "Cliente", phone: "+5511999990000", whatsappBsuid: null },
  deal: null,
  conversation: null,
  contactTagIds: [],
  contactTagNames: [],
  dealTagIds: [],
  dealTagNames: [],
  contactCustomFields: {},
  dealCustomFields: {},
  depth: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.META_ENV_FALLBACK_ORG_IDS;
  vi.stubGlobal("fetch", h.fetch);
  h.fetch.mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: "wamid.X" }] }), { status: 200 }));
  // Org B: conversa sem canal Meta e nenhum canal CONNECTED.
  h.conversationFindUnique.mockResolvedValue({ organizationId: "org-B", channelRef: null });
  h.conversationFindFirst.mockResolvedValue({ id: "conv-B", status: "OPEN" });
  h.channelFindFirst.mockResolvedValue(null);
});

describe("automação × org sem canal próprio", () => {
  it("não envia, falha com no_org_channel e grava auditoria", async () => {
    const err = await executeStep("send_whatsapp_message", { content: "Olá" }, rt as never).catch((e) => e);
    expect(err).toBeInstanceOf(MetaSendFailureError);
    expect((err as Error).message).toContain("no_org_channel");
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.messageCreate).not.toHaveBeenCalled();
    expect(h.logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ entity: "outbound", action: "no_org_channel", organizationId: "org-B" }),
    );
  });

  it("cross-org: o número do ambiente nunca é usado pela org sem canal", async () => {
    await executeStep("send_whatsapp_message", { content: "Olá" }, rt as never).catch(() => undefined);
    const urls = h.fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("env-phone-ORG-A"))).toBe(false);
  });

  it("org com canal próprio: envia pelo canal dela (igual a hoje)", async () => {
    h.conversationFindUnique.mockResolvedValue({
      organizationId: "org-B",
      channelRef: { provider: "META_CLOUD_API", config: { accessToken: "tok-B", phoneNumberId: "phone-B" } },
    });
    await executeStep("send_whatsapp_message", { content: "Olá" }, rt as never).catch(() => undefined);
    const urls = h.fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("phone-B"))).toBe(true);
    expect(urls.some((u) => u.includes("env-phone-ORG-A"))).toBe(false);
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it("org liberada em META_ENV_FALLBACK_ORG_IDS mantém o fallback de ambiente", async () => {
    process.env.META_ENV_FALLBACK_ORG_IDS = "org-B";
    await executeStep("send_whatsapp_message", { content: "Olá" }, rt as never).catch(() => undefined);
    const urls = h.fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("env-phone-ORG-A"))).toBe(true);
    expect(h.logAudit).not.toHaveBeenCalled();
  });
});
