/**
 * Disparo a que o cliente responde (modelo/campanha), por turno.
 *
 * - Fonte primária opcional: a mensagem que o cliente respondeu (`replyToId`:
 *   citação ou clique em botão), quando ela é um modelo/campanha da mesma
 *   conversa. Sem ela, o último modelo da conversa (comportamento de sempre).
 * - `facts.dispatch`: registro estruturado do turno (ids, origem, se foi
 *   achado). Nenhum texto de mensagem.
 * - Alimenta a condição de regra `reply_to_template`, que roda antes do modelo.
 *
 * Sem configuração (`dispatch` ausente e `useDispatchText` desligado) nada
 * aqui roda: nenhuma consulta nova e o prompt não muda.
 */

import { prisma } from "@/lib/prisma";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import {
  findReplyTargetDispatch,
  loadLastCampaignDispatchContext,
  dispatchOriginOf,
  type CampaignDispatchContext,
  type DispatchOrigin,
} from "@/services/ai/campaign-context";

export type V2DispatchFact = {
  resolveBy: "last_template" | "reply_to_first";
  /** O cliente respondeu a uma mensagem (citação ou botão). */
  isReply: boolean;
  /** A mensagem respondida é um modelo/campanha da conversa. */
  replyToDispatch: boolean;
  /** Achou um disparo para a conversa (pela resposta ou pelo último modelo). */
  found: boolean;
  source: "reply_to" | "last_template" | "none";
  origin: DispatchOrigin | "unknown";
  dispatchId: string | null;
  templateConfigId: string | null;
  templateName: string | null;
  /** Conseguiu o corpo do disparo para o prompt. */
  bodyResolved: boolean;
  minutesSinceDispatch: number | null;
  inboundKind: "button" | "text" | "other";
  /** A consulta falhou; o turno segue sem disparo. */
  lookupFailed?: boolean;
};

export type TurnDispatch = {
  context: CampaignDispatchContext | null;
  fact: V2DispatchFact;
  /** Para a condição `reply_to_template`: só quando a mensagem respondida é um modelo. */
  replyToTemplate: { configId: string | null; name: string | null } | null;
};

export function dispatchResolveBy(config: Pick<V2AgentConfig, "dispatch">): "last_template" | "reply_to_first" {
  return config.dispatch?.resolveBy === "reply_to_first" ? "reply_to_first" : "last_template";
}

export function rulesUseReplyToTemplate(config: Pick<V2AgentConfig, "rules">): boolean {
  return (config.rules ?? []).some((r) => r.enabled !== false && (r.conditions ?? []).some((c) => c.type === "reply_to_template"));
}

/** O motor precisa resolver o disparo neste agente (prompt, registro ou regra). */
export function dispatchTrackingEnabled(config: Pick<V2AgentConfig, "dispatch" | "useDispatchText" | "rules">): boolean {
  return (
    config.useDispatchText === true ||
    config.dispatch?.resolveBy === "reply_to_first" ||
    config.dispatch?.recordFact === true ||
    rulesUseReplyToTemplate(config)
  );
}

type DispatchInput = { conversationId: string; messageIds?: string[] };

const cache = new WeakMap<object, Promise<TurnDispatch>>();

/** Uma resolução por turno (o mesmo objeto de entrada serve a regra, as boas-vindas e o prompt). */
export function resolveTurnDispatch(
  config: V2AgentConfig,
  input: DispatchInput,
  contactId?: string | null,
): Promise<TurnDispatch> {
  const hit = cache.get(input);
  if (hit) return hit;
  const run = computeTurnDispatch(config, input, contactId ?? null);
  cache.set(input, run);
  return run;
}

function inboundKindOf(types: string[]): V2DispatchFact["inboundKind"] {
  if (types.some((t) => t === "interactive" || t === "button")) return "button";
  if (types.length > 0 && types.every((t) => t === "text")) return "text";
  return "other";
}

async function computeTurnDispatch(config: V2AgentConfig, input: DispatchInput, contactId: string | null): Promise<TurnDispatch> {
  const resolveBy = dispatchResolveBy(config);
  const empty: V2DispatchFact = {
    resolveBy,
    isReply: false,
    replyToDispatch: false,
    found: false,
    source: "none",
    origin: "unknown",
    dispatchId: null,
    templateConfigId: null,
    templateName: null,
    bodyResolved: false,
    minutesSinceDispatch: null,
    inboundKind: "other",
  };
  try {
    let replyToId: string | null = null;
    let kinds: string[] = [];
    if (input.messageIds?.length) {
      const rows = (await prisma.message.findMany({
        where: { id: { in: input.messageIds }, direction: "in" },
        select: { replyToId: true, messageType: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      })) as Array<{ replyToId: string | null; messageType: string | null }>;
      kinds = rows.map((r) => r.messageType ?? "").filter(Boolean);
      replyToId = [...rows].reverse().find((r) => !!r.replyToId)?.replyToId ?? null;
    }
    const fact: V2DispatchFact = { ...empty, isReply: !!replyToId, inboundKind: inboundKindOf(kinds) };

    const target = replyToId ? await findReplyTargetDispatch(input.conversationId, replyToId) : null;
    let replyToTemplate: TurnDispatch["replyToTemplate"] = null;
    if (target) {
      fact.replyToDispatch = true;
      const name = (await templateNameOf(target.row.templateConfigId)) ?? target.templateName;
      replyToTemplate = { configId: target.row.templateConfigId, name };
    }

    const context = await loadLastCampaignDispatchContext(input.conversationId, contactId, {
      chatOnly: true,
      withMeta: true,
      allowContentBody: config.dispatch?.allowContentBody === true,
      ...(resolveBy === "reply_to_first" && replyToId ? { replyToMessageId: replyToId } : {}),
    });
    if (context?.meta) {
      fact.found = true;
      fact.source = context.meta.source;
      fact.origin = context.meta.origin;
      fact.dispatchId = context.meta.messageId;
      fact.templateConfigId = context.meta.templateConfigId;
      fact.templateName = (await templateNameOf(context.meta.templateConfigId)) ?? context.meta.nameFromRow;
      fact.bodyResolved = !!context.body;
      fact.minutesSinceDispatch = Math.max(0, Math.round((Date.now() - context.meta.sentAt.getTime()) / 60000));
    } else if (target) {
      // Achou o modelo respondido, mas sem corpo para o prompt.
      fact.found = true;
      fact.source = "reply_to";
      fact.origin = dispatchOriginOf(target.row);
      fact.dispatchId = target.row.id;
      fact.templateConfigId = target.row.templateConfigId;
      fact.templateName = replyToTemplate?.name ?? null;
      fact.bodyResolved = false;
      fact.minutesSinceDispatch = Math.max(0, Math.round((Date.now() - target.row.createdAt.getTime()) / 60000));
    }
    return { context, fact, replyToTemplate };
  } catch {
    return { context: null, fact: { ...empty, lookupFailed: true }, replyToTemplate: null };
  }
}

async function templateNameOf(configId: string | null): Promise<string | null> {
  if (!configId) return null;
  try {
    const row = await prisma.whatsAppTemplateConfig.findUnique({ where: { id: configId }, select: { metaTemplateName: true } });
    return row?.metaTemplateName?.trim() || null;
  } catch {
    return null;
  }
}
