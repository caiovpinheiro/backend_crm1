/**
 * N6: a rota humana de modelo (serviço compartilhado com a API) faz a pré-checagem do bloqueio por
 * contato com a MESMA decisão central da última etapa, ANTES de gravar a bolha ou enfileirar: a tela
 * recebe 409 CONTACT_OPTED_OUT (423 se a consulta falhar), não um erro genérico depois. A categoria do
 * modelo é lida na Graph (nunca do que o emissor declara); MARKETING ou desconhecida respeita o bloqueio.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    getTemplateByGraphId: vi.fn(),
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
    lookupCategory: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: {
      create: h.messageCreate,
      count: h.messageCount,
      updateMany: h.messageUpdateMany,
    },
    conversation: { update: h.conversationUpdate, findUnique: h.conversationFindUnique },
    $executeRaw: h.executeRaw,
    whatsAppTemplateConfig: { findFirst: h.templateConfigFindFirst },
  },
}));
vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());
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
    getMessageTemplateByGraphId: h.getTemplateByGraphId,
    lookupTemplateCategory: h.lookupCategory,
  }),
}));
vi.mock("@/lib/queue", () => ({ enqueueMetaOutbound: h.enqueueMetaOutbound }));
vi.mock("@/lib/outbound-channel", () => ({ resolveOutboundChannel: h.resolveOutboundChannel }));
vi.mock("@/lib/send-whatsapp", () => ({
  sendWhatsAppText: h.sendWhatsAppText,
  isBaileysChannel: h.isBaileysChannel,
}));
vi.mock("@/lib/whatsapp-outbound-template-label", () => ({
  // Sem corpo/opções devolve só `[template] nome`; com Graph, expõe cada parte
  // para os testes conferirem cabeçalho, corpo, rodapé e botões.
  buildOutboundTemplateMessageContent: (
    name: string,
    _kind: string,
    _category?: string | null,
    bodyPreview?: string | null,
    options?: { bodyText?: string; headerText?: string | null; footerText?: string | null; buttons?: string[] },
  ) => {
    const parts = [`[template] ${name}`];
    const body = options?.bodyText ?? bodyPreview;
    if (options?.headerText) parts.push(`H=${options.headerText}`);
    if (body) parts.push(`B=${body}`);
    if (options?.footerText) parts.push(`F=${options.footerText}`);
    if (options?.buttons?.length) parts.push(`BTN=${options.buttons.join("|")}`);
    return parts.join(" ");
  },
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

import { runWithContext } from "@/lib/request-context";
import { installWorld, uninstallWorld } from "@/test-setup/outbound-harness";
import type { OutboundWorld } from "@/test-setup/outbound-world";
import { sendTemplateToConversation } from "@/services/outbound-messaging";

const ORG = "org-a";
const ACTOR = { id: "user-1", name: "Ana", email: "ana@x.com", role: "MEMBER", organizationId: ORG };
const CHANNEL = {
  id: "ch-1", provider: "META_CLOUD", config: { accessToken: "t", phoneNumberId: "p" },
  name: "Principal", phoneNumber: "+5511999990000", type: "WHATSAPP", status: "CONNECTED",
};
const conv = {
  id: "conv-1", externalId: null, contactId: "contact-1", status: "OPEN", channel: "whatsapp", channelId: "ch-1", waJid: null,
  organizationId: ORG, number: 10, createdAt: new Date("2026-09-30T09:00:00Z"), lastInboundAt: new Date("2026-09-30T09:30:00Z"),
  assignedToId: null, assignedTo: null, pinnedNoteId: null, channelRef: { ...CHANNEL },
};
const withOrg = <T,>(fn: () => Promise<T>): Promise<T> =>
  runWithContext({ organizationId: ORG, userId: "user-1", isSuperAdmin: false }, fn) as Promise<T>;
const args = { conversationId: "conv-1", actor: ACTOR, templateName: "boas_vindas", languageCode: "pt_BR" };

let world: OutboundWorld;
beforeEach(() => {
  vi.clearAllMocks();
  world = installWorld();
  world.channel({ id: "ch-1", organizationId: ORG });
  world.contact({ id: "contact-1", organizationId: ORG, phone: "+5511987654321" });
  world.block("contact-1", { organizationId: ORG });
  h.getConversationLite.mockResolvedValue(conv);
  h.resolveOutboundChannel.mockImplementation(async (a: { conv: { channelRef: unknown; channelId: string | null } }) => ({
    ok: true, channelRef: a.conv.channelRef, channelId: a.conv.channelId,
  }));
  h.requireChannelScope.mockResolvedValue(null);
  h.metaConfigured.mockReturnValue(true);
  h.messageCreate.mockImplementation(async (a: { data: Record<string, unknown> }) => ({ id: "msg-1", createdAt: new Date(), ...a.data }));
  h.messageCount.mockResolvedValue(1);
  h.enqueueMetaOutbound.mockResolvedValue({ id: "job-1" });
  h.conversationFindUnique.mockResolvedValue({ ...conv, contact: { phone: "+5511987654321", whatsappBsuid: null } });
  h.templateConfigFindFirst.mockResolvedValue(null);
  h.getTemplateByGraphId.mockReset();
  h.lookupCategory.mockReset().mockResolvedValue("MARKETING");
});
afterEach(() => uninstallWorld());

const nothingSaved = () => {
  expect(h.messageCreate).not.toHaveBeenCalled();
  expect(h.enqueueMetaOutbound).not.toHaveBeenCalled();
};

describe("sendTemplateToConversation: bloqueio por contato (pré-checagem)", () => {
  it("MARKETING com o contato bloqueado: 409 CONTACT_OPTED_OUT, nada gravado nem enfileirado", async () => {
    const out = await withOrg(() => sendTemplateToConversation(args));
    expect(out).toMatchObject({ ok: false, status: 409, code: "CONTACT_OPTED_OUT" });
    nothingSaved();
  });

  it("categoria desconhecida (Graph sem resposta): 409, nunca presume operacional", async () => {
    h.lookupCategory.mockResolvedValue("UNKNOWN");
    expect(await withOrg(() => sendTemplateToConversation(args))).toMatchObject({ ok: false, status: 409 });
    h.lookupCategory.mockRejectedValue(new Error("graph fora do ar"));
    expect(await withOrg(() => sendTemplateToConversation(args))).toMatchObject({ ok: false, status: 409 });
    nothingSaved();
  });

  it("UTILITY sem vínculo atual: 409; negócio ganho não conta", async () => {
    h.lookupCategory.mockResolvedValue("UTILITY");
    world.deal({ contactId: "contact-1", organizationId: ORG, status: "WON" });
    expect(await withOrg(() => sendTemplateToConversation(args))).toMatchObject({ ok: false, status: 409, code: "CONTACT_OPTED_OUT" });
    nothingSaved();
  });

  it("UTILITY por pessoa na conversa ativa com mensagem do cliente na janela: sai como RESPOSTA (contexto de resposta, não vínculo)", async () => {
    h.lookupCategory.mockResolvedValue("UTILITY");
    world.conversation({ id: "conv-1", organizationId: ORG, contactId: "contact-1", channelId: "ch-1" });
    world.inbound("conv-1", { organizationId: ORG, hoursAgo: 1, channelId: "ch-1" });
    const out = await withOrg(() => sendTemplateToConversation(args));
    expect(out).toMatchObject({ ok: true });
    expect(h.enqueueMetaOutbound).toHaveBeenCalledTimes(1);
  });

  it("UTILITY com mensagem comum do cliente fora da janela (3 e 6 dias): 409, mensagem comum não libera por prazo", async () => {
    h.lookupCategory.mockResolvedValue("UTILITY");
    world.conversation({ id: "conv-1", organizationId: ORG, contactId: "contact-1", channelId: "ch-1" });
    world.inbound("conv-1", { organizationId: ORG, hoursAgo: 24 * 3, channelId: "ch-1" });
    world.inbound("conv-1", { organizationId: ORG, hoursAgo: 24 * 6, channelId: "ch-1" });
    expect(await withOrg(() => sendTemplateToConversation(args))).toMatchObject({ ok: false, status: 409, code: "CONTACT_OPTED_OUT" });
    nothingSaved();
  });

  it("consulta do bloqueio falhando: 423 PROACTIVE_SENDS_STOPPED e nada gravado (retém)", async () => {
    world.w.fail.add("lookup");
    expect(await withOrg(() => sendTemplateToConversation(args))).toMatchObject({ ok: false, status: 423, code: "PROACTIVE_SENDS_STOPPED" });
    nothingSaved();
  });

  it("contato sem bloqueio: sai como hoje, sem consultar a Graph pela categoria", async () => {
    world.w.optouts.length = 0;
    const out = await withOrg(() => sendTemplateToConversation(args));
    expect(out).toMatchObject({ ok: true });
    expect(h.lookupCategory).not.toHaveBeenCalled();
  });

  it("a categoria é pedida com a língua da configuração local quando a tela não manda", async () => {
    h.templateConfigFindFirst.mockResolvedValue({ id: "t1", category: "MARKETING", metaTemplateId: null, language: "en_US", hasButtons: false, buttonTypes: [] });
    await withOrg(() => sendTemplateToConversation({ ...args, languageCode: null }));
    expect(h.lookupCategory).toHaveBeenCalledWith("boas_vindas", "en_US");
  });
});
