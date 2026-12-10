/**
 * Contexto do último disparo (campanha / template WhatsApp) para o agente.
 *
 * A bolha no inbox muitas vezes grava só o rótulo
 * ("Modelo de mensagem enviado… Nome: promo_agost0209") sem o corpo
 * que o contato viu. Sem esse texto o LLM trata "como faço para ver?"
 * como conversa nova.
 *
 * Resolve o corpo em WhatsAppTemplateConfig (modelos da Meta / Configurações)
 * e, se faltar, em MessageTemplate (modelos internos).
 */

import { prisma } from "@/lib/prisma";
import { parseTemplateMeta } from "@/lib/whatsapp-outbound-template-label";

const LOOKBACK = 40;
const MAX_BODY_CHARS = 1800;

/** De onde veio o disparo: campanha, automação, agente de IA ou envio manual. */
export type DispatchOrigin = "campaign" | "automation" | "agent" | "template";

/** Dados estruturais do disparo achado (nenhum texto de mensagem). */
export type DispatchMeta = {
  /** "reply_to": a mensagem que o cliente respondeu; "last_template": o último modelo da conversa. */
  source: "reply_to" | "last_template";
  messageId: string;
  templateConfigId: string | null;
  origin: DispatchOrigin;
  sentAt: Date;
  /** Nome lido da linha só quando ela é um modelo de verdade (tipo "template"); nunca de texto livre. */
  nameFromRow: string | null;
};

export type CampaignDispatchContext = {
  templateName: string;
  campaignLabel: string | null;
  body: string;
  /** Só vem quando o chamador pede (`withMeta`). */
  meta?: DispatchMeta;
};

export type DispatchLookupOptions = {
  chatOnly?: boolean;
  /** Mensagem que o cliente respondeu (citação ou botão): vira a fonte primária do disparo. */
  replyToMessageId?: string | null;
  /** Aceita o texto gravado na bolha do modelo como corpo quando não é só o rótulo. */
  allowContentBody?: boolean;
  withMeta?: boolean;
};

type OutRow = {
  id: string;
  content: string;
  messageType: string;
  templateConfigId: string | null;
  senderName: string | null;
  createdAt: Date;
  authorType: string | null;
  aiAgentUserId: string | null;
};

const OUT_SELECT = {
  id: true,
  content: true,
  messageType: true,
  templateConfigId: true,
  senderName: true,
  createdAt: true,
  authorType: true,
  aiAgentUserId: true,
} as const;

