-- Reenvio de erros de campanha ("Refazer"). Colunas novas, nulas; não mexe em dados existentes.
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "retryOfCampaignId" TEXT;
ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS "retryTagId" TEXT;
