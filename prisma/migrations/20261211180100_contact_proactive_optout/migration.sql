-- Pedido do contato para não receber mensagens PROATIVAS, gravado no contato.
-- SÓ ids, códigos e datas; nenhum texto do cliente. Tabela NOVA e vazia.
-- Idempotente (IF NOT EXISTS / checagem de catálogo). Os índices são da própria
-- tabela nova (criação instantânea), então não há índice para pré-criar CONCURRENTLY.
-- Sem registro, o código se comporta como antes; a IA só grava se a organização
-- ligar `contact.optOut.captureFromAi` (padrão desligado).
--
-- Sem retenção automática (registro legal). Exclusão do contato: cascata pela FK.
--
-- FKs para tabelas quentes ("contacts", "organizations"): ADD CONSTRAINT numa tabela
-- nova e vazia toma trava curta de SHARE ROW EXCLUSIVE nas tabelas referenciadas
-- (sem varredura). Para não esperar na fila de travas em horário de pico, aplique
-- ANTES do deploy, fora de transação, com lock_timeout (repita se estourar):
--
--   SET lock_timeout = '3s';
--   -- cole aqui o conteúdo deste arquivo (CREATE TABLE, índices, bloco DO)
--
-- Com a tabela e as FKs já criadas, o deploy só consulta o catálogo e segue.
--
-- Leitura de apoio (GRANT, opcional e fora desta migração; sem texto livre):
--   GRANT SELECT ON "contact_proactive_optouts" TO crm_leitura;
--
-- Rollback (só depois de reverter o código; apaga registros legais, exporte antes):
--   DROP TABLE IF EXISTS "contact_proactive_optouts";

CREATE TABLE IF NOT EXISTS "contact_proactive_optouts" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "contactId" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "optedOutAt" TIMESTAMP(3) NOT NULL,
  "source" TEXT NOT NULL,
  "channel" TEXT,
  "originConversationId" TEXT,
  "actorUserId" TEXT,
  "aiAgentId" TEXT,
  "automationId" TEXT,
  "revokedAt" TIMESTAMP(3),
  "revokedSource" TEXT,
  "revokedByUserId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "contact_proactive_optouts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "contact_proactive_optouts_org_contact_key"
  ON "contact_proactive_optouts" ("organizationId", "contactId");

CREATE INDEX IF NOT EXISTS "contact_proactive_optouts_org_active_idx"
  ON "contact_proactive_optouts" ("organizationId", "active");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contact_proactive_optouts_contactId_fkey') THEN
    ALTER TABLE "contact_proactive_optouts" ADD CONSTRAINT "contact_proactive_optouts_contactId_fkey"
      FOREIGN KEY ("contactId") REFERENCES "contacts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'contact_proactive_optouts_organizationId_fkey') THEN
    ALTER TABLE "contact_proactive_optouts" ADD CONSTRAINT "contact_proactive_optouts_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
