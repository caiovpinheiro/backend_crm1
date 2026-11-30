/**
 * Org nova nasce com padrões neutros gravados: `distribution.autoOnInbound`
 * desligado. Orgs antigas (sem a chave) continuam lendo ligado — ver
 * `services/distribution/auto-on-inbound.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const settingCreate = vi.fn(async (..._a: unknown[]) => ({}));

const tx = {
  organization: {
    create: vi.fn(async () => ({ id: "org_new", slug: "loja-nova" })),
    update: vi.fn(async () => ({})),
  },
  user: { create: vi.fn(async () => ({ id: "user_admin" })) },
  organizationSetting: { create: settingCreate },
};

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organization: { findUnique: vi.fn(async () => null) },
    user: { findFirst: vi.fn(async () => null) },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  },
}));
vi.mock("bcryptjs", () => ({ hash: vi.fn(async () => "hashed") }));
vi.mock("@/lib/authz/sync-user-role", () => ({
  ensureSystemPresetRoles: vi.fn(async () => {}),
  syncUserRoleAssignment: vi.fn(async () => {}),
}));
vi.mock("@/lib/public-id", () => ({ nextUserNumber: vi.fn(async () => 1) }));
vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async () => {}) }));
vi.mock("@/services/email-verification", () => ({
  issueEmailVerification: vi.fn(async () => ({ sent: true })),
}));
vi.mock("@/lib/tenant-url", () => ({ buildTenantUrl: (s: string) => `https://${s}.example` }));
vi.mock("@/services/invites", () => ({
  acceptInvite: vi.fn(),
  issueOrganizationInvite: vi.fn(),
  loadInviteByRawToken: vi.fn(),
}));
vi.mock("@/services/pipelines", () => ({
  invalidatePipelinesMeta: vi.fn(),
  nextPipelineNumber: vi.fn(),
  TERMINAL_STAGES: [],
}));
vi.mock("@/services/organization-summary", () => ({
  invalidateOrganizationSummary: vi.fn(),
}));
vi.mock("@/lib/cache/response-families", () => ({
  bumpResponseFamilies: vi.fn(),
  RESPONSE_FAMILIES: {},
}));

import { signupOrganizationWithAdmin } from "@/services/onboarding";
import {
  AUTO_ON_INBOUND_KEY,
  LEGACY_AUTO_ON_INBOUND_DEFAULT,
  NEW_ORG_AUTO_ON_INBOUND,
} from "@/services/distribution/auto-on-inbound";

describe("signupOrganizationWithAdmin — padrões da org nova", () => {
  beforeEach(() => {
    settingCreate.mockClear();
  });

  it("grava distribution.autoOnInbound=false na org nova", async () => {
    await signupOrganizationWithAdmin({
      organizationName: "Loja Nova",
      slug: "loja-nova",
      adminName: "Admin Teste",
      adminEmail: "admin@example.com",
      password: "senha-forte-123",
    });

    expect(settingCreate).toHaveBeenCalledWith({
      data: {
        organizationId: "org_new",
        key: "distribution.autoOnInbound",
        value: "false",
      },
    });
  });

  it("orgs sem a chave continuam lendo ligado", () => {
    expect(AUTO_ON_INBOUND_KEY).toBe("distribution.autoOnInbound");
    expect(LEGACY_AUTO_ON_INBOUND_DEFAULT).toBe(true);
    expect(NEW_ORG_AUTO_ON_INBOUND).toBe(false);
  });
});
