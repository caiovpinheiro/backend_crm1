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
    // null/undefined => `logAudit` usa a org do contexto (null explícito
    // gravaria a linha sem org).
    ...(input.organizationId ? { organizationId: input.organizationId } : {}),
    entityId: input.entityId ?? null,
    metadata: { source: input.source, ...(input.metadata ?? {}) },
  });
  return `${NO_ORG_CHANNEL}: a organização não tem canal Meta com credenciais; envio bloqueado (não usa o número de outra org).`;
}

const recordedOnce = new Set<string>();
const RECORDED_ONCE_MAX = 5000;

/**
 * Igual a `recordNoOrgChannel`, mas grava no máximo uma vez por `onceKey`
 * neste processo (ex.: id da campanha). Para loops por destinatário: N
 * contatos num canal sem credencial geram 1 linha de auditoria, não N.
 */
export async function recordNoOrgChannelOnce(
  onceKey: string,
  input: Parameters<typeof recordNoOrgChannel>[0],
): Promise<string> {
  if (recordedOnce.has(onceKey)) {
    return `${NO_ORG_CHANNEL}: a organização não tem canal Meta com credenciais; envio bloqueado (não usa o número de outra org).`;
  }
  if (recordedOnce.size >= RECORDED_ONCE_MAX) recordedOnce.clear();
  recordedOnce.add(onceKey);
  return recordNoOrgChannel(input);
}
