import { Prisma } from "@prisma/client";

import { getLogger } from "@/lib/logger";
import {
  describeMetaError,
  extractMetaErrorCode,
} from "@/lib/meta-whatsapp/error-catalog";
import { prisma } from "@/lib/prisma";
import { createTag } from "@/services/tags";

/**
 * "Refazer" na aba Erros da campanha.
 *
 * 1. `getCampaignRetrySummary`: erros agrupados por motivo, separando os que
 *    adianta reenviar dos que não.
 * 2. `createCampaignRetryTag`: põe a tag "ERRO · <nome> · dd/mm" nos contatos
 *    que falharam e podem receber de novo. A nova campanha usa essa tag como
 *    público e guarda `retryOfCampaignId` + `retryTagId`.
 * 3. `removeRetryTagOnDelivery`: quando a mensagem da campanha de reenvio é
 *    entregue (DELIVERED/READ), a tag sai do contato. Quem falhar de novo
 *    continua com ela.
 *
 * As tags entram em lote sem disparar o gatilho "Tag adicionada" das
 * automações (milhares de contatos de uma vez não devem iniciar fluxos).
 */

const log = getLogger("campaign-retry");

/**
 * Erros em que reenviar não adianta ou não é permitido: recusa de marketing
 * (opt-out), experimento da Meta, número sem WhatsApp / não entregável e
 * conta inexistente na Cloud API.
 */
export const RETRY_BLOCKED_META_CODES = new Set([131050, 130472, 131026, 133010]);

/** Status em que a campanha ainda pode gerar falhas novas: sem Refazer. */
const RUNNING_STATUSES = new Set(["DRAFT", "SCHEDULED", "PROCESSING", "SENDING"]);

export function isRetryableFailure(errorMessage: string | null | undefined): boolean {
  const code = extractMetaErrorCode(errorMessage);
  return !(code != null && RETRY_BLOCKED_META_CODES.has(code));
}

/** Nome da tag: "ERRO · <nome da campanha> · dd/mm" (dia em São Paulo). */
export function retryTagName(campaignName: string, now: Date = new Date()): string {
  const day = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
  }).format(now);
  return `ERRO · ${campaignName.trim().slice(0, 60)} · ${day}`;
}

export type RetryReason = {
  reason: string;
  code: number | null;
  action: string | null;
  count: number;
  retryable: boolean;
};

function describeFailure(raw: string): Omit<RetryReason, "count"> & { key: string } {
  const code = extractMetaErrorCode(raw);
  const info = code != null ? describeMetaError(code) : null;
  const reason =
    info?.reason ||
    raw.replace(/\s*\((?:code|c[oó]d\.)\s*\d+[^)]*\)\s*$/i, "").trim() ||
    raw;
  return {
    key: code != null ? `code:${code}` : reason,
    reason,
    code,
    action: info?.action ?? null,
    retryable: isRetryableFailure(raw),
  };
}

export class CampaignRetryError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CampaignRetryError";
  }
}

async function loadCampaign(campaignId: string) {
  const campaign = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { id: true, name: true, status: true },
  });
  if (!campaign) throw new CampaignRetryError("Campanha não encontrada.", 404);
  return campaign;
}

export async function getCampaignRetrySummary(campaignId: string) {
  const campaign = await loadCampaign(campaignId);
  const groups = await prisma.campaignRecipient.groupBy({
    by: ["errorMessage"],
    where: { campaignId, status: "FAILED" },
    _count: { _all: true },
  });
  const byKey = new Map<string, RetryReason>();
  for (const g of groups) {
    const d = describeFailure(g.errorMessage ?? "Desconhecido");
    const prev = byKey.get(d.key);
    if (prev) prev.count += g._count._all;
    else {
      const { key: _key, ...rest } = d;
      byKey.set(d.key, { ...rest, count: g._count._all });
    }
  }
  const reasons = [...byKey.values()].sort((a, b) => b.count - a.count);
  const retryableCount = reasons.filter((r) => r.retryable).reduce((s, r) => s + r.count, 0);
  const blockedCount = reasons.filter((r) => !r.retryable).reduce((s, r) => s + r.count, 0);
  return {
    campaign: { id: campaign.id, name: campaign.name, status: campaign.status },
    canRetry: !RUNNING_STATUSES.has(campaign.status) && retryableCount > 0,
    tagName: retryTagName(campaign.name),
    retryableCount,
    blockedCount,
    reasons,
  };
}

