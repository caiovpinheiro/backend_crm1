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
import { isSilentReleaseEnabled } from "@/services/automation-silent-release-config";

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
  /**
   * Grava em org sem agente de IA ativo SOMENTE se a soltura de conversa órfã
   * está ligada nela (`automation.silentReleaseMinutes` > 0): é quem consome o
   * registro. Com a chave no padrão (desligada) nada muda em relação ao principal.
   * Conversa de pessoa continua sem linha.
   */
  alwaysRecord?: boolean;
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

const AGENT_CACHE_TTL_MS = 60_000;
const DEDUPE_TTL_MS = 10 * 60_000;
const DEDUPE_MAX = 5000;
const agentCache = new Map<string, { at: number; has: boolean }>();
const recentMessages = new Map<string, number>();

/** Só para testes. */
export function resetAiInboundSkipCaches(): void {
  agentCache.clear();
  recentMessages.clear();
}

/** A organização tem ao menos um agente de IA ativo? Cache curto em memória. */
async function orgHasActiveAiAgent(organizationId: string): Promise<boolean> {
  const hit = agentCache.get(organizationId);
  const now = Date.now();
  if (hit && now - hit.at < AGENT_CACHE_TTL_MS) return hit.has;
  const row = await prismaBase.aIAgentConfig.findFirst({
    where: { organizationId, active: true },
    select: { id: true },
  });
  agentCache.set(organizationId, { at: now, has: !!row });
  return !!row;
}

/** Reserva a mensagem neste processo: a mesma mensagem não gera 2 linhas. */
function claimMessage(conversationId: string, messageId: string): boolean {
  const key = `${conversationId}:${messageId}`;
  const now = Date.now();
  const at = recentMessages.get(key);
  if (at !== undefined && now - at < DEDUPE_TTL_MS) return false;
  if (recentMessages.size >= DEDUPE_MAX) {
    for (const [k, t] of recentMessages) if (now - t >= DEDUPE_TTL_MS) recentMessages.delete(k);
    if (recentMessages.size >= DEDUPE_MAX) recentMessages.clear();
  }
  recentMessages.set(key, now);
  return true;
}

/**
 * Aguardável nos testes; no caminho quente use `recordAiInboundSkip`.
 * Única camada que decide gravar: conversa de pessoa nunca grava, org sem
 * agente de IA ativo não grava e a mesma mensagem grava uma linha só.
 */
export async function persistAiInboundSkip(input: AiInboundSkipInput): Promise<void> {
  try {
    const conv = await prismaBase.conversation.findUnique({
      where: { id: input.conversationId },
      select: { organizationId: true, assignedTo: { select: { type: true } } },
    });
    if (conv?.assignedTo?.type === "HUMAN") return;
    const organizationId = input.organizationId ?? conv?.organizationId ?? null;
    if (!organizationId) return;
    if (!(await orgHasActiveAiAgent(organizationId))) {
      if (!input.alwaysRecord || !(await isSilentReleaseEnabled(organizationId))) return;
    }
    if (input.messageId) {
      if (!claimMessage(input.conversationId, input.messageId)) return;
      const existing = await prismaBase.aiInboundSkip.findFirst({
        where: { conversationId: input.conversationId, messageId: input.messageId },
        select: { id: true },
      });
      if (existing) return;
    }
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
