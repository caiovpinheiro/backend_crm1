/**
 * Kill switch de envio proativo (E0.1) na campanha (C1): leitura direta a
 * cada destinatário, retenção sem falha, acionamento no meio do envio e o
 * caminho FIFO com o job de volta para a fila. Nada vai para a Meta.
 */
import { DelayedError } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://127.0.0.1:6379";
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    killSwitch: null as string | null,
    recipientCreatedAt: new Date(),
    expiredRows: [] as Array<{ campaignId: string }>,
    sendText: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ messages: [{ id: "wamid.c" }] })),
    recipientUpdate: vi.fn(async (_a: unknown) => ({})),
    recipientUpdateMany: vi.fn(async (_a: unknown) => ({ count: 1 })),
    campaign: {
      id: "camp-1",
      name: "Black Friday",
      organizationId: "org-1",
      status: "PROCESSING",
      type: "TEXT",
      textContent: "Oferta",
      templateName: null,
      templateLanguage: null,
      templateComponents: null,
      sendRate: 10,
      useLastConversationChannel: false,
      channel: { id: "ch-1", provider: "META_CLOUD_API", config: { accessToken: "t", phoneNumberId: "p" } },
    },
  };
});

vi.mock("ioredis", () => ({ default: class Redis { async eval() { return 0; } duplicate() { return this; } } }));
vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: { contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(),
    organizationSetting: { findFirst: vi.fn(async () => (h.killSwitch === null ? null : { value: h.killSwitch })) },
    campaignRecipient: {
      updateMany: h.recipientUpdateMany,
      findUnique: vi.fn(async () => ({ createdAt: h.recipientCreatedAt })),
    },
    $queryRaw: vi.fn(async (..._a: unknown[]) => h.expiredRows),
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    campaign: { findUnique: vi.fn(async () => h.campaign) },
    campaignRecipient: {
      findUnique: vi.fn(async () => ({ status: "PENDING", metaMessageId: null })),
      update: h.recipientUpdate,
      updateMany: h.recipientUpdateMany,
    },
  },
}));
vi.mock("@/lib/meta-whatsapp/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/meta-whatsapp/client")>()),
  metaClientFromConfig: () => ({ configured: true, sendText: h.sendText, sendTemplate: vi.fn() }),
}));
vi.mock("@/lib/channels/config", () => ({ getDecryptedChannelConfig: (c: { config: unknown }) => c.config }));
vi.mock("@/lib/campaign-counters", () => ({
  flushAllCampaignCounters: vi.fn(),
  incrementCampaignCounter: vi.fn(),
  maybeCompleteCampaign: vi.fn(),
}));
vi.mock("@/services/whatsapp-conversation", () => ({ ensureWhatsAppConversationForContact: vi.fn(async () => null) }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { expireHeldCampaignRecipients, handleSend, processRecipient } from "@/workers/campaigns-worker";
import { currentProactiveSendScope, ProactiveSendHeldError } from "@/lib/proactive-send-guard";
import { runWithContext } from "@/lib/request-context";
import { getOptOutFake, resetOptOutFake } from "@/test-setup/contact-optout-fake";
import { incrementCampaignCounter } from "@/lib/campaign-counters";

const payload = {
  campaignId: "camp-1",
  recipientId: "rcp-1",
  contactId: "ct-1",
  contactPhone: "5511999999999",
  lastInboundAt: new Date().toISOString(),
};
const attempt = { attemptsMade: 0, maxAttempts: 3 };
const inOrg = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "system", isSuperAdmin: false }, fn) as Promise<T>;
const sentUpdates = () =>
  h.recipientUpdate.mock.calls.filter((c) => (c[0] as { data: { status?: string } }).data.status === "SENT");
const failedUpdates = () =>
  h.recipientUpdateMany.mock.calls.filter((c) => (c[0] as { data: { status?: string } }).data.status === "FAILED");
const releasedToPending = () =>
  h.recipientUpdateMany.mock.calls.filter((c) => (c[0] as { data: { status?: string } }).data.status === "PENDING");

