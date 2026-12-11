import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.META_WHATSAPP_ACCESS_TOKEN = "env-token-ORG-A";
  process.env.META_WHATSAPP_PHONE_NUMBER_ID = "env-phone-ORG-A";
  return {
    channelFindUnique: vi.fn(),
    messageUpdate: vi.fn(async () => ({})),
    logAudit: vi.fn(async () => undefined),
    fetch: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    channel: { findUnique: h.channelFindUnique },
    message: { update: h.messageUpdate },
    contact: { findUnique: vi.fn(async () => null) },
  },
}));
vi.mock("@/lib/audit/log", () => ({ logAudit: h.logAudit }));
vi.mock("@/lib/queue", () => ({
  BaileysOutboundAlreadyQueuedError: class extends Error {},
  enqueueBaileysOutbound: vi.fn(),
}));
vi.mock("@/services/activity-log", () => ({ logMessageFailed: vi.fn(async () => undefined) }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageRowChange: vi.fn() }));
vi.mock("@/lib/contact-whatsapp-target", () => ({
  getContactWhatsAppTargets: vi.fn(async () => ({ to: "5511999990000", recipient: undefined })),
}));

import { sendWhatsAppText } from "@/lib/send-whatsapp";

const base = { conversationId: "c1", contactId: "ct1", content: "oi", messageId: "m1" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", h.fetch);
  h.fetch.mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: "wamid.1" }] }), { status: 200 }));
});

describe("sendWhatsAppText × org sem canal", () => {
  it("sem canal da org: não envia, marca erro no_org_channel e audita", async () => {
    h.channelFindUnique.mockResolvedValue({ config: null, organizationId: "org-B" });
    const res = await sendWhatsAppText({ ...base, channelRef: { id: "ch-B", provider: "META_CLOUD_API" } });
    expect(res.failed).toBe(true);
    expect(res.error).toContain("no_org_channel");
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "no_org_channel", organizationId: "org-B" }),
    );
  });

  it("sem channelRef (agendada sem canal): também falha fechado", async () => {
    const res = await sendWhatsAppText({ ...base, channelRef: null });
    expect(res.failed).toBe(true);
    expect(h.fetch).not.toHaveBeenCalled();
    // org undefined (não null): `logAudit` assume a org do contexto.
    const call = h.logAudit.mock.calls[0]?.[0] as { organizationId?: string | null };
    expect(call.organizationId).toBeUndefined();
  });

  it("org com canal: envia pelo número do canal, nunca o do ambiente", async () => {
    h.channelFindUnique.mockResolvedValue({
      config: { accessToken: "tok-B", phoneNumberId: "phone-B" },
      organizationId: "org-B",
    });
    const res = await sendWhatsAppText({ ...base, channelRef: { id: "ch-B", provider: "META_CLOUD_API" } });
    expect(res.failed).toBe(false);
    const urls = h.fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("phone-B"))).toBe(true);
    expect(urls.some((u) => u.includes("env-phone-ORG-A"))).toBe(false);
  });
});
