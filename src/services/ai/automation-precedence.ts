/**
 * Precedência entre agente de IA e automação na mesma mensagem recebida.
 *
 * Sem configuração = `both`: IA e gatilho `message_received` seguem como
 * sempre, cada um por conta própria (comportamento anterior, sem consulta
 * extra além da leitura da chave).
 *
 * Política por organização (`organization_settings`, chave `ai.automationPrecedence`,
 * mesmo namespace do `ai.newAttendanceEnabled`):
 *  - `both`             : padrão. Nada muda.
 *  - `ai_first`         : havendo agente de IA que vai responder a esta mensagem,
 *                         automações `message_received` que ENVIAM mensagem ao
 *                         cliente não disparam. As que só etiquetam/movem/atribuem
 *                         seguem. Sem IA elegível, tudo dispara como no padrão.
 *  - `automation_first` : se uma automação `message_received` com envio disparou, a
 *                         IA não abre turno para esta mensagem e o motivo fica em
 *                         `ai_inbound_skips` (`automation_precedence`).
 *
 * Nada aqui grava ou loga texto do cliente: só códigos, ids e contagens.
 */
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";

const log = getLogger("ai.automation-precedence");

export const AUTOMATION_PRECEDENCE_KEY = "ai.automationPrecedence";
export const AUTOMATION_PRECEDENCE_SKIP_REASON = "automation_precedence";

export type AutomationPrecedence = "both" | "ai_first" | "automation_first";
export const AUTOMATION_PRECEDENCES: readonly AutomationPrecedence[] = ["both", "ai_first", "automation_first"];

/**
 * Lista FECHADA de passos que contam como envio de mensagem ao cliente na
 * conversa. Fora dela (etiquetar, mover etapa, atribuir, campo, tarefa, e-mail,
 * grupo da empresa, webhook, espera, condição...) a automação não conta como envio.
 * Não segue `transfer_automation`/`goto` para outra automação.
 */
export const MESSAGE_SENDING_STEP_TYPES: readonly string[] = [
  "send_whatsapp_message",
  "send_whatsapp_template",
  "send_whatsapp_media",
  "send_whatsapp_interactive",
  "send_whatsapp_list",
  "send_whatsapp_flow",
  "send_product",
  "question",
];

/** Como o `fireTrigger` trata automações que enviam: `suppress` não dispara; `detect` dispara e conta. */
export type SendingPolicy = "suppress" | "detect";

export type FireTriggerResult = {
  /** Automações enfileiradas. */
  enqueued: number;
  /** Das enfileiradas, quantas têm passo de envio (só com `sendingPolicy`). */
  sendingEnqueued: number;
  /** Automações de envio que NÃO dispararam por precedência `ai_first`. */
  suppressedSending: number;
};

export function parseAutomationPrecedence(raw: string | null | undefined): AutomationPrecedence {
  const v = (raw ?? "").trim().toLowerCase();
  return (AUTOMATION_PRECEDENCES as readonly string[]).includes(v) ? (v as AutomationPrecedence) : "both";
}

const MODE_CACHE_TTL_MS = 15_000;
const modeCache = new Map<string, { at: number; mode: AutomationPrecedence }>();

/** Só para testes. */
export function resetAutomationPrecedenceCache(): void {
  modeCache.clear();
}

/** Lê a política da organização. Qualquer erro ou valor inválido = `both`. */
export async function readAutomationPrecedence(organizationId: string | null | undefined): Promise<AutomationPrecedence> {
  if (!organizationId) return "both";
  const hit = modeCache.get(organizationId);
  const now = Date.now();
  if (hit && now - hit.at < MODE_CACHE_TTL_MS) return hit.mode;
  try {
    const row = await prismaBase.organizationSetting.findFirst({
      where: { organizationId, key: AUTOMATION_PRECEDENCE_KEY },
      select: { value: true },
    });
    const mode = parseAutomationPrecedence(row?.value ?? null);
    modeCache.set(organizationId, { at: now, mode });
    return mode;
  } catch {
    return "both";
  }
}

/** A automação tem ao menos um passo da lista fechada de envio? Erro = não (nunca bloqueia por dúvida). */
export async function automationSendsMessage(automationId: string): Promise<boolean> {
  try {
    const row = await prismaBase.automationStep.findFirst({
      where: { automationId, type: { in: [...MESSAGE_SENDING_STEP_TYPES] } },
      select: { id: true },
    });
    return row != null;
  } catch {
    return false;
  }
}

/**
 * O agente de IA vai abrir turno para esta mensagem? Espelha as saídas de
 * `onInboundMessageForAi` (ocioso, allowlist, sem agente) SEM atribuir nada.
 * Dúvida ou erro = false (as automações disparam; nunca fica sem resposta).
 */
export async function aiWillAnswerInbound(input: {
  conversationId: string;
  contactId: string;
  userMessage: string;
}): Promise<boolean> {
  try {
    if (input.userMessage?.trim()) {
      const { shouldSkipNewAiForIdleInbound } = await import("@/services/ai/idle-inbound");
      if (await shouldSkipNewAiForIdleInbound({ conversationId: input.conversationId, userMessage: input.userMessage })) {
        return false;
      }
    }
    const { isContactAllowedForAi } = await import("@/services/ai/phone-allowlist");
    if (!(await isContactAllowedForAi(input.contactId))) return false;
    const { resolveV2AgentForConversation } = await import("@/services/ai-v2/agent-resolver");
    const agent = await resolveV2AgentForConversation(input.conversationId, { dryRun: true });
    // Agente só de aviso de fila não conversa: a automação segue.
    return Boolean(agent) && !agent?.queueOnly;
  } catch {
    return false;
  }
}

/**
 * Dispara `message_received` aplicando a política da organização e diz se a IA
 * deve ceder a vez (`automation_first` com automação de envio disparada).
 * `fire` é a chamada ao `fireTrigger` do canal; erro dela sobe ao chamador, que
 * já o trata, e a IA segue normalmente.
 */
export async function fireMessageReceivedWithPrecedence(args: {
  organizationId: string | null | undefined;
  conversationId: string;
  contactId: string;
  userMessage: string;
  /** A IA abriria turno, antes da precedência (não é sistema, tem texto, não voltou à equipe...). */
  aiCandidate: boolean;
  fire: (sendingPolicy: SendingPolicy | undefined) => Promise<FireTriggerResult | void>;
}): Promise<{ mode: AutomationPrecedence; aiBlocked: boolean; automationsSending: number }> {
  const mode = await readAutomationPrecedence(args.organizationId);
  let policy: SendingPolicy | undefined;
  if (mode === "automation_first") {
    policy = "detect";
  } else if (mode === "ai_first" && args.aiCandidate) {
    const aiAnswers = await aiWillAnswerInbound({
      conversationId: args.conversationId,
      contactId: args.contactId,
      userMessage: args.userMessage,
    });
    if (aiAnswers) policy = "suppress";
  }
  const result = await args.fire(policy);
  const sending = result?.sendingEnqueued ?? 0;
  const suppressed = result?.suppressedSending ?? 0;
  if (mode !== "both") {
    log.info(
      { event: "automation_precedence", mode, conversationId: args.conversationId, policy: policy ?? "none", sending, suppressed },
      "[automation-precedence] aplicado",
    );
  }
  return {
    mode,
    aiBlocked: mode === "automation_first" && args.aiCandidate && sending > 0,
    automationsSending: sending,
  };
}
