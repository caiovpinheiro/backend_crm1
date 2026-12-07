-- Código de rastreio invisível do site nas mensagens recebidas (WhatsApp Cloud API).
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "site_ref" TEXT;
