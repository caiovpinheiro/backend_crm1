/**
 * Pedido do contato para não receber mensagens PROATIVAS, gravado no contato.
 *
 * Uma linha por (organização, contato) em `contact_proactive_optouts`. Só ids,
 * códigos e datas: nunca texto do cliente. Consultado no mesmo ponto do kill
 * switch de envio proativo (`proactive-send-guard`): o escopo leva o
 * `contactId` e a trava de última milha recusa o envio.
 *
 * Regras:
 * - Sem registro = comportamento de antes. Nenhum registro nasce sozinho: a IA
 *   só grava com `captureFromAi` ligado na organização (padrão desligado).
 * - A mensagem do cliente é sempre respondida: só o envio proativo é barrado.
 * - Gravação e reversão são condicionais por data (`eventAt`): uma gravação
 *   atrasada não desfaz uma reversão mais nova. Empate: vence o bloqueio.
 * - Leitura direto no banco, sem cache, a cada decisão. Erro de leitura lança
 *   (quem chama retém o envio). Tabela ausente (rollback) = sem registro.
 * - Chave de organização `contact.optOut` (JSON). Ausente ou ilegível = padrões.
 */
import { z } from "zod";

import { logAudit } from "@/lib/audit/log";
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import type { ProactiveOrigin } from "@/lib/proactive-send-guard";
import { DEFAULT_OPT_OUT_TERMS, isCourtesyOnly, isOptOut, normalizeForMatch } from "@/services/ai-v2/agenda";

const log = getLogger("contact-optout");

export const CONTACT_OPTOUT_CONFIG_KEY = "contact.optOut";
/** Emergência: com "1" a consulta deixa de barrar (a gravação continua). */
export const CONTACT_OPTOUT_ENFORCE_DISABLED_ENV = "CONTACT_OPTOUT_ENFORCE_DISABLED";
/** Código devolvido por API e gravado em recipient/mensagem agendada. */
export const CONTACT_OPTED_OUT_CODE = "CONTACT_OPTED_OUT";
export const CONTACT_OPTED_OUT_MESSAGE =
  "Não enviada: o contato pediu para não receber mensagens proativas (CONTACT_OPTED_OUT).";

export type ContactOptOutSource = "ai" | "human" | "automation" | "import";
export type ContactOptOutRevokeSource = "human" | "client" | "import" | "automation";

/** Origens proativas barradas (matriz da seção 4.1 do desenho). */
export const CONTACT_OPTOUT_ORIGINS: ReadonlySet<ProactiveOrigin> = new Set<ProactiveOrigin>([
  "agenda",
  "inactivity",
  "campaign",
  "automation",
  "automation_email",
  "scheduled_message",
  "api_external",
  "csat",
]);

/** Termos estreitos de propósito: só a volta explícita ("voltar a"), nunca "pode mandar" solto. */
export const DEFAULT_OPT_IN_TERMS = [
  "quero voltar a receber",
  "pode voltar a mandar",
  "pode voltar a me mandar",
  "voltar a receber mensagens",
];

const NEGATION_WORDS = new Set(["nao", "nunca", "jamais", "nem", "sem"]);

const contactOptOutConfigSchema = z
  .object({
    enforce: z.boolean().default(true),
    captureFromAi: z.boolean().default(false),
    reactivation: z.enum(["explicit", "new_request"]).default("explicit"),
    optInTerms: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
    humanTemplate: z.enum(["warn", "confirm"]).default("warn"),
  })
  .strict();

export type ContactOptOutConfig = z.infer<typeof contactOptOutConfigSchema>;

export const DEFAULT_CONTACT_OPTOUT_CONFIG: ContactOptOutConfig = contactOptOutConfigSchema.parse({});

/** Parser PURO. Ausente, ilegível ou inválido = padrões. Nunca lança. */
export function parseContactOptOutConfig(raw: unknown): ContactOptOutConfig {
  try {
    if (raw === null || raw === undefined) return DEFAULT_CONTACT_OPTOUT_CONFIG;
    let value: unknown = raw;
    if (typeof raw === "string") {
      if (!raw.trim()) return DEFAULT_CONTACT_OPTOUT_CONFIG;
      value = JSON.parse(raw);
    }
    const parsed = contactOptOutConfigSchema.safeParse(value);
    return parsed.success ? parsed.data : DEFAULT_CONTACT_OPTOUT_CONFIG;
  } catch {
    return DEFAULT_CONTACT_OPTOUT_CONFIG;
  }
}

/** Lê a configuração da organização. Erro de leitura = padrões. Nunca lança. */
export async function loadContactOptOutConfig(organizationId: string): Promise<ContactOptOutConfig> {
  try {
    const row = await prismaBase.organizationSetting.findFirst({
      where: { organizationId, key: CONTACT_OPTOUT_CONFIG_KEY },
      select: { value: true },
    });
    return parseContactOptOutConfig(row?.value ?? null);
  } catch (err) {
    log.warn({ org: organizationId, err: err instanceof Error ? err.message : err }, "[contact-optout] config ilegível: padrões");
    return DEFAULT_CONTACT_OPTOUT_CONFIG;
  }
}

export function isContactOptOutEnforceDisabledByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CONTACT_OPTOUT_ENFORCE_DISABLED_ENV]?.trim() === "1";
}

/**
 * Volta explícita do cliente. Recusa também é uma frase com o termo: por isso
 * NÃO conta se o texto casa com opt-out (pedido de parar vence) nem se há
 * negação nas 3 palavras antes do termo ("não quero voltar a receber").
 */
export function isOptIn(text: string | null | undefined, terms?: string[]): boolean {
  const list = terms && terms.length > 0 ? terms : DEFAULT_OPT_IN_TERMS;
  if (!isOptOut(text, list)) return false;
  if (isOptOut(text, undefined)) return false;
  const padded = ` ${normalizeForMatch(text)} `;
  return list.map(normalizeForMatch).filter(Boolean).some((t) => {
    let from = 0;
    for (;;) {
      const at = padded.indexOf(` ${t} `, from);
      if (at < 0) return false;
      const before = padded.slice(0, at).trim().split(" ").slice(-3);
      if (!before.some((w) => NEGATION_WORDS.has(w))) return true;
      from = at + 1;
    }
  });
}

/** Termos de opt-out de um agente: a lista dele, senão a padrão. */
export function resolveOptOutTerms(agentTerms: string[] | undefined): string[] {
  return agentTerms && agentTerms.length > 0 ? agentTerms : DEFAULT_OPT_OUT_TERMS;
}

export type ContactOptOutState = { optedOut: boolean; optedOutAt: Date | null; source: string | null; channel: string | null };

const NO_OPT_OUT: ContactOptOutState = { optedOut: false, optedOutAt: null, source: null, channel: null };

function isMissingTableError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "P2021" || code === "P2022";
}

/**
 * Estado do contato. `prismaBase` com a organização explícita (o escopo do
 * `prisma` faria AND com a org do contexto; contexto divergente devolveria
 * "sem linha" = liberado). Lança se a leitura falhar; tabela ausente = sem registro.
 */
export async function readContactOptOut(organizationId: string, contactId: string): Promise<ContactOptOutState> {
  try {
    const row = await prismaBase.contactProactiveOptOut.findFirst({
      where: { organizationId, contactId, active: true },
      select: { optedOutAt: true, source: true, channel: true },
    });
    if (!row) return NO_OPT_OUT;
    return { optedOut: true, optedOutAt: row.optedOutAt, source: row.source, channel: row.channel };
  } catch (err) {
    if (isMissingTableError(err)) {
      log.warn({ org: organizationId }, "[contact-optout] tabela ausente: tratada como sem registro");
      countMetric("contact_optout.table_missing", "read");
      return NO_OPT_OUT;
    }
    throw err;
  }
}

export type RecordContactOptOutInput = {
  organizationId: string;
  contactId: string;
  source: ContactOptOutSource;
  channel?: string | null;
  /** Hora do pedido (hora da mensagem do cliente, ou agora). */
  eventAt?: Date;
  conversationId?: string | null;
  actorUserId?: string | null;
  aiAgentId?: string | null;
  automationId?: string | null;
};

/**
 * Grava o pedido. Idempotente e condicional por data: cria a linha (ou ignora
 * se já existe) e só reativa uma linha revogada se `eventAt >= revokedAt`.
 * Nunca lança: a gravação é "melhor esforço" e fica no log. Devolve se o
 * contato ficou bloqueado por esta chamada.
 */
export async function recordContactOptOut(input: RecordContactOptOutInput): Promise<boolean> {
  const eventAt = input.eventAt ?? new Date();
  const data = {
    organizationId: input.organizationId,
    contactId: input.contactId,
    active: true,
    optedOutAt: eventAt,
    source: input.source,
    channel: input.channel ?? null,
    originConversationId: input.conversationId ?? null,
    actorUserId: input.actorUserId ?? null,
    aiAgentId: input.aiAgentId ?? null,
    automationId: input.automationId ?? null,
  };
  try {
    const created = await prismaBase.contactProactiveOptOut.createMany({ data: [data], skipDuplicates: true });
    let changed = created.count === 1;
    if (!changed) {
      const reactivated = await prismaBase.contactProactiveOptOut.updateMany({
        where: {
          organizationId: input.organizationId,
          contactId: input.contactId,
          active: false,
          OR: [{ revokedAt: null }, { revokedAt: { lte: eventAt } }],
        },
        data: { ...data, revokedAt: null, revokedSource: null, revokedByUserId: null },
      });
      changed = reactivated.count === 1;
    }
    if (changed) {
      countMetric("contact_optout.recorded", input.source);
      await logAudit({
        entity: "contact_optout",
        action: "optout_record",
        entityId: input.contactId,
        organizationId: input.organizationId,
        ...(input.actorUserId ? { actorId: input.actorUserId } : {}),
        metadata: {
          source: input.source,
          channel: input.channel ?? null,
          conversationId: input.conversationId ?? null,
          aiAgentId: input.aiAgentId ?? null,
          automationId: input.automationId ?? null,
          optedOutAt: eventAt.toISOString(),
        },
      });
    }
    return changed;
  } catch (err) {
    log.warn(
      { org: input.organizationId, contact: input.contactId, err: err instanceof Error ? err.message : err },
      "[contact-optout] gravação falhou",
    );
    countMetric("contact_optout.record_failed", input.source);
    return false;
  }
}

