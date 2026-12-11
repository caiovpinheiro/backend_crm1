/**
 * Captura do pedido para parar no encerramento do turno da IA (mesmo ponto do
 * #403). Só grava no contato com `contact.optOut.captureFromAi` ligado na
 * organização (padrão desligado): sem isso, só conta `would_capture` (métrica,
 * sem conteúdo). Nunca lança e nunca muda a resposta ao cliente.
 */
import { loadContactOptOutConfig, optOutChannelCode, recordContactOptOut } from "@/lib/contact-optout";

import { isOptOut } from "./agenda";

export async function captureOptOutFromTurn(args: {
  organizationId: string;
  contactId: string | null | undefined;
  conversationId: string;
  agentConfigId: string;
  channel: string | null | undefined;
  /** Texto do cliente neste turno (só testado em memória, nunca gravado). */
  text: string | null | undefined;
  optOutTerms: string[] | undefined;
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
    });
  } catch {
    return false;
  }
}
