/**
 * N6: a rota humana de anexo faz a pré-checagem do bloqueio por contato com a MESMA decisão
 * central da última etapa, ANTES de reabrir ticket, gravar a bolha ou subir o arquivo. A tela
 * recebe 409 CONTACT_OPTED_OUT (423 se a consulta falhar), não um erro genérico depois.
 * Resposta a mensagem do cliente (janela, conversa ativa, mesmo canal) sai; nota não é envio.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://fake-queue.localhost:6379";
  return {
    conv: {
      id: "conv_1",
      externalId: null,
      contactId: "contact_1",
      status: "OPEN",
      channel: "whatsapp",
      channelId: "ch_1",
      waJid: null,
      organizationId: "org_1",
      number: 7,
      createdAt: new Date("2026-10-05T10:00:00Z"),
      lastInboundAt: new Date(),
      assignedToId: "user_a",
      assignedTo: null,
      pinnedNoteId: null,
      channelRef: {
        id: "ch_1",
        provider: "META_CLOUD_API",
        config: { phoneNumberId: "p1" },
        name: "Canal",
        phoneNumber: null,
        type: "WHATSAPP",
        status: "ACTIVE",
      },
    },
    calls: [] as string[],
    enqueue: vi.fn(),
    wait: vi.fn(),
    publish: vi.fn(),
    graph: vi.fn(),
    queueAdd: vi.fn(),
    mark: vi.fn(),
    metaConfigured: true,
    audit: vi.fn(async () => undefined),
  };
});

vi.mock("@/lib/auth-helpers", async () => {
  const { runWithContext } = await import("@/lib/request-context");
  return {
    withOrgContext: async (handler: (s: unknown) => unknown) =>
      runWithContext(
        { organizationId: "org_1", userId: "user_a", isSuperAdmin: false } as never,
        () =>
          handler({
            user: { id: "user_a", name: "Ana", organizationId: "org_1", role: "MEMBER" },
          }),
      ),
  };
});
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/conversation-access", () => ({
  requireConversationAccessAndLoad: vi.fn(
    async (_s: unknown, id: string, load: (w: unknown) => Promise<unknown>) => ({
      conversation: await load({ id }),
    }),
  ),
}));
vi.mock("@/lib/prisma", () => {
  const track =
    <T>(label: string, result: (args: Record<string, unknown>) => T) =>
    vi.fn(async (args: Record<string, unknown>) => {
      h.calls.push(label);
      return result(args);
    });
  return {
    prisma: {
      conversation: {
        findFirst: track("conversation.findFirst", () => h.conv),
        findUnique: track("conversation.findUnique", () => h.conv),
        update: track("conversation.update", () => h.conv),
      },
      message: {
        create: track("message.create", (args) => ({
          id: "msg_1",
          createdAt: new Date("2026-10-05T10:01:00Z"),
          ...(args.data as Record<string, unknown>),
        })),
        updateMany: track("message.updateMany", () => ({ count: 1 })),
      },
      contact: {
        findUnique: track("contact.findUnique", () => ({ phone: "+55 11 99999-0000", whatsappBsuid: null })),
      },
      messageTemplate: { findMany: track("messageTemplate.findMany", () => []) },
      deal: { findFirst: track("deal.findFirst", () => null) },
      note: { create: track("note.create", () => ({ id: "n1" })) },
    },
  };
});
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/authz/resource-policy", () => ({ requireChannelScope: vi.fn(async () => null) }));
vi.mock("@/lib/outbound-channel", () => ({
  resolveOutboundChannel: vi.fn(async () => ({
    ok: true,
    channelRef: h.conv.channelRef,
    channelId: h.conv.channelId,
  })),
}));
vi.mock("@/lib/channel-session", () => ({
  getConversationSession: vi.fn(async () => ({ active: true })),
  getContactChannelSession: vi.fn(async () => ({ active: true })),
}));
vi.mock("@/lib/audio-convert", () => ({
  WHATSAPP_VIDEO_MAX_BYTES: 16 * 1024 * 1024,
  WHATSAPP_VIDEO_TOO_LARGE_MESSAGE: "grande",
}));
vi.mock("@/lib/file-sniff", () => ({
  sniffAttachment: () => ({ mime: "image/png", ext: "png" }),
}));
vi.mock("@/lib/storage/local", () => ({
  generateFileName: () => "att-1.png",
  saveFile: vi.fn(async () => ({ url: "/api/storage/org_1/attachments/att-1.png" })),
  locateReusableStoredObject: vi.fn(async (p: { url: string }) => ({
    url: p.url,
    orgId: "org_1",
    bucket: "automation-media",
    fileName: "capa.png",
  })),
  resolveOrgOwnedReuseUrl: (raw: string) =>
    raw ? { url: raw, orgId: "org_1", bucket: "automation-media", fileName: "capa.png" } : null,
  resolveOutboundAttachmentMime: () => "image/png",
  reuseFileNameAliases: (n: string) => [n],
  statStoredFile: vi.fn(async () => null),
}));
vi.mock("@/lib/storage/ingest-product-cover", () => ({
  ingestProductCoverForReuse: vi.fn(async () => null),
}));
vi.mock("@/lib/storage/upstream-fallback", () => ({
  readUpstreamFallbackBytes: vi.fn(async () => null),
}));
vi.mock("@/lib/queue", () => ({ enqueueMetaAttach: h.enqueue }));
vi.mock("@/lib/audit/log", () => ({ logAudit: h.audit }));
vi.mock("@/lib/meta-whatsapp/client", () => ({
  // Qualquer método da Graph chamado na rota quebra o teste.
  metaClientFromConfig: () =>
    new Proxy(
      { configured: h.metaConfigured },
      {
        get: (target, prop) =>
          prop in target ? target[prop as "configured"] : (...args: unknown[]) => h.graph(prop, args),
      },
    ),
}));
vi.mock("@/lib/send-whatsapp", () => ({
  isBaileysChannel: () => false,
  sendWhatsAppMedia: vi.fn(),
}));
vi.mock("@/lib/realtime-events", () => ({ publishNewMessage: h.publish }));
vi.mock("@/services/conversations", async () => ({
  getConversationLite: vi.fn(async () => h.conv),
  reopenResolvedAsNewTicket: vi.fn(async () => ({ id: "conv_1" })),
}));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(async () => undefined) }));
vi.mock("@/services/scheduled-messages", () => ({
  cancelPendingForConversation: vi.fn(async () => undefined),
}));
vi.mock("@/services/product-sent-trigger", () => ({ markMessageProductSent: h.mark }));
vi.mock("@/lib/wait-message-send-status", () => ({ waitForMessageSendStatus: h.wait }));
vi.mock("@/services/activity-log", () => ({ logEvent: vi.fn(async () => undefined) }));

vi.mock("@/lib/prisma-base", async () => (await import("@/test-setup/outbound-prisma-mock")).prismaBaseMock());

import { POST } from "@/app/api/conversations/[id]/attachments/route";
import { installWorld, uninstallWorld } from "@/test-setup/outbound-harness";
import type { OutboundWorld } from "@/test-setup/outbound-world";

function uploadRequest(extra: Record<string, string> = {}): Request {
  const form = new FormData();
  form.append("file", new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], "foto.png", { type: "image/png" }));
  form.append("caption", "segue");
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return new Request("http://localhost/api/conversations/conv_1/attachments", { method: "POST", body: form });
}
const ctx = { params: Promise.resolve({ id: "conv_1" }) };

let world: OutboundWorld;
beforeEach(() => {
  h.calls.length = 0;
  h.enqueue.mockReset().mockResolvedValue({ id: "meta-attach-msg_1" });
  h.publish.mockReset();
  h.graph.mockReset();
  h.metaConfigured = true;
  world = installWorld();
  world.channel({ id: "ch_1", organizationId: "org_1" });
  world.contact({ id: "contact_1", organizationId: "org_1", phone: "+5511999990000" });
});
afterEach(() => uninstallWorld());

const nothingSent = () => {
  expect(h.enqueue).not.toHaveBeenCalled();
  expect(h.calls).not.toContain("message.create");
};

describe("POST /attachments: bloqueio por contato (pré-checagem)", () => {
  it("contato bloqueado, sem mensagem recente do cliente: 409 CONTACT_OPTED_OUT, nada gravado nem enfileirado", async () => {
    world.block("contact_1", { organizationId: "org_1" });
    const res = await POST(uploadRequest(), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "CONTACT_OPTED_OUT" });
    nothingSent();
  });

  it("consulta do bloqueio falhando: 423 e nada gravado (retém)", async () => {
    world.block("contact_1", { organizationId: "org_1" });
    world.w.fail.add("lookup");
    const res = await POST(uploadRequest(), ctx);
    expect(res.status).toBe(423);
    expect(await res.json()).toMatchObject({ code: "PROACTIVE_SENDS_STOPPED" });
    nothingSent();
  });

  it("falha ao ler o contexto da resposta: 423 (nunca presume)", async () => {
    world.block("contact_1", { organizationId: "org_1" });
    world.conversation({ id: "conv_1", organizationId: "org_1", contactId: "contact_1", channelId: "ch_1" });
    world.inbound("conv_1", { organizationId: "org_1", hoursAgo: 1, channelId: "ch_1" });
    world.w.fail.add("context");
    const res = await POST(uploadRequest(), ctx);
    expect(res.status).toBe(423);
    nothingSent();
  });

  it("resposta ao cliente que escreveu há 1 h na conversa ativa do canal: sai (201)", async () => {
    world.block("contact_1", { organizationId: "org_1" });
    world.conversation({ id: "conv_1", organizationId: "org_1", contactId: "contact_1", channelId: "ch_1" });
    world.inbound("conv_1", { organizationId: "org_1", hoursAgo: 1, channelId: "ch_1" });
    const res = await POST(uploadRequest(), ctx);
    expect(res.status).toBe(201);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
  });

  it("mensagem do cliente fora da janela de 24 h: 409", async () => {
    world.block("contact_1", { organizationId: "org_1" });
    world.conversation({ id: "conv_1", organizationId: "org_1", contactId: "contact_1", channelId: "ch_1" });
    world.inbound("conv_1", { organizationId: "org_1", hoursAgo: 30, channelId: "ch_1" });
    const res = await POST(uploadRequest(), ctx);
    expect(res.status).toBe(409);
    nothingSent();
  });

  it("contato sem bloqueio: sai como hoje; registro de outra organização não bloqueia", async () => {
    world.block("contact_1", { organizationId: "org_outra" });
    const res = await POST(uploadRequest(), ctx);
    expect(res.status).toBe(201);
  });

  it("nota interna com anexo não é envio: não consulta o bloqueio", async () => {
    world.block("contact_1", { organizationId: "org_1" });
    const before = world.w.reads.lookup;
    const res = await POST(uploadRequest({ asNote: "1" }), ctx);
    expect(res.status).not.toBe(409);
    expect(world.w.reads.lookup).toBe(before);
  });
});
