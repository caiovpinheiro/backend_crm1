import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Espera do áudio pelo worker: o desfecho "cancelado pelo job" (`cancelled:*`) não é falha de envio;
 * "pending" depois do prazo só é incerto com `uncertainOnTimeout` (padrão: conta como enviado, como antes).
 */

const mocks = vi.hoisted(() => ({
  enqueue: vi.fn(async (_p: unknown) => ({ id: "job-1" })),
  status: vi.fn(async (): Promise<{ sendStatus: string; sendError: string | null }> => ({ sendStatus: "pending", sendError: null })),
}));

vi.mock("@/lib/audio-convert", () => ({ WHATSAPP_VIDEO_MAX_BYTES: 16 * 1024 * 1024 }));
vi.mock("@/lib/queue", () => ({ enqueueMetaAttach: mocks.enqueue }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org-1", getRequestContext: () => undefined }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: {
      findMany: vi.fn(async () => []),
      findUnique: (...a: unknown[]) => mocks.status(...(a as [])),
      create: vi.fn(async () => ({ id: "m-1", createdAt: new Date("2026-01-01T10:00:00Z") })),
      updateMany: vi.fn(),
    },
    conversation: {
      findUnique: vi.fn(async () => ({ id: "conv-1", organizationId: "org-1", channelId: "ch-1", waJid: null, channelRef: { id: "ch-1", config: {}, provider: "META" } })),
    },
    user: { findUnique: vi.fn(async () => ({ name: "Agente" })) },
  },
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/lib/send-whatsapp", () => ({ isBaileysChannel: () => false, sendWhatsAppMedia: vi.fn() }));
vi.mock("@/lib/storage/local", () => ({
  parseStoragePath: () => ({ orgId: "org-1", bucket: "attachments", fileName: "voz.mp3" }),
  resolveOutboundAttachmentMime: (o: { rawType?: string }) => o.rawType || "application/octet-stream",
}));
vi.mock("@/lib/storage/read-for-send", () => ({ isOrgOwnedStorageUrl: () => true, isStorageUrlOfOrg: () => true, readStoredMediaForSend: vi.fn() }));
vi.mock("@/lib/meta-whatsapp/client", () => ({ metaClientFromConfig: () => ({ configured: true, uploadMedia: vi.fn() }) }));
vi.mock("@/jobs/whatsapp/meta-attach.job", () => ({ processMetaAttach: vi.fn() }));
vi.mock("@/services/ai/phone-allowlist", () => ({ isContactAllowedForAi: async () => true }));
vi.mock("@/services/ai/send-agent-message", () => ({ assertAiStillAuthorized: async () => ({ ok: true }) }));

import { sendAgentFollowUpMedia, type MediaSendReport } from "../send-agent-media";

const AUDIO = { url: "/api/storage/org-1/attachments/voz.mp3", mimeType: "audio/mpeg", name: "voz.mp3" };

async function run(extra: Record<string, unknown> = {}) {
  let report: MediaSendReport | undefined;
  const sent = await sendAgentFollowUpMedia({
    conversationId: "conv-1", contactId: "c-1", agentUserId: "u-1", attachments: [AUDIO], waitForSendMs: 500,
    report: (r) => { report = r; }, ...extra,
  });
  return { sent, report };
}

describe("espera do áudio: desfechos", () => {
  beforeEach(() => vi.clearAllMocks());

  it("cancelado pelo job (cancelled:superseded): não conta como enviado nem como falha", async () => {
    mocks.status.mockResolvedValue({ sendStatus: "failed", sendError: "cancelled:superseded" });
    const { sent, report } = await run();
    expect(sent).toBe(0);
    expect(report?.cancelled).toEqual(["m-1"]);
    expect(report?.failedMessageIds).toBeUndefined();
  });

  it("falha de verdade continua falha (texto de contingência pode seguir)", async () => {
    mocks.status.mockResolvedValue({ sendStatus: "failed", sendError: "meta 131000" });
    const { sent, report } = await run();
    expect(sent).toBe(0);
    expect(report?.failedMessageIds).toEqual(["m-1"]);
    expect(report?.cancelled).toBeUndefined();
  });

  it("falha vinda da trava de duplicata/sem confirmação: com a entrega protegida é INCERTA (nada de texto de contingência)", async () => {
    mocks.status.mockResolvedValue({ sendStatus: "failed", sendError: "Retida pela trava de envio: o envio anterior desta mesma mensagem não teve confirmação da Meta e pode já ter chegado ao contato." });
    const guarded = await run({ uncertainOnTimeout: true });
    expect(guarded.sent).toBe(0);
    expect(guarded.report?.uncertain).toEqual(["m-1"]);
    expect(guarded.report?.failedMessageIds).toBeUndefined();
  });

  it("ainda pendente no prazo: padrão conta como enviado (como antes); com uncertainOnTimeout é incerto", async () => {
    mocks.status.mockResolvedValue({ sendStatus: "pending", sendError: null });
    expect((await run()).sent).toBe(1);
    const guarded = await run({ uncertainOnTimeout: true });
    expect(guarded.sent).toBe(0);
    expect(guarded.report?.uncertain).toEqual(["m-1"]);
  });
});
