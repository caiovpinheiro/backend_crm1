-- Marca de produto na mensagem (gatilho de automação product_sent).
--
-- Duas partes, só aditivas:
--
-- 1. messages."product_id": TEXT nullable, sem default e sem FK (o id é
--    validado na org ao gravar). ADD COLUMN assim é só catálogo no PG 17,
--    instantâneo.
-- 2. messages_product_id_idx: PARCIAL (WHERE "product_id" IS NOT NULL). Só as
--    mensagens de produto (raras) entram; o resto da tabela não paga o índice.
--    O Prisma 6 não descreve índice parcial, então ele vive só aqui (o model
--    Message em schema.prisma não tem @@index([productId])).
--
-- ORDEM DO DEPLOY: a coluna precisa existir ANTES de qualquer código novo rodar
-- (API ou workers). O Prisma seleciona toda coluna escalar do model, então sem
-- ela toda leitura/criação de Message falha com P2022. Os workers não migram no
-- boot; com RUN_MIGRATIONS_ON_BOOT=0 (docs/deploy-seguro.md §1) o operador
-- aplica o SQL abaixo antes de rolar qualquer serviço.
--
-- PRODUÇÃO: messages é a tabela mais quente. O CREATE INDEX abaixo bloqueia
-- escrita (inserts de mensagem) enquanto constrói, e o boot da API roda
-- migrate deploy. ANTES do deploy, rode à mão, fora de transação, uma linha
-- por vez:
--
--   ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "product_id" TEXT;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS "messages_product_id_idx"
--     ON "messages" ("product_id") WHERE "product_id" IS NOT NULL;
--
-- e confira que ficou válido (um CONCURRENTLY interrompido deixa o índice
-- INVALID; nesse caso DROP INDEX CONCURRENTLY e crie de novo):
--
--   SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
--    WHERE c.relname = 'messages_product_id_idx';
--
-- Com isso os IF NOT EXISTS daqui viram no-op.
--
-- Rollback (o código anterior não lê nada disto):
--   DROP INDEX CONCURRENTLY IF EXISTS "messages_product_id_idx";
-- A coluna pode ficar.

ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "product_id" TEXT;

CREATE INDEX IF NOT EXISTS "messages_product_id_idx"
  ON "messages" ("product_id")
  WHERE "product_id" IS NOT NULL;
