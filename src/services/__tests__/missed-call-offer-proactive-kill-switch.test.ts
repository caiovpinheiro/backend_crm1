/**
 * Kill switch de envio proativo (E0.1) na oferta após chamada perdida (D2).
 * Nada vai para a Meta: o cliente é simulado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.META_WHATSAPP_CALL_SCHEDULE_TEMPLATE_NAME = "agendar_retorno";
  return {
    killSwitch: null as string | null,
    sendTemplate: vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ messages: [{ id: "wamid.call" }] })),
    messageCreate: vi.fn(async () => ({ id: "m-1", organizationId: "org-1", conversationId: "conv-1", externalId: "x", createdAt: new Date() })),
  };
});

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { organizationSetting: { findFirst: vi.fn(async () => (h.killSwitch === null ? null : { value: h.killSwitch })) } },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: vi.fn(async () => ({ channelRef: { id: "ch-1", config: {} } })), update: vi.fn(async () => ({})) },
    message: { findFirst: vi.fn(async () => null), create: h.messageCreate },
    whatsAppTemplateConfig: { findFirst: vi.fn(async () => null) },
  },
}));
vi.mock("@/lib/meta-whatsapp/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/meta-whatsapp/client")>()),
  metaClientFromConfig: () => ({ configured: true, sendTemplate: h.sendTemplate }),
}));
vi.mock("@/lib/meta-whatsapp/enrich-template-flow", () => ({
  enrichTemplateComponentsForFlowSend: vi.fn(async () => ({ components: undefined, flowToken: null })),
}));
vi.mock("@/lib/contact-whatsapp-target", () => ({ getContactWhatsAppTargets: vi.fn(async () => ({ to: "5511999999999", recipient: undefined })) }));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(async () => undefined), buildMessageTriggerData: vi.fn(() => ({})) }));
vi.mock("@/lib/realtime-events", () => ({ publishNewMessage: vi.fn() }));
vi.mock("@/lib/conversation-last-message", () => ({ touchChatLastMessageAt: vi.fn(async () => undefined) }));

import { maybeSendMissedCallScheduleTemplate } from "@/services/missed-call-schedule-offer";
import { currentProactiveSendScope } from "@/lib/proactive-send-guard";
import { runWithContext } from "@/lib/request-context";

const inOrg = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "system", isSuperAdmin: false }, fn) as Promise<T>;
const params = { conversationId: "conv-1", contactId: "ct-1", callId: "call-1" };

beforeEach(() => {
  vi.clearAllMocks();
  h.killSwitch = null;
});

describe("oferta após chamada perdida — kill switch de envio proativo", () => {
  it("acionado: o modelo não sai e nada é gravado", async () => {
    h.killSwitch = "true";
    await inOrg(() => maybeSendMissedCallScheduleTemplate(params));
    expect(h.sendTemplate).not.toHaveBeenCalled();
    expect(h.messageCreate).not.toHaveBeenCalled();
  });

  it("liberado: sai no escopo proativo \"missed_call_offer\"", async () => {
    let seen: unknown = null;
    h.sendTemplate.mockImplementationOnce(async () => {
      seen = currentProactiveSendScope();
      return { messages: [{ id: "wamid.call" }] };
    });
    await inOrg(() => maybeSendMissedCallScheduleTemplate(params));
    expect(h.sendTemplate).toHaveBeenCalledTimes(1);
    expect(seen).toEqual({ origin: "missed_call_offer", organizationId: "org-1" });
  });
});
