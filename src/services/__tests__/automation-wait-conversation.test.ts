/**
 * A espera guarda o ticket em que a pergunta saiu (`__waitConversationId`)
 * quando ele não é o do gatilho: a automação responde pelo número da última
 * mensagem do cliente, e é com esse ticket que a espera termina (#427).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  const client = { configured: true, sendText: vi.fn(async () => ({ messages: [{ id: "wamid.1" }] })) };
  return { client, saved: {} as Record<string, unknown>, ensureConv: vi.fn() };
});

vi.mock("@/lib/prisma", () => {
  const save = async ({ data }: { data: { variables: Record<string, unknown> } }) => {
    h.saved = data.variables;
    return { id: "ctx-1", ...data };
  };
  return {
    prisma: {
      channel: {
        findFirst: async () => ({
          provider: "META_CLOUD_API",
          config: { accessToken: "t", phoneNumberId: "p" },
          organizationId: "org-1",
        }),
        findUnique: async () => null,
      },
      conversation: {
        findUnique: async () => ({ channel: "whatsapp", organizationId: "org-1", channelRef: null }),
        findFirst: async () => ({ id: "conv-1", status: "OPEN", channelId: "ch-1" }),
        update: async () => ({}),
        updateMany: async () => ({ count: 1 }),
      },
      message: { create: async () => ({ id: "m1", createdAt: new Date() }), findFirst: async () => null },
      contact: { findUnique: async () => ({ organizationId: "org-1" }), update: async () => ({}) },
      automationContext: {
        findFirst: async () => ({ id: "ctx-1", variables: h.saved }),
        update: save,
        create: save,
      },
    },
  };
});
vi.mock("@/lib/meta-whatsapp/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/meta-whatsapp/client")>()),
  metaClientFromConfig: () => h.client,
  metaWhatsApp: h.client,
}));
vi.mock("@/services/whatsapp-conversation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/whatsapp-conversation")>()),
  ensureWhatsAppConversationForContact: h.ensureConv,
}));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(), notifyDealStageChanged: vi.fn() }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { executeStep } from "@/services/automation-executor";
import { runWithContext } from "@/lib/request-context";

const runtime = (customerChannelId: string) => ({
  automationId: "auto-1",
  automationName: "Fluxo",
  contactId: "ct-1",
  dealId: null,
  event: "manual",
  data: { conversationId: "conv-1" },
  contact: { id: "ct-1", name: "Ana", phone: "+5511999990000", whatsappBsuid: null },
  deal: null,
  conversation: { id: "conv-1", channelId: "ch-1", status: "OPEN" },
  customerChannelId,
  contactTagIds: [],
  contactTagNames: [],
  dealTagIds: [],
  dealTagNames: [],
  contactCustomFields: {},
  dealCustomFields: {},
  depth: 0,
});

const run = (type: string, cfg: Record<string, unknown>, rt: unknown) =>
  runWithContext({ organizationId: "org-1", userId: "u", isSuperAdmin: false }, () =>
    executeStep(type, cfg as never, rt as never),
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.saved = {};
  h.ensureConv.mockResolvedValue({ conversationId: "conv-2" });
});

describe("ticket em que a espera foi armada", () => {
  it("pergunta que sai por outro número guarda o ticket dela; o de origem não muda", async () => {
    await run("question", { message: "Qual o seu nome?", __stepId: "q" }, runtime("ch-2"));
    expect(h.client.sendText).toHaveBeenCalled();
    expect(h.saved).toMatchObject({ conversationId: "conv-1", __waitConversationId: "conv-2" });
  });

  it("aguardar resposta depois do envio herda o ticket do envio", async () => {
    const rt = runtime("ch-2");
    await run("question", { message: "Qual o seu nome?", __stepId: "q" }, rt);
    h.saved = {};
    await run("wait_for_reply", { __stepId: "w" }, rt);
    expect(h.saved).toMatchObject({ conversationId: "conv-1", __waitConversationId: "conv-2" });
  });

  it("mesmo ticket: não grava a marca e limpa a antiga", async () => {
    h.saved = { __waitConversationId: "conv-velha" };
    await run("question", { message: "Qual o seu nome?", __stepId: "q" }, runtime("ch-1"));
    expect(h.saved).toMatchObject({ conversationId: "conv-1" });
    expect(h.saved).not.toHaveProperty("__waitConversationId");
  });
});
