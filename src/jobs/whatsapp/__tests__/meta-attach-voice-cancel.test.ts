import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findMany: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  readStoredFile: vi.fn(),
  uploadMedia: vi.fn(),
  sendMediaById: vi.fn(),
  cache: new Map<string, string>(),
  definitive: vi.fn(() => false),
}));
vi.mock("@/lib/cache/redis-client", () => ({
  getCacheClient: () => ({
    get: async (k: string) => mocks.cache.get(k) ?? null,
    set: async (k: string, v: string) => void mocks.cache.set(k, v),
    del: async (k: string) => void mocks.cache.delete(k),
  }),
}));

vi.mock("@/lib/audio-convert", () => ({
  guessInputExt: () => "mp3",
  metaCloudAudioUploadBlocked: () => null,
  prepareWhatsAppAudio: vi.fn(),
  WHATSAPP_VIDEO_MAX_BYTES: 16 * 1024 * 1024,
  WHATSAPP_VIDEO_TOO_LARGE_MESSAGE: "Vídeo acima do limite.",
}));
vi.mock("@/lib/channels/config", () => ({ getDecryptedChannelConfig: () => ({}) }));
vi.mock("@/lib/meta-whatsapp/client", () => ({
  formatMetaSendError: (e: unknown) => String(e),
  isDefinitiveMetaRejection: mocks.definitive,
  metaClientFromConfig: () => ({ configured: true, uploadMedia: mocks.uploadMedia, sendMediaById: mocks.sendMediaById }),
}));
vi.mock("@/services/post-close-return", () => ({ isCourtesyOnlyInbound: (c: string | null) => /^(ok|obrigado)$/i.test((c ?? "").trim()) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: { findUnique: mocks.findUnique, update: mocks.update, updateMany: mocks.updateMany, findMany: mocks.findMany },
    conversation: { update: vi.fn(async () => ({})) },
    channel: { findUnique: vi.fn(async () => ({ id: "ch-1", provider: "META", config: {} })) },
  },
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/lib/storage/local", () => ({
  mimeFromFilename: () => "video/mp4",
  parseStoragePath: () => ({ orgId: "org-1", bucket: "attachments", fileName: "guia.mp4" }),
  readLegacyUploadsFile: vi.fn(async () => null),
  readStoredFile: mocks.readStoredFile,
  resolveOutboundAttachmentMime: () => "video/mp4",
}));
vi.mock("@/lib/storage/read-for-send", () => ({ readStoredMediaForSend: vi.fn(async () => null) }));
vi.mock("@/services/activity-log", () => ({ logMessageFailed: vi.fn() }));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(async () => undefined) }));

import { processMetaAttach } from "../meta-attach.job";

const payload = {
  conversationId: "conv-1",
  messageId: "m-1",
  organizationId: "org-1",
  originalName: "guia.mp4",
  mime: "video/mp4",
  caption: "",
  kind: "video" as const,
};


const audio = { ...payload, kind: "audio" as const, mime: "audio/mpeg", originalName: "voz.mp3" };
const row = (over: Record<string, unknown> = {}) => ({
  id: "m-1", sendStatus: "pending", sendError: null, externalId: null, mediaUrl: "/api/storage/org-1/attachments/voz.mp3", messageType: "audio",
  channelId: "ch-1", conversationId: "conv-1",
  conversation: { id: "conv-1", contactId: "c-1", channelId: "ch-1", organizationId: "org-1", contact: { phone: "5511999990000", whatsappBsuid: null } },
  ...over,
});

describe("job de anexo Meta — resposta de voz superada", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue(row());
    mocks.updateMany.mockResolvedValue({ count: 1 });
    mocks.update.mockResolvedValue({});
    mocks.findMany.mockResolvedValue([]);
  });

  it("cliente escreveu depois do instante: cancelled:superseded, a Meta não é chamada", async () => {
    mocks.findMany.mockResolvedValue([{ content: "e o prazo?", messageType: "text" }]);
    const res = await processMetaAttach({ ...audio, supersedeAfter: "2026-12-11T15:00:00.000Z" });
    expect(res.sendStatus).toBe("failed");
    expect(res.metaError).toBe("cancelled:superseded");
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { sendStatus: "failed", sendError: "cancelled:superseded" } }));
    expect(mocks.sendMediaById).not.toHaveBeenCalled();
    expect(mocks.readStoredFile).not.toHaveBeenCalled();
  });

  it("erro ao ler mensagem nova: na dúvida não envia (cancelled:check_failed), a Meta não é chamada", async () => {
    mocks.findMany.mockRejectedValue(new Error("db fora"));
    const res = await processMetaAttach({ ...audio, supersedeAfter: "2026-12-11T15:00:00.000Z" });
    expect(res.sendStatus).toBe("failed");
    expect(res.metaError).toBe("cancelled:check_failed");
    expect(mocks.sendMediaById).not.toHaveBeenCalled();
    expect(mocks.readStoredFile).not.toHaveBeenCalled();
  });

  it("só cortesia depois do instante: segue o envio (não cancela)", async () => {
    mocks.findMany.mockResolvedValue([{ content: "obrigado", messageType: "text" }]);
    mocks.readStoredFile.mockResolvedValue(null);
    const res = await processMetaAttach({ ...audio, supersedeAfter: "2026-12-11T15:00:00.000Z" });
    expect(res.metaError).not.toBe("cancelled:superseded");
  });

  it("sem supersedeAfter (padrão): nem consulta mensagem nova", async () => {
    mocks.readStoredFile.mockResolvedValue(null);
    await processMetaAttach(audio);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("pedido de cancelamento do reconciliador: o job confirma (ack) e não chama a Meta", async () => {
    mocks.findUnique.mockResolvedValue(row({ sendStatus: "failed", sendError: "cancelled:request" }));
    const res = await processMetaAttach(audio);
    expect(res.sendStatus).toBe("failed");
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { sendError: "cancelled:ack" } }));
    expect(mocks.sendMediaById).not.toHaveBeenCalled();
  });
});
