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
 *                         cliente não disparam, e a automação inteira é suprimida
 *                         (inclusive etiqueta/etapa/webhook que ela faria). As que só
 *                         etiquetam/movem/atribuem seguem. Sem IA elegível, tudo dispara como no padrão.
 *  - `automation_first` : se uma automação `message_received` com envio ENTREGUE (ver
 *                         `automationWouldDeliverInConversation`) disparou, a
 *                         IA não abre turno para esta mensagem e o motivo fica em
 *                         `ai_inbound_skips` (`automation_precedence`).
 *
 * Nada aqui grava ou loga texto do cliente: só códigos, ids e contagens.
 */
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import { readStepAllowedChannelIds } from "@/lib/automation-workflow";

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
 * Difere de `AUTOMATION_CONTACT_SEND_STEPS` (proactive-send-classify): ali entram
 * `closing_protocol` (pausa e envia depois) e `ask_ai_agent` (sem execução); aqui só
 * conta o que sai na hora da resposta.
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

/**
 * Passos que seguem para o próximo sem decidir nem esperar nem trocar de dono.
 * Só atravessando estes um envio conta como "imediato". Qualquer outro tipo
 * (condição, horário, atraso, espera, ramificação, transferência, desvio...) encerra a
 * busca: dali em diante o envio não é garantido nesta mensagem.
 * Alguns abortam o fluxo por padrão; ver `passThroughNeverAborts`.
 * Ficam de fora `move_stage`/`move_to_stage` (etapa com campos obrigatórios ou apagada
 * aborta) e `create_activity` (usuário apagado aborta): não dá para garantir só pela config.
 */
export const IMMEDIATE_PASS_THROUGH_STEP_TYPES: readonly string[] = [
  "add_tag",
  "remove_tag",
  "update_field",
  "update_lead_score",
  "create_conversation_note",
  "set_variable",
];

export type PrecedenceStep = { id: string; type: string; config?: unknown };

function cfgOf(step: PrecedenceStep): Record<string, unknown> {
  const c = step.config;
  return c !== null && typeof c === "object" && !Array.isArray(c) ? (c as Record<string, unknown>) : {};
}

function nonEmptyString(v: unknown): boolean {
  return typeof v === "string" && v.trim() !== "";
}

/**
 * O passo de envio, neste canal, entrega de fato? Espelha o executor: `question` sem texto só
 * pausa (não envia); passo restrito a outros canais lança em `resolveOutboundChannelId`.
 * Dúvida = não conta.
 */
