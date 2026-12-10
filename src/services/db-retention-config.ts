/**
 * Chaves de ativação da retenção que não dependem do banco (sem import de
 * prisma): lidas pelo serviço e pelo job do worker.
 */

/** Chave do alvo que anula o texto de `ai_simple_turn_logs`. */
export const AI_TURN_TEXT_KEY = "ai_simple_turn_text";
const AI_TURN_TEXT_MIN_DAYS = 7;

/**
 * Prazo do texto dos turnos da IA, em dias. `null` = desligado (variável
 * vazia, ausente ou inválida): o alvo não existe. Piso de 7 dias contra
 * valor digitado errado apagando texto de conversa em andamento.
 */
export function aiTurnTextDays(): number | null {
  const raw = process.env.DB_RETENTION_AI_TURN_TEXT_DAYS?.trim();
  if (!raw) return null;
  // Só inteiro puro: "7abc" não vale 7.
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(n, AI_TURN_TEXT_MIN_DAYS);
}
