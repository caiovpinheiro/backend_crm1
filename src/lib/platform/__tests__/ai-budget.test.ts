/**
 * Etapa 2.1 — teto de uso das chaves de IA da plataforma por empresa.
 * Rate-limit real (memória do Vitest); os tetos vêm de env lida no load.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

// Empresas destes testes não são "só credenciais próprias" (piloto).
vi.mock("@/lib/platform/platform-resources", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform/platform-resources")>()),
  isOwnCredentialsOnly: vi.fn(async () => false),
  platformFallbackAllowed: vi.fn(async () => true),
}));

vi.mock("@/lib/rate-limit-reject-log", () => ({ logRateLimitReject: () => undefined }));

async function load(env: Record<string, string>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const rl = await import("@/lib/rate-limit");
  rl.resetRateLimitersForTests();
  return import("@/lib/platform/ai-budget");
}

const ENV_KEYS = [
  "PLATFORM_COPILOT_MAX_PER_MINUTE",
  "PLATFORM_COPILOT_DAILY_TOKENS",
  "PLATFORM_TRANSCRIBE_MAX_PER_MINUTE",
  "PLATFORM_TRANSCRIBE_DAILY_MAX",
];
afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  vi.resetModules();
});

describe("reservePlatformAi", () => {
  it("ritmo por minuto é por empresa", async () => {
    const { reservePlatformAi } = await load({ PLATFORM_TRANSCRIBE_MAX_PER_MINUTE: "2" });
    expect((await reservePlatformAi("org-a", "transcribe")).ok).toBe(true);
    expect((await reservePlatformAi("org-a", "transcribe")).ok).toBe(true);
    const third = await reservePlatformAi("org-a", "transcribe");
    expect(third).toMatchObject({ ok: false, reason: "rate" });
    expect((await reservePlatformAi("org-b", "transcribe")).ok).toBe(true);
  });

  it("teto diário de transcrição", async () => {
    const { reservePlatformAi } = await load({ PLATFORM_TRANSCRIBE_DAILY_MAX: "1" });
    expect((await reservePlatformAi("org-a", "transcribe")).ok).toBe(true);
    expect(await reservePlatformAi("org-a", "transcribe")).toMatchObject({ ok: false, reason: "budget" });
  });

  it("tokens gastos pelo copiloto fecham o orçamento do dia da empresa", async () => {
    const { reservePlatformAi, recordCopilotTokens } = await load({ PLATFORM_COPILOT_DAILY_TOKENS: "1000" });
    expect((await reservePlatformAi("org-a", "copilot")).ok).toBe(true);
    await recordCopilotTokens("org-a", 1500);
    expect(await reservePlatformAi("org-a", "copilot")).toMatchObject({ ok: false, reason: "budget" });
    expect((await reservePlatformAi("org-b", "copilot")).ok).toBe(true);
  });

  it("copiloto e transcrição têm orçamentos separados", async () => {
    const { reservePlatformAi, recordCopilotTokens } = await load({ PLATFORM_COPILOT_DAILY_TOKENS: "10" });
    await reservePlatformAi("org-a", "copilot");
    await recordCopilotTokens("org-a", 100);
    expect((await reservePlatformAi("org-a", "transcribe")).ok).toBe(true);
  });
});

describe("cache de transcrição", () => {
  it("mesmo áudio, mesma empresa: devolve o texto; outra empresa: não", async () => {
    const { getCachedTranscript, setCachedTranscript } = await load({});
    const audio = new Uint8Array([1, 2, 3, 4]);
    expect(await getCachedTranscript("org-a", audio)).toBeNull();
    await setCachedTranscript("org-a", audio, "olá");
    expect(await getCachedTranscript("org-a", audio)).toBe("olá");
    expect(await getCachedTranscript("org-b", audio)).toBeNull();
  });
});
