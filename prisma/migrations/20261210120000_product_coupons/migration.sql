-- Cupons do produto (modal do produto). Tabela nova; não mexe em dados existentes.
-- CreateEnum
CREATE TYPE "ProductCouponMode" AS ENUM ('UNLIMITED', 'LIMITED');

-- CreateTable
CREATE TABLE "product_coupons" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "mode" "ProductCouponMode" NOT NULL DEFAULT 'UNLIMITED',
    "quantity" INTEGER,
    "discountPct" DECIMAL(5,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_coupons_pkey" PRIMARY KEY ("id"),
    -- Saldo nunca negativo (o decremento também filtra quantity > 0).
    CONSTRAINT "product_coupons_quantity_check" CHECK ("quantity" IS NULL OR "quantity" >= 0)
);

-- CreateIndex
CREATE INDEX "product_coupons_organizationId_idx" ON "product_coupons"("organizationId");

-- CreateIndex
CREATE INDEX "product_coupons_organizationId_code_idx" ON "product_coupons"("organizationId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "product_coupons_productId_code_key" ON "product_coupons"("productId", "code");

-- AddForeignKey
ALTER TABLE "product_coupons" ADD CONSTRAINT "product_coupons_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_coupons" ADD CONSTRAINT "product_coupons_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
