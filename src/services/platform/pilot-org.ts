/**
 * Piloto externo com implantação assistida.
 *
 * - `createPilotOrganization`: cria a empresa SEM usuário (o cadastro público
 *   fica fechado). Os usuários entram por convite (`POST
 *   /api/admin/organizations/:id/invite`), que comprova a posse do e-mail.
 *   A empresa já nasce "só credenciais próprias" (lista explícita em
 *   `platform.ownCredentialsOnly.orgIds`, além da regra do corte por data).
 *   Sem `createdById`, nunca vira candidata da limpeza de cadastros.
 * - `verifyPilotOrganization`: checagem SÓ LEITURA de credenciais e acessos
 *   da empresa, rodada no processo da API (vê as variáveis reais do
 *   ambiente). Usada antes da entrega e depois de revogar o acesso da equipe.
 */
import { Prisma } from "@prisma/client";

import { logAudit } from "@/lib/audit/log";
import { ensureSystemPresetRoles } from "@/lib/authz/sync-user-role";
import { getDecryptedChannelConfig } from "@/lib/channels/config";
import { isOutboundGuardDisabledByEnv, OUTBOUND_GUARD_CONFIG_KEY, parseOutboundGuardConfig } from "@/lib/outbound-guard";
import { envFallbackAllowedForOrg } from "@/lib/meta-whatsapp/client";
import { isReservedSlug } from "@/lib/platform/signup-policy";
import {
  invalidatePlatformResources,
  isOwnCredentialsOnly,
  OWN_CREDENTIALS_ONLY_KEY,
} from "@/lib/platform/platform-resources";
import { prismaBase } from "@/lib/prisma-base";
import { buildTenantUrl } from "@/lib/tenant-url";
import { globalRelayAllowedForOrg } from "@/services/smtp-relay";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export class PilotOrgError extends Error {}

