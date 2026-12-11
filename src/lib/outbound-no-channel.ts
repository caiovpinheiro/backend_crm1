import { logAudit } from "@/lib/audit/log";

/** Código do erro quando a org não tem canal próprio com credencial. */
export const NO_ORG_CHANNEL = "no_org_channel";

/**
 * Registra auditoria `outbound/no_org_channel` (nunca lança) e devolve a
 * mensagem de erro padrão. O envio NÃO cai no número das variáveis de
 * ambiente: uma org nunca sai pelo número de outra.
 */
export async function recordNoOrgChannel(input: {
  organizationId?: string | null;
  source: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<string> {
  await logAudit({
    entity: "outbound",
    action: NO_ORG_CHANNEL,
    ...(input.organizationId !== undefined ? { organizationId: input.organizationId } : {}),
    entityId: input.entityId ?? null,
    metadata: { source: input.source, ...(input.metadata ?? {}) },
  });
  return `${NO_ORG_CHANNEL}: a organização não tem canal Meta com credenciais; envio bloqueado (não usa o número de outra org).`;
}
