/**
 * Executor das ações estruturadas da v2.
 * Nenhum domínio de cliente.
 */

import { recordNoOrgChannel } from "@/lib/outbound-no-channel";
import { sendFlowWithWabaFallback } from "@/lib/meta-whatsapp/resolve-flow-for-waba";
import { toWhatsAppText } from "./reply-format";
import { touchConversationLastMessageAt } from "@/lib/conversation-last-message";
import { botOutboundReplyMark } from "@/lib/conversation-reply-marking";
import { prisma } from "@/lib/prisma";
import { getOrgIdOrNull } from "@/lib/request-context";
import { withOrgFromCtx } from "@/lib/prisma-helpers";
import type { V2Action, V2ActionType, V2AgentConfig, V2Destination, V2LLMOutput } from "@/lib/ai-v2/types";
import { sendAgentMessage, type HumanBehaviorConfig } from "@/services/ai/send-agent-message";
import type { V2InteractivePayload } from "./interactive";
import { adaptMessageModelText } from "./message-adapt";
import { MESSAGE_MODEL_REPEATED, lastV2ResetAt } from "./sent-materials";
import { applyExistingTagToContact } from "@/services/tags";
import { createDeal, updateDeal } from "@/services/deals";
import { createAgentTask } from "./agent-task";
import { randomUUID } from "node:crypto";

import { metaClientFromConfig } from "@/lib/meta-whatsapp/client";
import { enrichTemplateComponentsForFlowSend } from "@/lib/meta-whatsapp/enrich-template-flow";
import { buildOutboundTemplateMessageContent } from "@/lib/whatsapp-outbound-template-label";
import {
  templateVariablesFromSendComponents,
  renderTemplatePreview,
} from "@/lib/meta-whatsapp/build-template-components";
import { renderMessage, defaultFormatter } from "@/lib/ai-v2/message-render";
import { recordV2KnowledgeGap } from "./onboarding";
import { buildSurveyMessage, recordSurveyResponse } from "./survey";
import { simpleHandoff } from "./handoff";
import { destinationFromModel, handoffRoutingOptions } from "./handoff-options";
import type { V2LoadedContext } from "./context";
import { traceStep } from "./trace";
import { isSendFailureReason, noteTurnError } from "./turn-error";
import { noteMessageChange } from "@/lib/cache/message-versions";
import {
  checkProactiveSend,
  isProactiveSendHeldError,
  PROACTIVE_SENDS_STOPPED_CODE,
  resolveConversationOrganizationId,
  withProactiveSendScope,
  type ProactiveOrigin,
} from "@/lib/proactive-send-guard";
import { PRODUCT_CARD_CAPTION_MAX, buildV2ProductCard, type V2ProductCard } from "./product-card";
import { PRODUCT_BUTTON_LABEL_MAX, PRODUCT_MESSAGE_MAX_BUTTONS, buildButtonReplyId } from "@/services/product-message-buttons";
import { INTERACTIVE_BUTTONS_BODY_MAX, interactiveButtonsDisplayContent } from "@/lib/meta-whatsapp/interactive-buttons";

export type V2ActionResult = {
  action: V2Action;
  ok: boolean;
  error?: string;
  // dados extras específicos por ação
  [key: string]: unknown;
};

export interface V2ActionContext {
  organizationId: string;
  conversationId: string;
  contactId?: string;
  dealId?: string;
  agentUserId: string;
  agentId: string;
  config: V2AgentConfig;
  context: V2LoadedContext;
  llmOutput: V2LLMOutput;
  channel?: string;
  autonomyMode: "AUTONOMOUS" | "DRAFT";
  setSurveyPending?: (pending: boolean) => void;
  /** Mensagem do cliente no turno (para adaptar mensagem pronta). */
  userMessage?: string;
  /** Id do turno (chave de idempotência da retomada agendada). */
  turnId?: string;
}

/**
 * Executor que lançou: só o código vai ao log do turno; a mensagem fica no
 * resultado (rastro). Envio retido de propósito não é falha.
 */
function noteActionFailure(type: string, err: unknown): void {
  if (isProactiveSendHeldError(err)) return;
  if (type.startsWith("send_")) noteTurnError("send_failed", { terminal: true });
  else noteTurnError(`tool_error:${type}`);
}

function thrownFailure(action: V2Action, err: unknown): V2ActionResult {
  noteActionFailure(action.type, err);
  return { action, ok: false, error: err instanceof Error ? err.message : String(err) };
}

