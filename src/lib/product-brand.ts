import { runtimeEnv } from "@/lib/runtime-env";

/** Nome do produto quando `PRODUCT_DISPLAY_NAME` não está definido. */
export const DEFAULT_PRODUCT_DISPLAY_NAME = "Bwipo";

/**
 * Nome do produto mostrado fora do CRM: aparelho conectado no WhatsApp
 * (Baileys) e emissor no app autenticador (MFA).
 *
 * Lido em runtime (`PRODUCT_DISPLAY_NAME`) para trocar sem rebuild.
 */
export function productDisplayName(): string {
  return runtimeEnv("PRODUCT_DISPLAY_NAME") ?? DEFAULT_PRODUCT_DISPLAY_NAME;
}
