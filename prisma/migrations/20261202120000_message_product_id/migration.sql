ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "product_id" TEXT;
CREATE INDEX IF NOT EXISTS "messages_product_id_idx" ON "messages"("product_id");
