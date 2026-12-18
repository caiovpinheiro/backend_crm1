/** Chave do gateway: por organização + agente + grupo de telefones. Sem registro = desligado. Tudo que é do negócio vem daqui. */
import { getOrgSettingFor } from "@/lib/org-settings";
import { prismaBase } from "@/lib/prisma-base";

export const GATEWAY_KEY = "ai.gateway";
/** `stopTag`: etiqueta (já existente na conta) que registra o pedido de não receber mensagens. */
export type GatewayAgent = {
  /** Lista de telefones atendidos. Ausente, nula ou vazia = NINGUÉM (a menos que `allPhones` seja true). */
  phones?: string[]; allPhones?: boolean; model?: string; stopTag?: string;
  /** Mídia (áudio, imagem): "legacy" deixa o motor atual responder; o padrão é o caminho seguro (nota + mensagem reserva). */
  mediaMode?: "safe" | "legacy";
};
export type GatewayConfig = { enabled?: boolean; agents?: Record<string, GatewayAgent> };
const digits = (p: string) => p.replace(/\D/g, "");
/** Mesmo número = mesmos dígitos, igualdade EXATA. Sem regra de país no código: cada forma (com/sem prefixo, com/sem nono dígito) é listada na configuração. */
export function samePhone(a: string, b: string): boolean {
  const x = digits(a), y = digits(b);
  return !!x && x === y;
}

async function agentEntry(orgId: string, agentId: string): Promise<GatewayAgent | null> {
  try {
    const raw = await getOrgSettingFor(orgId, GATEWAY_KEY);
    const cfg = raw ? (JSON.parse(raw) as GatewayConfig) : null;
    return cfg?.enabled === true ? (cfg.agents?.[agentId] ?? null) : null;
  } catch { return null; }
}

export async function gatewayFor(orgId: string, agentId: string, phone: string | null): Promise<GatewayAgent | null> {
  const a = await agentEntry(orgId, agentId);
  if (!a) return null;
  // Sem etiqueta de parar configurada = sem mecanismo de parar = sem gateway.
  if (!a.stopTag?.trim()) return null;
  const listed = a.allPhones === true || (Array.isArray(a.phones) && a.phones.length > 0 && !!phone && a.phones.some((p) => samePhone(p, phone)));
  return listed ? a : null;
}

export async function hasTag(orgId: string, contactId: string, tag: string | undefined): Promise<boolean> {
  return !!tag && (await prismaBase.tagOnContact.count({ where: { contactId, contact: { organizationId: orgId }, tag: { name: { equals: tag, mode: "insensitive" } } } })) > 0;
}

/** O contato pediu para parar e isso está gravado: envio por iniciativa do agente não sai. */
export async function contactStopped(orgId: string, agentId: string, contactId: string | null | undefined): Promise<boolean> {
  return !!contactId && hasTag(orgId, contactId, (await agentEntry(orgId, agentId))?.stopTag);
}
