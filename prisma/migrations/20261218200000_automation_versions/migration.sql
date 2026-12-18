-- Versões das automações: uma cópia do conteúdo a cada salvamento.
-- Só cria uma tabela NOVA e vazia; não altera coluna nem dado existente.
-- Os índices são da própria tabela (criação instantânea).
--
-- FKs: em tabela vazia tomam trava curta (SHARE ROW EXCLUSIVE, sem varredura)
-- em "organizations" e "automations".
--
-- O código tolera a tabela ausente: o salvamento da automação segue e só a
-- versão deixa de ser guardada (aviso no log).
--
-- Rollback: DROP TABLE IF EXISTS "automation_versions";

CREATE TABLE IF NOT EXISTS "automation_versions" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "stepCount" INTEGER NOT NULL,
    "config" JSONB NOT NULL,
    "createdById" TEXT,
    "actorType" TEXT,
    "actorLabel" TEXT,
    "source" TEXT NOT NULL DEFAULT 'app',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "automation_versions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "automation_versions_automationId_versionNumber_key"
  ON "automation_versions"("automationId", "versionNumber");
CREATE INDEX IF NOT EXISTS "automation_versions_organizationId_idx"
  ON "automation_versions"("organizationId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automation_versions_organizationId_fkey') THEN
    ALTER TABLE "automation_versions" ADD CONSTRAINT "automation_versions_organizationId_fkey"
      FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'automation_versions_automationId_fkey') THEN
    ALTER TABLE "automation_versions" ADD CONSTRAINT "automation_versions_automationId_fkey"
      FOREIGN KEY ("automationId") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