const STUB_RE =
  /modelo de mensagem enviado ao cliente|nome:\s*\S+|\[campanha:/i;

function looksLikeTemplateStub(content: string, messageType: string): boolean {
  if (messageType === "template") return true;
  const t = content.trim();
  if (!t) return false;
  return STUB_RE.test(t) && t.length < 400;
}

export function parseNameFromContent(content: string): string | null {
  const meta = parseTemplateMeta(content);
  if (meta?.name) return meta.name.trim();
  const camp = content.match(/\[Campanha:\s*(.+?)\]/i);
  return camp?.[1]?.trim() || null;
}

function campaignLabelFromSender(senderName: string | null): string | null {
  if (!senderName) return null;
  const m = senderName.match(/^Campanha:\s*(.+)$/i);
  return m?.[1]?.trim() || null;
}

async function resolveTemplateBody(
  templateName: string,
  templateConfigId: string | null,
): Promise<string | null> {
  const name = templateName.trim();
  if (templateConfigId) {
    const byId = await prisma.whatsAppTemplateConfig.findUnique({
      where: { id: templateConfigId },
      select: { bodyPreview: true, metaTemplateName: true, label: true },
    });
    const preview = byId?.bodyPreview?.trim();
    if (preview) return preview;
  }
  if (name) {
    const byMeta = await prisma.whatsAppTemplateConfig.findFirst({
      where: { metaTemplateName: name },
      select: { bodyPreview: true },
      orderBy: { updatedAt: "desc" },
    });
    const preview = byMeta?.bodyPreview?.trim();
    if (preview) return preview;

    const internal = await prisma.messageTemplate.findFirst({
      where: { name: { equals: name, mode: "insensitive" } },
      select: { content: true },
      orderBy: { updatedAt: "desc" },
    });
    const body = internal?.content?.trim();
    if (body) return body;
  }
  return null;
}

function clip(text: string): string {
  const t = text.trim();
  if (t.length <= MAX_BODY_CHARS) return t;
  return `${t.slice(0, MAX_BODY_CHARS).trim()}…`;
}

export function formatCampaignDispatchBlock(
  ctx: CampaignDispatchContext | null,
): string {
  if (!ctx?.body) return "";
  const who = ctx.campaignLabel
    ? `campanha "${ctx.campaignLabel}"`
    : "um disparo automático";
  const named = ctx.templateName
    ? ` (modelo "${ctx.templateName}")`
    : "";
  return [
    "",
    "ÚLTIMO DISPARO PARA ESTE contato (contexto obrigatório):",
    `O contato recebeu ${who}${named} no WhatsApp, pouco antes desta resposta.`,
    "A mensagem atual dele quase sempre se refere A ESTE texto — não reinicie o atendimento nem pergunte 'o que você quer ver?'.",
    "Responda com base no conteúdo abaixo + na pergunta dele:",
    "---",
    clip(ctx.body),
    "---",
  ].join("\n");
}

/**
 * Hidrata o texto de uma bolha outbound de template/campanha para o
 * histórico do LLM (substitui o stub pelo corpo real).
 */
export async function hydrateOutboundTemplateContent(args: {
  content: string;
  messageType: string;
  templateConfigId: string | null;
  senderName: string | null;
}): Promise<string> {
  const content = args.content ?? "";
  if (!looksLikeTemplateStub(content, args.messageType) && !args.templateConfigId) {
    return content;
  }
  const name = parseNameFromContent(content) ?? "";
  const body = await resolveTemplateBody(name, args.templateConfigId);
  if (!body) return content;
  const campaign = campaignLabelFromSender(args.senderName);
  const title = campaign
    ? `Disparo da campanha "${campaign}"`
    : name
      ? `Disparo do modelo "${name}"`
      : "Disparo automático enviado ao contato";
  return `${title} (o contato viu este texto no WhatsApp):\n${clip(body)}`;
}

function slugAlnum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** `promo0209` casa `promo_agost0209` (mesmo prefixo + sufixo numérico). */
function tagMatchesTemplate(tag: string, candidate: string): boolean {
  const t = slugAlnum(tag);
  const c = slugAlnum(candidate);
  if (!t || !c) return false;
  if (c.includes(t) || t.includes(c)) return true;
  const letters = tag.replace(/\d+$/g, "").replace(/[^a-zA-Z]/g, "").toLowerCase();
  const digits = tag.match(/\d+$/)?.[0] ?? "";
  return letters.length >= 4 && digits.length >= 3 && c.includes(letters) && c.includes(digits);
}

async function resolveFromCampaignRecipient(
  contactId: string,
): Promise<CampaignDispatchContext | null> {
  const rec = await prisma.campaignRecipient.findFirst({
    where: {
      contactId,
      status: { in: ["SENT", "DELIVERED", "READ"] },
    },
    orderBy: [{ sentAt: "desc" }, { createdAt: "desc" }],
    select: {
      campaign: {
        select: { name: true, templateName: true, textContent: true },
      },
    },
  });
  const campaign = rec?.campaign;
  if (!campaign) return null;
  const name = campaign.templateName?.trim() || campaign.name;
  const body =
    (await resolveTemplateBody(name, null)) ??
    campaign.textContent?.trim() ??
    null;
  if (!body) return null;
  return { templateName: name, campaignLabel: campaign.name, body };
}

async function resolveFromContactTags(
  contactId: string | null,
): Promise<CampaignDispatchContext | null> {
  if (!contactId) return null;
  const rows = await prisma.tagOnContact.findMany({
    where: { contactId },
    select: { tag: { select: { name: true } } },
    take: 30,
  });
  const names = rows
    .map((r) => r.tag.name.trim())
    .filter((n) => n.length >= 4);
  // Tag mais específica (mais longa) primeiro.
  const ranked = [...names].sort((a, b) => b.length - a.length);
  const configs = await prisma.whatsAppTemplateConfig.findMany({
    where: { hiddenAt: null },
    select: { bodyPreview: true, metaTemplateName: true, label: true },
    orderBy: { updatedAt: "desc" },
    take: 80,
  });
  for (const name of ranked) {
    const exact = await resolveTemplateBody(name, null);
    if (exact) {
      return { templateName: name, campaignLabel: name, body: exact };
    }
    const hit = configs.find(
      (c) =>
        tagMatchesTemplate(name, c.metaTemplateName) ||
        tagMatchesTemplate(name, c.label),
    );
    const preview = hit?.bodyPreview?.trim();
    if (hit && preview) {
      return {
        templateName: hit.metaTemplateName,
        campaignLabel: name,
        body: preview,
      };
    }
  }
  return null;
}

function isDispatchRow(m: Pick<OutRow, "messageType" | "templateConfigId" | "senderName" | "content">): boolean {
  return (
    m.messageType === "template" ||
    !!m.templateConfigId ||
    /^Campanha:/i.test(m.senderName ?? "") ||
    looksLikeTemplateStub(m.content ?? "", m.messageType)
  );
}

/** Linha de modelo de verdade, sem olhar o texto (texto livre com "Nome: x" não conta). */
function isStrictDispatchRow(m: Pick<OutRow, "messageType" | "templateConfigId" | "senderName">): boolean {
  return m.messageType === "template" || !!m.templateConfigId || /^Campanha:/i.test(m.senderName ?? "");
}

/** Nome do modelo lido do conteúdo, só de linha tipo "template". */
function trustedNameFromRow(m: Pick<OutRow, "messageType" | "content">): string | null {
  return m.messageType === "template" ? parseNameFromContent(m.content ?? "") : null;
}

export function dispatchOriginOf(m: Pick<OutRow, "senderName" | "authorType" | "aiAgentUserId">): DispatchOrigin {
  if (/^Campanha:/i.test(m.senderName ?? "")) return "campaign";
  if (m.aiAgentUserId) return "agent";
  if (m.authorType === "bot") return "automation";
  return "template";
}

/** Texto gravado na bolha que não é só o rótulo do modelo ("Modelo de mensagem enviado… Nome: x"). */
export function bodyFromStoredContent(content: string): string | null {
  const t = (content ?? "").trim();
  if (!t) return null;
  if (STUB_RE.test(t) && t.length < 400) return null;
  return t;
}

function metaOf(m: OutRow, source: DispatchMeta["source"]): DispatchMeta {
  return {
    source,
    messageId: m.id,
    templateConfigId: m.templateConfigId,
    origin: dispatchOriginOf(m),
    sentAt: m.createdAt,
    nameFromRow: trustedNameFromRow(m),
  };
}

async function contextOfRow(m: OutRow, allowContentBody: boolean): Promise<CampaignDispatchContext | null> {
  const name = parseNameFromContent(m.content ?? "") ?? "";
  const stored = allowContentBody
    ? bodyFromStoredContent(m.content ?? "")
    : looksLikeTemplateStub(m.content ?? "", m.messageType)
      ? null
      : (m.content ?? "").trim();
  const body = (await resolveTemplateBody(name, m.templateConfigId)) ?? stored;
  if (!body) return null;
  return { templateName: name, campaignLabel: campaignLabelFromSender(m.senderName), body };
}

/**
 * A mensagem de saída que o cliente respondeu, se for um modelo/campanha da
 * MESMA conversa. Qualquer outra coisa (mensagem de texto, de outra
 * conversa, de entrada) não é disparo.
 */
export async function findReplyTargetDispatch(
  conversationId: string,
  replyToMessageId: string,
): Promise<{ row: OutRow; templateName: string | null } | null> {
  const row = (await prisma.message.findFirst({
    where: { id: replyToMessageId, conversationId, direction: "out" },
    select: OUT_SELECT,
  })) as OutRow | null;
  if (!row || !isStrictDispatchRow(row)) return null;
  return { row, templateName: trustedNameFromRow(row) };
}

export async function loadLastCampaignDispatchContext(
  conversationId: string | null,
  contactId?: string | null,
  opts?: DispatchLookupOptions,
): Promise<CampaignDispatchContext | null> {
  if (!conversationId && !contactId) return null;
  const allowContentBody = opts?.allowContentBody === true;
  const attach = (ctx: CampaignDispatchContext, row: OutRow, source: DispatchMeta["source"]): CampaignDispatchContext =>
    opts?.withMeta ? { ...ctx, meta: metaOf(row, source) } : ctx;
  if (conversationId) {
    // Fonte primária: a mensagem que o cliente respondeu. Sem corpo achado
    // ou fora das regras, cai na busca de sempre.
    if (opts?.replyToMessageId) {
      const target = await findReplyTargetDispatch(conversationId, opts.replyToMessageId);
      if (target) {
        const ctx = await contextOfRow(target.row, allowContentBody);
        if (ctx) return attach(ctx, target.row, "reply_to");
      }
    }
    const msgs = (await prisma.message.findMany({
      where: { conversationId, direction: "out" },
      orderBy: { createdAt: "desc" },
      take: LOOKBACK,
      select: OUT_SELECT,
    })) as OutRow[];

    for (const m of msgs) {
      if (!isDispatchRow(m)) continue;
      const ctx = await contextOfRow(m, allowContentBody);
      if (!ctx) continue;
      return attach(ctx, m, "last_template");
    }
  }
  if (opts?.chatOnly) return null;
  if (contactId) {
    const fromCampaign = await resolveFromCampaignRecipient(contactId);
    if (fromCampaign) return fromCampaign;
  }
  return resolveFromContactTags(contactId ?? null);
}