async function findOrCreateTag(name: string) {
  const existing = await prisma.tag.findFirst({ where: { name }, select: { id: true, name: true } });
  if (existing) return existing;
  try {
    const tag = await createTag({ name, color: "#dc2626" });
    return { id: tag.id, name: tag.name };
  } catch (err) {
    // Corrida com outro clique: o nome é único por org.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const again = await prisma.tag.findFirst({ where: { name }, select: { id: true, name: true } });
      if (again) return again;
    }
    throw err;
  }
}

/**
 * Cria (ou reaproveita, se já existir hoje) a tag de erro e a põe nos
 * contatos que falharam e podem receber de novo.
 */
export async function createCampaignRetryTag(campaignId: string) {
  const campaign = await loadCampaign(campaignId);
  if (RUNNING_STATUSES.has(campaign.status)) {
    throw new CampaignRetryError("Espere a campanha terminar para refazer os erros.", 409);
  }
  const failed = await prisma.campaignRecipient.findMany({
    where: { campaignId, status: "FAILED" },
    select: { contactId: true, errorMessage: true },
  });
  const contactIds = [
    ...new Set(failed.filter((r) => isRetryableFailure(r.errorMessage)).map((r) => r.contactId)),
  ];
  if (contactIds.length === 0) {
    throw new CampaignRetryError("Nenhum erro desta campanha pode ser reenviado.", 409);
  }

  const tag = await findOrCreateTag(retryTagName(campaign.name));
  for (let i = 0; i < contactIds.length; i += 1000) {
    await prisma.tagOnContact.createMany({
      data: contactIds.slice(i, i + 1000).map((contactId) => ({ contactId, tagId: tag.id })),
      skipDuplicates: true,
    });
  }
  return {
    tagId: tag.id,
    tagName: tag.name,
    tagged: contactIds.length,
    blocked: failed.length - failed.filter((r) => isRetryableFailure(r.errorMessage)).length,
  };
}

const RETRY_TAG_CACHE_TTL_MS = 60_000;
const retryTagCache = new Map<string, { tagId: string | null; at: number }>();

async function retryTagIdOf(campaignId: string): Promise<string | null> {
  const hit = retryTagCache.get(campaignId);
  if (hit && Date.now() - hit.at < RETRY_TAG_CACHE_TTL_MS) return hit.tagId;
  const row = await prisma.campaign.findUnique({
    where: { id: campaignId },
    select: { retryTagId: true },
  });
  const tagId = row?.retryTagId ?? null;
  retryTagCache.set(campaignId, { tagId, at: Date.now() });
  return tagId;
}

/** Entrega da campanha de reenvio: tira a tag de erro do contato. */
export async function removeRetryTagOnDelivery(
  campaignId: string,
  contactId: string,
): Promise<void> {
  try {
    const tagId = await retryTagIdOf(campaignId);
    if (!tagId) return;
    await prisma.tagOnContact.deleteMany({ where: { contactId, tagId } });
  } catch (err) {
    log.warn({ err, campaignId, contactId }, "falha ao tirar a tag de erro do contato");
  }
}

/** Valida o vínculo de reenvio enviado na criação da campanha. */
export async function resolveRetryLink(input: {
  retryOfCampaignId?: unknown;
  retryTagId?: unknown;
}): Promise<{ retryOfCampaignId: string; retryTagId: string } | null> {
  const of = typeof input.retryOfCampaignId === "string" ? input.retryOfCampaignId.trim() : "";
  const tagId = typeof input.retryTagId === "string" ? input.retryTagId.trim() : "";
  if (!of || !tagId) return null;
  const [campaign, tag] = await Promise.all([
    prisma.campaign.findUnique({ where: { id: of }, select: { id: true } }),
    prisma.tag.findUnique({ where: { id: tagId }, select: { id: true } }),
  ]);
  if (!campaign || !tag) return null;
  return { retryOfCampaignId: campaign.id, retryTagId: tag.id };
}
