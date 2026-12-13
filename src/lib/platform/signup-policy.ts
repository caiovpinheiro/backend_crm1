/**
 * Política do cadastro público (Etapa 2.1). Controles técnicos, sem plano
 * comercial:
 *   - chave do super-admin que abre ou fecha o cadastro (`platform.signups.mode`);
 *   - domínios de e-mail recusados (env + chave do super-admin);
 *   - lista única de slugs reservados;
 *   - captcha opcional (Cloudflare Turnstile), ligado só com `TURNSTILE_SECRET_KEY`.
 *
 * As chaves ficam em `system_settings` (global, sem `organizationId`). A
 * leitura é direta no banco, sem cache: fechar o cadastro vale na hora em
 * todas as réplicas. O cadastro tem pouco tráfego.
 */
import { getLogger } from "@/lib/logger";
import { prismaBase } from "@/lib/prisma-base";

const log = getLogger("signup-policy");

export const SIGNUPS_MODE_KEY = "platform.signups.mode";
export const SIGNUPS_BLOCKED_DOMAINS_KEY = "platform.signups.blockedEmailDomains";

export type SignupsMode = "open" | "closed";

export const SIGNUPS_CLOSED_MSG =
  "O cadastro de novas empresas está temporariamente fechado. Entre em contato com o suporte.";
export const SIGNUP_EMAIL_DOMAIN_MSG =
  "Use um e-mail corporativo ou pessoal permanente para criar a conta.";
export const SIGNUP_CAPTCHA_MSG = "Não foi possível confirmar que você não é um robô. Tente novamente.";
export const SIGNUP_BUSY_MSG =
  "Muitos cadastros no momento. Tente novamente mais tarde.";


/**
 * Subdomínios que nenhuma empresa pode usar como slug: infraestrutura,
 * produto e nomes que confundem o cliente. Fonte única para o cadastro e
 * para o painel do super-admin.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "www", "api", "app", "admin", "mcp", "integrations", "status", "connect",
  "auth", "login", "logout", "signup", "register", "oauth", "sso", "account",
  "accounts", "billing", "dashboard", "console", "portal", "panel",
  "mail", "email", "smtp", "imap", "pop", "webmail", "mx",
  "help", "support", "suporte", "ajuda", "docs", "blog", "news", "status-page",
  "static", "assets", "cdn", "media", "storage", "uploads", "files",
  "webhook", "webhooks", "hooks", "callback", "public", "ws", "sse", "socket",
  "metrics", "health", "monitor", "grafana", "prometheus",
  "dev", "staging", "stage", "test", "testing", "qa", "beta", "demo", "sandbox", "preview",
  "internal", "system", "root", "superadmin", "security", "abuse", "postmaster",
  "bwipo", "eduit", "crm",
]);

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug.trim().toLowerCase());
}

async function readSetting(key: string): Promise<string | null> {
  const row = await prismaBase.systemSetting.findUnique({ where: { key }, select: { value: true } });
  return row?.value ?? null;
}

/**
 * Modo do cadastro público. Sem chave gravada vale `SIGNUPS_MODE` (env) e,
 * sem env, `open` — o comportamento de antes. Valor desconhecido = fechado.
 * Falha ao ler o banco = fechado (fail-closed: é a porta de entrada de abuso).
 */
export async function getSignupsMode(): Promise<SignupsMode> {
  let raw: string | null;
  try {
    raw = await readSetting(SIGNUPS_MODE_KEY);
  } catch (err) {
    log.error({ err }, "falha ao ler o modo do cadastro — tratado como fechado");
    return "closed";
  }
  const value = (raw ?? process.env.SIGNUPS_MODE ?? "open").trim().toLowerCase();
  return value === "open" ? "open" : "closed";
}

export function parseDomainList(raw: string | null | undefined): string[] {
  return String(raw ?? "")
    .split(/[\s,;]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
}

export async function getBlockedEmailDomains(): Promise<string[]> {
  let stored: string | null = null;
  try {
    stored = await readSetting(SIGNUPS_BLOCKED_DOMAINS_KEY);
  } catch (err) {
    log.warn({ err }, "falha ao ler domínios bloqueados — usando só a env");
  }
  return [...new Set([...parseDomainList(process.env.SIGNUP_BLOCKED_EMAIL_DOMAINS), ...parseDomainList(stored)])];
}

/** Domínio do e-mail ou um domínio-pai dele está na lista. */
export function isEmailDomainBlocked(email: string, blocked: readonly string[]): boolean {
  const domain = email.trim().toLowerCase().split("@")[1] ?? "";
  if (!domain) return false;
  return blocked.some((b) => domain === b || domain.endsWith(`.${b}`));
}

export function isCaptchaEnabled(): boolean {
  return Boolean(process.env.TURNSTILE_SECRET_KEY?.trim());
}

/**
 * Confere o token do Turnstile. Sem `TURNSTILE_SECRET_KEY`, desligado (passa).
 * Ligado: token ausente, recusado ou Cloudflare fora do ar = recusa.
 */
export async function verifyCaptcha(
  token: string | null | undefined,
  ip: string | null | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return true;
  if (!token || token.length > 4096) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set("remoteip", ip);
    const res = await fetchImpl("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return data.success === true;
  } catch (err) {
    log.warn({ err }, "captcha: verificação falhou — cadastro recusado");
    return false;
  }
}