beforeEach(() => {
  vi.clearAllMocks();
  resetOptOutFake();
  h.killSwitch = null;
  h.recipientCreatedAt = new Date();
  h.expiredRows = [];
  h.sendText.mockImplementation(async () => ({ messages: [{ id: "wamid.c" }] }));
});

describe("campanha — kill switch de envio proativo", () => {
  it("acionado: destinatário fica PENDING, nada vai para a Meta, nada é marcado como falha", async () => {
    h.killSwitch = "true";
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("held");
    expect(h.sendText).not.toHaveBeenCalled();
    expect(releasedToPending()).toHaveLength(1);
    expect(failedUpdates()).toHaveLength(0);
    expect(sentUpdates()).toHaveLength(0);
  });

  it("liberado: envia no escopo proativo \"campaign\" e marca SENT", async () => {
    let seen: unknown = null;
    h.sendText.mockImplementationOnce(async () => {
      seen = currentProactiveSendScope();
      return { messages: [{ id: "wamid.c" }] };
    });
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("sent");
    expect(seen).toMatchObject({ origin: "campaign", organizationId: "org-1" });
    expect(sentUpdates()).toHaveLength(1);
  });

  it("acionado no meio do lote: o destinatário seguinte já é retido (sem cache)", async () => {
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("sent");
    h.killSwitch = "true";
    expect(await inOrg(() => processRecipient({ ...payload, recipientId: "rcp-2" }, attempt))).toBe("held");
    expect(h.sendText).toHaveBeenCalledTimes(1);
  });

  it("acionado entre a leitura e o Graph: volta a PENDING, sem FAILED", async () => {
    h.sendText.mockImplementationOnce(async () => {
      throw new ProactiveSendHeldError("campaign", "stopped");
    });
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("held");
    expect(releasedToPending()).toHaveLength(1);
    expect(failedUpdates()).toHaveLength(0);
  });

  it("caminho FIFO (BullMQ): job retido volta para a fila com atraso, sem gastar tentativa", async () => {
    h.killSwitch = "true";
    const job = { attemptsMade: 0, opts: { attempts: 3 }, moveToDelayed: vi.fn(async () => undefined) };
    const err = await inOrg(() => handleSend(payload, job as never, "tok")).catch((e) => e);
    expect(err).toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledWith(expect.any(Number), "tok");
  });
});

