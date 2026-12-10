/**
 * Registro estruturado de toda mensagem recebida que NÃO gerou turno de IA.
 *
 * Só códigos genéricos e ids: nunca texto de cliente, nome, telefone ou e-mail.
 * Best-effort: falha (inclusive tabela ainda inexistente, porque a promoção
 * não espera a migração) nunca afeta o fluxo de quem chama, e quem chama não
 * precisa aguardar.
 */
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";

const log = getLogger("ai-v2.inbound-skip");

export interface AiInboundSkipInput {
  /** Se ausente, é resolvida pela conversa. */
  organizationId?: string | null;
  conversationId: string;
  contactId?: string | null;
  messageId?: string | null;
  /** Código genérico (ex.: system_message, first_attendance_skip_allowlist). */
  reason: string;
  /** Só códigos, ids e tipo de passo. Valores não primitivos são descartados. */
  detail?: Record<string, string | number | boolean | null | undefined>;
}

function cleanDetail(detail: AiInboundSkipInput["detail"]): Record<string, string | number | boolean | null> | undefined {
  if (!detail) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (v === undefined) continue;
    if (v === null || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "string") out[k] = v.slice(0, 120);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Aguardável nos testes; no caminho quente use `recordAiInboundSkip`. */
export async function persistAiInboundSkip(input: AiInboundSkipInput): Promise<void> {
  try {
    let organizationId = input.organizationId ?? null;
    if (!organizationId) {
      const conv = await prismaBase.conversation.findUnique({
        where: { id: input.conversationId },
        select: { organizationId: true },
      });
      organizationId = conv?.organizationId ?? null;
    }
    if (!organizationId) return;
    await prismaBase.aiInboundSkip.create({
      data: {
        organizationId,
        conversationId: input.conversationId,
        contactId: input.contactId ?? null,
        messageId: input.messageId ?? null,
        reason: input.reason,
        detail: cleanDetail(input.detail),
      },
    });
  } catch (err) {
    log.debug({ err: err instanceof Error ? err.message : String(err), reason: input.reason }, "[ai-inbound-skip] não gravado");
  }
}

/** Fire-and-forget: nunca lança, nunca bloqueia o caminho quente. */
export function recordAiInboundSkip(input: AiInboundSkipInput): void {
  try {
    void persistAiInboundSkip(input).catch(() => undefined);
  } catch {
    /* best-effort */
  }
}

/** Código genérico para as saídas antecipadas do motor (sem texto livre). */
export function engineSkipReason(error: string): string {
  switch (error) {
    case "No v2 agent assigned": return "engine_no_v2_agent";
    case "Agent inactive": return "engine_agent_inactive";
    case "AI attendance disabled": return "engine_ai_disabled";
    case "Phone number not in allowed test list": return "engine_phone_not_allowed";
    case "Conversation not found": return "engine_conversation_not_found";
    default: return "engine_no_response";
  }
}
