/**
 * Kill switch de envio proativo (E0.1) na mensagem agendada por pessoa (D1):
 * org acionada não reserva o agendamento (fica PENDING); acionado durante o
 * envio volta a PENDING em vez de falhar; liberado, envia no escopo proativo.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  killSwitch: null as string | null,
  readFails: false,
  due: [] as Array<Record<string, unknown>>,
  updateMany: vi.fn(async (_a: unknown) => ({ count: 1 })),
  sendWhatsAppText: vi.fn(async (_a: unknown): Promise<unknown> => ({ externalId: "w1", failed: false, error: null })),
  markAsSent: vi.fn(async () => undefined),
  markAsFailed: vi.fn(async () => undefined),
}));

vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: { contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(),
    organizationSetting: {
      findFirst: vi.fn(async () => {
        if (h.readFails) throw new Error("db down");
        return h.killSwitch === null ? null : { value: h.killSwitch };
      }),
    },
    scheduledMessage: { updateMany: h.updateMany, findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    channel: { findUnique: vi.fn(async () => ({ id: "ch-1", provider: "META_CLOUD_API", config: {} })) },
    message: { create: vi.fn(async () => ({ id: "msg-1", organizationId: "org-1", conversationId: "conv-1", externalId: null })), update: vi.fn(async () => ({})) },
    conversation: { update: vi.fn(async () => ({})) },
    scheduledMessage: { updateMany: vi.fn(async () => ({ count: 1 })) },
  },
}));
vi.mock("@/lib/cache/scheduled-versions", () => ({ bumpScheduledMessages: vi.fn(async () => undefined) }));
vi.mock("@/lib/send-whatsapp", () => ({ sendWhatsAppText: h.sendWhatsAppText }));
vi.mock("@/services/scheduled-messages", () => ({
  listDueScheduledMessages: vi.fn(async () => h.due),
  markAsSent: h.markAsSent,
  markAsFailed: h.markAsFailed,
}));
vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: async (org: string, fn: () => Promise<unknown>) => {
    const { runWithContext } = await import("@/lib/request-context");
    return runWithContext({ organizationId: org, userId: "system", isSuperAdmin: false }, fn);
  },
}));

import { tickOnce } from "@/services/scheduled-messages-worker";
import { getOptOutFake, resetOptOutFake } from "@/test-setup/contact-optout-fake";
import { currentProactiveSendScope, ProactiveSendHeldError } from "@/lib/proactive-send-guard";

const item = (id: string, org = "org-1", scheduledAt = new Date()) => ({
  id,
  scheduledAt,
  organizationId: org,
  conversationId: `conv-${id}`,
  content: "Lembrete da aula",
  fallbackTemplateName: null,
  createdBy: { id: "u1", name: "Ana" },
  conversation: {
    id: `conv-${id}`,
    organizationId: org,
    channel: "whatsapp",
    channelId: "ch-1",
    contactId: "ct-1",
    waJid: null,
    lastInboundAt: new Date(),
  },
});
const claims = () => h.updateMany.mock.calls.filter((c) => (c[0] as { data: { status?: string } }).data.status === "SENDING");
const backToPending = () =>
  h.updateMany.mock.calls.filter((c) => {
    const a = c[0] as { where: { id?: string; status?: string }; data: { status?: string } };
    return a.where.id && a.where.status === "SENDING" && a.data.status === "PENDING";
  });

beforeEach(() => {
  vi.clearAllMocks();
  resetOptOutFake();
  h.killSwitch = null;
  h.readFails = false;
  h.due = [item("s1")];
  h.updateMany.mockImplementation(async () => ({ count: 1 }));
  h.sendWhatsAppText.mockImplementation(async () => ({ externalId: "w1", failed: false, error: null }));
});

describe("mensagem agendada — kill switch de envio proativo", () => {
  it("acionado: não reserva o agendamento (continua PENDING), nada sai, nada falha", async () => {
    h.killSwitch = "true";
    await tickOnce();
    expect(claims()).toHaveLength(0);
    expect(h.sendWhatsAppText).not.toHaveBeenCalled();
    expect(h.markAsFailed).not.toHaveBeenCalled();
  });

  it("leitura da chave falha: retém", async () => {
    h.readFails = true;
    await tickOnce();
    expect(claims()).toHaveLength(0);
    expect(h.sendWhatsAppText).not.toHaveBeenCalled();
  });

  it("liberado: reserva e envia no escopo proativo \"scheduled_message\"", async () => {
    let seen: unknown = null;
    h.sendWhatsAppText.mockImplementationOnce(async () => {
      seen = currentProactiveSendScope();
      return { externalId: "w1", failed: false, error: null };
    });
    await tickOnce();
    expect(claims()).toHaveLength(1);
    expect(seen).toMatchObject({ origin: "scheduled_message", organizationId: "org-1" });
    expect(h.markAsSent).toHaveBeenCalledTimes(1);
  });

  it("acionado durante o envio: SENDING volta a PENDING, sem marcar falha", async () => {
    h.sendWhatsAppText.mockImplementationOnce(async () => {
      throw new ProactiveSendHeldError("scheduled_message", "stopped");
    });
    await tickOnce();
    expect(backToPending()).toHaveLength(1);
    expect(h.markAsFailed).not.toHaveBeenCalled();
    expect(h.markAsSent).not.toHaveBeenCalled();
  });

  it("só a org acionada é retida; a outra envia", async () => {
    h.due = [item("s1", "org-1"), item("s2", "org-2")];
    const { prismaBase } = await import("@/lib/prisma-base");
    (prismaBase.organizationSetting.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
      async (a: { where: { organizationId: string } }) => (a.where.organizationId === "org-1" ? { value: "true" } : null),
    );
    await tickOnce();
    expect(claims()).toHaveLength(1);
    expect((claims()[0][0] as { where: { id: string } }).where.id).toBe("s2");
  });
});

describe("mensagem agendada — validade da retenção (E0.1, ajuste do dono)", () => {
  const HOUR = 3_600_000;
  const expiredWrites = () =>
    h.updateMany.mock.calls.filter((c) => (c[0] as { data: { status?: string } }).data.status === "FAILED");

  it("retida e vencida há mais de 24 h: FAILED com motivo, não enviada", async () => {
    h.killSwitch = "true";
    h.due = [item("s1", "org-1", new Date(Date.now() - 25 * HOUR))];
    await tickOnce();
    expect(h.sendWhatsAppText).not.toHaveBeenCalled();
    expect(expiredWrites()).toHaveLength(1);
    expect((expiredWrites()[0][0] as { data: { failureReason: string } }).data.failureReason).toContain("além da validade");
  });

  it("retida dentro da validade: continua PENDING", async () => {
    h.killSwitch = "true";
    h.due = [item("s1", "org-1", new Date(Date.now() - 2 * HOUR))];
    await tickOnce();
    expect(expiredWrites()).toHaveLength(0);
    expect(claims()).toHaveLength(0);
  });

  it("acionada há pouco: horário antigo conta a partir do acionamento (não vence de imediato)", async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    (prismaBase.organizationSetting.findFirst as ReturnType<typeof vi.fn>).mockImplementation(async (a: { where: { key: string } }) =>
      a.where.key === "proactive.sendsStopped" ? { value: "true", updatedAt: new Date(Date.now() - HOUR) } : null,
    );
    h.due = [item("s1", "org-1", new Date(Date.now() - 30 * HOUR))];
    await tickOnce();
    expect(expiredWrites()).toHaveLength(0);
  });
});

describe("mensagem agendada — opt-out gravado no contato", () => {
  beforeEach(async () => {
    // O teste de validade acima troca a implementação da leitura de chaves e não a restaura.
    const { prismaBase } = await import("@/lib/prisma-base");
    (prismaBase.organizationSetting.findFirst as ReturnType<typeof vi.fn>).mockImplementation(async () => null);
  });
  const record = (org = "org-1") =>
    getOptOutFake().rows.push({
      id: "oo-1", organizationId: org, contactId: "ct-1", active: true, optedOutAt: new Date("2026-12-01T00:00:00Z"),
      source: "ai", channel: "whatsapp", originConversationId: null, actorUserId: null, aiAgentId: null, automationId: null,
      revokedAt: null, revokedSource: null, revokedByUserId: null,
    });
  const failedWithReason = () =>
    h.updateMany.mock.calls.filter((c) => (c[0] as { data: { status?: string } }).data.status === "FAILED");

  it("contato bloqueado: o agendamento segue para a última etapa (que decide por destino e conteúdo); se ela recusa, vira FAILED com CONTACT_OPTED_OUT", async () => {
    record();
    const { OutboundGuardBlockedError } = await import("@/lib/outbound-guard");
    h.sendWhatsAppText.mockRejectedValueOnce(new OutboundGuardBlockedError("contact_opted_out", "scheduled_message", "Não enviada (CONTACT_OPTED_OUT)."));
    await tickOnce();
    expect(claims()).toHaveLength(1);
    expect(h.markAsFailed).toHaveBeenCalledWith("s1", expect.stringContaining("CONTACT_OPTED_OUT"));
    expect(h.markAsSent).not.toHaveBeenCalled();
  });

  it("falha ao ler o registro: continua PENDING, sem falha e sem envio", async () => {
    record();
    getOptOutFake().state.failReads = true;
    await tickOnce();
    expect(failedWithReason()).toHaveLength(0);
    expect(claims()).toHaveLength(0);
    expect(h.sendWhatsAppText).not.toHaveBeenCalled();
  });

  it("outra organização com o mesmo contato: envia no escopo com o contactId", async () => {
    record("org-outra");
    let seen: unknown = null;
    h.sendWhatsAppText.mockImplementationOnce(async () => {
      seen = currentProactiveSendScope();
      return { externalId: "w1", failed: false, error: null };
    });
    await tickOnce();
    expect(seen).toMatchObject({ origin: "scheduled_message", contactId: "ct-1" });
    expect(h.markAsSent).toHaveBeenCalledTimes(1);
  });
});