function parseIds(raw: string | null | undefined): string[] {
  return String(raw ?? "")
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function createPilotOrganization(input: {
  name: string;
  slug: string;
  /** Quem rodou (e-mail do operador), só para a auditoria. */
  operator: string;
}): Promise<{ organizationId: string; slug: string; tenantUrl: string }> {
  const name = input.name.trim();
  const slug = input.slug.trim().toLowerCase();
  if (name.length < 2) throw new PilotOrgError("Nome da empresa inválido.");
  if (!SLUG_RE.test(slug)) {
    throw new PilotOrgError("Slug inválido: letras minúsculas, números e hífens (2-40).");
  }
  if (isReservedSlug(slug)) throw new PilotOrgError("Este endereço é reservado.");
  const operator = input.operator.trim();
  if (!operator) throw new PilotOrgError("Informe quem está criando (--operator).");

  let org: { id: string; slug: string };
  try {
    org = await prismaBase.$transaction(async (tx) => {
      const created = await tx.organization.create({
        data: { name, slug, status: "ACTIVE" },
        select: { id: true, slug: true },
      });
      // Papéis padrão (Admin/Gestor/Membro): sem eles o convite não dá acesso.
      await ensureSystemPresetRoles(tx, created.id);
      // Marca explícita "só credenciais próprias" (trava contra o banco
      // compartilhado da plataforma, independente da data de corte).
      const row = await tx.systemSetting.findUnique({ where: { key: OWN_CREDENTIALS_ONLY_KEY } });
      const ids = new Set(parseIds(row?.value));
      ids.add(created.id);
      const value = [...ids].join(",");
      await tx.systemSetting.upsert({
        where: { key: OWN_CREDENTIALS_ONLY_KEY },
        update: { value },
        create: { key: OWN_CREDENTIALS_ONLY_KEY, value },
      });
      return created;
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new PilotOrgError("Slug já em uso por outra organização.");
    }
    throw err;
  }
  invalidatePlatformResources(org.id);

  await logAudit({
    entity: "organization",
    action: "create",
    entityId: org.id,
    organizationId: org.id,
    actorId: null,
    after: { id: org.id, name, slug: org.slug, status: "ACTIVE" },
    metadata: { source: "pilot_script", operator, ownCredentialsOnly: true },
  });

  return { organizationId: org.id, slug: org.slug, tenantUrl: buildTenantUrl(org.slug) };
}

// ── Verificação (só leitura) ────────────────────────────────

export type PilotCheckStatus = "ok" | "warn" | "fail";
export type PilotCheck = { id: string; status: PilotCheckStatus; detail: string };
export type PilotReport = {
  organizationId: string;
  slug: string | null;
  status: PilotCheckStatus;
  checks: PilotCheck[];
  users: Array<{
    id: string;
    email: string;
    role: string;
    isSuperAdmin: boolean;
    mfa: boolean;
    emailOwnershipVerified: boolean;
    team: boolean;
  }>;
};

function worst(checks: PilotCheck[]): PilotCheckStatus {
  if (checks.some((c) => c.status === "fail")) return "fail";
  if (checks.some((c) => c.status === "warn")) return "warn";
  return "ok";
}

function isTeamEmail(email: string, teamDomains: string[], teamEmails: string[]): boolean {
  const e = email.trim().toLowerCase();
  if (teamEmails.includes(e)) return true;
  const domain = e.split("@")[1] ?? "";
  return teamDomains.some((d) => domain === d || domain.endsWith(`.${d}`));
}

/**
 * `phase`:
 *   - `setup`: a equipe ainda está dentro (usuários da equipe = aviso);
 *   - `delivery`: depois da entrega (usuário/convite/token da equipe = falha).
 */
export async function verifyPilotOrganization(
  organizationId: string,
  opts: { phase: "setup" | "delivery"; teamDomains?: string[]; teamEmails?: string[] },
): Promise<PilotReport | null> {
  const teamDomains = (opts.teamDomains ?? []).map((d) => d.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
  const teamEmails = (opts.teamEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
  const delivery = opts.phase === "delivery";
  const checks: PilotCheck[] = [];
  const add = (id: string, status: PilotCheckStatus, detail: string) => checks.push({ id, status, detail });

  const org = await prismaBase.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, slug: true, status: true },
  });
  if (!org) return null;

  // 1. Empresa ativa.
  add("org.status", org.status === "ACTIVE" ? "ok" : "fail", `status ${org.status}`);

  // 2. Política "só credenciais próprias".
  const listed = parseIds(
    (await prismaBase.systemSetting.findUnique({ where: { key: OWN_CREDENTIALS_ONLY_KEY } }))?.value,
  ).includes(org.id);
  const ownOnly = await isOwnCredentialsOnly(org.id);
  add(
    "credentials.ownOnly",
    ownOnly && listed ? "ok" : "fail",
    ownOnly && listed
      ? "empresa marcada como só credenciais próprias"
      : `política: ${ownOnly ? "ativa (só pela data de corte)" : "INATIVA"}; lista explícita: ${listed ? "sim" : "não"}`,
  );

  // 3. Token Meta do ambiente.
  add(
    "credentials.metaEnvFallback",
    envFallbackAllowedForOrg(org.id) ? "fail" : "ok",
    envFallbackAllowedForOrg(org.id)
      ? "META_ENV_FALLBACK_ORG_IDS inclui a empresa (ou '*'): remova"
      : "fora de META_ENV_FALLBACK_ORG_IDS",
  );

  // 4. Relay SMTP compartilhado.
  const relayAllowed = await globalRelayAllowedForOrg(org.id);
  add("credentials.smtpGlobalRelay", relayAllowed ? "fail" : "ok", relayAllowed ? "relay SMTP da plataforma liberado" : "relay SMTP da plataforma negado");

  // 5. Canais: só Cloud API, com token próprio, identificadores exclusivos.
  const channels = await prismaBase.channel.findMany({
    where: { organizationId: org.id },
    select: { id: true, name: true, provider: true, type: true, status: true, config: true },
  });
  const baileys = channels.filter((c) => c.provider === "BAILEYS_MD");
  add("channels.noBaileys", baileys.length ? "fail" : "ok", baileys.length ? `${baileys.length} canal(is) Baileys` : "nenhum canal Baileys");
  const wa = channels.filter((c) => c.type === "WHATSAPP" && c.provider === "META_CLOUD_API");
  if (wa.length === 0) {
    add("channels.cloudApi", delivery ? "fail" : "warn", "nenhum canal WhatsApp Cloud API");
  }
  for (const ch of wa) {
    let cfg: Record<string, unknown> = {};
    try {
      cfg = getDecryptedChannelConfig(ch);
    } catch {
      add(`channel.${ch.id}.token`, "fail", `${ch.name}: config ilegível`);
      continue;
    }
    const token = typeof cfg.accessToken === "string" ? cfg.accessToken.trim() : "";
    const envToken = process.env.META_WHATSAPP_ACCESS_TOKEN?.trim() ?? "";
    if (!token) add(`channel.${ch.id}.token`, "fail", `${ch.name}: sem token próprio`);
    else if (envToken && token === envToken) add(`channel.${ch.id}.token`, "fail", `${ch.name}: usa o token Meta da plataforma`);
    else add(`channel.${ch.id}.token`, "ok", `${ch.name}: token próprio`);

    const phoneNumberId = typeof cfg.phoneNumberId === "string" ? cfg.phoneNumberId.trim() : "";
    if (!phoneNumberId) {
      add(`channel.${ch.id}.phoneNumberId`, "fail", `${ch.name}: sem phoneNumberId`);
    } else {
      const envPhone = process.env.META_WHATSAPP_PHONE_NUMBER_ID?.trim() ?? "";
      const other = await prismaBase.channel.count({
        where: { organizationId: { not: org.id }, config: { path: ["phoneNumberId"], equals: phoneNumberId } },
      });
      const dup = other > 0 || (envPhone !== "" && envPhone === phoneNumberId);
      add(
        `channel.${ch.id}.phoneNumberId`,
        dup ? "fail" : "ok",
        dup ? `${ch.name}: número também em outra empresa ou no ambiente` : `${ch.name}: número exclusivo`,
      );
    }
    if (ch.status !== "CONNECTED") add(`channel.${ch.id}.status`, "warn", `${ch.name}: ${ch.status}`);
  }

  // 6. Trava antispam.
  const guardRow = await prismaBase.organizationSetting.findFirst({
    where: { organizationId: org.id, key: OUTBOUND_GUARD_CONFIG_KEY },
    select: { value: true },
  });
  const guard = parseOutboundGuardConfig(guardRow?.value ?? null);
  if (isOutboundGuardDisabledByEnv()) add("outboundGuard", "fail", "OUTBOUND_GUARD_DISABLED ligado no ambiente");
  else if (!guard.enabled) add("outboundGuard", "fail", "trava antispam desligada para a empresa");
  else add("outboundGuard", guardRow ? "warn" : "ok", guardRow ? "trava ligada com limites personalizados (conferir)" : "trava ligada com os padrões");

  // 7. IA: chaves próprias por agente (informativo; sem chave = recurso indisponível).
  const agents = await prismaBase.aIAgentConfig.findMany({
    where: { organizationId: org.id },
    select: { id: true, openaiApiKeyEnc: true, anthropicApiKeyEnc: true },
  });
  const noKey = agents.filter((a) => !a.openaiApiKeyEnc && !a.anthropicApiKeyEnc).length;
  add(
    "ai.agentKeys",
    noKey ? "warn" : "ok",
    agents.length === 0 ? "nenhum agente de IA" : `${agents.length} agente(s); ${noKey} sem chave própria`,
  );

  // 8. Usuários.
  const users = await prismaBase.user.findMany({
    where: { organizationId: org.id, isErased: false, type: "HUMAN" },
    select: {
      id: true,
      email: true,
      role: true,
      isSuperAdmin: true,
      mfaEnabledAt: true,
      emailOwnershipVerifiedAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
  const userRows = users.map((u) => ({
    id: u.id,
    email: u.email,
    role: u.role,
    isSuperAdmin: u.isSuperAdmin,
    mfa: Boolean(u.mfaEnabledAt),
    emailOwnershipVerified: Boolean(u.emailOwnershipVerifiedAt),
    team: isTeamEmail(u.email, teamDomains, teamEmails),
  }));
  const supers = userRows.filter((u) => u.isSuperAdmin);
  add("users.noSuperAdmin", supers.length ? "fail" : "ok", supers.length ? `${supers.length} super admin dentro da empresa` : "nenhum super admin na empresa");
  const team = userRows.filter((u) => u.team);
  if (teamDomains.length === 0 && teamEmails.length === 0) {
    add("users.team", delivery ? "fail" : "warn", "informe os domínios/e-mails da equipe para conferir a revogação");
  } else {
    add(
      "users.team",
      team.length === 0 ? "ok" : delivery ? "fail" : "warn",
      team.length === 0 ? "nenhum usuário da equipe" : `${team.length} usuário(s) da equipe: ${team.map((u) => u.email).join(", ")}`,
    );
  }
  const clientAdmins = userRows.filter((u) => u.role === "ADMIN" && !u.team);
  add("users.clientAdmin", clientAdmins.length ? "ok" : delivery ? "fail" : "warn", `${clientAdmins.length} ADMIN do cliente`);
  const noOwnership = userRows.filter((u) => !u.emailOwnershipVerified);
  if (noOwnership.length) add("users.emailOwnership", "warn", `${noOwnership.length} sem posse de e-mail comprovada`);

  // Mesmo e-mail em outra empresa: o seletor de empresas pode ligar as contas.
  const emails = userRows.map((u) => u.email.toLowerCase());
  if (emails.length) {
    const elsewhere = await prismaBase.user.findMany({
      where: { organizationId: { not: org.id }, isErased: false, email: { in: emails, mode: "insensitive" } },
      select: { email: true },
    });
    const list = [...new Set(elsewhere.map((u) => u.email.toLowerCase()))];
    add(
      "users.crossOrgEmail",
      list.length === 0 ? "ok" : delivery ? "fail" : "warn",
      list.length === 0 ? "nenhum e-mail presente em outra empresa" : `e-mail(s) também em outra empresa: ${list.join(", ")}`,
    );
  }

  // 9. Convites, tokens de API e MCP ativos.
  const now = new Date();
  const invites = await prismaBase.organizationInvite.findMany({
    where: { organizationId: org.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
    select: { email: true },
  });
  const teamInvites = invites.filter((i) => isTeamEmail(i.email, teamDomains, teamEmails));
  add(
    "invites.pending",
    teamInvites.length && delivery ? "fail" : invites.length ? "warn" : "ok",
    invites.length ? `${invites.length} convite(s) pendente(s)${teamInvites.length ? `, ${teamInvites.length} da equipe` : ""}` : "nenhum convite pendente",
  );
  const teamIds = new Set(team.map((u) => u.id));
  const apiTokens = await prismaBase.apiToken.findMany({
    where: { organizationId: org.id, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    select: { userId: true },
  });
  const teamTokens = apiTokens.filter((t) => teamIds.has(t.userId)).length;
  add(
    "apiTokens",
    teamTokens && delivery ? "fail" : apiTokens.length ? "warn" : "ok",
    apiTokens.length ? `${apiTokens.length} token(s) de API ativo(s)${teamTokens ? `, ${teamTokens} da equipe` : ""}` : "nenhum token de API",
  );
  const mcp = await prismaBase.mcpToken.count({
    where: { organizationId: org.id, revokedAt: null, expiresAt: { gt: now } },
  });
  add("mcpTokens", mcp ? "warn" : "ok", mcp ? `${mcp} token(s) MCP ativo(s)` : "nenhum token MCP");

  return { organizationId: org.id, slug: org.slug, status: worst(checks), checks, users: userRows };
}
