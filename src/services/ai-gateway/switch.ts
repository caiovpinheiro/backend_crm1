/** Chave do gateway: por organização + agente + grupo de telefones. Sem registro = desligado. Tudo que é do negócio vem daqui. */
import { getOrgSettingFor } from "@/lib/org-settings";
import { prismaBase } from "@/lib/prisma-base";

export const GATEWAY_KEY = "ai.gateway";
/** `stopTag`: etiqueta (já existente na conta) que registra o pedido de não receber mensagens. */
export type GatewayAgent = {
  /** Lista de telefones atendidos. Ausente, nula ou vazia = NINGUÉM (a menos que `allPhones` seja true). */
  phones?: string[]; allPhones?: boolean; model?: string; stopTag?: string;
  /**
   * Mídia (áudio, imagem, documento): ausente = vale `media.*` do agente (lida com "transcribe"/"describe"; sem leitura, caminho
   * seguro: nota + mensagem reserva). "safe" gravado = não ler. "legacy" = o motor atual responde o turno de mídia.
   */
  mediaMode?: "safe" | "legacy";
  /** Texto do caminho seguro, no lugar da mensagem reserva do agente. Presente mas que não seja texto não vazio = o caminho seguro grava só a nota. Não liga nem desliga o gateway. */
  fallbackMessage?: unknown;
};
export type GatewayConfig = { enabled?: boolean; agents?: Record<string, GatewayAgent> };
const digits = (p: string) => p.replace(/\D/g, "");
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const text = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
/** Mesmo número = mesmos dígitos, igualdade EXATA. Sem regra de país no código: cada forma (com/sem prefixo, com/sem nono dígito) é listada na configuração. */
export function samePhone(a: string, b: string): boolean {
  // Valor que não é texto não casa com ninguém (nada é convertido para "consertar" a configuração).
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = digits(a), y = digits(b);
  return !!x && x === y;
}

async function agentEntry(orgId: string, agentId: string): Promise<GatewayAgent | null> {
  try {
    const raw = await getOrgSettingFor(orgId, GATEWAY_KEY);
    const cfg = raw ? (JSON.parse(raw) as unknown) : null;
    if (!isObj(cfg) || cfg.enabled !== true || !isObj(cfg.agents)) return null;
    const entry = cfg.agents[agentId];
    return isObj(entry) ? (entry as GatewayAgent) : null;
  } catch { return null; }
}

/** Variável de ambiente (lista de ids de organização, separados por vírgula ou espaço) com as organizações em que o gateway pode assumir turnos. */
export const GATEWAY_ORGS_ENV = "AI_GATEWAY_ORG_IDS";
/**
 * Quem pode LIGAR o gateway é o ambiente do servidor, não a configuração da organização: a chave `ai.gateway` é gravável por qualquer ADMIN de
 * organização pela rota genérica de configurações, então só ela não basta. Variável ausente ou vazia = nenhuma organização. Igualdade exata de id.
 * Vale só aqui (quem assume o turno): o pedido de parar (`contactStopState`) continua valendo em todos os processos, em qualquer organização.
 */
function orgMayRunGateway(orgId: string): boolean {
  const raw = process.env[GATEWAY_ORGS_ENV];
  if (typeof raw !== "string" || typeof orgId !== "string" || !orgId) return false;
  return raw.split(/[\s,;]+/).some((id) => id === orgId);
}

export async function gatewayFor(orgId: string, agentId: string, phone: string | null): Promise<GatewayAgent | null> {
  // Configuração inválida nunca lança: vale "sem gateway" (o turno segue o caminho de antes) e os outros agentes e telefones não são afetados.
  try {
    const a = await agentEntry(orgId, agentId);
    if (!a) return null;
    // A chave pode ter sido gravada por quem não é dono da plataforma: sem a organização na lista do ambiente, o gateway não assume turno.
    if (!orgMayRunGateway(orgId)) return null;
    // Sem etiqueta de parar configurada (ausente, vazia ou que não é texto) = sem mecanismo de parar = sem gateway.
    if (!text(a.stopTag)) return null;
    const listed = a.allPhones === true || (Array.isArray(a.phones) && a.phones.length > 0 && typeof phone === "string" && !!phone && a.phones.some((p) => typeof p === "string" && samePhone(p, phone)));
    return listed ? a : null;
  } catch { return null; }
}

export async function hasTag(orgId: string, contactId: string, tag: string | undefined): Promise<boolean> {
  return text(tag) && (await prismaBase.tagOnContact.count({ where: { contactId, contact: { organizationId: orgId }, tag: { name: { equals: tag, mode: "insensitive" } } } })) > 0;
}

/** O contato pediu para parar e isso está gravado: envio por iniciativa do agente não sai. */
export type StopState = "stopped" | "free" | "unknown";
/**
 * Três estados: "stopped" = etiqueta gravada; "free" = lida e ausente (ou chave desligada/inválida: nem consulta);
 * "unknown" = a leitura falhou. "unknown" NÃO é pedido de parar: quem chama não envia nada por iniciativa do agente
 * nesta passada, mas também não cancela nem fecha nada; adia e tenta de novo. Nunca propaga erro.
 */
export async function contactStopState(orgId: string, agentId: string, contactId: string | null | undefined): Promise<StopState> {
  if (!contactId) return "free";
  try {
    return (await hasTag(orgId, contactId, (await agentEntry(orgId, agentId))?.stopTag)) ? "stopped" : "free";
  } catch { return "unknown"; }
}
/** Só o pedido de parar gravado. Leitura que falhou não conta (use `contactStopState` onde o "não sei" muda a decisão). */
export async function contactStopped(orgId: string, agentId: string, contactId: string | null | undefined): Promise<boolean> {
  return (await contactStopState(orgId, agentId, contactId)) === "stopped";
}
