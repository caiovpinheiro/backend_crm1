-- Histórico de mudanças de valor das cotas do produto. Tabela nova; não mexe em dados existentes.
-- CreateTable
CREATE TABLE IF NOT EXISTS "product_price_changes" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "fromPrice" DECIMAL(12,2) NOT NULL,
    "fromDiscount" DECIMAL(5,2),
    "toPrice" DECIMAL(12,2) NOT NULL,
    "toDiscount" DECIMAL(5,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_price_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "product_price_changes_organizationId_idx" ON "product_price_changes"("organizationId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "product_price_changes_productId_createdAt_idx" ON "product_price_changes"("productId", "createdAt");

-- AddForeignKey
ALTER TABLE "product_price_changes" ADD CONSTRAINT "product_price_changes_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_price_changes" ADD CONSTRAINT "product_price_changes_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
