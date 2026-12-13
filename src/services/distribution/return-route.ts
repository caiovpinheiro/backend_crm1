/**
 * Retorno depois de um atendimento de pessoa: a org tem rota humana?
 *
 * O ticket que volta até 60 min depois de um atendimento humano vai para a
 * equipe, não para a IA (#376). Isso só vale se existe caminho até a equipe:
 * motor de distribuição ligado, widget instalado e modo inteligente.
 * Sem esse caminho ninguém atenderia, então a IA volta a atender como antes.
 * Com rota humana nada muda.
 */
import { getLogger } from "@/lib/logger";
import { withSystemContext } from "@/lib/webhook-context";
import { recordAiInboundSkip } from "@/services/ai-v2/inbound-skip";
import { hasOrganizationWidget } from "@/services/organization-widgets";

import { isDistributionEnabled } from "./enabled";
import { getOrgDistributionModeFresh } from "./mode";

const log = getLogger("distribution.return-route");

/** Motivo gravado em `ai_inbound_skips` e no log. */
export const POST_CLOSE_RETURN_UNROUTED = "post_close_return_unrouted";

/**
 * A org tem rota humana para o ticket devolvido? Na dúvida (erro de leitura)
 * responde `true`: mantém o comportamento atual (equipe).
 */
export async function orgHasHumanRoute(organizationId: string): Promise<boolean> {
  try {
    return await withSystemContext(organizationId, async () => {
      // Só o modo inteligente enfileira o retorno; o outro modo atribui por regra própria.
      if ((await getOrgDistributionModeFresh()) !== "smart") return false;
      if (!(await isDistributionEnabled())) return false;
      return hasOrganizationWidget("smart_distribution");
    });
  } catch (err) {
    log.warn({ organizationId, err: err instanceof Error ? err.message : String(err) }, "[retorno-pos-encerramento] rota humana não lida; segue como equipe");
    return true;
  }
}

/**
 * Registro auditável de que o retorno não tinha dono pelo caminho normal:
 * `queued` (foi para a fila humana) ou `released_to_ai` (sem rota humana, a IA atende).
 */
export function recordPostCloseReturnUnrouted(input: {
  organizationId: string;
  conversationId: string;
  contactId?: string | null;
  messageId?: string | null;
  outcome: "queued" | "released_to_ai";
  cause: "auto_on_inbound_off" | "no_human_route" | "no_eligible_responsible";
  previousConversationId?: string | null;
}): void {
  log.warn(
    {
      event: POST_CLOSE_RETURN_UNROUTED,
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      outcome: input.outcome,
      cause: input.cause,
    },
    `[retorno-pos-encerramento] ${POST_CLOSE_RETURN_UNROUTED}`,
  );
  recordAiInboundSkip({
    organizationId: input.organizationId,
    conversationId: input.conversationId,
    contactId: input.contactId ?? null,
    messageId: input.messageId ?? null,
    reason: POST_CLOSE_RETURN_UNROUTED,
    detail: {
      outcome: input.outcome,
      cause: input.cause,
      previousConversationId: input.previousConversationId ?? null,
    },
  });
}
