/**
 * Pontos de estrangulamento de e-mail (E) e webchat (W) do kill switch de
 * envio proativo (E0.1): dentro de escopo proativo acionado, nada sai; fora
 * de escopo (atendente, resposta do agente), segue.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  value: null as string | null,
  sendMail: vi.fn(async () => ({ messageId: "mid-1" })),
  messageCreate: vi.fn(async () => ({ id: "m-1", organizationId: "org-1", conversationId: "c-1", externalId: null, createdAt: new Date() })),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { organizationSetting: { findFirst: vi.fn(async () => (h.value === null ? null : { value: h.value })) } },
}));
vi.mock("nodemailer", () => ({ default: { createTransport: () => ({ sendMail: h.sendMail, close: vi.fn() }) } }));
vi.mock("@/services/smtp-relay", () => ({ getSmtpRelayConfig: vi.fn(async () => null), resolveSmtpRelay: vi.fn(async () => null) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: vi.fn(async () => ({ channelId: "ch-wc" })), update: vi.fn(async () => ({})) },
    message: { create: h.messageCreate },
  },
}));
vi.mock("@/lib/realtime-events", () => ({ publishNewMessage: vi.fn() }));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: vi.fn(async () => undefined) }));
vi.mock("@/lib/conversation-reply-marking", () => ({ botOutboundReplyMark: vi.fn(async () => ({})) }));
vi.mock("@/lib/webchat/agent-typing", () => ({ markWebchatAgentTyping: vi.fn(), WEBCHAT_AGENT_TYPING_TTL_SEC: 5 }));
vi.mock("@/lib/webchat/s2s/callback", () => ({ notifyWebchatConversationStatus: vi.fn(async () => undefined) }));

import { sendSmtpMail } from "@/services/email-smtp";
import { deliverAgentWebchatMessage } from "@/services/ai/send-agent-webchat";
import { withProactiveSendScope } from "@/lib/proactive-send-guard";
import { runWithContext } from "@/lib/request-context";

const inOrg = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "system", isSuperAdmin: false }, fn) as Promise<T>;
const smtp = { email: "a@x.com", smtpHost: "smtp.x.com", smtpPort: 465, smtpEncryption: "SSL", smtpUser: "a", smtpPassword: "p" } as never;
const mail = { to: "b@y.com", subject: "Oi", text: "corpo" } as never;
const webchat = { conversationId: "c-1", contactId: "ct-1", agentUserId: "ai-1", text: "Oi", senderName: "Agente" };

beforeEach(() => {
  vi.clearAllMocks();
  h.value = null;
});

describe("e-mail (SMTP da conta)", () => {
  it("passo de automação (escopo automation_email) acionado: não abre o transporte", async () => {
    h.value = "true";
    const err = await inOrg(() => withProactiveSendScope("automation_email", () => sendSmtpMail(smtp, mail))).catch((e) => e);
    expect(err).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED" });
    expect(h.sendMail).not.toHaveBeenCalled();
  });

  it("atendente (sem escopo) envia mesmo acionado", async () => {
    h.value = "true";
    await inOrg(() => sendSmtpMail(smtp, mail));
    expect(h.sendMail).toHaveBeenCalledTimes(1);
  });
});

describe("webchat", () => {
  it("escopo proativo acionado: nada é gravado nem entregue", async () => {
    h.value = "true";
    const err = await inOrg(() => withProactiveSendScope("inactivity", () => deliverAgentWebchatMessage(webchat))).catch((e) => e);
    expect(err).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED" });
    expect(h.messageCreate).not.toHaveBeenCalled();
  });

  it("resposta do agente (sem escopo) entrega mesmo acionado", async () => {
    h.value = "true";
    await inOrg(() => deliverAgentWebchatMessage(webchat));
    expect(h.messageCreate).toHaveBeenCalledTimes(1);
  });
});
