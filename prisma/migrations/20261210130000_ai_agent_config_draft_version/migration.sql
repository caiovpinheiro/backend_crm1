-- Leva ao schema a coluna que só existia no DDL de tempo de execução
-- (ensureV2AgentSchema). Idempotente: onde a coluna já existe, não muda nada.
ALTER TABLE "ai_agent_configs" ADD COLUMN IF NOT EXISTS "draftVersion" INTEGER NOT NULL DEFAULT 0;
