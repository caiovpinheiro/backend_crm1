-- Desfecho do negócio ligado à conversa (atribuição, telemetria).
-- SÓ ids, códigos, contadores e horários; nenhum texto de cliente.
-- Idempotente (IF NOT EXISTS / checagem de catálogo). Tabela NOVA e vazia:
-- nenhum índice aqui toca tabela grande, então não há índice para pré-criar
-- CONCURRENTLY (os 5 índices são da própria tabela nova; a criação é instantânea).
--
-- Quem grava: src/services/deal-outcome/record.ts, ao registrar a mudança de
-- status do negócio para GANHO/PERDIDO. Best-effort: falha não afeta o negócio.
-- Liga por padrão; DEAL_OUTCOME_ATTRIBUTION=0 desliga.
--
-- Retenção: DB_RETENTION_DEAL_OUTCOMES_DAYS (padrão 730) em
-- src/services/db-retention.ts, que exige o índice em "createdAt".
-- Exclusão do negócio/contato: cascata pelas FKs. Exclusão da conversa: ON DELETE SET NULL
-- (o desfecho é mantido, só perde o vínculo com a conversa).
--
-- As 4 FKs (org, negócio, contato, conversa) tomam trava curta de SHARE ROW
-- EXCLUSIVE nas tabelas referenciadas ao serem criadas (tabela nova, sem varredura).
--
-- Rollback: DROP TABLE IF EXISTS "deal_conversation_outcomes";

CREATE TABLE IF NOT EXISTS "deal_conversation_outcomes" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "dealId" TEXT NOT NULL,
  "contactId" TEXT,
  "conversationId" TEXT,
  "pipelineId" TEXT,
  "stageId" TEXT,
  "dealRole" TEXT,
  "outcome" TEXT NOT NULL,
  "outcomeAt" TIMESTAMP(3) NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'status_changed',
  "dealOwnerId" TEXT,
  "lookbackDays" INTEGER NOT NULL,
  "linkReason" TEXT NOT NULL,
  "conversationChannel" TEXT,
  "channelId" TEXT,
  "departmentId" TEXT,
  "conversationStatus" TEXT,
  "conversationAssignedToId" TEXT,
  "conversationCreatedAt" TIMESTAMP(3),
  "conversationClosedAt" TIMESTAMP(3),
  "firstInboundAt" TIMESTAMP(3),
  "firstAttendantKind" TEXT NOT NULL DEFAULT 'none',
  "firstAttendantId" TEXT,
  "firstAttendantIdSource" TEXT,
  "firstAttendantAt" TIMESTAMP(3),
  "lastAttendantKind" TEXT NOT NULL DEFAULT 'none',
  "lastAttendantId" TEXT,
  "lastAttendantIdSource" TEXT,
  "lastAttendantAt" TIMESTAMP(3),
  "aiOutCount" INTEGER NOT NULL DEFAULT 0,
  "humanOutCount" INTEGER NOT NULL DEFAULT 0,
  "botOutCount" INTEGER NOT NULL DEFAULT 0,
  "attendanceKind" TEXT NOT NULL DEFAULT 'none',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "deal_conversation_outcomes_pkey" PRIMARY KEY ("id")
);

-- Um desfecho por negócio+resultado+instante (gravação concorrente não duplica).
CREATE UNIQUE INDEX IF NOT EXISTS "deal_conversation_outcomes_deal_outcome_at_key"
  ON "deal_conversation_outcomes"("dealId", "outcome", "outcomeAt");
CREATE INDEX IF NOT EXISTS "deal_conversation_outcomes_organizationId_outcomeAt_idx"
  ON "deal_conversation_outcomes"("organizationId", "outcomeAt");
CREATE INDEX IF NOT EXISTS "deal_conversation_outcomes_createdAt_idx"
  ON "deal_conversation_outcomes"("createdAt");
CREATE INDEX IF NOT EXISTS "deal_conversation_outcomes_contactId_idx"
  ON "deal_conversation_outcomes"("contactId");
CREATE INDEX IF NOT EXISTS "deal_conversation_outcomes_conversationId_idx"
  ON "deal_conversation_outcomes"("conversationId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deal_conversation_outcomes_organizationId_fkey') THEN
    ALTER TABLE "deal_conversation_outcomes"
      ADD CONSTRAINT "deal_conversation_outcomes_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deal_conversation_outcomes_dealId_fkey') THEN
    ALTER TABLE "deal_conversation_outcomes"
      ADD CONSTRAINT "deal_conversation_outcomes_dealId_fkey"
      FOREIGN KEY ("dealId") REFERENCES "deals"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deal_conversation_outcomes_contactId_fkey') THEN
    ALTER TABLE "deal_conversation_outcomes"
      ADD CONSTRAINT "deal_conversation_outcomes_contactId_fkey"
      FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deal_conversation_outcomes_conversationId_fkey') THEN
    ALTER TABLE "deal_conversation_outcomes"
      ADD CONSTRAINT "deal_conversation_outcomes_conversationId_fkey"
      FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END$$;
