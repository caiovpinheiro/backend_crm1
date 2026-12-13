-- Etapa 1 / B3: posse do e-mail comprovada pelo titular, separada do
-- `emailVerifiedAt` (que libera login e é marcado pelo admin ao criar
-- usuário direto). A troca de organização passa a exigir este campo.
--
-- Aditiva e idempotente: coluna nullable, sem índice, sem lock longo.
-- Backfill = status quo: toda conta que hoje pode trocar de organização
-- (emailVerifiedAt preenchido) continua podendo. Só contas criadas ou com
-- e-mail alterado DEPOIS deste deploy precisam comprovar a posse.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "emailOwnershipVerifiedAt" TIMESTAMP(3);

UPDATE "users"
SET "emailOwnershipVerifiedAt" = "emailVerifiedAt"
WHERE "emailOwnershipVerifiedAt" IS NULL
  AND "emailVerifiedAt" IS NOT NULL;