async function executeHandoff(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  // `ownership` vindo da saída do modelo é descartado; vale o do destino igual na configuração.
  const destination = (action.destination
    ? destinationFromModel(ctx.config, action.destination as V2Destination)
    : ctx.config.handoff.defaultDestination) as V2Destination;
  try {
    const outcome = await simpleHandoff({
      conversationId: ctx.conversationId,
      contactId: ctx.contactId,
      dealId: ctx.dealId,
      destination,
      ...handoffRoutingOptions(ctx.config, destination),
      moveToStageId: ctx.config.handoff?.moveToStageId,
    });
    // Rota que falhou não vira "ok" no registro.
    return outcome.ok ? { action, ok: true } : { action, ok: false, error: outcome.error };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeAddTag(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  if (!ctx.contactId) return { action, ok: false, error: "No contact" };
  const tagName = typeof action.tag === "string" ? action.tag : "";
  if (!tagName) return { action, ok: false, error: "Missing tag" };
  try {
    const applied = await applyExistingTagToContact({
      contactId: ctx.contactId,
      tagName,
      source: "ai-v2",
    });
    return { action, ok: applied, applied };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

/**
 * Campo liberado na configuração, pela chave ou pelo rótulo. A chave de um
 * campo personalizado é o id dele; o modelo costuma devolver o rótulo que lê
 * no prompt, e a gravação era recusada como "somente leitura". Rótulo que
 * serve a mais de um campo não resolve (não dá para saber qual).
 */
function configuredField(config: V2AgentConfig, entity: string, field: string) {
  const fields = entity === "contact" ? config.contextFields.contact : entity === "deal" ? config.contextFields.deal : [];
  const exact = fields.find((f) => f.key === field);
  if (exact) return exact;
  const squash = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
  const wanted = squash(field);
  if (!wanted) return null;
  const matches = fields.filter((f) => squash(f.key) === wanted || (!!f.label && squash(f.label) === wanted));
  return matches.length === 1 ? matches[0] : null;
}

function isFieldWritable(config: V2AgentConfig, entity: string, field: string): boolean {
  return configuredField(config, entity, field)?.permissions.includes("write") === true;
}

const NATIVE_CONTACT_FIELDS = new Set(["name", "email", "phone"]);
const NATIVE_DEAL_FIELDS = new Set(["title", "value", "status", "expectedClose", "lostReason", "stageId", "ownerId"]);

/** Coluna nativa ou campo personalizado da org. A chave da config pode ser o id ou o name. */
async function writeConfiguredField(
  entity: "contact" | "deal",
  targetId: string,
  key: string,
  value: unknown,
): Promise<void> {
  if (entity === "deal" && NATIVE_DEAL_FIELDS.has(key)) {
    await updateDeal(targetId, { [key]: value } as any);
    return;
  }
  if (entity === "contact" && NATIVE_CONTACT_FIELDS.has(key)) {
    await prisma.contact.update({
      where: { id: targetId },
      data: { [key]: value } as any,
    });
    return;
  }
  const text = value == null ? "" : String(value);
  const field = await prisma.customField.findFirst({
    where: {
      entity: { equals: entity, mode: "insensitive" },
      OR: [{ id: key }, { name: { equals: key, mode: "insensitive" } }],
    },
    select: { id: true },
  });
  if (!field) throw new Error("Campo não encontrado");
  if (entity === "deal") {
    const { upsertDealCustomFieldValues } = await import("@/services/custom-fields");
    await upsertDealCustomFieldValues(targetId, [{ fieldId: field.id, value: text }]);
    return;
  }
  const { upsertContactCustomFieldValues } = await import("@/services/custom-fields");
  await upsertContactCustomFieldValues(targetId, [{ fieldId: field.id, value: text }]);
}

/** Aplica os campos configurados para atualizar no encerramento (closure.fieldUpdates). Respeita a permissão "write" do campo. */
export async function applyV2ClosureFieldUpdates(
  config: V2AgentConfig,
  contactId: string | undefined,
  dealId: string | undefined,
): Promise<Array<{ entity: string; field: string; ok: boolean; error?: string }>> {
  const updates = config.closure.fieldUpdates ?? [];
  const results: Array<{ entity: string; field: string; ok: boolean; error?: string }> = [];
  for (const update of updates) {
    const { entity, key, value } = update;
    if (!isFieldWritable(config, entity, key)) {
      results.push({ entity, field: key, ok: false, error: "read-only" });
      continue;
    }
    try {
      if (entity === "deal" && dealId) {
        await writeConfiguredField("deal", dealId, key, value);
        results.push({ entity, field: key, ok: true });
      } else if (entity === "contact" && contactId) {
        await writeConfiguredField("contact", contactId, key, value);
        results.push({ entity, field: key, ok: true });
      } else {
        results.push({ entity, field: key, ok: false, error: "target not available" });
      }
    } catch (err) {
      results.push({ entity, field: key, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

async function executeUpdateField(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const entity = typeof action.entity === "string" ? action.entity : "";
  const field = typeof action.field === "string" ? action.field : "";
  const value = action.value;
  if (!field) return { action, ok: false, error: "Missing field" };
  if (!isFieldWritable(ctx.config, entity, field)) {
    return { action, ok: false, error: `Field ${entity}.${field} is read-only` };
  }
  // A gravação usa a chave da configuração, mesmo quando o modelo mandou o rótulo.
  const key = configuredField(ctx.config, entity, field)?.key ?? field;
  try {
    if (entity === "deal" && ctx.dealId) {
      await writeConfiguredField("deal", ctx.dealId, key, value);
    } else if (entity === "contact" && ctx.contactId) {
      await writeConfiguredField("contact", ctx.contactId, key, value);
    } else {
      return { action, ok: false, error: "Entity/target not available" };
    }
    return { action, ok: true };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeCreateDeal(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  if (!ctx.contactId) return { action, ok: false, error: "No contact" };
  const title = typeof action.title === "string" ? action.title : "Novo negócio";
  const stageId = typeof action.stageId === "string" ? action.stageId : undefined;
  try {
    const deal = await createDeal({
      title,
      contactId: ctx.contactId,
      stageId,
      status: "OPEN",
    } as any);
    return { action, ok: true, dealId: (deal as { id: string }).id };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeMoveStage(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  if (!ctx.dealId) return { action, ok: false, error: "No deal" };
  const stageId = typeof action.stageId === "string" ? action.stageId : "";
  if (!stageId) return { action, ok: false, error: "Missing stageId" };
  try {
    const stage = await prisma.stage.findUnique({
      where: { id: stageId },
      select: { isLost: true },
    });
    let lostReason: string | undefined;
    if (stage?.isLost) {
      const raw = typeof action.lostReason === "string" ? action.lostReason : "";
      const { configuredLossReasons, matchLossReason } = await import("./loss-reason");
      const choices = await configuredLossReasons(ctx.config);
      const matched = matchLossReason(choices, raw);
      if (matched) lostReason = matched;
    }
    const before = await prisma.deal.findUnique({
      where: { id: ctx.dealId },
      select: { stageId: true, contactId: true },
    });
    await updateDeal(ctx.dealId, { stageId, ...(lostReason ? { lostReason } : {}) } as any);
    if (before?.stageId !== stageId) {
      const { notifyDealStageChanged } = await import("@/services/automation-triggers");
      void notifyDealStageChanged(ctx.dealId, before?.stageId, stageId, {
        contactId: ctx.contactId ?? before?.contactId,
        depth: 0,
      });
    }
    return { action, ok: true, ...(lostReason ? { lostReason } : {}) };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeCreateActivity(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  if (!ctx.contactId) return { action, ok: false, error: "No contact" };
  const content = typeof action.content === "string" ? action.content : "";
  if (!content.trim()) return { action, ok: false, error: "Missing content" };
  try {
    const act = await createAgentTask({
      contactId: ctx.contactId,
      dealId: ctx.dealId,
      agentUserId: ctx.agentUserId,
      destination: ctx.config.handoff?.defaultDestination,
      type: action.activityType,
      defaultType: "NOTE",
      content,
    });
    return { action, ok: true, activityId: act.id, ...(act.deduped ? { deduped: true } : {}) };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

/**
 * Só registra a tabulação. O encerramento em si é do motor (`closeState`),
 * que roda quando esta ação vem no turno: aqui ele acontecia duas vezes e,
 * sem tabulação na ação, apagava a que a conversa já tinha.
 */
async function executeCloseConversation(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const reason = typeof action.reason === "string" ? action.reason : "resolved";
  const tabulationId = typeof action.tabulationId === "string" ? action.tabulationId : undefined;
  try {
    if (tabulationId) {
      await (prisma as unknown as {
        conversation: {
          update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
        };
      }).conversation.update({
        where: { id: ctx.conversationId },
        data: { tabulationId },
      });
    }
    return { action, ok: true, reason };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeTabulate(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const tabulationId = typeof action.tabulationId === "string" ? action.tabulationId : "";
  if (!tabulationId) return { action, ok: false, error: "Missing tabulationId" };
  try {
    await (prisma as unknown as {
      conversation: {
        update: (args: { where: { id: string }; data: Record<string, unknown> }) => Promise<unknown>;
      };
    }).conversation.update({
      where: { id: ctx.conversationId },
      data: { tabulationId },
    });
    return { action, ok: true, tabulationId };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeSetTheme(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  return { action, ok: true, themeId: action.themeId };
}

async function executeSetVariable(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  return { action, ok: true, key: action.key, value: action.value };
}

async function executeRecordKnowledgeGap(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const question = typeof action.question === "string" ? action.question : "";
  if (!question) return { action, ok: false, error: "Missing question" };
  try {
    await recordV2KnowledgeGap({
      organizationId: ctx.organizationId,
      agentId: ctx.agentId,
      themeId: typeof action.themeId === "string" ? action.themeId : undefined,
      question,
    });
    return { action, ok: true };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeStartSurvey(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  if (!ctx.contactId) return { action, ok: false, error: "No contact" };
  const score = Number(action.score);
  // Sem score = iniciar pesquisa; com score = registrar resposta.
  if (Number.isNaN(score)) {
    const question = buildSurveyMessage(ctx.config);
    if (!question) return { action, ok: false, error: "Survey disabled" };
    try {
      await sendV2TextMessage({
        conversationId: ctx.conversationId,
        contactId: ctx.contactId,
        agentUserId: ctx.agentUserId,
        text: renderMessage(question, messageVars(ctx), defaultFormatter()),
        channel: ctx.channel,
        autonomyMode: ctx.autonomyMode,
        humanBehavior: v2HumanBehavior(ctx.config),
      });
      ctx.setSurveyPending?.(true);
      return { action, ok: true };
    } catch (err) {
      return thrownFailure(action, err);
    }
  }
  const reason = typeof action.reason === "string" ? action.reason : undefined;
  try {
    await recordSurveyResponse({
      organizationId: ctx.organizationId,
      contactId: ctx.contactId,
      dealId: ctx.dealId,
      agentId: ctx.agentId,
      score,
      reason,
    });
    ctx.setSurveyPending?.(false);
    return { action, ok: true };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeSendMessage(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const text = typeof action.text === "string" ? action.text : typeof action.message === "string" ? action.message : "";
  if (!text) return { action, ok: false, error: "Missing message text" };
  try {
    const rendered = renderMessage(text, messageVars(ctx), defaultFormatter());
    await sendV2TextMessage({
      conversationId: ctx.conversationId,
      contactId: ctx.contactId!,
      agentUserId: ctx.agentUserId,
      text: rendered,
      channel: ctx.channel,
      autonomyMode: ctx.autonomyMode,
      humanBehavior: v2HumanBehavior(ctx.config),
      // Resposta de comando ("#corrigir"): repetir o comando confirma de novo.
      ...(action.repeatable === true ? { bypassDuplicateGuard: true } : {}),
    });
    return { action, ok: true };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeNoReply(action: V2Action, _ctx: V2ActionContext): Promise<V2ActionResult> {
  return { action, ok: true };
}

async function executeAskWithOptions(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  // Retorna opções para o engine persistir e enviar como interativo.
  const options = Array.isArray(action.options) ? action.options : [];
  return { action, ok: true, options };
}

async function executeAddNote(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const content = typeof action.content === "string" ? action.content : "";
  if (!content) return { action, ok: false, error: "Missing note content" };
  if (!ctx.contactId && !ctx.dealId) return { action, ok: false, error: "No contact or deal target" };
  try {
    const orgId = ctx.organizationId;
    await prisma.note.create({
      data: {
        organizationId: orgId,
        content,
        contactId: ctx.contactId ?? null,
        dealId: ctx.dealId ?? null,
        userId: ctx.agentUserId,
      },
    });
    return { action, ok: true };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeSendMessageModel(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const modelId = typeof action.modelId === "string" ? action.modelId : "";
  if (!modelId) return { action, ok: false, error: "Missing modelId" };
  if (!ctx.contactId || !ctx.conversationId) return { action, ok: false, error: "No contact/conversation" };
  try {
    const orgId = getOrgIdOrNull() ?? ctx.organizationId;
    const template = await prisma.messageTemplate.findFirst({
      where: { id: modelId, organizationId: orgId },
      select: { id: true, name: true, content: true, mediaUrl: true, mediaType: true, mediaName: true, attachments: true },
    });
    if (!template) return { action, ok: false, error: "Message model not found" };

    const vars = { ...ctx.llmOutput?.collected, ...messageVars(ctx), ...((action.variables as Record<string, string> | undefined) ?? {}) };
    let text = renderMessage(template.content ?? "", vars, defaultFormatter());
    // Reenvio só do anexo (o cliente disse que não recebeu): o texto já chegou.
    const mediaOnly = (action as { mediaOnly?: unknown }).mediaOnly === true;
    // Modo "só a resposta"/"combinar": da mensagem pronta só saem os arquivos.
    const filesOnly = (action as { filesOnly?: unknown }).filesOnly === true;
    const skipText = mediaOnly || filesOnly;
    // "Adaptar": só com a opção ligada na config e o modelo pedindo.
    if (!skipText && action.adapt === true && ctx.config.messageModelAdapt === true && text.trim() && ctx.userMessage?.trim()) {
      const adapted = await adaptMessageModelText({ agentId: ctx.agentId, config: ctx.config, text, clientMessage: ctx.userMessage });
      traceStep("ações", adapted.adapted
        ? `Mensagem pronta "${template.name}" adaptada à conversa`
        : `Mensagem pronta "${template.name}" enviada como está: a versão adaptada ${describeAdaptRejection(adapted.reason)}`);
      text = adapted.text;
    }
    // Mensagem pronta só com anexo (sem texto) é válida.
    if (filesOnly) traceStep("ações", `Mensagem pronta "${template.name}": só os arquivos (o texto não vai, pelo modo escolhido)`);
    if (text.trim() && !skipText) {
      const sent = await sendV2TextMessage({
        conversationId: ctx.conversationId,
        contactId: ctx.contactId,
        agentUserId: ctx.agentUserId,
        text,
        channel: ctx.channel,
        autonomyMode: ctx.autonomyMode,
        humanBehavior: v2HumanBehavior(ctx.config),
      });
      // Antes o resultado era ignorado: texto barrado saía como ✓ e o
      // cliente ficava só com o "vou te enviar".
      if (!sent.sent) {
        return { action, ok: false, modelId, error: sent.reason === "near_duplicate" ? MESSAGE_MODEL_REPEATED : (sent.reason ?? "não enviada") };
      }
    }

    // Anexos (imagem, vídeo, áudio, documento): antes o v2 mandava só o
    // texto do modelo e descartava a mídia. Mesmo envio do agente v1 e do
    // inbox humano: só arquivo do armazenamento da org, até 2 por vez,
    // sem repetir o mesmo arquivo na conversa em 7 dias — contados a partir
    // do último #reset, para o teste receber o anexo de novo.
    const { mediaFromTemplateRow } = await import("@/services/ai/message-models-retrieval");
    const media = mediaFromTemplateRow(template);
    let mediaSent = 0;
    if (media.length > 0) {
      if (ctx.autonomyMode === "DRAFT") {
        traceStep("mídia", `Anexos de "${template.name}" não enviados (modo sugestão)`);
      } else {
        const { sendAgentFollowUpMedia, mediaNotSentTrace } = await import("@/services/ai/send-agent-media");
        const since = await lastV2ResetAt(ctx.conversationId).catch(() => null);
        let report: Parameters<typeof mediaNotSentTrace>[1];
        mediaSent = await sendAgentFollowUpMedia({
          conversationId: ctx.conversationId,
          contactId: ctx.contactId,
          agentUserId: ctx.agentUserId,
          attachments: media,
          ...(since ? { since } : {}),
          ...(mediaOnly ? { ignoreRecent: true } : {}),
          report: (r) => {
            report = r;
          },
        });
        const { isOrgOwnedStorageUrl } = await import("@/lib/storage/read-for-send");
        const external = media.filter((m) => !isOrgOwnedStorageUrl(m.url));
        if (mediaSent > 0) for (const m of media) sentMediaNames(ctx).add(mediaKey(m.name ?? ""));
        traceStep("mídia", mediaSent > 0
          ? `${mediaOnly ? "Reenvio a pedido do cliente: " : ""}${mediaSent} anexo(s) de "${template.name}" na fila de envio ao WhatsApp: ${media.slice(0, mediaSent).map((m) => m.name ?? "arquivo").join(", ")} — a entrega (enviada/falhou) aparece em “Entrega” no turno`
          : external.length === media.length
            ? `Anexos de "${template.name}" não enviados: são links externos, não arquivos enviados ao CRM (${external.map((m) => m.name ?? "arquivo").join(", ")})`
            : mediaNotSentTrace(`Anexos de "${template.name}"`, report));
      }
    }
    if (mediaOnly && mediaSent === 0) return { action, ok: false, modelId, error: "anexo não pôde ser reenviado" };
    return { action, ok: true, modelId, text: skipText ? "" : text, mediaSent };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

/** Por que a versão adaptada da mensagem pronta foi descartada, em linguagem clara. */
function describeAdaptRejection(reason: string | undefined): string {
  const r = reason ?? "";
  let m = r.match(/^perdeu o link (.+)$/);
  if (m) return `tinha deixado de fora o link ${m[1]} do texto original`;
  m = r.match(/^link novo (.+)$/);
  if (m) return `trazia um link que não está no texto original (${m[1]})`;
  m = r.match(/^perdeu "(.+)"$/);
  if (m) return `tinha deixado de fora o número "${m[1]}" do texto original`;
  m = r.match(/^número novo "(.+)"$/);
  if (m) return `trazia um número que não está no texto original ("${m[1]}")`;
  if (r === "vazia") return "veio vazia";
  if (r === "muito maior que a original") return "ficou muito maior que o texto original";
  return r ? `não passou na conferência (${r})` : "não passou na conferência";
}

/** Nome do arquivo sem extensão nem acento, para reconhecer o mesmo anexo. */
function mediaKey(name: string): string {
  return name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\.[a-z0-9]{2,5}$/, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/** Arquivos enviados neste turno (mensagem pronta), para o anexo do material não repetir. */
const SENT_MEDIA = new WeakMap<object, Set<string>>();
function sentMediaNames(ctx: V2ActionContext): Set<string> {
  let set = SENT_MEDIA.get(ctx);
  if (!set) SENT_MEDIA.set(ctx, (set = new Set()));
  return set;
}

/** Anexos dos materiais (vídeo, imagem, áudio, PDF), pelo mesmo envio das mensagens prontas. */
async function executeSendMaterialAttachment(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const raw = (action as { attachmentIds?: unknown }).attachmentIds;
  const ids = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  if (ids.length === 0) return { action, ok: false, error: "Missing attachmentIds" };
  if (!ctx.contactId || !ctx.conversationId) return { action, ok: false, error: "No contact/conversation" };
  try {
    const { attachmentsByIds } = await import("./material-attachments");
    const found = await attachmentsByIds(ctx.agentId, ids);
    if (found.length === 0) return { action, ok: false, error: "Attachment not found" };
    // O mesmo arquivo já foi com a mensagem pronta deste turno (mesmo nome).
    const already = sentMediaNames(ctx);
    const list = found.filter((a) => !already.has(mediaKey(a.name)));
    if (list.length < found.length) traceStep("mídia", `Não repetido (já foi com a mensagem pronta): ${found.filter((a) => already.has(mediaKey(a.name))).map((a) => a.name).join(", ")}`);
    if (list.length === 0) return { action, ok: true, mediaSent: 0, text: "" };
    const text = list.map((a) => a.description || a.name).join("\n");
    if (ctx.autonomyMode === "DRAFT") {
      traceStep("mídia", `Anexos do material não enviados (modo sugestão): ${list.map((a) => a.name).join(", ")}`);
      return { action, ok: true, mediaSent: 0, text };
    }
    const { sendAgentFollowUpMedia, mediaNotSentTrace } = await import("@/services/ai/send-agent-media");
    const { resendSince } = await import("./material-attachments");
    const reports: Array<{ otherOrg: string[]; alreadySent: string[] }> = [];
    const lastReset = await lastV2ResetAt(ctx.conversationId).catch(() => null);
    // A trava de repetição é de cada anexo ("7d" padrão; "always" sai sempre).
    let mediaSent = 0;
    for (const window of [...new Set(list.map((a) => a.resendWindow))]) {
      const group = list.filter((a) => a.resendWindow === window);
      mediaSent += await sendAgentFollowUpMedia({
        conversationId: ctx.conversationId,
        contactId: ctx.contactId,
        agentUserId: ctx.agentUserId,
        attachments: group.map((a) => ({ url: a.url, mimeType: a.mimeType, name: a.name })),
        since: resendSince(window, lastReset),
        report: (r) => reports.push(r),
      });
    }
    traceStep("mídia", mediaSent > 0
      ? `${mediaSent} anexo(s) do material na fila de envio ao WhatsApp: ${list.slice(0, mediaSent).map((a) => a.name).join(", ")} — a entrega (enviada/falhou) aparece em “Entrega” no turno`
      : mediaNotSentTrace("Anexos do material", { otherOrg: reports.flatMap((r) => r.otherOrg), alreadySent: reports.flatMap((r) => r.alreadySent) }));
    return { action, ok: true, mediaSent, text };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

/** Texto do cliente. O nome cadastrado do flow é o id interno da Meta, não uma frase. */
function customerFlowBody(screenTitle: string | null | undefined): string {
  const title = (screenTitle ?? "").replace(/\s+/g, " ").trim();
  if (title && !/template|https?:|\/|_/i.test(title)) return title.slice(0, 1024);
  return "Preencha o formulário para continuar.";
}

async function executeSendWhatsappFlow(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const flowId = typeof action.flowId === "string" ? action.flowId.trim() : "";
  if (!flowId) return { action, ok: false, error: "Missing flowId" };
  if (!ctx.contactId || !ctx.conversationId) return { action, ok: false, error: "No contact/conversation" };
  if (ctx.autonomyMode !== "AUTONOMOUS") {
    return { action, ok: false, error: "Modo sugestão: o flow só sai quando o agente responde sozinho." };
  }
  const allowed = ctx.config.allowedFlowIds ?? [];
  if (!allowed.includes(flowId)) return { action, ok: false, error: "Flow não liberado para este agente." };
  // Flow é proativo no efeito (matriz E0.1, A2): kill switch antes de gravar a
  // bolha e de novo no Graph (escopo).
  const organizationId = getOrgIdOrNull() ?? (await resolveConversationOrganizationId(ctx.conversationId));
  const gate = await checkProactiveSend({ organizationId, origin: "agent_flow" });
  if (!gate.allowed) return { action, ok: false, error: PROACTIVE_SENDS_STOPPED_CODE, flowId };
  return withProactiveSendScope("agent_flow", () => executeSendWhatsappFlowScoped(action, ctx, flowId), organizationId);
}

async function executeSendWhatsappFlowScoped(action: V2Action, ctx: V2ActionContext, flowId: string): Promise<V2ActionResult> {
  if (!ctx.contactId || !ctx.conversationId) return { action, ok: false, error: "No contact/conversation" };
  try {
    const { getPublishedFlowForSend } = await import("@/services/whatsapp-flow-definitions");
    const { getContactWhatsAppTargets } = await import("@/lib/contact-whatsapp-target");
    const flow = await getPublishedFlowForSend(flowId);
    if (!flow) return { action, ok: false, error: "Flow não encontrado ou ainda não publicado." };

    const conv = await prisma.conversation.findUnique({
      where: { id: ctx.conversationId },
      select: {
        organizationId: true,
        channel: true,
        channelId: true,
        contactId: true,
        channelRef: { select: { id: true, config: true, provider: true } },
      },
    });
    if (!conv) return { action, ok: false, error: "Conversation not found" };
    if (conv.channel !== "whatsapp") return { action, ok: false, error: "Flow só sai em conversa de WhatsApp." };
    if (conv.channelRef?.provider === "BAILEYS_MD") {
      return { action, ok: false, error: "Flow não sai em WhatsApp QR. Use um canal da API oficial." };
    }

    const channelConfig = (conv.channelRef?.config as Record<string, unknown> | null) ?? {};
    const metaClient = metaClientFromConfig(channelConfig);
    if (!metaClient.configured) {
      await recordNoOrgChannel({ organizationId: ctx.organizationId, source: "ai_v2_flow" });
      return { action, ok: false, error: "no_org_channel: Meta channel not configured" };
    }

    const target = await getContactWhatsAppTargets(ctx.contactId);
    if (!target) return { action, ok: false, error: "Contact without phone" };

    const screen = await prisma.whatsappFlowScreen.findFirst({
      where: { flowId: flow.id },
      orderBy: { sortOrder: "asc" },
      select: { title: true },
    });
    const body = customerFlowBody(screen?.title);
    const flowCta = "Abrir formulário";
    const flowToken = randomUUID();
    const displayContent = `${body}\n[Flow: ${flowCta}]`;
    const agent = ctx.agentUserId
      ? await prisma.user.findUnique({ where: { id: ctx.agentUserId }, select: { name: true } })
      : null;
    const senderName = agent?.name?.trim() || "Agente IA";

    const saved = await prisma.message.create({
      data: withOrgFromCtx({
        conversationId: ctx.conversationId,
        channelId: conv.channelId ?? conv.channelRef?.id ?? undefined,
        content: displayContent,
        direction: "out",
        messageType: "interactive",
        authorType: "bot",
        senderName,
        flowToken,
        aiAgentUserId: ctx.agentUserId,
      }),
    });
    void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);

    let externalId: string | null = null;
    try {
      const { result: res } = await sendFlowWithWabaFallback(
        {
          organizationId: ctx.organizationId,
          metaFlowId: flow.metaFlowId,
          target: metaClient,
          draft: flow.mode === "draft",
        },
        (flowId) =>
          metaClient.sendInteractiveFlow(
            target.to,
            body,
            { flowId, flowCta, flowToken, flowAction: "navigate", mode: flow.mode },
            undefined,
            undefined,
            target.recipient,
          ),
      );
      externalId = res?.messages?.[0]?.id ?? null;
      if (externalId) {
        await prisma.message.update({ where: { id: saved.id }, data: { externalId, sendStatus: "sent" } }).catch(() => {});
        void noteMessageChange(saved.organizationId, saved.conversationId, "upd", saved.id, externalId);
      }
    } catch (err) {
      await prisma.message.update({ where: { id: saved.id }, data: { sendStatus: "failed" } }).catch(() => {});
      void noteMessageChange(saved.organizationId, saved.conversationId, "upd", saved.id);
      noteActionFailure(action.type, err);
      const error = isProactiveSendHeldError(err) ? PROACTIVE_SENDS_STOPPED_CODE : err instanceof Error ? err.message : String(err);
      return { action, ok: false, error, flowId };
    }

    try {
      await prisma.conversation.update({
        where: { id: ctx.conversationId },
        data: { ...(await botOutboundReplyMark(conv.organizationId)) },
      });
    } catch {
      // A marcação da conversa não desfaz o formulário já enviado.
    }
    await touchConversationLastMessageAt({
      conversationId: ctx.conversationId,
      at: saved.createdAt,
    }).catch(() => null);
    const { publishNewMessage } = await import("@/lib/realtime-events");
    publishNewMessage({
      organizationId: conv.organizationId,
      conversationId: ctx.conversationId,
      contactId: ctx.contactId,
      direction: "out",
      content: saved.content,
      timestamp: saved.createdAt,
    });
    return { action, ok: true, flowId, externalId };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

/** Quanto o texto espera a imagem do cartão sair, quando não cabe na legenda. */
const PRODUCT_CARD_IMAGE_WAIT_MS = 20_000;

/** Motivo de falha quando o cartão não saiu por repetir uma mensagem recente. */
export const PRODUCT_CARD_REPEATED = "cartão já enviado há pouco";

/**
 * Negócio no id do botão quando o agente não tem negócio no turno. O clique
 * (`handleProductButtonClick`) não acha esse id e usa o negócio aberto mais
 * recente do contato, como já faz com negócio apagado.
 */
const PRODUCT_BUTTON_NO_DEAL = "nodeal";

/** Conversa do WhatsApp pela Meta Cloud API (a única que manda botões de resposta). */
async function isMetaCloudWhatsAppConversation(conversationId: string): Promise<boolean> {
  const conv = await prisma.conversation
    .findUnique({ where: { id: conversationId }, select: { channel: true, channelRef: { select: { provider: true } } } })
    .catch(() => null);
  return conv?.channel === "whatsapp" && conv.channelRef?.provider === "META_CLOUD_API";
}

/**
 * Mensagem com botões do cartão, igual à do envio manual do produto
 * (`POST /api/deals/:id/product-message`): botões do modelo de mensagem de
 * produto, id `pm:<botão>:<produto>:<negócio>` (o clique é tratado pelo
 * webhook em `handleProductButtonClick`, sem passar pela IA) e a imagem do
 * produto no cabeçalho. `null` = segue o cartão de sempre (imagem + legenda
 * ou texto): sem botão configurado, modo sugestão, conversa que não é do
 * WhatsApp da Meta (QR, webchat, Instagram/Messenger) ou texto acima do
 * limite do corpo. O canal é o real da conversa (`metaCloudWhatsApp`), não o
 * `ctx.channel` do turno: o motor recebe "meta" para quase tudo, inclusive
 * conversa de QR atribuída à IA pela caixa.
 */
export function productCardInteractive(
  card: Pick<V2ProductCard, "productId" | "text" | "image" | "buttons">,
  ctx: Pick<V2ActionContext, "autonomyMode" | "dealId"> & { metaCloudWhatsApp: boolean },
): V2InteractivePayload | null {
  if (ctx.autonomyMode !== "AUTONOMOUS") return null;
  if (!ctx.metaCloudWhatsApp) return null;
  const buttons = (card.buttons ?? [])
    .filter((b) => b.label.trim() && b.id && !b.id.includes(":"))
    .slice(0, PRODUCT_MESSAGE_MAX_BUTTONS);
  if (buttons.length === 0) return null;
  const body = toWhatsAppText(card.text).trim();
  if (!body || body.length > INTERACTIVE_BUTTONS_BODY_MAX) return null;
  const dealId = ctx.dealId && !ctx.dealId.includes(":") ? ctx.dealId : PRODUCT_BUTTON_NO_DEAL;
  const options = buttons.map((b) => ({
    id: buildButtonReplyId(b.id, card.productId, dealId),
    title: b.label.trim().slice(0, PRODUCT_BUTTON_LABEL_MAX).trim(),
  }));
  return {
    kind: "buttons",
    body,
    options,
    listButton: "",
    // Mesmo registro da conversa que o envio manual grava.
    displayContent: interactiveButtonsDisplayContent(body, options.map((o) => o.title)),
    ...(card.image?.url ? { headerImageUrl: card.image.url } : {}),
  };
}

/**
 * `productPolicy.linkDealProduct`: o cartão que o agente enviou de verdade (modo
 * autônomo, conversa com negócio) vale como o envio manual do produto. Ver
 * `linkSentCardToDeal`. Desligado por padrão.
 */
/**
 * Sem `messageId`: o texto do cartão foi na legenda da imagem, ou o mesmo
 * cartão já estava na conversa e o reenvio foi barrado como repetido.
 */
async function linkCardToDeal(ctx: V2ActionContext, productId: string, messageId?: string): Promise<void> {
  if (ctx.config.productPolicy?.linkDealProduct !== true || ctx.autonomyMode !== "AUTONOMOUS") return;
  if (!ctx.contactId || !ctx.conversationId || !ctx.dealId || ctx.dealId.includes(":")) return;
  const { linkSentCardToDeal } = await import("@/services/ai-v2/card-deal-product");
  const r = await linkSentCardToDeal({
    organizationId: getOrgIdOrNull() ?? ctx.organizationId,
    dealId: ctx.dealId,
    productId,
    contactId: ctx.contactId,
    conversationId: ctx.conversationId,
    agentUserId: ctx.agentUserId,
    messageId: messageId ?? null,
  });
  if (r) traceStep("ação", `Produto do cartão no negócio${r.added ? " (adicionado)" : r.skipped ? " (não adicionado: sem valor de tabela)" : " (já estava)"}${r.removed.length ? `; ${r.removed.length} outro(s) item(ns) do mesmo tipo retirado(s)` : ""}${r.kept.length ? `; ${r.kept.length} item(ns) negociado(s) mantido(s)` : ""}; gatilho "Produto enviado" disparado`);
  else traceStep("ação", "Produto do cartão não gravado no negócio (negócio fechado, de outro contato, ou falha)");
}

/**
 * Cartão do produto: imagem cadastrada com o texto na legenda (o texto do
 * modelo de mensagem de produto da organização). Sem imagem, ou quando ela
 * não pode sair, vai só o texto; legenda acima do limite vira imagem + texto.
 * Com botões no modelo (ex.: "Ver grade curricular") e canal WhatsApp da Meta,
 * vai uma mensagem só com os botões e a imagem no cabeçalho
 * (`productCardInteractive`).
 */
async function executeSendProduct(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const productId = typeof action.productId === "string" ? action.productId : "";
  if (!productId) return { action, ok: false, error: "Missing productId" };
  if (!ctx.contactId || !ctx.conversationId) return { action, ok: false, error: "No contact/conversation" };
  const allowedIds = ctx.config.productPolicy?.allowedProductIds ?? [];
  if (allowedIds.length > 0 && !allowedIds.includes(productId)) {
    return { action, ok: false, productId, error: "Produto não liberado para este agente." };
  }
  try {
    const orgId = getOrgIdOrNull() ?? ctx.organizationId;
    const card = await buildV2ProductCard({ organizationId: orgId, productId, priceChannel: ctx.config.productPolicy?.priceChannel });
    if (!card) return { action, ok: false, error: "Product not found" };
    const text = card.text;

    // Botões só em conversa do WhatsApp da Meta (mesma regra do envio manual).
    const interactive =
      card.buttons.length > 0 && ctx.autonomyMode === "AUTONOMOUS"
        ? productCardInteractive(card, { ...ctx, metaCloudWhatsApp: await isMetaCloudWhatsAppConversation(ctx.conversationId) })
        : null;
    if (interactive) {
      const sent = await sendV2TextMessage({
        conversationId: ctx.conversationId,
        contactId: ctx.contactId,
        agentUserId: ctx.agentUserId,
        text,
        channel: ctx.channel,
        autonomyMode: ctx.autonomyMode,
        humanBehavior: v2HumanBehavior(ctx.config),
        interactive,
        // Cartão de outro item (ou do mesmo com outro valor) não é repetição.
        dedupeExact: true,
      });
      if (!sent.sent) {
        // O mesmo cartão já está na conversa há poucos minutos: pedi-lo de novo é a escolha do cliente por este item.
        if (sent.reason === "near_duplicate") await linkCardToDeal(ctx, productId);
        return { action, ok: false, productId, error: sent.reason === "near_duplicate" ? PRODUCT_CARD_REPEATED : (sent.reason ?? "não enviado") };
      }
      const labels = interactive.options.map((o) => o.title);
      traceStep("mídia", sent.interactive === true
        ? `Cartão de "${card.name}" com botões (${labels.join(", ")})${sent.headerImage ? " e a imagem no cabeçalho" : ""}`
        : sent.interactive === false
          ? `Cartão de "${card.name}" sem botões: o WhatsApp recusou a mensagem com botões e foi o texto`
          : `Cartão de "${card.name}" sem botões: o envio não foi direto pelo WhatsApp da Meta (${sent.failed ? `falha: ${sent.failed}` : "rascunho ou outro canal"})`);
      // Só com a mensagem enviada de verdade (rascunho e falha do provedor não têm id).
      if (sent.messageId) await linkCardToDeal(ctx, productId, sent.messageId);
      // `imageSent` conta a imagem em mensagem própria; no cabeçalho é a mesma mensagem.
      return { action, ok: true, productId, text, imageSent: false, buttons: sent.interactive ? labels : [] };
    }

    let imageSent = false;
    let captioned = false;
    let cardMessageId: string | undefined;
    if (card.image) {
      if (ctx.autonomyMode === "DRAFT") {
        traceStep("mídia", `Imagem de "${card.name}" não enviada (modo sugestão)`);
      } else {
        // As travas do envio (lista de teste, conversa ainda do agente, canal)
        // são do próprio envio de mídia. Texto fora da legenda: espera a
        // imagem sair para o texto chegar depois dela.
        const { sendAgentFollowUpMedia, mediaNotSentTrace } = await import("@/services/ai/send-agent-media");
        const caption = toWhatsAppText(text);
        const fits = caption.length <= PRODUCT_CARD_CAPTION_MAX;
        const since = await lastV2ResetAt(ctx.conversationId).catch(() => null);
        let report: Parameters<typeof mediaNotSentTrace>[1];
        const sent = await sendAgentFollowUpMedia({
          conversationId: ctx.conversationId,
          contactId: ctx.contactId,
          agentUserId: ctx.agentUserId,
          attachments: [{ url: card.image.url, mimeType: card.image.mimeType, name: card.image.name, ...(fits ? { caption } : {}) }],
          ...(since ? { since } : {}),
          ...(fits ? {} : { waitForSendMs: PRODUCT_CARD_IMAGE_WAIT_MS }),
          report: (r) => {
            report = r;
          },
        });
        imageSent = sent > 0;
        captioned = imageSent && fits;
        traceStep("mídia", imageSent
          ? `Imagem de "${card.name}" na fila de envio ao WhatsApp${captioned ? ", com o texto na legenda" : " (texto em mensagem própria, depois dela: passa do limite da legenda)"}`
          : mediaNotSentTrace(`Imagem de "${card.name}"`, report));
      }
    }

    if (!captioned) {
      const sent = await sendV2TextMessage({
        conversationId: ctx.conversationId,
        contactId: ctx.contactId,
        agentUserId: ctx.agentUserId,
        text,
        channel: ctx.channel,
        autonomyMode: ctx.autonomyMode,
        humanBehavior: v2HumanBehavior(ctx.config),
        dedupeExact: true,
      });
      if (!sent.sent && !imageSent) {
        if (sent.reason === "near_duplicate") await linkCardToDeal(ctx, productId);
        return { action, ok: false, productId, error: sent.reason === "near_duplicate" ? PRODUCT_CARD_REPEATED : (sent.reason ?? "não enviado") };
      }
      cardMessageId = sent.messageId;
    }
    // Só com o cartão entregue: o texto na legenda da imagem, ou a mensagem de texto enviada de verdade.
    if (captioned || cardMessageId) await linkCardToDeal(ctx, productId, cardMessageId);
    return { action, ok: true, productId, text, imageSent };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

async function executeSendWhatsappTemplate(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const templateName = typeof action.templateName === "string" ? action.templateName : "";
  const languageCode = typeof action.languageCode === "string" ? action.languageCode : "pt_BR";
  const bodyVariables = Array.isArray(action.bodyVariables) ? action.bodyVariables.map(String) : [];
  const res = await sendV2WhatsappTemplate({
    conversationId: ctx.conversationId,
    contactId: ctx.contactId,
    agentUserId: ctx.agentUserId,
    templateName,
    languageCode,
    bodyVariables,
  });
  return res.ok
    ? { action, ok: true, templateName, externalId: res.externalId, messageId: res.messageId }
    : { action, ok: false, error: res.error };
}

/**
 * Envia um modelo aprovado da Meta em nome do agente e grava a mensagem na
 * conversa. Usado pela ação do modelo/atalho e pela agenda (envio fora das
 * 24 h). Passa pela allowlist de telefones da IA, como o texto do agente —
 * antes o modelo saía mesmo com a allowlist restrita.
 */
export async function sendV2WhatsappTemplate(args: {
  conversationId: string;
  contactId?: string;
  agentUserId: string;
  templateName: string;
  languageCode?: string;
  bodyVariables?: string[];
  /** Origem proativa (matriz E0.1): modelo do agente (A3) ou da agenda (A7). */
  proactiveOrigin?: ProactiveOrigin;
}): Promise<{ ok: true; externalId: string | null; messageId: string } | { ok: false; error: string }> {
  const templateName = args.templateName;
  const languageCode = args.languageCode || "pt_BR";
  const bodyVariables = args.bodyVariables ?? [];
  if (!templateName) return { ok: false, error: "Missing templateName" };
  if (!args.contactId || !args.conversationId) return { ok: false, error: "No contact/conversation" };
  const ctx = { conversationId: args.conversationId, contactId: args.contactId, agentUserId: args.agentUserId };
  // Modelo é sempre proativo no efeito (matriz E0.1, A3/A7): kill switch lido
  // antes de montar o envio e de novo no Graph (escopo).
  const origin: ProactiveOrigin = args.proactiveOrigin ?? "agent_template";
  const organizationId = getOrgIdOrNull() ?? (await resolveConversationOrganizationId(ctx.conversationId));
  const gate = await checkProactiveSend({ organizationId, origin });
  if (!gate.allowed) return { ok: false, error: PROACTIVE_SENDS_STOPPED_CODE };
  return withProactiveSendScope(origin, () => sendV2WhatsappTemplateScoped(args, ctx, templateName, languageCode, bodyVariables), organizationId);
}

async function sendV2WhatsappTemplateScoped(
  args: { contactId?: string; conversationId: string },
  ctx: { conversationId: string; contactId: string; agentUserId: string },
  templateName: string,
  languageCode: string,
  bodyVariables: string[],
): Promise<{ ok: true; externalId: string | null; messageId: string } | { ok: false; error: string }> {
  try {
    const { isContactAllowedForAi } = await import("@/services/ai/phone-allowlist");
    if (!(await isContactAllowedForAi(ctx.contactId).catch(() => false))) {
      return { ok: false, error: "phone_allowlist" };
    }
    const conv = await prisma.conversation.findUnique({
      where: { id: ctx.conversationId },
      select: { organizationId: true, channelRef: { select: { config: true } } },
    });
    if (!conv) return { ok: false, error: "Conversation not found" };
    const channelConfig = (conv.channelRef?.config as Record<string, unknown> | null) ?? {};
    const metaClient = metaClientFromConfig(channelConfig);
    if (!metaClient.configured) {
      await recordNoOrgChannel({ source: "ai_v2_template" });
      return { ok: false, error: "no_org_channel: Meta channel not configured" };
    }

    const contact = await prisma.contact.findUnique({ where: { id: ctx.contactId }, select: { phone: true } });
    if (!contact?.phone) return { ok: false, error: "Contact without phone" };

    const tplConfig = await prisma.whatsAppTemplateConfig.findFirst({
      where: { metaTemplateName: templateName },
      select: { id: true, metaTemplateId: true, bodyPreview: true, category: true },
    });
    const templateGraphId = tplConfig?.metaTemplateId?.trim() || null;
    const tplConfigId = tplConfig?.id ?? null;
    const tplBodyPreview = tplConfig?.bodyPreview?.trim() || null;
    const tplCategory = tplConfig?.category ?? null;

    const baseComponents = bodyVariables.length > 0
      ? [{ type: "body" as const, parameters: bodyVariables.map((text) => ({ type: "text" as const, text })) }]
      : undefined;
    const renderedTplBody = tplBodyPreview
      ? renderTemplatePreview(tplBodyPreview, templateVariablesFromSendComponents(baseComponents)) || tplBodyPreview
      : null;
    const tplChatContent = buildOutboundTemplateMessageContent(templateName, "generic", tplCategory, renderedTplBody);

    const enrichSend = await enrichTemplateComponentsForFlowSend(metaClient, {
      templateName,
      languageCode,
      components: baseComponents,
      templateGraphId,
    });
    const res = await metaClient.sendTemplate(contact.phone, templateName, languageCode, enrichSend.components);
    const externalId = res?.messages?.[0]?.id ?? null;

    const saved = await prisma.message.create({
      data: withOrgFromCtx({
        conversationId: ctx.conversationId,
        content: tplChatContent,
        direction: "out",
        messageType: "template",
        senderName: "Agente IA",
        authorType: "bot",
        externalId,
        aiAgentUserId: ctx.agentUserId,
        ...(typeof enrichSend.flowToken === "string" && enrichSend.flowToken.trim() ? { flowToken: enrichSend.flowToken.trim() } : {}),
        ...(tplConfigId ? { templateConfigId: tplConfigId } : {}),
      }),
    });
    void noteMessageChange(saved.organizationId, saved.conversationId, "new", saved.id, saved.externalId);
    // Sem update da conversa neste caminho: grava só a ordem da lista.
    await touchConversationLastMessageAt({
      conversationId: ctx.conversationId,
      at: saved.createdAt,
    }).catch(() => {});
    const { publishNewMessage } = await import("@/lib/realtime-events");
    publishNewMessage({
      organizationId: conv.organizationId,
      conversationId: ctx.conversationId,
      contactId: ctx.contactId,
      direction: "out",
      content: saved.content,
      timestamp: saved.createdAt,
    });
    return { ok: true, externalId, messageId: saved.id };
  } catch (err) {
    // Acionado entre a leitura e o Graph: retido, não enviado.
    if (isProactiveSendHeldError(err)) return { ok: false, error: PROACTIVE_SENDS_STOPPED_CODE };
    noteActionFailure("send_whatsapp_template", err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * "Me manda amanhã": grava a retomada na agenda (uma pendente por conversa;
 * a nova substitui a anterior). O envio é do worker da agenda, que confere
 * tudo de novo na hora.
 */
async function executeScheduleMessage(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  if (!ctx.contactId) return { action, ok: false, error: "No contact" };
  // Replay: a conversa de sandbox é apagada no fim; nada vai para a agenda.
  const { isReplaySandboxActive, recordBlockedEffect } = await import("@/services/ai/replay-sandbox");
  if (isReplaySandboxActive()) {
    recordBlockedEffect("outbound_send", `schedule_message:${ctx.conversationId}`);
    return { action, ok: false, error: "schedule_sandbox" };
  }
  const { agendaTimezone, formatWhen, normalizeSchedule } = await import("./agenda");
  const { createScheduledSend } = await import("./agenda-store");
  const now = new Date();
  const norm = normalizeSchedule({ at: action.at, now, config: ctx.config });
  if (!norm.ok) return { action, ok: false, error: `schedule_${norm.why}` };
  const reason = typeof action.reason === "string" ? action.reason.trim().slice(0, 300) : "";
  const resume = typeof action.resume === "string" ? action.resume.trim().slice(0, 500) : "";
  try {
    const created = await createScheduledSend({
      organizationId: ctx.organizationId,
      conversationId: ctx.conversationId,
      contactId: ctx.contactId,
      agentId: ctx.agentId,
      agentUserId: ctx.agentUserId,
      dealId: ctx.dealId ?? null,
      dueAt: norm.dueAt,
      requestedAt: norm.requestedAt,
      reason,
      resumeContext: resume,
      turnKey: ctx.turnId || String(now.getTime()),
    });
    if (!created.ok) return { action, ok: false, error: created.error };
    const whenText = formatWhen(norm.dueAt, now, agendaTimezone(ctx.config));
    traceStep("agenda", `Retomada agendada para ${whenText}${norm.adjusted ? " (hora ajustada ao horário permitido)" : ""}${reason ? ` — ${reason}` : ""}`);
    return { action, ok: true, scheduledId: created.id, dueAt: norm.dueAt.toISOString(), adjusted: norm.adjusted, whenText };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

/** Cliente desistiu do retorno combinado. */
async function executeCancelScheduled(action: V2Action, ctx: V2ActionContext): Promise<V2ActionResult> {
  const { cancelOpenScheduledSends } = await import("./agenda-store");
  try {
    const n = await cancelOpenScheduledSends(ctx.conversationId, "model_cancelled");
    if (n > 0) traceStep("agenda", "Retomada agendada cancelada a pedido do cliente");
    return { action, ok: true, cancelled: n };
  } catch (err) {
    return thrownFailure(action, err);
  }
}

function flattenForRender(input: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      Object.assign(out, flattenForRender(value as Record<string, unknown>, fullKey));
    } else {
      out[fullKey] = value;
    }
  }
  return out;
}

function messageVars(ctx: V2ActionContext): Record<string, unknown> {
  return flattenForRender({
    contact: ctx.context.contact ?? {},
    deal: ctx.context.selectedDeal ?? {},
    ...ctx.llmOutput?.collected,
  });
}

const EXECUTORS: Partial<Record<V2ActionType, (action: V2Action, ctx: V2ActionContext) => Promise<V2ActionResult>>> = {
  handoff: executeHandoff,
  add_tag: executeAddTag,
  update_field: executeUpdateField,
  add_note: executeAddNote,
  create_deal: executeCreateDeal,
  move_stage: executeMoveStage,
  create_activity: executeCreateActivity,
  close_conversation: executeCloseConversation,
  tabulate_conversation: executeTabulate,
  set_theme: executeSetTheme,
  set_variable: executeSetVariable,
  record_knowledge_gap: executeRecordKnowledgeGap,
  start_survey: executeStartSurvey,
  ask_with_options: executeAskWithOptions,
  send_message: executeSendMessage,
  no_reply: executeNoReply,
  send_message_model: executeSendMessageModel,
  send_product: executeSendProduct,
  send_whatsapp_template: executeSendWhatsappTemplate,
  send_whatsapp_flow: executeSendWhatsappFlow,
  send_material_attachment: executeSendMaterialAttachment,
  schedule_message: executeScheduleMessage,
  cancel_scheduled: executeCancelScheduled,
};

export async function executeV2Actions(
  actions: V2Action[],
  ctx: V2ActionContext,
): Promise<{ results: V2ActionResult[]; anyHandoff: boolean; anyClose: boolean; themeId?: string; askOptions?: unknown[] }> {
  const results: V2ActionResult[] = [];
  let anyHandoff = false;
  let anyClose = false;
  let themeId: string | undefined;
  let askOptions: unknown[] | undefined;

  for (const action of actions) {
    const executor = EXECUTORS[action.type];
    let result: V2ActionResult;
    if (!executor) {
      result = { action, ok: false, error: `Action type ${action.type} not implemented` };
    } else {
      try {
        result = await executor(action, ctx);
      } catch (err) {
        result = thrownFailure(action, err);
      }
    }
    results.push(result);

    if (action.type === "handoff") anyHandoff = true;
    if (action.type === "close_conversation") anyClose = true;
    if (action.type === "set_theme" && result.ok) themeId = (result as { themeId?: string }).themeId;
    if (action.type === "ask_with_options" && result.ok) askOptions = (result as { options?: unknown[] }).options;
  }

  return { results, anyHandoff, anyClose, themeId, askOptions };
}

/** Defaults iguais à pilotagem v1: digitando + leitura ligados, 25 ms/char. */
export function v2HumanBehavior(config: {
  simulateTyping?: boolean;
  typingPerCharMs?: number;
  markMessagesRead?: boolean;
}): HumanBehaviorConfig {
  const pace = config.typingPerCharMs;
  return {
    simulateTyping: config.simulateTyping !== false,
    typingPerCharMs: typeof pace === "number" && pace >= 0 ? pace : 25,
    markMessagesRead: config.markMessagesRead !== false,
    maxTypingMs: V2_MAX_TYPING_MS,
  };
}

/**
 * Teto do "digitando…" no v2. A fórmula chegava a 25 s por mensagem e o
 * turno com resposta + mensagem pronta + fecho pagava três vezes.
 */
export const V2_MAX_TYPING_MS = 8000;


export { toWhatsAppText };

/** Envia mensagem de texto simples via sendAgentMessage. */
export async function sendV2TextMessage(args: {
  conversationId: string;
  contactId: string;
  agentUserId: string;
  text: string;
  channel?: string;
  autonomyMode: "AUTONOMOUS" | "DRAFT";
  humanBehavior?: HumanBehaviorConfig;
  /** Botões/lista; `text` é a versão com as opções numeradas. */
  interactive?: V2InteractivePayload | null;
  /** Quem chama já escolheu um texto que não repete o anterior (aviso de fila). */
  bypassDuplicateGuard?: boolean;
  /** Trechos que a trava anti-repetição não conta (frases de fecho). */
  dedupeIgnore?: readonly string[];
  /** A trava anti-repetição só barra texto igual (cartão de item do catálogo). */
  dedupeExact?: boolean;
  /** Aviso de fila, com a conversa sem responsável. */
  queueNotice?: boolean;
  /**
   * Envio que não depende de a conversa estar com o agente (passo da régua
   * com responsável humano que ainda não falou). Continua barrado se a
   * última mensagem enviada foi de uma pessoa.
   */
  bypassAssignee?: boolean;
}): Promise<{ sent: boolean; reason?: string; failed?: string; interactive?: boolean; headerImage?: boolean; messageId?: string }> {
  if (!args.text.trim()) return { sent: false, reason: "empty" };
  const text = toWhatsAppText(args.text);
  const iv = args.interactive;
  const interactive = iv
    ? {
        ...iv,
        body: toWhatsAppText(iv.body),
        ...(iv.leadText ? { leadText: toWhatsAppText(iv.leadText) } : {}),
      }
    : undefined;
  const result = (await sendAgentMessage({
    conversationId: args.conversationId,
    contactId: args.contactId,
    agentUserId: args.agentUserId,
    autonomyMode: args.autonomyMode,
    text,
    channel: args.channel === "baileys" ? "baileys" : "meta",
    // Aviso de fila: a conversa está na fila, sem responsável. A trava de
    // "pessoa já respondeu" continua valendo.
    bypassAssigneeCheck: args.queueNotice === true || args.bypassAssignee === true,
    humanBehavior: args.humanBehavior ?? v2HumanBehavior({}),
    ...(interactive ? { interactive } : {}),
    ...(args.bypassDuplicateGuard ? { bypassDuplicateGuard: true } : {}),
    ...(args.dedupeIgnore && args.dedupeIgnore.length > 0 ? { dedupeIgnore: args.dedupeIgnore } : {}),
    ...(args.dedupeExact ? { dedupeExact: true } : {}),
  }).catch((err: unknown) => {
    // Envio que explodiu (envio retido de propósito não é falha). A falha segue igual.
    if (!isProactiveSendHeldError(err)) noteTurnError("send_failed", { terminal: true });
    throw err;
  })) as { status?: string; reason?: string; interactive?: boolean; headerImage?: boolean; messageId?: string } | undefined;
  const preview = text.length > 90 ? `${text.slice(0, 90)}…` : text;
  if (result?.status === "skipped" && result.reason === "superseded") {
    traceStep("resposta", `Não enviada: o cliente mandou outra mensagem enquanto ele digitava — a próxima resposta cobre: "${preview}"`);
    return { sent: false, reason: "superseded" };
  }
  if (result?.status === "skipped") {
    // Antes o motor não sabia que o envio foi barrado — o turno parecia ter
    // respondido e o cliente não recebia nada.
    traceStep(
      "resposta",
      result.reason === "outbound_guard"
        ? `Retida pela trava de envio (mensagem repetida ou excesso na conversa), não enviada: "${preview}"`
        : `NÃO enviada (${result.reason ?? "motivo desconhecido"}): "${preview}"`,
    );
    if (isSendFailureReason(result.reason)) noteTurnError("send_failed", { terminal: true });
    return { sent: false, reason: result.reason };
  }
  // Rascunho de fallback: o provedor falhou ou faltou destino; o cliente não recebe nada.
  if (result?.status === "draft" && isSendFailureReason(result.reason)) noteTurnError("send_failed", { terminal: true });
  traceStep("resposta", `${result?.status === "draft" ? "Salva como rascunho (modo sugestão)" : "Enviada"}: "${preview}"`);
  // Rascunho por falha do provedor: o cliente não recebeu. `sent` segue true
  // para o turno (a resposta ficou salva); quem envia sozinho olha `failed`.
  if (result?.status === "draft" && isSendFailureReason(result.reason)) return { sent: true, failed: result.reason };
  return {
    sent: true,
    ...(result?.status === "sent" && typeof result.messageId === "string" ? { messageId: result.messageId } : {}),
    ...(result?.interactive !== undefined ? { interactive: result.interactive, headerImage: result.headerImage === true } : {}),
  };
}
