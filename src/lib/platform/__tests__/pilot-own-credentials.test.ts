/**
 * Piloto externo — empresa "só credenciais próprias" e trava antispam.
 *
 * Política real de `platform-resources` (lista explícita, corte por data,
 * exceção, fail-closed) e o efeito nos pontos de consumo: IA/transcrição da
 * plataforma, token Meta de mídia e relay SMTP compartilhado.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  orgs: new Map<string, Date>(),
  fail: false,
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    systemSetting: {
      findMany: async ({ where }: { where: { key: { in: string[] } } }) => {
        if (h.fail) throw new Error("db fora");
        return where.key.in.filter((k) => h.settings.has(k)).map((k) => ({ key: k, value: h.settings.get(k) }));
      },
      findUnique: async ({ where }: { where: { key: string } }) =>
        h.settings.has(where.key) ? { value: h.settings.get(where.key) } : null,
    },
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (h.fail) throw new Error("db fora");
        return h.orgs.has(where.id) ? { createdAt: h.orgs.get(where.id) } : null;
      },
    },
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { smtpRelayConfig: { findFirst: async () => null } } }));
vi.mock("@/lib/cache", () => ({
  cache: { wrap: async (_k: string, _ttl: number, fn: () => unknown) => fn(), del: async () => undefined },
  get: async () => null,
  set: async () => undefined,
}));

import { reservePlatformAi } from "@/lib/platform/ai-budget";
import {
  isOwnCredentialsOnly,
  OWN_CREDENTIALS_ONLY_KEY,
  PLATFORM_CREDENTIALS_ALLOW_KEY,
  resetPlatformResourcesCacheForTests,
} from "@/lib/platform/platform-resources";
import { resolveMetaMediaAccess } from "@/lib/meta-media-access";
import { resetRateLimitersForTests } from "@/lib/rate-limit";
import { runWithContext } from "@/lib/request-context";
import { resetGlobalRelayCacheForTests, resolveSmtpRelay } from "@/services/smtp-relay";

const OLD = new Date("2025-01-01T00:00:00Z");
const NEW = new Date("2027-01-01T00:00:00Z");

beforeEach(() => {
  h.settings.clear();
  h.orgs.clear();
  h.fail = false;
  h.orgs.set("org-old", OLD);
  h.orgs.set("org-new", NEW);
  h.orgs.set("org-pilot", OLD);
  resetPlatformResourcesCacheForTests();
  resetGlobalRelayCacheForTests();
  resetRateLimitersForTests();
  delete process.env.PLATFORM_FALLBACK_CUTOFF;
});
afterEach(() => {
  delete process.env.SMTP_RELAY_HOST;
  delete process.env.SMTP_RELAY_USER;
  delete process.env.SMTP_RELAY_PASS;
});

describe("política só credenciais próprias", () => {
  it("empresa antiga segue como hoje; empresa nova (depois do corte) é só próprias", async () => {
    expect(await isOwnCredentialsOnly("org-old")).toBe(false);
    expect(await isOwnCredentialsOnly("org-new")).toBe(true);
  });

  it("lista explícita vence a data e a exceção", async () => {
    h.settings.set(OWN_CREDENTIALS_ONLY_KEY, "x, org-pilot");
    h.settings.set(PLATFORM_CREDENTIALS_ALLOW_KEY, "org-pilot,org-new");
    expect(await isOwnCredentialsOnly("org-pilot")).toBe(true);
    expect(await isOwnCredentialsOnly("org-new")).toBe(false);
  });

  it("corte configurável por env; sem empresa (rota de sistema) não se aplica", async () => {
    process.env.PLATFORM_FALLBACK_CUTOFF = "2028-01-01T00:00:00Z";
    expect(await isOwnCredentialsOnly("org-new")).toBe(false);
    expect(await isOwnCredentialsOnly(null)).toBe(false);
  });

  it("falha ao ler o banco = nega o recurso da plataforma (fail-closed)", async () => {
    h.fail = true;
    expect(await isOwnCredentialsOnly("org-old")).toBe(true);
  });
});

describe("efeito nos pontos de consumo", () => {
  it("IA/transcrição da plataforma: recusa com reason policy antes de consumir", async () => {
    h.settings.set(OWN_CREDENTIALS_ONLY_KEY, "org-pilot");
    const r = await reservePlatformAi("org-pilot", "transcribe");
    expect(r).toMatchObject({ ok: false, reason: "policy" });
    expect(await reservePlatformAi("org-old", "copilot")).toEqual({ ok: true });
  });

  it("mídia Meta: sem token do canal, o piloto NÃO cai no token da plataforma", async () => {
    h.settings.set(OWN_CREDENTIALS_ONLY_KEY, "org-pilot");
    const lookup = {
      findMessageChannel: async () => null,
      findContactAvatar: async () => true,
      findOrgMetaChannel: async () => null,
    };
    const url = "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1";
    expect(await resolveMetaMediaAccess("org-pilot", url, lookup, "PLATFORM")).toBeNull();
    expect(await resolveMetaMediaAccess("org-old", url, lookup, "PLATFORM")).toEqual({ token: "PLATFORM" });
  });

  it("relay SMTP: piloto não usa o relay da plataforma nem estando na lista do relay", async () => {
    process.env.SMTP_RELAY_HOST = "relay.example";
    process.env.SMTP_RELAY_USER = "u";
    process.env.SMTP_RELAY_PASS = "p";
    h.settings.set(OWN_CREDENTIALS_ONLY_KEY, "org-pilot");
    h.settings.set("platform.smtpRelay.globalOrgIds", "org-pilot");
    const ctx = (organizationId: string) => ({ organizationId, userId: "u", isSuperAdmin: false });
    expect(await runWithContext(ctx("org-pilot"), () => resolveSmtpRelay())).toBeNull();
    expect((await runWithContext(ctx("org-old"), () => resolveSmtpRelay()))?.source).toBe("global");
  });
});
