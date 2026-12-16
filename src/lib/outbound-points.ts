/**
 * Adaptadores dos pontos de saída para a decisão central (`outbound-decision`):
 * extraem do payload REAL que vai ao provedor o destino e o tipo de conteúdo.
 * Nada vem do que o emissor declara.
 */
import type { OutboundContent, OutboundInput, TemplateCategory } from "@/lib/outbound-decision";
import { classifyJid, type OutboundDestination } from "@/lib/outbound-facts";
import { prismaBase } from "@/lib/prisma-base";
import { getOrgIdOrNull } from "@/lib/request-context";

type Json = Record<string, unknown>;

function parseJson(body: unknown): Json | null {
  if (typeof body !== "string") return null;
  try {
    const v = JSON.parse(body) as unknown;
    return v && typeof v === "object" ? (v as Json) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Corpo do POST `/{phone}/messages` (Cloud API). `categoryOf` lê a categoria no servidor (Graph). */
export function describeMetaSend(
  body: unknown,
  categoryOf: (name: string, language: string) => Promise<TemplateCategory>,
): { destination: OutboundDestination; content: OutboundContent } {
  const b = parseJson(body) ?? {};
  const destination: OutboundDestination = { phones: [str(b.to)], bsuid: str(b.recipient) };
  const type = str(b.type);
  // Reação a mensagem do cliente não é comunicação nova.
  if (type === "reaction") return { destination, content: { kind: "nao_comunicacao" } };
  if (type === "template") {
    const t = (b.template && typeof b.template === "object" ? b.template : {}) as Json;
    const name = str(t.name);
    const lang = str(((t.language ?? {}) as Json).code);
    return {
      destination,
      content: {
        kind: "modelo",
        category: async () => (name && lang ? categoryOf(name, lang) : "UNKNOWN"),
      },
    };
  }
  return { destination, content: { kind: "livre" } };
}

/** Corpo do POST do Messenger/Instagram. "Digitando…" e confirmação de leitura não são comunicação. */
export function describeMessagingSend(body: unknown): { destination: OutboundDestination; content: OutboundContent } {
  const b = (body && typeof body === "object" ? body : {}) as Json;
  const rec = (b.recipient && typeof b.recipient === "object" ? b.recipient : {}) as Json;
  const destination: OutboundDestination = { psid: str(rec.id) };
  if (str(b.sender_action)) return { destination, content: { kind: "nao_comunicacao" } };
  return { destination, content: { kind: "livre" } };
}

/**
 * Conteúdo e destino do Baileys. Reação e revogação não são comunicação nova.
 * Destino por tipo de JID: telefone (`@s.whatsapp.net`, `@c.us`, ou só dígitos) vira telefone; LID
 * vai como JID e a decisão o resolve pela conversa do mesmo canal (sem correspondência =
 * INDISPONIVEL, nunca "sem bloqueio"); grupo não é contato; domínio desconhecido vai como JID
 * e, sem correspondência, também é INDISPONIVEL.
 */
export function describeBaileysSend(jid: string, content: unknown): { destination: OutboundDestination; content: OutboundContent; nonContact: boolean } {
  const c = (content && typeof content === "object" ? content : {}) as Json;
  const kind = classifyJid(jid);
  const isGroup = kind === "group";
  const user = jid.split("@")[0]?.split(":")[0] ?? "";
  const rawPhone = !jid.includes("@") && /^\+?\d{8,}$/.test(jid.trim());
  const isPhoneJid = kind === "phone" || rawPhone;
  const destination: OutboundDestination = rawPhone ? { phones: [jid.trim()] } : { jid, phones: isPhoneJid ? [user] : [] };
  if ("react" in c || "delete" in c) return { destination, content: { kind: "nao_comunicacao" }, nonContact: isGroup };
  return { destination, content: { kind: "livre" }, nonContact: isGroup };
}

/** Endereços de um campo "Para" (lista separada por vírgula/ponto e vírgula, com ou sem "Nome <x@y>"). */
export function extractEmailAddresses(to: string | null | undefined): string[] {
  return (to ?? "")
    .split(/[,;]/)
    .map((part) => {
      const m = part.match(/<([^>]+)>/);
      return (m ? m[1] : part).trim().toLowerCase();
    })
    .filter((x) => x.includes("@"));
}

const IDENTITY_TTL_MS = 60_000;
const identityCache = new Map<string, { at: number; value: { organizationId: string | null; channelId: string | null } | null }>();

/**
 * Dono e id do canal Cloud API pelo `phoneNumberId`. É identidade (muda quase
 * nunca), não decisão: pode ter cache curto. Org do contexto, se houver, restringe.
 */
export async function resolveMetaChannelIdentity(phoneNumberId: string): Promise<{ organizationId: string | null; channelId: string | null } | null> {
  const id = phoneNumberId.trim();
  if (!id) return null;
  const orgCtx = getOrgIdOrNull();
  const key = `${orgCtx ?? "*"}|${id}`;
  const hit = identityCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < IDENTITY_TTL_MS) return hit.value;
  const ch = await prismaBase.channel.findFirst({
    where: {
      type: "WHATSAPP",
      provider: "META_CLOUD_API",
      config: { path: ["phoneNumberId"], equals: id },
      ...(orgCtx ? { organizationId: orgCtx } : {}),
    },
    orderBy: { updatedAt: "desc" },
    select: { id: true, organizationId: true },
  });
  const value = ch ? { organizationId: ch.organizationId, channelId: ch.id } : null;
  if (value) identityCache.set(key, { at: now, value });
  return value;
}

/** Só para teste. */
export function __resetOutboundIdentityCache(): void {
  identityCache.clear();
}

export type OutboundPointInput = Omit<OutboundInput, "scope">;
