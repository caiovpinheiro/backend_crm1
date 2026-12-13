-- Pesquisa de satisfação (CSAT) igual para IA e pessoa: tabela de pedidos e notas.
-- SÓ ids, códigos, nota 1 a 5 e horários; nenhum texto de cliente.
-- Idempotente (IF NOT EXISTS / checagem de catálogo). Tabela NOVA e vazia: os
-- índices são da própria tabela (criação instantânea), então não há índice para
-- pré-criar CONCURRENTLY. O código NÃO liga nada: a chave de org `csat.config`
-- nasce ausente = desligado; sem ela o worker sai na hora e esta tabela não é lida.
--
-- Retenção: DB_RETENTION_CSAT_DAYS (padrão 400) em src/services/db-retention.ts,
-- que exige o índice em "createdAt" (criado abaixo).
-- Exclusão do contato/conversa: cascata pelas FKs.
--
-- FKs para tabelas quentes ("conversations", "contacts"): ADD CONSTRAINT numa
-- tabela nova e vazia toma trava curta de SHARE ROW EXCLUSIVE nas tabelas
-- referenciadas (sem varredura). Mesmo padrão das migrações 20261210150000 e
-- 20261210170000. Para não esperar na fila de travas em horário de pico, aplique
-- ANTES do deploy, fora de transação, com lock_timeout (repita se estourar):
--
--   SET lock_timeout = '3s';
--   -- cole aqui o conteúdo deste arquivo (CREATE TABLE, índices, bloco DO)
--
-- Com a tabela e as FKs já criadas, o deploy só consulta o catálogo e segue.
--
-- Leitura de apoio (GRANT, opcional e fora desta migração; todas as colunas, sem texto livre):
--   GRANT SELECT ON "conversation_csat" TO crm_leitura;
--
-- Rollback: DROP TABLE IF EXISTS "conversation_csat";

CREATE TABLE IF NOT EXISTS "conversation_csat" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "conversationId" TEXT NOT NULL,
  "contactId" TEXT NOT NULL,
  "channelId" TEXT,
  "departmentId" TEXT,
  "tabulationId" TEXT,
  "themeId" TEXT,
  "closedAt" TIMESTAMP(3) NOT NULL,
  "closedBySource" TEXT,
  "attendedBy" TEXT NOT NULL,
  "aiAgentId" TEXT,
  "humanUserId" TEXT,
  "hadHandoff" BOOLEAN NOT NULL DEFAULT false,
  "sampleBucket" SMALLINT NOT NULL,
  "sampleRate" REAL NOT NULL,
  "questionVersion" INTEGER NOT NULL,
  "status" TEXT NOT NULL,
  "messageId" TEXT,
  "sentAt" TIMESTAMP(3),
  "score" SMALLINT,
  "answeredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "conversation_csat_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "conversation_csat_score_check" CHECK ("score" IS NULL OR "score" BETWEEN 1 AND 5)
);

-- Uma pesquisa por conversa: a reserva é INSERT ... ON CONFLICT DO NOTHING.
CREATE UNIQUE INDEX IF NOT EXISTS "conversation_csat_conversation_uq"
  ON "conversation_csat"("conversationId");
-- Frequência por contato na org.
CREATE INDEX IF NOT EXISTS "conversation_csat_contact_sent_idx"
  ON "conversation_csat"("organizationId", "contactId", "sentAt");
-- Pedido enviado e ainda aberto, por contato (captura da resposta).
CREATE INDEX IF NOT EXISTS "conversation_csat_pending_idx"
  ON "conversation_csat"("contactId", "status", "sentAt");
CREATE INDEX IF NOT EXISTS "conversation_csat_org_closed_idx"
  ON "conversation_csat"("organizationId", "closedAt");
-- Exigido pela retenção.
CREATE INDEX IF NOT EXISTS "conversation_csat_createdAt_idx"
  ON "conversation_csat"("createdAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversation_csat_organizationId_fkey') THEN
    ALTER TABLE "conversation_csat"
      ADD CONSTRAINT "conversation_csat_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversation_csat_conversationId_fkey') THEN
    ALTER TABLE "conversation_csat"
      ADD CONSTRAINT "conversation_csat_conversationId_fkey"
      FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'conversation_csat_contactId_fkey') THEN
    ALTER TABLE "conversation_csat"
      ADD CONSTRAINT "conversation_csat_contactId_fkey"
      FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END$$;
