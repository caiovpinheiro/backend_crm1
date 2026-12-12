/**
 * Consumidor Baileys: restaura autor e origem carimbados no enfileiramento
 * (o worker roda sem ator; sem isso a origem real se perderia).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/audio-convert", () => ({ guessInputExt: vi.fn(), prepareWhatsAppAudio: vi.fn() }));
vi.mock("@/lib/storage/local", () => ({ parseStoragePath: vi.fn(), readStoredFile: vi.fn() }));
vi.mock("@/services/activity-log", () => ({ logMessageFailed: vi.fn() }));
vi.mock("@/lib/realtime-events", () => ({ publishMessageStatus: vi.fn() }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: vi.fn() }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageChange: vi.fn(), noteMessageRowChange: vi.fn() }));
vi.mock("../contact-typing", () => ({ noteContactActivity: vi.fn() }));
vi.mock("@/lib/queue", () => ({ BAILEYS_OUTBOUND_QUEUE_NAME: "baileys-outbound" }));
// A trava de fila (Redis) fica de fora: o processador só repassa a execução.
vi.mock("@/lib/proactive-send-queue", () => ({
  PROACTIVE_HOLD_EXPIRED_MESSAGE: "expirado",
  runProactiveAwareJob: (_j: unknown, _t: unknown, _i: unknown, fn: () => Promise<unknown>) => fn(),
}));

import { outboundOriginMark, resolveOutboundSender } from "@/lib/outbound-guard-scope";
import { baileysOutboundProcessor } from "../outbound-consumer";

function run(data: Record<string, unknown>) {
  const seen: Array<{ origin: string; sender: string }> = [];
  const manager = {
    getSession: () => ({
      socket: {},
      sendMessage: async () => {
        seen.push({ origin: outboundOriginMark(), sender: resolveOutboundSender() });
      },
    }),
  };
  const job = {
    id: "j1",
    data: { channelId: "ch-1", to: "5511999999999", content: "", messageType: "reaction", reaction: { emoji: "x", key: { id: "k", fromMe: true } }, ...data },
  };
  return baileysOutboundProcessor(manager as never)(job as never).then(() => seen);
}

describe("consumidor Baileys restaura a origem carimbada", () => {
  it("origem e autor do payload valem dentro do envio", async () => {
    expect(await run({ outboundSender: "nonhuman", outboundOrigin: "ai" })).toEqual([{ origin: "ai", sender: "nonhuman" }]);
  });

  it("job anterior ao deploy (sem carimbo): autor human, sem origem declarada", async () => {
    const [s] = await run({});
    expect(s.sender).toBe("human");
    expect(s.origin).toBe("unknown");
  });
});

describe("consumidor Baileys entrega a conversa do job à decisão de bloqueio (N-A)", () => {
  async function sendOptsOf(data: Record<string, unknown>) {
    const calls: unknown[][] = [];
    const manager = { getSession: () => ({ socket: {}, sendMessage: async (...a: unknown[]) => void calls.push(a) }) };
    const job = { id: "j2", data: { channelId: "ch-2", to: "123@lid", content: "Olá", messageType: "text", ...data } };
    await baileysOutboundProcessor(manager as never)(job as never);
    return calls[0]![2];
  }

  it("texto com conversationId: o envio leva a conversa (identifica o contato do LID)", async () => {
    expect(await sendOptsOf({ conversationId: "cv-9" })).toMatchObject({ conversationId: "cv-9" });
  });

  it("sem conversationId no job: null (a decisão cai no mapeamento por organização)", async () => {
    expect(await sendOptsOf({})).toMatchObject({ conversationId: null });
  });
});
