-- Alerta de prazo da transferência (opcional, desligado por padrão): três colunas
-- nulas em "ai_simple_conversation_states" (só horários, nenhum texto de cliente).
-- ADD COLUMN sem DEFAULT e nulo é instantâneo (só catálogo). Idempotente.
-- Nada liga sozinho: sem `handoff.slaAlert` na config do agente, as colunas ficam nulas
-- e o worker não lê a tabela.
--
-- O índice parcial só cobre linhas armadas e ainda sem aviso (poucas). Em tabela quente,
-- aplique ANTES do deploy, fora de transação:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS "ai_simple_conversation_states_handoff_sla_due_idx"
--     ON "ai_simple_conversation_states" ("handoffSlaDueAt")
--     WHERE "handoffSlaDueAt" IS NOT NULL AND "handoffSlaAlertedAt" IS NULL;
--
-- Rollback: DROP INDEX IF EXISTS "ai_simple_conversation_states_handoff_sla_due_idx";
--           ALTER TABLE "ai_simple_conversation_states" DROP COLUMN IF EXISTS "handoffAt", DROP COLUMN IF EXISTS "handoffSlaDueAt", DROP COLUMN IF EXISTS "handoffSlaAlertedAt";

ALTER TABLE "ai_simple_conversation_states" ADD COLUMN IF NOT EXISTS "handoffAt" TIMESTAMP(3);
ALTER TABLE "ai_simple_conversation_states" ADD COLUMN IF NOT EXISTS "handoffSlaDueAt" TIMESTAMP(3);
ALTER TABLE "ai_simple_conversation_states" ADD COLUMN IF NOT EXISTS "handoffSlaAlertedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "ai_simple_conversation_states_handoff_sla_due_idx"
  ON "ai_simple_conversation_states" ("handoffSlaDueAt")
  WHERE "handoffSlaDueAt" IS NOT NULL AND "handoffSlaAlertedAt" IS NULL;
