-- Rascunho das automações: um por automação, separado do que está no ar.
-- Só cria uma tabela NOVA e vazia; não altera coluna nem dado existente.
--
-- FKs: em tabela vazia tomam trava curta (SHARE ROW EXCLUSIVE, sem varredura)
-- em "organizations" e "automations".
--
-- Sem a tabela, só as rotas novas de rascunho e publicação falham; o resto do
-- sistema não a lê.
--
-- Rollback: DROP TABLE IF EXISTS "automation_drafts"; (apaga os rascunhos
-- abertos; o que está no ar e as versões não mudam)

CREATE TABLE IF NOT EXISTS "automation_drafts" (
    "automationId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "config" JSONB,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "baseVersionNumber" INTEGER,
    "baseHash" TEXT NOT NULL,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "automation_drafts_pkey" PRIMARY KEY ("automationId")
);

CREATE INDEX IF NOT EXISTS "automation_drafts_organizationId_idx"
  ON "automation_drafts"("organizationId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automation_drafts_organizationId_fkey') THEN
    ALTER TABLE "automation_drafts" ADD CONSTRAINT "automation_drafts_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automation_drafts_automationId_fkey') THEN
    ALTER TABLE "automation_drafts" ADD CONSTRAINT "automation_drafts_automationId_fkey"
      FOREIGN KEY ("automationId") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
