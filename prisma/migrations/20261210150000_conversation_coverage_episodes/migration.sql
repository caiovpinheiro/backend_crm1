-- Cobertura de espera humana, PR 2 (modo SOMBRA): tabela de episódios.
-- SÓ ids, contadores, códigos e horários; nenhum texto de cliente.
-- Idempotente (IF NOT EXISTS / checagem de catálogo). Não liga nada: a
-- varredura só age para organização com `conversation.humanWaitCoverage`
-- habilitada em modo shadow, e nesse modo apenas grava linhas aqui.
--
-- Retenção: DB_RETENTION_COVERAGE_EPISODES_DAYS (padrão 120) em
-- src/services/db-retention.ts, que exige o índice em "createdAt".
-- Exclusão do contato/conversa: cascata pela FK da conversa.
--
-- PRODUÇÃO: o índice parcial de "conversations" abaixo trava escrita
-- enquanto constrói numa tabela grande. Rode ANTES do deploy, fora de
-- transação:
--
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS "conversations_open_lastInboundAt_idx"
--     ON "conversations" ("organizationId", "lastInboundAt") WHERE "status" = 'OPEN';
--
--   SELECT c.relname, i.indisvalid FROM pg_index i
--     JOIN pg_class c ON c.oid = i.indexrelid
--    WHERE c.relname = 'conversations_open_lastInboundAt_idx';
--
-- (INVALID: DROP INDEX CONCURRENTLY e rodar de novo.) Com o índice presente,
-- o bloco abaixo só consulta o catálogo e segue.
--
-- Rollback: DROP TABLE IF EXISTS "conversation_coverage_episodes";
--           DROP INDEX IF EXISTS "conversations_open_lastInboundAt_idx";

CREATE TABLE IF NOT EXISTS "conversation_coverage_episodes" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "conversationId" TEXT NOT NULL,
  "anchorMessageId" TEXT NOT NULL,
  "anchorAt" TIMESTAMP(3) NOT NULL,
  "cycle" INTEGER NOT NULL DEFAULT 0,
  "departmentId" TEXT,
  "channelId" TEXT,
  "ownerKind" TEXT NOT NULL,
  "ruleId" TEXT,
  "configRevision" INTEGER NOT NULL DEFAULT 0,
  "mode" TEXT NOT NULL DEFAULT 'shadow',
  "arm" TEXT NOT NULL DEFAULT 'none',
  "holdoutBucket" INTEGER,
  "outcome" TEXT NOT NULL,
  "blockReason" TEXT,
  "plannedActions" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "droppedActions" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "priorOutboundOrigin" TEXT,
  "pendingInboundCount" INTEGER NOT NULL DEFAULT 0,
  "waitMinutes" INTEGER,
  "dueAt" TIMESTAMP(3),
  "lastInboundSeenAt" TIMESTAMP(3) NOT NULL,
  "firstActAt" TIMESTAMP(3),
  "humanRepliedAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  "endReason" TEXT,
  "nextReviewAt" TIMESTAMP(3),
  "evaluations" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "conversation_coverage_episodes_pkey" PRIMARY KEY ("id")
);

-- Reaplicação sobre a versão anterior desta migração (sem "cycle"): idempotente.
ALTER TABLE "conversation_coverage_episodes" ADD COLUMN IF NOT EXISTS "cycle" INTEGER NOT NULL DEFAULT 0;
DROP INDEX IF EXISTS "coverage_episodes_conv_anchor_key";
-- Um episódio por conversa+âncora+ciclo; novo ciclo só depois de `expired`.
CREATE UNIQUE INDEX IF NOT EXISTS "coverage_episodes_conv_anchor_cycle_key"
  ON "conversation_coverage_episodes"("conversationId", "anchorMessageId", "cycle");
CREATE INDEX IF NOT EXISTS "conversation_coverage_episodes_organizationId_createdAt_idx"
  ON "conversation_coverage_episodes"("organizationId", "createdAt");
CREATE INDEX IF NOT EXISTS "conversation_coverage_episodes_createdAt_idx"
  ON "conversation_coverage_episodes"("createdAt");
-- Episódios abertos a revisar (a passada olha só estes, por organização).
CREATE INDEX IF NOT EXISTS "conversation_coverage_episodes_open_review_idx"
  ON "conversation_coverage_episodes"("organizationId", "nextReviewAt") WHERE "endedAt" IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conversation_coverage_episodes_organizationId_fkey'
  ) THEN
    ALTER TABLE "conversation_coverage_episodes"
      ADD CONSTRAINT "conversation_coverage_episodes_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conversation_coverage_episodes_conversationId_fkey'
  ) THEN
    ALTER TABLE "conversation_coverage_episodes"
      ADD CONSTRAINT "conversation_coverage_episodes_conversationId_fkey"
      FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END$$;

-- Candidatas da varredura: conversas ABERTAS por última mensagem do cliente.
-- Fora do schema.prisma (Prisma não expressa índice parcial).
DO $$
BEGIN
  IF to_regclass('"conversations_open_lastInboundAt_idx"') IS NULL THEN
    CREATE INDEX "conversations_open_lastInboundAt_idx"
      ON "conversations" ("organizationId", "lastInboundAt") WHERE "status" = 'OPEN';
  END IF;
END$$;