describe("campanha — validade da retenção (E0.1, ajuste do dono)", () => {
  const HOUR = 3_600_000;

  it("destinatário retido criado há mais de 24 h: FAILED com motivo, nada enviado", async () => {
    h.killSwitch = "true";
    h.recipientCreatedAt = new Date(Date.now() - 25 * HOUR);
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("failed");
    expect(h.sendText).not.toHaveBeenCalled();
    expect(failedUpdates()).toHaveLength(1);
    expect((failedUpdates()[0][0] as { data: { errorMessage: string } }).data.errorMessage).toContain("além da validade");
  });

  it("destinatário recente: só retém", async () => {
    h.killSwitch = "true";
    h.recipientCreatedAt = new Date(Date.now() - 2 * HOUR);
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("held");
    expect(failedUpdates()).toHaveLength(0);
  });

  it("varredura da org parada marca como FAILED os PENDING vencidos e conta por campanha", async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    h.expiredRows = [{ campaignId: "camp-1" }, { campaignId: "camp-1" }];
    const n = await expireHeldCampaignRecipients("org-1", { allowed: false, reason: "stopped", stoppedAt: new Date(Date.now() - 30 * HOUR), maxHoldMs: 24 * HOUR });
    expect(n).toBe(2);
    const { incrementCampaignCounter } = await import("@/lib/campaign-counters");
    expect(incrementCampaignCounter).toHaveBeenCalledTimes(2);
    expect((prismaBase.$queryRaw as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
  });

  it("chave acionada há menos que a validade: varredura nem consulta (nada pode ter vencido)", async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    const n = await expireHeldCampaignRecipients("org-1", { allowed: false, reason: "stopped", stoppedAt: new Date(Date.now() - 2 * HOUR), maxHoldMs: 24 * HOUR });
    expect(n).toBe(0);
    expect((prismaBase.$queryRaw as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});

describe("campanha — retentativa após erro ambíguo da Meta (trava de duplicata)", () => {
  it("1ª tentativa com código transiente volta a PENDING; a retentativa retida como duplicate_unconfirmed fica FAILED com o motivo, sem reenviar", async () => {
    const { MetaGraphError } = await import("@/lib/meta-whatsapp/client");
    const { OutboundGuardBlockedError } = await import("@/lib/outbound-guard");
    h.sendText.mockImplementationOnce(async () => {
      throw new MetaGraphError({ httpStatus: 500, path: "/p/messages", payload: { message: "Unknown error", code: 131000 } as never });
    });
    await expect(inOrg(() => processRecipient(payload, attempt))).rejects.toMatchObject({ name: "CampaignSendRetryable" });
    expect(releasedToPending()).toHaveLength(0);
    expect(h.recipientUpdate.mock.calls.some((c) => (c[0] as { data: { status?: string } }).data.status === "PENDING")).toBe(true);

    h.sendText.mockImplementationOnce(async () => {
      throw new OutboundGuardBlockedError("duplicate_unconfirmed", "campaign", "Retida pela trava de envio: o envio anterior desta mesma mensagem não teve confirmação da Meta");
    });
    expect(await inOrg(() => processRecipient(payload, { attemptsMade: 1, maxAttempts: 3 }))).toBe("failed");
    expect(h.sendText).toHaveBeenCalledTimes(2);
    expect(failedUpdates()).toHaveLength(1);
    expect((failedUpdates()[0][0] as { data: { errorMessage: string } }).data.errorMessage).toContain("não teve confirmação da Meta");
  });
});

describe("campanha — opt-out gravado no contato", () => {
  const optOut = (org = "org-1", contact = "ct-1") =>
    getOptOutFake().rows.push({
      id: "oo-1", organizationId: org, contactId: contact, active: true, optedOutAt: new Date("2026-12-01T00:00:00Z"),
      source: "ai", channel: "whatsapp", originConversationId: null, actorUserId: null, aiAgentId: null, automationId: null,
      revokedAt: null, revokedSource: null, revokedByUserId: null,
    });

  it("contato que pediu para parar: recipient FAILED com CONTACT_OPTED_OUT, falha contada e nada vai para a Meta", async () => {
    optOut();
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("failed");
    expect(h.sendText).not.toHaveBeenCalled();
    const failed = failedUpdates();
    expect(failed).toHaveLength(1);
    expect((failed[0][0] as { data: { errorMessage: string } }).data.errorMessage).toContain("CONTACT_OPTED_OUT");
    expect(incrementCampaignCounter).toHaveBeenCalledWith("camp-1", "failedCount");
    expect(sentUpdates()).toHaveLength(0);
  });

  it("campanha do tipo AUTOMATION também pula: não enfileira a automação nem marca como enviado", async () => {
    optOut();
    h.campaign.type = "AUTOMATION";
    try {
      expect(await inOrg(() => processRecipient(payload, attempt))).toBe("failed");
      expect(sentUpdates()).toHaveLength(0);
    } finally {
      h.campaign.type = "TEXT";
    }
  });

  it("outra organização com o mesmo contato: o destinatário segue e é enviado", async () => {
    optOut("org-outra", "ct-1");
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("sent");
    expect(h.sendText).toHaveBeenCalledTimes(1);
  });

  it("falha ao ler o registro: o destinatário volta a PENDING (retido), sem FAILED e sem envio", async () => {
    optOut();
    getOptOutFake().state.failReads = true;
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("held");
    expect(releasedToPending()).toHaveLength(1);
    expect(failedUpdates()).toHaveLength(0);
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it("contato sem registro: inalterado (envia e marca SENT)", async () => {
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("sent");
    expect(sentUpdates()).toHaveLength(1);
  });

  it("registro revogado não barra", async () => {
    optOut();
    getOptOutFake().rows[0].active = false;
    expect(await inOrg(() => processRecipient(payload, attempt))).toBe("sent");
  });
});