function sendStepDelivers(step: PrecedenceStep, conversationChannelId: string | null | undefined): boolean {
  const cfg = cfgOf(step);
  // Número ou destinatário próprio: o executor envia a outro (ex.: aviso ao vendedor), não ao cliente.
  // `question` fica de fora: o executor ignora `phone`/`recipient` e sempre envia ao contato da conversa.
  if (step.type !== "question" && (nonEmptyString(cfg.phone) || nonEmptyString(cfg.recipient))) return false;
  switch (step.type) {
    case "question": {
      // `content` string (mesmo vazia) tem prioridade sobre `message`, como `readString(content) ?? readString(message)`.
      const text = typeof cfg.content === "string" ? cfg.content : cfg.message;
      if (!hasLiteralText(text)) return false;
      break;
    }
    case "send_whatsapp_message":
      if (!hasLiteralText(cfg.content)) return false;
      break;
    case "send_whatsapp_media":
      if (!nonEmptyString(cfg.mediaUrl)) return false;
      break;
    case "send_whatsapp_interactive":
      // Corpo só de variável pode ficar vazio na interpolação; sem botão o executor lança.
      if (!hasLiteralText(cfg.body) || !Array.isArray(cfg.buttons) || cfg.buttons.length === 0) return false;
      break;
    case "send_whatsapp_list":
      // O executor lança sem `rows` (lista com ao menos 1 item) e sem corpo.
      if (!hasLiteralText(cfg.body) || !Array.isArray(cfg.rows) || cfg.rows.length === 0) return false;
      break;
    case "send_whatsapp_template":
      if (!nonEmptyString(cfg.templateName)) return false;
      // URL de mídia do cabeçalho com `{{…}}` que resolve vazia lança (TemplateHeaderMediaError). Dúvida = não conta.
      if (typeof cfg.headerMediaUrl === "string" && cfg.headerMediaUrl.includes("{{")) return false;
      // Parâmetro de texto (corpo, cabeçalho, botão URL) vazio ou com `{{…}}` pode ficar vazio na interpolação:
      // o executor lança em `assertTemplateButtonParamsFilled` (botão) e a Meta recusa (corpo). Dúvida = não conta.
      if (!templateTextParamsFilled(cfg.components)) return false;
      // NÃO CHECADO (exige Graph/consulta ao template aprovado, e `hasImmediateSend` é síncrona): template com
      // cabeçalho de mídia sem `headerMediaUrl`. O formato do cabeçalho não está gravado em `WhatsAppTemplateConfig`
      // nem no passo; só `injectTemplateHeaderMediaComponent` o descobre via Graph. Nesse caso o executor lança e a
      // IA fica calada; limitação conhecida.
      break;
    case "send_whatsapp_flow":
      // Só com `flowDefinitionId` o executor consulta o formulário publicado na Meta e lança se não houver:
      // não dá para checar aqui. Dúvida = não conta; só vale o template com botão Flow.
      // NÃO CHECADO: template salvo sem botão Flow (`flowTemplateRowHasFlowButton`) lança no executor, mas a
      // informação está só em `WhatsAppTemplateConfig` (banco) e `hasImmediateSend` é síncrona e pura; limitação conhecida.
      if (!nonEmptyString(cfg.templateName)) return false;
      break;
    default:
      // `send_product` e desconhecidos: produto apagado lança e não dá para checar aqui. Dúvida = não conta.
      return false;
  }
  const allowed = readStepAllowedChannelIds(cfg);
  if (allowed && conversationChannelId && !allowed.includes(conversationChannelId)) return false;
  return true;
}

/**
 * Todo `components[].parameters[].text` é texto fixo preenchido? Vazio/só espaços ou com `{{` não conta
 * (resolve vazio e o executor lança em `assertTemplateButtonParamsFilled`). Parâmetro `type: "text"` sem
 * `text` string também não conta. Parâmetros de mídia/payload/moeda (sem `text`) são ignorados.
 */
function templateTextParamsFilled(components: unknown): boolean {
  if (!Array.isArray(components)) return true;
  for (const comp of components) {
    const params = comp !== null && typeof comp === "object" ? (comp as { parameters?: unknown }).parameters : undefined;
    if (!Array.isArray(params)) continue;
    for (const p of params) {
      if (p === null || typeof p !== "object") return false;
      const { type, text } = p as { type?: unknown; text?: unknown };
      if (typeof text === "string") {
        if (text.trim() === "" || text.includes("{{")) return false;
      } else if (text !== undefined || type === "text") {
        return false;
      }
    }
  }
  return true;
}

/** Há texto fixo fora dos `{{…}}`? Texto só de variável pode ficar vazio na interpolação e o executor lança. */
function hasLiteralText(v: unknown): boolean {
  return typeof v === "string" && v.replace(/\{\{[\s\S]*?\}\}/g, "").trim() !== "";
}

/** Campos padrão do contato que o `update_field` grava sem depender de campo personalizado. */
const CONTACT_STRING_FIELDS: readonly string[] = ["name", "email", "phone", "source"];

/**
 * O passo de passagem, com esta configuração, segue adiante mesmo sem negócio/usuário?
 * Espelha os `throw` do executor. `update_field` só de contato, com campo textual padrão
 * (estágio do ciclo exige enum válido; fica de fora; campo personalizado pode ter sido apagado e lança); `create_conversation_note`
 * precisa de texto fixo. Dúvida = não conta (a IA responde).
 */
