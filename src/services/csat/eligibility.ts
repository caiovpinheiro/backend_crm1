/**
 * CSAT igual para IA e pessoa: regras PURAS (sem banco, sem relógio, sem envio).
 *
 * - classe do atendente por autoria das saídas (nunca lê texto);
 * - sorteio determinístico por conversa (a mesma taxa para todas as classes);
 * - decisão de pulo, na ordem do desenho (opt-out, frequência, janela de 24 h,
 *   reaberta);
 * - leitura da nota (só o número de 1 a 5).
 */

import { createHash } from "node:crypto";

import { attendantKindOf, type AttendantKind } from "@/services/deal-outcome/classify";
import { isOptOut, withinWhatsAppWindow } from "@/services/ai-v2/agenda";

import type { CsatConfig } from "@/lib/csat/config";

export type AttendedBy = "ia" | "ia_pessoa" | "pessoa_ia" | "pessoa";
export type AttendedByOrNone = AttendedBy | "nenhum";

export const CSAT_STATUS = {
  reserved: "reserved",
  sent: "sent",
  answered: "answered",
  expired: "expired",
  failed: "failed",
  optedOut: "opted_out",
  skippedOptout: "skipped_optout",
  skippedFrequency: "skipped_frequency",
  skippedWindow: "skipped_window",
  skippedProactiveStop: "skipped_proactive_stop",
  cancelledReopened: "cancelled_reopened",
} as const;
export type CsatStatus = (typeof CSAT_STATUS)[keyof typeof CSAT_STATUS];

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

// ───────────────────────── classe do atendente ─────────────────────────

/**
 * Classe pela autoria das saídas não privadas: `ia` (só agente), `ia_pessoa`
 * (os dois, a última é de pessoa), `pessoa_ia` (os dois, a última é do agente),
 * `pessoa` (só pessoa). Só automação ou nenhuma saída = `nenhum` (não pesquisa).
 */
export function attendedByOf(counts: { ai: number; human: number }, last: AttendantKind): AttendedByOrNone {
  const hasAi = counts.ai > 0;
  const hasHuman = counts.human > 0;
  if (hasAi && hasHuman) return last === "human" ? "ia_pessoa" : "pessoa_ia";
  if (hasAi) return "ia";
  if (hasHuman) return "pessoa";
  return "nenhum";
}

export type OutAuthor = { authorType: "human" | "bot" | "system"; aiAgentUserId: string | null };

/** Contagens por tipo de autor, a partir de grupos (autor + contagem). */
export function countAttendants(groups: ReadonlyArray<OutAuthor & { count: number }>): { ai: number; human: number; bot: number } {
  const out = { ai: 0, human: 0, bot: 0 };
  for (const g of groups) {
    const k = attendantKindOf(g);
    if (k === "ai") out.ai += g.count;
    else if (k === "human") out.human += g.count;
    else if (k === "bot") out.bot += g.count;
  }
  return out;
}

// ───────────────────────── sorteio ─────────────────────────

/** `sha256(conversationId) mod 100`: o mesmo id sempre cai no mesmo balde. */
export function sampleBucketOf(conversationId: string): number {
  const digest = createHash("sha256").update(conversationId).digest("hex");
  return Number(BigInt(`0x${digest}`) % 100n);
}

/** Sorteada se `bucket < taxa×100`. Independe da classe do atendente. */
export function isSampled(bucket: number, sampleRate: number): boolean {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return false;
  return bucket < Math.round(Math.min(1, sampleRate) * 100);
}

// ───────────────────────── nota ─────────────────────────

const KEYCAP = "️?⃣";
const EDGE = "[\\s.,;:!?()\\[\\]\"'*_~]*";
const SCORE_RE = new RegExp(`^${EDGE}([1-5])(?:${KEYCAP})?${EDGE}$`);

/**
 * A mensagem conta como nota se for SÓ o número de 1 a 5 (aceita 1️⃣…5️⃣ e
 * espaço ou pontuação nas pontas). Qualquer outra coisa (0, 6, 10, "4,5",
 * "nota 4", texto) devolve null e segue o caminho normal.
 */
export function parseCsatScore(text: string | null | undefined): number | null {
  if (typeof text !== "string") return null;
  const m = SCORE_RE.exec(text.normalize("NFKC").trim());
  return m ? Number(m[1]) : null;
}

/** O pedido ainda aceita resposta? (`sentAt` dentro de `answerWindowHours`.) */
export function withinAnswerWindow(sentAt: Date | null | undefined, now: Date, answerWindowHours: number): boolean {
  if (!sentAt) return false;
  const age = now.getTime() - new Date(sentAt).getTime();
  return age >= 0 && age < answerWindowHours * HOUR_MS;
}

// ───────────────────────── tempo ─────────────────────────

/** Faixa de `closedAt` considerada neste tick: [agora − atraso − varredura, agora − atraso]. */
export function closedAtRange(now: Date, delayMinutes: number, scanWindowMs: number): { from: Date; to: Date } {
  const to = new Date(now.getTime() - delayMinutes * MINUTE_MS);
  return { from: new Date(to.getTime() - scanWindowMs), to };
}

// ───────────────────────── decisão ─────────────────────────

export type CsatDecisionFacts = {
  now: Date;
  config: Pick<CsatConfig, "minDaysBetweenPerContact" | "optOutTerms">;
  /** O contato já tem linha `opted_out` na org. */
  contactOptedOut: boolean;
  /** Texto da última entrada do cliente (lido só para casar opt-out; nunca gravado). */
  lastInboundText: string | null;
  lastInboundAt: Date | null;
  /** Último envio de pesquisa a este contato na org. */
  lastSentAt: Date | null;
  /** Estado da conversa AGORA. */
  status: string;
};

export type CsatDecision = { action: "send" } | { action: "skip"; status: CsatStatus };

/**
 * Ordem do desenho (3.3), depois da amostra: opt-out, frequência, janela de
 * 24 h, reaberta. A guarda proativa (kill switch) vem depois, no worker.
 */
export function decideCsat(f: CsatDecisionFacts): CsatDecision {
  if (f.contactOptedOut || isOptOut(f.lastInboundText, f.config.optOutTerms)) {
    return { action: "skip", status: CSAT_STATUS.skippedOptout };
  }
  if (
    f.config.minDaysBetweenPerContact > 0 &&
    f.lastSentAt &&
    f.now.getTime() - new Date(f.lastSentAt).getTime() < f.config.minDaysBetweenPerContact * DAY_MS
  ) {
    return { action: "skip", status: CSAT_STATUS.skippedFrequency };
  }
  if (!withinWhatsAppWindow(f.lastInboundAt, f.now)) {
    return { action: "skip", status: CSAT_STATUS.skippedWindow };
  }
  if (f.status !== "RESOLVED") {
    return { action: "skip", status: CSAT_STATUS.cancelledReopened };
  }
  return { action: "send" };
}
