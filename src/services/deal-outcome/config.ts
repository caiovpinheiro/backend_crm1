/**
 * Desfecho do negócio ligado à conversa: configuração por ambiente.
 *
 * - DEAL_OUTCOME_ATTRIBUTION: liga por padrão. "0", "false", "off" ou "no" desligam.
 *   Só grava telemetria (ids, códigos e horários), sem efeito ao cliente nem ao negócio.
 * - DEAL_OUTCOME_LOOKBACK_DAYS: conversa encerrada há até N dias ainda conta como
 *   a do desfecho (padrão 30, faixa 1 a 365).
 * - DB_RETENTION_DEAL_OUTCOMES_DAYS: retenção (padrão 730) em db-retention.ts.
 */

export const DEAL_OUTCOME_DEFAULT_LOOKBACK_DAYS = 30;
export const DEAL_OUTCOME_MAX_LOOKBACK_DAYS = 365;

const OFF = new Set(["0", "false", "off", "no", "nao", "não"]);

export function dealOutcomeAttributionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.DEAL_OUTCOME_ATTRIBUTION?.trim().toLowerCase();
  if (!raw) return true;
  return !OFF.has(raw);
}

export function dealOutcomeLookbackDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.DEAL_OUTCOME_LOOKBACK_DAYS);
  if (!Number.isFinite(n) || n < 1) return DEAL_OUTCOME_DEFAULT_LOOKBACK_DAYS;
  return Math.min(DEAL_OUTCOME_MAX_LOOKBACK_DAYS, Math.floor(n));
}