function passThroughNeverAborts(step: PrecedenceStep): boolean {
  const cfg = cfgOf(step);
  switch (step.type) {
    case "update_field": {
      const entity = typeof cfg.entity === "string" && cfg.entity ? cfg.entity : "contact";
      if (entity !== "contact" || typeof cfg.field !== "string") return false;
      if (CONTACT_STRING_FIELDS.includes(cfg.field)) {
        return typeof cfg.value === "string" || (cfg.field !== "name" && cfg.value === null);
      }
      return false;
    }
    case "add_tag":
      return nonEmptyString(cfg.tagId) || nonEmptyString(cfg.tagName);
    case "set_variable": {
      // Como o executor: `readString(name) ?? readString(variableName)`; `name` string (mesmo vazia) vence.
      const n = typeof cfg["name"] === "string" ? cfg["name"] : cfg["variableName"];
      return typeof n === "string" && n !== "";
    }
    case "create_conversation_note":
      return hasLiteralText(cfg.content);
    default:
      return true;
  }
}

/**
 * Dados os passos na ordem do array do executor, o caminho que o executor segue a partir
 * de `steps[0]` chega a um passo de envio antes de qualquer passo que decide, espera,
 * desvia ou pode abortar? Segue `config.nextStepId` como `runAutomationInline`:
 * `__none__` ou destino inexistente = fim; sem `nextStepId`, cai no próximo do array, salvo
 * `__hasExplicitEdges` (fim de ramo). O canvas salva em ordem de criação, então a ordem do
 * array não é a ordem de execução. Envio atrás de condição, horário, atraso ou espera não
 * conta (calar a IA deixaria o cliente sem resposta).
 */
export function hasImmediateSend(
  steps: readonly PrecedenceStep[],
  opts?: { conversationChannelId?: string | null },
): boolean {
  const byId = new Map(steps.map((s) => [s.id, s]));
  let current: PrecedenceStep | undefined = steps[0];
  const seen = new Set<PrecedenceStep>();
  while (current && !seen.has(current)) {
    seen.add(current);
    if (MESSAGE_SENDING_STEP_TYPES.includes(current.type)) {
      return sendStepDelivers(current, opts?.conversationChannelId);
    }
    if (!IMMEDIATE_PASS_THROUGH_STEP_TYPES.includes(current.type)) return false;
    if (!passThroughNeverAborts(current)) return false;
    const cfg = cfgOf(current);
    const nid = typeof cfg.nextStepId === "string" ? cfg.nextStepId : null;
    if (nid === "__none__") return false;
    if (nid) {
      current = byId.get(nid);
    } else {
      if (cfg.__hasExplicitEdges === true) return false;
      const idx = steps.indexOf(current);
      current = idx >= 0 ? steps[idx + 1] : undefined;
    }
  }
  return false;
}

/** A automação envia mensagem de imediato ao ser disparada? Erro ou dúvida = não (nunca cala a IA por dúvida). */
export async function automationSendsMessage(
  automationId: string,
  opts?: { conversationId?: string | null; channelId?: string | null },
): Promise<boolean> {
  try {
    let channelId = opts?.channelId?.trim() || null;
    if (!channelId && opts?.conversationId) {
      const conv = await prismaBase.conversation.findUnique({
        where: { id: opts.conversationId },
        select: { channelId: true },
      });
      channelId = conv?.channelId?.trim() || null;
    }
    const rows = await prismaBase.automationStep.findMany({
      where: { automationId },
      orderBy: { position: "asc" },
      select: { id: true, type: true, config: true },
      take: 40,
    });
    return hasImmediateSend(rows, { conversationChannelId: channelId });
  } catch {
    return false;
  }
}

