/**
 * Núcleo leve do bloqueio por contato: constantes, configuração da organização
 * (`contact.optOut`) e leitura do registro. Sem dependência de serviços pesados:
 * a decisão central de envio (`outbound-decision`) e o guarda importam só daqui.
 * `contact-optout` reexporta tudo.
 */
import { z } from "zod";

import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";
import type { ProactiveOrigin } from "@/lib/proactive-send-guard";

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

export type ContactOptOutState = { optedOut: boolean; optedOutAt: Date | null; source: string | null; channel: string | null };

const NO_OPT_OUT: ContactOptOutState = { optedOut: false, optedOutAt: null, source: null, channel: null };

function isMissingTableError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "P2021" || code === "P2022";
}

/**
 * Estado do contato. `prismaBase` com a organização explícita (o escopo do
 * `prisma` faria AND com a org do contexto; contexto divergente devolveria
 * "sem linha" = liberado). LANÇA se a leitura falhar, inclusive com a tabela
 * ausente: falha de consulta não é ausência comprovada de bloqueio (quem
 * chama retém o envio proativo).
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
      log.warn({ org: organizationId }, "[contact-optout] tabela ausente: leitura indisponível (envio proativo retido)");
      countMetric("contact_optout.table_missing", "read");
    }
    throw err;
  }
}

function countMetric(scope: string, kind: string): void {
  void import("@/lib/metrics")
    .then(({ metrics }) => metrics.errors.inc({ scope, kind }))
    .catch(() => undefined);
}