export type RevokeContactOptOutInput = {
  organizationId: string;
  contactId: string;
  source: ContactOptOutRevokeSource;
  eventAt?: Date;
  actorUserId?: string | null;
};

/**
 * Reverte o pedido. Só vale se `eventAt > optedOutAt` (empate: vence o
 * bloqueio). Nunca lança. Devolve se esta chamada liberou o contato.
 */
export async function revokeContactOptOut(input: RevokeContactOptOutInput): Promise<boolean> {
  const eventAt = input.eventAt ?? new Date();
  try {
    const r = await prismaBase.contactProactiveOptOut.updateMany({
      where: {
        organizationId: input.organizationId,
        contactId: input.contactId,
        active: true,
        optedOutAt: { lt: eventAt },
      },
      data: { active: false, revokedAt: eventAt, revokedSource: input.source, revokedByUserId: input.actorUserId ?? null },
    });
    if (r.count !== 1) return false;
    countMetric("contact_optout.revoked", input.source);
    await logAudit({
      entity: "contact_optout",
      action: "optout_revoke",
      entityId: input.contactId,
      organizationId: input.organizationId,
      ...(input.actorUserId ? { actorId: input.actorUserId } : {}),
      metadata: { source: input.source, revokedAt: eventAt.toISOString() },
    });
    return true;
  } catch (err) {
    log.warn(
      { org: input.organizationId, contact: input.contactId, err: err instanceof Error ? err.message : err },
      "[contact-optout] reversão falhou",
    );
    return false;
  }
}

/**
 * Volta do cliente (gancho de mensagem recebida). Testa o texto em memória e
 * só acessa o banco se houver frase de volta (ou, com `new_request`, conversa
 * nova que não seja cortesia nem novo pedido para parar). Falar de outro
 * assunto NÃO revoga. Nunca lança.
 */
export async function noteInboundForOptOut(args: {
  organizationId: string;
  contactId: string;
  text: string | null | undefined;
  at?: Date;
  opensNewConversation?: boolean;
}): Promise<boolean> {
  try {
    const text = args.text ?? "";
    if (!text.trim()) return false;
    const config = await cachedConfig(args.organizationId);
    const explicit = isOptIn(text, config.optInTerms);
    const viaNewRequest =
      config.reactivation === "new_request" &&
      args.opensNewConversation === true &&
      !isCourtesyOnly(text) &&
      !isOptOut(text, undefined);
    if (!explicit && !viaNewRequest) return false;
    return await revokeContactOptOut({
      organizationId: args.organizationId,
      contactId: args.contactId,
      source: "client",
      eventAt: args.at ?? new Date(),
    });
  } catch {
    return false;
  }
}

const CONFIG_CACHE_MS = 60_000;
const configCache = new Map<string, { at: number; value: ContactOptOutConfig }>();

/** Cache curto SÓ para o gancho de mensagem recebida (nunca para a decisão de envio). */
async function cachedConfig(organizationId: string): Promise<ContactOptOutConfig> {
  const hit = configCache.get(organizationId);
  const now = Date.now();
  if (hit && now - hit.at < CONFIG_CACHE_MS) return hit.value;
  const value = await loadContactOptOutConfig(organizationId);
  configCache.set(organizationId, { at: now, value });
  return value;
}

/** Só para teste. */
export function __resetContactOptOutConfigCache(): void {
  configCache.clear();
}

/** Canal da conversa → código curto gravado no registro. */
export function optOutChannelCode(channel: string | null | undefined): string {
  const c = (channel ?? "").toLowerCase();
  if (c.includes("whatsapp") || c === "meta" || c === "baileys" || c === "meta_cloud_api" || c === "baileys_md") return "whatsapp";
  if (c.includes("instagram")) return "instagram";
  if (c.includes("messenger") || c.includes("facebook")) return "messenger";
  if (c.includes("webchat")) return "webchat";
  if (c.includes("email")) return "email";
  return "other";
}

function countMetric(scope: string, kind: string): void {
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope, kind }))
    .catch(() => undefined);
}