/**
 * A automação, disparada agora nesta conversa, ENTREGARIA o envio? Espelha o que o executor
 * (`runAutomationInline`) faz, para o "conta como envio" não calar a IA por uma automação que
 * o executor descarta:
 *  - só a API oficial (Meta Cloud) envia pela automação; webchat, Baileys, Messenger e
 *    Instagram não têm caminho de envio da automação;
 *  - conversa aberta com agente de IA: o fluxo que fala com o cliente não inicia, salvo se a
 *    automação ligou `startWhileAiAttends` ou a organização ligou a chave de mesmo nome.
 * Erro ou dúvida = não entrega (a IA responde; nunca fica sem resposta).
 */
export async function automationWouldDeliverInConversation(input: {
  conversationId: string | null | undefined;
  triggerConfig: unknown;
}): Promise<boolean> {
  try {
    if (!input.conversationId) return false;
    const conv = await prismaBase.conversation.findUnique({
      where: { id: input.conversationId },
      select: {
        organizationId: true,
        status: true,
        channelRef: { select: { provider: true } },
        assignedTo: { select: { type: true } },
      },
    });
    if (!conv || conv.channelRef?.provider !== "META_CLOUD_API") return false;
    const attendedByAi = conv.status !== "RESOLVED" && conv.assignedTo?.type === "AI";
    if (!attendedByAi) return true;
    const { automationOptedIntoAiAttendance, START_FLOWS_WHILE_AI_ATTENDS_KEY } = await import("@/lib/automation-workflow");
    if (automationOptedIntoAiAttendance(input.triggerConfig)) return true;
    const { getOrgSettingFor, coerceOrgBool } = await import("@/lib/org-settings");
    return coerceOrgBool(await getOrgSettingFor(conv.organizationId, START_FLOWS_WHILE_AI_ATTENDS_KEY), false);
  } catch {
    return false;
  }
}

/**
 * O agente de IA vai abrir turno para esta mensagem? Espelha as saídas de
 * `onInboundMessageForAi` (ocioso, allowlist, sem agente) SEM atribuir nada.
 * Só vale agente em modo autônomo (que envia sozinho). Dúvida ou erro = false (as automações disparam; nunca fica sem resposta).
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
    // Kill switch da org (`ai.newAttendanceEnabled`), como o engine: desligado = a IA não responde.
    const { isAiAttendanceEnabled } = await import("@/services/ai/attendance-gate");
    if (!(await isAiAttendanceEnabled())) return false;
    const { isContactAllowedForAi, normalizePhoneDigits, phoneMatchesAllowlist } = await import("@/services/ai/phone-allowlist");
    if (!(await isContactAllowedForAi(input.contactId))) return false;
    const { resolveV2AgentForConversation } = await import("@/services/ai-v2/agent-resolver");
    const agent = await resolveV2AgentForConversation(input.conversationId, { dryRun: true });
    // Agente só de aviso de fila não conversa: a automação segue.
    if (!agent || agent.queueOnly) return false;
    // Modo sugestão (rascunho, o padrão) e webchat sem autonomia não enviam ao cliente:
    // só conta como "IA responde" o agente em modo autônomo.
    const row = await prismaBase.aIAgentConfig.findUnique({
      where: { id: agent.agentConfigId },
      select: { simpleConfig: true },
    });
    const cfg = row?.simpleConfig as { autonomyMode?: unknown; allowedPhoneNumbers?: unknown } | null | undefined;
    // Campo ausente = "suggest" (padrão do esquema da configuração).
    if (cfg?.autonomyMode !== "auto") return false;
    // Lista de números de teste do agente (como `isPhoneAllowed` do engine): fora dela a IA não responde.
    const list = Array.isArray(cfg.allowedPhoneNumbers)
      ? cfg.allowedPhoneNumbers.filter((p): p is string => typeof p === "string")
      : [];
    if (list.length > 0) {
      const conv = await prismaBase.conversation.findUnique({
        where: { id: input.conversationId },
        select: { contact: { select: { phone: true } } },
      });
      const allow = new Set(list.map((p) => normalizePhoneDigits(p)).filter(Boolean));
      if (!conv?.contact?.phone || !phoneMatchesAllowlist(conv.contact.phone, allow)) return false;
    }
    return true;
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
