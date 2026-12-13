-- Etapa 1 / B3 (revisado na Etapa 1.1): posse do e-mail comprovada pelo
-- titular, separada do `emailVerifiedAt` (que libera login e é marcado pelo
-- admin ao criar usuário direto). A troca de organização passa a exigir
-- este campo na origem e no destino. Login não muda.
--
-- Aditiva e idempotente: coluna nullable, sem índice, sem lock longo, sem
-- apagar nem alterar nenhum dado existente além da coluna nova.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "emailOwnershipVerifiedAt" TIMESTAMP(3);

-- Backfill das contas existentes (só onde a coluna ainda está vazia):
--
-- (1) E-mail presente em UMA organização só: posse = emailVerifiedAt
--     (status quo). Sem conta do mesmo e-mail em outra org não há o que o
--     seletor revele, e conta criada depois por terceiros já nasce sem posse.
--
-- (2) E-mail presente em DUAS ou mais organizações: posse só com evidência
--     de que o titular agiu (código de confirmação usado, redefinição de
--     senha usada ou convite aceito por ele). Conta sem evidência fica sem
--     posse: continua entrando normalmente pelo subdomínio, só sai do
--     seletor de organizações até o titular usar "Esqueci minha senha".
--     Ver docs/lancamento-saas/plano-etapas.md (verificação antes de aplicar).
WITH shared AS (
  SELECT lower("email") AS email_ci
  FROM "users"
  WHERE "organizationId" IS NOT NULL
  GROUP BY lower("email")
  HAVING count(DISTINCT "organizationId") > 1
)
UPDATE "users" u
SET "emailOwnershipVerifiedAt" = u."emailVerifiedAt"
WHERE u."emailOwnershipVerifiedAt" IS NULL
  AND u."emailVerifiedAt" IS NOT NULL
  AND (
    lower(u."email") NOT IN (SELECT email_ci FROM shared)
    OR EXISTS (
      SELECT 1 FROM "email_verification_tokens" t
      WHERE t."userId" = u."id" AND t."usedAt" IS NOT NULL
    )
    OR EXISTS (
      SELECT 1 FROM "password_reset_tokens" t
      WHERE t."userId" = u."id" AND t."usedAt" IS NOT NULL
    )
    OR EXISTS (
      SELECT 1 FROM "organization_invites" i
      WHERE i."acceptedById" = u."id" AND i."acceptedAt" IS NOT NULL
    )
  );
