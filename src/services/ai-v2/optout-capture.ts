/**
 * Captura do pedido para parar no encerramento do turno da IA (mesmo ponto do
 * #403). Só grava no contato com `contact.optOut.captureFromAi` ligado na
 * organização (padrão desligado): sem isso, só conta `would_capture` (métrica,
 * sem conteúdo). Nunca lança e nunca muda a resposta ao cliente.
 */
import { loadContactOptOutConfig, optOutChannelCode, recordContactOptOut } from "@/lib/contact-optout";
import { prismaBase } from "@/lib/prisma-base";

import { isOptOut } from "./agenda";

/**
 * Hora do pedido: a da mensagem mais nova do cliente neste turno; sem elas, o
 * claim do turno. Assim uma gravação atrasada não desfaz uma reversão mais nova.
 */
async function resolveEventAt(args: { organizationId: string; messageIds?: string[]; claimedAt?: Date | null }): Promise<Date | undefined> {
  try {
    if (args.messageIds && args.messageIds.length > 0) {
      const rows = await prismaBase.message.findMany({
        where: { id: { in: args.messageIds }, organizationId: args.organizationId },
        select: { createdAt: true },
      });
      const times = rows.map((r) => r.createdAt.getTime());
      if (times.length > 0) return new Date(Math.max(...times));
    }
  } catch {
    /* cai no claim */
  }
  return args.claimedAt ?? undefined;
}

export async function captureOptOutFromTurn(args: {
  organizationId: string;
  contactId: string | null | undefined;
  conversationId: string;
  agentConfigId: string;
  channel: string | null | undefined;
  /** Texto do cliente neste turno (só testado em memória, nunca gravado). */
  text: string | null | undefined;
  optOutTerms: string[] | undefined;
  /** Mensagens do cliente do turno e momento do claim: base da hora do pedido. */
  messageIds?: string[];
  claimedAt?: Date | null;
}): Promise<boolean> {
  try {
    if (!args.contactId || !isOptOut(args.text, args.optOutTerms)) return false;
    const config = await loadContactOptOutConfig(args.organizationId);
    if (!config.captureFromAi) {
      void import("@/lib/metrics")
        .then(({ metrics }) => metrics.errors.inc({ scope: "contact_optout.would_capture", kind: "ai" }))
        .catch(() => undefined);
      return false;
    }
    return await recordContactOptOut({
      organizationId: args.organizationId,
      contactId: args.contactId,
      source: "ai",
      channel: optOutChannelCode(args.channel),
      conversationId: args.conversationId,
      aiAgentId: args.agentConfigId,
      eventAt: await resolveEventAt(args),
    });
  } catch {
    return false;
  }
}
