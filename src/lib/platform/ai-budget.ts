/**
 * Consumo das chaves de IA DA PLATAFORMA por empresa (Etapa 2.1).
 *
 * Só vale para chamadas pagas por nós: copiloto de automação (Anthropic da
 * plataforma) e transcrição pelo Groq da plataforma (rota `/api/transcribe`
 * e o fallback do agente sem chave). Agente com a chave do próprio cliente
 * não passa por aqui.
 *
 * Empresa "só credenciais próprias" (piloto externo) é recusada sempre
 * (`reason: "policy"`), antes de qualquer consumo.
 *
 * Tetos técnicos por env (ver `RATE_LIMIT_PROFILES`), não planos: ritmo por
 * minuto e orçamento diário por empresa. Redis fora do ar = libera
 * (fail-open, como o resto da API autenticada).
 */
import { createHash } from "node:crypto";

import { get as cacheGet, set as cacheSet } from "@/lib/cache";
import { getLogger } from "@/lib/logger";
import { isOwnCredentialsOnly, OWN_CREDENTIALS_REQUIRED_MESSAGE } from "@/lib/platform/platform-resources";
import { consumeRateLimit } from "@/lib/rate-limit";

const log = getLogger("platform-ai-budget");

export type PlatformAiKind = "copilot" | "transcribe";

export type PlatformAiDecision =
  | { ok: true }
  | { ok: false; reason: "rate" | "budget" | "policy"; retryAfterSec: number; message: string };

const MESSAGES: Record<PlatformAiKind, { rate: string; budget: string }> = {
  copilot: {
    rate: "Muitos pedidos ao assistente de automação. Aguarde um instante.",
    budget: "O assistente de automação atingiu o limite diário de uso desta empresa. Tente amanhã.",
  },
  transcribe: {
    rate: "Muitas transcrições em sequência. Aguarde um instante.",
    budget: "A transcrição de áudio atingiu o limite diário desta empresa. Tente amanhã.",
  },
};

/**
 * Reserva uma chamada: consome 1 do ritmo por minuto e 1 do orçamento
 * diário. Chamar ANTES da chamada paga; recusado, não chame o provedor.
 */
export async function reservePlatformAi(
  organizationId: string,
  kind: PlatformAiKind,
): Promise<PlatformAiDecision> {
  // Piloto "só credenciais próprias": a chave da plataforma nunca é usada.
  if (await isOwnCredentialsOnly(organizationId)) {
    return { ok: false, reason: "policy", retryAfterSec: 0, message: OWN_CREDENTIALS_REQUIRED_MESSAGE };
  }
  const [rateProfile, budgetProfile] =
    kind === "copilot"
      ? (["ai.copilot.rpm", "ai.copilot.tokens"] as const)
      : (["ai.transcribe.rpm", "ai.transcribe.daily"] as const);
  const rate = await consumeRateLimit(`org:${organizationId}:${kind}`, rateProfile);
  if (!rate.allowed) {
    return { ok: false, reason: "rate", retryAfterSec: rate.retryAfterSec, message: MESSAGES[kind].rate };
  }
  const budget = await consumeRateLimit(`org:${organizationId}:${kind}`, budgetProfile);
  if (!budget.allowed) {
    log.warn({ organizationId, kind }, "orçamento diário da IA da plataforma atingido");
    return { ok: false, reason: "budget", retryAfterSec: budget.retryAfterSec, message: MESSAGES[kind].budget };
  }
  return { ok: true };
}

/**
 * Lança os tokens gastos pelo copiloto no orçamento diário (1 já foi na
 * reserva). Passar do teto aqui só fecha as próximas reservas do dia.
 */
export async function recordCopilotTokens(organizationId: string, tokens: number): Promise<void> {
  const extra = Math.floor(Number(tokens)) - 1;
  if (!Number.isFinite(extra) || extra <= 0) return;
  await consumeRateLimit(`org:${organizationId}:copilot`, "ai.copilot.tokens", extra);
}

const TRANSCRIPT_TTL_SEC = 7 * 24 * 3600;

function transcriptKey(organizationId: string, audio: Uint8Array): string {
  const digest = createHash("sha256").update(audio).digest("hex");
  return `platform-transcript:${organizationId}:${digest}`;
}

/** Transcrição já feita do MESMO áudio nesta empresa (7 dias). */
export async function getCachedTranscript(organizationId: string, audio: Uint8Array): Promise<string | null> {
  try {
    const hit = await cacheGet<string>(transcriptKey(organizationId, audio));
    return typeof hit === "string" ? hit : null;
  } catch {
    return null;
  }
}

export async function setCachedTranscript(organizationId: string, audio: Uint8Array, text: string): Promise<void> {
  if (!text) return;
  try {
    await cacheSet(transcriptKey(organizationId, audio), text, TRANSCRIPT_TTL_SEC);
  } catch {
    // cache é otimização; falha não muda a resposta
  }
}
