/**
 * Captura do pedido para parar no encerramento do turno da IA (mesmo ponto do
 * #403). Só grava no contato com `contact.optOut.captureFromAi` ligado na
 * organização (padrão desligado): sem isso, só conta `would_capture` (métrica,
 * sem conteúdo). Nunca lança e nunca muda a resposta ao cliente.
 */
import { loadContactOptOutConfig, optOutChannelCode, recordContactOptOut } from "@/lib/contact-optout";
import { prismaBase } from "@/lib/prisma-base";
import { isStopRequest } from "@/lib/stop-request";

/**
 * Horas das mensagens do cliente deste turno. `eventAt` (hora do pedido) é a da mais nova; sem elas, o
 * claim do turno. Assim uma gravação atrasada não desfaz uma reversão mais nova. `firstAt` é a da MAIS
 * ANTIGA: o contexto da palavra solta é a mensagem anterior a ela (a resposta que a IA acabou de enviar
 * não conta). Sem as mensagens (ou com a leitura falhando), `firstAt` fica indefinido e a palavra solta não vale.
 */
async function resolveEventTimes(args: { organizationId: string; messageIds?: string[]; claimedAt?: Date | null }): Promise<{ eventAt?: Date; firstAt?: Date }> {
  try {
    if (args.messageIds && args.messageIds.length > 0) {
      const rows = await prismaBase.message.findMany({
        where: { id: { in: args.messageIds }, organizationId: args.organizationId },
        select: { createdAt: true },
      });
      const times = rows.map((r) => r.createdAt.getTime());
      if (times.length > 0) return { eventAt: new Date(Math.max(...times)), firstAt: new Date(Math.min(...times)) };
    }
  } catch {
    /* cai no claim */
  }
  return { eventAt: args.claimedAt ?? undefined };
}

export async function captureOptOutFromTurn(args: {
  organizationId: string;
  contactId: string | null | undefined;
  conversationId: string;
  agentConfigId: string;
  channel: string | null | undefined;
  /** Texto do cliente neste turno (só testado em memória, nunca gravado). */
  text: string | null | undefined;
  /** Termos do agente do turno: UNIDOS aos padrão e aos dos outros agentes da organização (não substituem). */
  optOutTerms: string[] | undefined;
  /** Mensagens do cliente do turno e momento do claim: base da hora do pedido. */
  messageIds?: string[];
  claimedAt?: Date | null;
}): Promise<boolean> {
  try {
    if (!args.contactId) return false;
    // Uma leitura só das mensagens do turno, feita só se o texto for candidato à palavra solta ou ao registro.
    let times: Promise<{ eventAt?: Date; firstAt?: Date }> | null = null;
    const readTimes = () => (times ??= resolveEventTimes(args));
    const stop = await isStopRequest({
      organizationId: args.organizationId,
      conversationId: args.conversationId,
      text: args.text,
      firstMessageAt: async () => (await readTimes()).firstAt,
      ownTerms: args.optOutTerms,
    });
    if (!stop) return false;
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
      eventAt: (await readTimes()).eventAt,
    });
  } catch {
    return false;
  }
}
