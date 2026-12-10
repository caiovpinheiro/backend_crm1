-- Índice da anulação de texto dos turnos da IA (alvo `ai_simple_turn_text` de
-- src/services/db-retention.ts). NÃO liga a retenção: ela só roda com
-- DB_RETENTION_AI_TURN_TEXT_DAYS preenchida. Só deixa o índice de que ela
-- depende; nada muda no comportamento enquanto a variável estiver vazia.
--
-- Parcial, só com as linhas que ainda têm texto a anular: o lote do UPDATE
-- (`WHERE "createdAt" < $1 AND <predicado>`) usa este índice e, depois de
-- anulada, a linha sai dele — a próxima rodada não repassa o que já foi
-- tratado. O predicado precisa ser idêntico ao `TURN_HAS_TEXT` do serviço.
-- Fica fora do schema.prisma (Prisma não expressa índice parcial).
--
-- PRODUÇÃO (tabela grande): o CREATE INDEX abaixo trava escrita enquanto
-- constrói. Rode ANTES do deploy, fora de transação:
--
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS "ai_simple_turn_logs_text_pending_idx"
--     ON "ai_simple_turn_logs" ("createdAt")
--     WHERE ("inboundText" <> '' OR "reply" IS NOT NULL OR "llmOutput" IS NOT NULL);
--
--   SELECT c.relname, i.indisvalid FROM pg_index i
--     JOIN pg_class c ON c.oid = i.indexrelid
--    WHERE c.relname = 'ai_simple_turn_logs_text_pending_idx';
--
-- (INVALID: DROP INDEX CONCURRENTLY e rodar de novo.) Com o índice presente,
-- este arquivo só consulta o catálogo e sai.
--
-- Rollback: DROP INDEX IF EXISTS "ai_simple_turn_logs_text_pending_idx";

DO $$
BEGIN
  IF to_regclass('"ai_simple_turn_logs_text_pending_idx"') IS NULL THEN
    CREATE INDEX "ai_simple_turn_logs_text_pending_idx"
      ON "ai_simple_turn_logs" ("createdAt")
      WHERE ("inboundText" <> '' OR "reply" IS NOT NULL OR "llmOutput" IS NOT NULL);
  END IF;
END$$;
