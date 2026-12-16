-- Registro das decisões do objetivo da missão (follow-up orientado a resultado).
-- Tabela nova, só de acréscimo, SEM FK: nada existente é tocado nem travado.
-- Só ids, códigos de catálogo e números: nenhum texto de cliente, de resposta,
-- nome, telefone, e-mail nem valor de campo (segura para o papel de leitura).
-- Idempotente (IF NOT EXISTS). O código confere a tabela (to_regclass) e, sem
-- ela, pula o registro: aplicar antes ou depois do deploy é seguro.
--
-- Rollback: DROP TABLE IF EXISTS "ai_v2_objective_decisions";
CREATE TABLE IF NOT EXISTS "ai_v2_objective_decisions" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "scheduledSendId" TEXT,
    "messageId" TEXT,
    "kind" TEXT NOT NULL,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "decision" TEXT,
    "reason" TEXT NOT NULL,
    "objectiveId" TEXT NOT NULL,
    "configVersionId" TEXT,
    "configVersionNumber" INTEGER,
    "configVersionMatch" TEXT NOT NULL,
    "objectiveHash" TEXT NOT NULL,
    "entryPoint" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "factState" TEXT NOT NULL,
    "factSources" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "shadow" BOOLEAN NOT NULL DEFAULT false,
    "shadowDecision" TEXT,
    "costInputTokens" INTEGER,
    "costOutputTokens" INTEGER,
    "costTtsChars" INTEGER,
    "completionEventId" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ai_v2_objective_decisions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_v2_objective_decisions_org_key_uq"
    ON "ai_v2_objective_decisions"("organizationId", "idempotencyKey");
CREATE INDEX IF NOT EXISTS "ai_v2_objective_decisions_conv_idx"
    ON "ai_v2_objective_decisions"("conversationId", "createdAt");
CREATE INDEX IF NOT EXISTS "ai_v2_objective_decisions_obj_idx"
    ON "ai_v2_objective_decisions"("organizationId", "objectiveId", "createdAt");
