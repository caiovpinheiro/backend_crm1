-- Motivo estruturado de mensagem recebida que não gerou turno de IA (só códigos e ids).
CREATE TABLE IF NOT EXISTS "ai_inbound_skips" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "conversationId" TEXT NOT NULL,
  "contactId" TEXT,
  "messageId" TEXT,
  "reason" TEXT NOT NULL,
  "detail" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_inbound_skips_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ai_inbound_skips_organizationId_createdAt_idx" ON "ai_inbound_skips"("organizationId", "createdAt");
CREATE INDEX IF NOT EXISTS "ai_inbound_skips_conversationId_idx" ON "ai_inbound_skips"("conversationId");
CREATE INDEX IF NOT EXISTS "ai_inbound_skips_createdAt_idx" ON "ai_inbound_skips"("createdAt");
