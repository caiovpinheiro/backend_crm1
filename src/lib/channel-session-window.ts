/**
 * Janela de sessão (24 h) e corte `sessionResetAt` do canal. Módulo folha, sem
 * Prisma: a decisão central de envio (`outbound-decision`) e o `channel-session`
 * usam a mesma definição.
 */
export const SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Corte da janela 24h no canal. Gravado em `config.sessionResetAt` quando
 * o `phoneNumberId` (ou a WABA) muda — a Meta trata o número na BM nova
 * como outra identidade; inbound anterior não reabre texto livre.
 */
export function parseSessionResetAt(config: unknown): Date | null {
  if (!config || typeof config !== "object") return null;
  const raw = (config as Record<string, unknown>).sessionResetAt;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

