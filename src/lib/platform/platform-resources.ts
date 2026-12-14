/**
 * Piloto externo — empresa "só credenciais próprias".
 *
 * Uma empresa assim NUNCA consome recurso pago ou compartilhado da
 * plataforma no lugar do seu: chaves de IA e de transcrição da plataforma
 * (SystemSetting / env), relay SMTP global, token Meta de ambiente
 * (`META_ENV_FALLBACK_ORG_IDS`) e o WhatsApp por QR (Baileys, que roda na
 * nossa infraestrutura). Sem credencial própria, o recurso fica indisponível
 * para ela — nada cai para as nossas.
 *
 * Quem é "só próprias" (qualquer uma das regras):
 *   1. o id está em `platform.ownCredentialsOnly.orgIds` (system_settings,
 *      lista separada por vírgula) — o script de criação do piloto grava;
 *   2. a empresa foi criada em/depois de `PLATFORM_FALLBACK_CUTOFF` (env,
 *      ISO; sem ela, vale `SMTP_RELAY_GLOBAL_CUTOFF`; sem as duas,
 *      2026-12-15T00:00:00Z). Seguro por padrão para empresa nova;
 *   exceção: id em `platform.platformCredentials.allowOrgIds` (só para a
 *   regra 2 — a lista explícita da regra 1 sempre vence).
 *
 * Empresas existentes (criadas antes do corte) seguem como hoje.
 *
 * Falha ao ler o banco = trata como "só próprias" (fail-closed): negar uma
 * chave da plataforma nunca vaza custo nem credencial; o pior caso é a IA
 * sem chave própria falhar enquanto o banco está fora (e ela falharia
 * de qualquer forma).
 */
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";

const log = getLogger("platform-resources");

export const OWN_CREDENTIALS_ONLY_KEY = "platform.ownCredentialsOnly.orgIds";
export const PLATFORM_CREDENTIALS_ALLOW_KEY = "platform.platformCredentials.allowOrgIds";
const DEFAULT_CUTOFF = "2026-12-15T00:00:00Z";
const CACHE_MS = 60_000;

/** Mensagem neutra para a empresa (não revela as chaves da plataforma). */
export const OWN_CREDENTIALS_REQUIRED_MESSAGE =
  "Configure a credencial própria da empresa para usar este recurso.";
export const BAILEYS_NOT_AVAILABLE_MESSAGE =
  "WhatsApp por QR não está disponível para esta empresa. Use a API oficial do WhatsApp (Cloud API).";

export function platformFallbackCutoff(): Date {
  const raw =
    process.env.PLATFORM_FALLBACK_CUTOFF?.trim() ||
    process.env.SMTP_RELAY_GLOBAL_CUTOFF?.trim() ||
    DEFAULT_CUTOFF;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? new Date(DEFAULT_CUTOFF) : d;
}

function parseIds(raw: string | null | undefined): Set<string> {
  return new Set(
    String(raw ?? "")
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

const cache = new Map<string, { ownOnly: boolean; at: number }>();

export function resetPlatformResourcesCacheForTests(): void {
  cache.clear();
}

export function invalidatePlatformResources(orgId?: string): void {
  if (orgId) cache.delete(orgId);
  else cache.clear();
}

async function computeOwnOnly(orgId: string): Promise<boolean> {
  const [rows, org] = await Promise.all([
    prismaBase.systemSetting.findMany({
      where: { key: { in: [OWN_CREDENTIALS_ONLY_KEY, PLATFORM_CREDENTIALS_ALLOW_KEY] } },
      select: { key: true, value: true },
    }),
    prismaBase.organization.findUnique({ where: { id: orgId }, select: { createdAt: true } }),
  ]);
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  if (parseIds(byKey.get(OWN_CREDENTIALS_ONLY_KEY)).has(orgId)) return true;
  if (parseIds(byKey.get(PLATFORM_CREDENTIALS_ALLOW_KEY)).has(orgId)) return false;
  // Empresa inexistente: nada a liberar.
  if (!org) return true;
  return org.createdAt.getTime() >= platformFallbackCutoff().getTime();
}

/**
 * `true` = a empresa só pode usar credenciais próprias (nenhum fallback
 * para as da plataforma). `orgId` vazio = sem empresa (rota de sistema):
 * não se aplica.
 */
export async function isOwnCredentialsOnly(orgId: string | null | undefined): Promise<boolean> {
  if (!orgId) return false;
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.ownOnly;
  try {
    const ownOnly = await computeOwnOnly(orgId);
    cache.set(orgId, { ownOnly, at: Date.now() });
    return ownOnly;
  } catch (err) {
    log.warn({ err, organizationId: orgId }, "[platform-resources] leitura falhou — negando recurso da plataforma");
    return true;
  }
}

/** Atalho: a empresa pode usar credencial/recurso da plataforma? */
export async function platformFallbackAllowed(orgId: string | null | undefined): Promise<boolean> {
  return !(await isOwnCredentialsOnly(orgId));
}
