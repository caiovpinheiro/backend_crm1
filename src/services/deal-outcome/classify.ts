/**
 * Desfecho do negócio ligado à conversa: classificação PURA de quem atendeu.
 * Só autoria (authorType + aiAgentUserId) e horários; nenhum texto.
 */

export type AttendantKind = "ai" | "human" | "bot" | "none";

export type OutMessageAuthor = {
  authorType: "human" | "bot" | "system";
  aiAgentUserId: string | null;
};

/** IA = bot com agente; robô = bot/sistema sem agente; pessoa = human. */
export function attendantKindOf(m: OutMessageAuthor | null | undefined): AttendantKind {
  if (!m) return "none";
  if (m.aiAgentUserId) return "ai";
  if (m.authorType === "human") return "human";
  return "bot";
}

export type AttendanceKind =
  | "none"
  | "ai_only"
  | "human_only"
  | "bot_only"
  | "ai_then_human"
  | "human_then_ai"
  | "mixed";

/** Resumo do atendimento pelas contagens de saída e por quem foi primeiro/último. */
export function attendanceKindOf(
  counts: { ai: number; human: number; bot: number },
  first: AttendantKind,
  last: AttendantKind,
): AttendanceKind {
  const hasAi = counts.ai > 0;
  const hasHuman = counts.human > 0;
  if (!hasAi && !hasHuman) return counts.bot > 0 ? "bot_only" : "none";
  if (hasAi && !hasHuman) return "ai_only";
  if (hasHuman && !hasAi) return "human_only";
  if (first === "ai" && last === "human") return "ai_then_human";
  if (first === "human" && last === "ai") return "human_then_ai";
  return "mixed";
}

export type LinkReason = "open" | "closed_in_window" | "none";

export type CandidateConversation = {
  id: string;
  status: string;
  closedAt: Date | null;
  updatedAt: Date;
};

/**
 * Escolhe a conversa do desfecho: a aberta mais recente; se não houver, a
 * encerrada mais recente cujo encerramento caiu na janela de `lookbackDays`.
 */
export function pickOutcomeConversation(
  candidates: readonly CandidateConversation[],
  outcomeAt: Date,
  lookbackDays: number,
): { conversation: CandidateConversation | null; reason: LinkReason } {
  const byRecent = [...candidates].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  const open = byRecent.find((c) => c.status === "OPEN" || c.status === "PENDING" || c.status === "SNOOZED");
  if (open) return { conversation: open, reason: "open" };
  const cutoff = outcomeAt.getTime() - lookbackDays * 86_400_000;
  const closed = byRecent
    .filter((c) => (c.closedAt ?? c.updatedAt).getTime() >= cutoff)
    .sort((a, b) => (b.closedAt ?? b.updatedAt).getTime() - (a.closedAt ?? a.updatedAt).getTime())[0];
  return closed ? { conversation: closed, reason: "closed_in_window" } : { conversation: null, reason: "none" };
}
