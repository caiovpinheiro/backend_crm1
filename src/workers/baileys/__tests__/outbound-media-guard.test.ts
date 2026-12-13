/**
 * Etapa 1.1 — mídia do envio Baileys: storage só da org dona do canal;
 * `/uploads` confinado; URL externa baixada pelo safe-fetch; nada mais é
 * entregue ao Baileys como `{ url }` (que abriria caminho local do servidor).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sent: [] as unknown[],
  safeFetchBytes: vi.fn(),
  readStoredFile: vi.fn(),
  readFile: vi.fn(),
  messageUpdate: vi.fn(async () => ({ id: "m1", conversationId: "c1" })),
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    channel: { findUnique: vi.fn(async () => ({ organizationId: "org-a" })) },
    message: { update: h.messageUpdate, findUnique: vi.fn(async () => null) },
  },
}));
vi.mock("@/lib/audio-convert", () => ({ guessInputExt: vi.fn(), prepareWhatsAppAudio: vi.fn() }));
vi.mock("@/lib/storage/local", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/storage/local")>();
  return { ...actual, readStoredFile: h.readStoredFile };
});
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return { ...actual, readFile: h.readFile, default: { ...actual, readFile: h.readFile } };
});
vi.mock("@/lib/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/safe-fetch")>();
  return { ...actual, safeFetchBytes: h.safeFetchBytes };
});
vi.mock("@/services/activity-log", () => ({ logMessageFailed: vi.fn() }));
vi.mock("@/lib/realtime-events", () => ({ publishMessageStatus: vi.fn() }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: vi.fn(async (_o: string, fn: () => unknown) => fn()) }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageChange: vi.fn(), noteMessageRowChange: vi.fn() }));
vi.mock("../contact-typing", () => ({ noteContactActivity: vi.fn() }));
vi.mock("@/lib/queue", () => ({ BAILEYS_OUTBOUND_QUEUE_NAME: "baileys-outbound" }));
vi.mock("@/lib/proactive-send-queue", () => ({
  PROACTIVE_HOLD_EXPIRED_MESSAGE: "expirado",
  runProactiveAwareJob: (_j: unknown, _t: unknown, _i: unknown, fn: () => Promise<unknown>) => fn(),
}));

import { SafeFetchError } from "@/lib/safe-fetch";
import { baileysOutboundProcessor } from "../outbound-consumer";

function run(mediaUrl: string) {
  const manager = {
    getSession: () => ({
      socket: {},
      sendMessage: async (_jid: string, content: unknown) => {
        h.sent.push(content);
        return { key: { id: "wamid" } };
      },
    }),
  };
  const job = {
    id: "j1",
    data: { channelId: "ch-1", to: "5511999999999", content: "", messageType: "image", mediaUrl },
  };
  return baileysOutboundProcessor(manager as never)(job as never);
}

beforeEach(() => {
  h.sent.length = 0;
  h.safeFetchBytes.mockReset();
  h.readStoredFile.mockReset();
  h.readFile.mockReset();
});

const imageOf = (i = 0) => (h.sent[i] as { image: unknown }).image;

describe("envio Baileys — origem da mídia", () => {
  it("storage da própria org: lê o arquivo", async () => {
    h.readStoredFile.mockResolvedValue({ buffer: Buffer.from("img"), mimeType: "image/png" });
    await run("/api/storage/org-a/attachments/a.png");
    expect(imageOf()).toEqual(Buffer.from("img"));
  });

  it("storage de outra org: não lê e não envia", async () => {
    await expect(run("/api/storage/org-b/attachments/a.png")).rejects.toThrow(/não permitido/);
    expect(h.readStoredFile).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
  });

  it("caminho local absoluto: nunca vira { url } para o Baileys", async () => {
    await expect(run("/etc/passwd")).rejects.toThrow(/não permitido/);
    await expect(run("file:///etc/passwd")).rejects.toThrow(/não permitido/);
    await expect(run("/uploads/../../etc/passwd")).rejects.toThrow(/não permitido/);
    expect(h.readFile).not.toHaveBeenCalled();
    expect(h.sent).toHaveLength(0);
  });

  it("URL externa: baixada pelo safe-fetch e enviada como bytes", async () => {
    h.safeFetchBytes.mockResolvedValue({ response: new Response(null, { status: 200 }), buffer: Buffer.from("ext") });
    await run("https://cdn.example.com/a.png");
    expect(h.safeFetchBytes).toHaveBeenCalledTimes(1);
    expect(h.safeFetchBytes.mock.calls[0][2]).toMatchObject({ timeoutMs: 20_000, maxRedirects: 3 });
    expect(imageOf()).toEqual(Buffer.from("ext"));
  });

  it("URL para rede interna (recusada pelo safe-fetch): não envia", async () => {
    h.safeFetchBytes.mockRejectedValue(new SafeFetchError("blocked_url", "privado"));
    await expect(run("http://169.254.169.254/latest")).rejects.toThrow(/não permitido/);
    expect(h.sent).toHaveLength(0);
  });
});
