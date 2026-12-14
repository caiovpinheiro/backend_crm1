/**
 * Etapa 2.1 — relay SMTP compartilhado (env) só para empresa autorizada.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Empresas destes testes não são "só credenciais próprias" (piloto).
vi.mock("@/lib/platform/platform-resources", async (orig) => ({
  ...(await orig<typeof import("@/lib/platform/platform-resources")>()),
  isOwnCredentialsOnly: vi.fn(async () => false),
  platformFallbackAllowed: vi.fn(async () => true),
}));

const h = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  orgs: new Map<string, Date>(),
  relayRow: null as null | Record<string, unknown>,
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    systemSetting: {
      findUnique: async ({ where }: { where: { key: string } }) =>
        h.settings.has(where.key) ? { value: h.settings.get(where.key) } : null,
    },
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        h.orgs.has(where.id) ? { createdAt: h.orgs.get(where.id) } : null,
    },
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { smtpRelayConfig: { findFirst: async () => h.relayRow } },
}));
vi.mock("@/lib/cache", () => ({
  cache: { wrap: async (_k: string, _ttl: number, fn: () => unknown) => fn(), del: async () => undefined },
}));

import { runWithContext } from "@/lib/request-context";
import { resetGlobalRelayCacheForTests, resolveSmtpRelay } from "@/services/smtp-relay";

const asOrg = (orgId: string) =>
  runWithContext({ organizationId: orgId, userId: "u", isSuperAdmin: false }, async () => await resolveSmtpRelay());

beforeEach(() => {
  h.settings.clear();
  h.orgs.clear();
  h.relayRow = null;
  resetGlobalRelayCacheForTests();
  process.env.SMTP_RELAY_HOST = "relay.plataforma.test";
  process.env.SMTP_RELAY_PORT = "587";
  h.orgs.set("antiga", new Date("2025-01-01T00:00:00Z"));
  h.orgs.set("nova", new Date("2027-01-01T00:00:00Z"));
});
afterEach(() => {
  delete process.env.SMTP_RELAY_HOST;
  delete process.env.SMTP_RELAY_PORT;
});

describe("relay SMTP compartilhado", () => {
  it("padrão (legacy): empresa antiga mantém; empresa nova não usa", async () => {
    expect((await asOrg("antiga"))?.source).toBe("global");
    expect(await asOrg("nova")).toBeNull();
  });

  it("empresa nova na lista do super-admin usa", async () => {
    h.settings.set("platform.smtpRelay.globalOrgIds", "x, nova");
    expect((await asOrg("nova"))?.source).toBe("global");
  });

  it("modo allowlist: só a lista; modo off: ninguém", async () => {
    h.settings.set("platform.smtpRelay.globalMode", "allowlist");
    expect(await asOrg("antiga")).toBeNull();
    h.settings.set("platform.smtpRelay.globalOrgIds", "antiga");
    expect((await asOrg("antiga"))?.source).toBe("global");
    h.settings.set("platform.smtpRelay.globalMode", "off");
    expect(await asOrg("antiga")).toBeNull();
  });
});
