/**
 * Etapa 1 / B6 — ids de usuário/contato vindos do cliente só viram FK se
 * forem da org atual. Cobre o helper e os lookups de import por e-mail
 * (SQL cru, fora da extension).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  ctx: { organizationId: "org-a" } as { organizationId: string | null } | undefined,
  users: new Map<string, string>([
    ["u-a", "org-a"],
    ["u-b", "org-b"],
  ]),
  contactsInScope: new Set<string>(["c-a"]),
  queryRaw: vi.fn(),
}));

vi.mock("@/lib/request-context", () => ({
  getRequestContext: () => h.ctx,
  getOrgIdOrThrow: () => {
    if (!h.ctx?.organizationId) throw new Error("sem org");
    return h.ctx.organizationId;
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; organizationId: string } }) =>
        h.users.get(where.id) === where.organizationId ? { id: where.id } : null,
      ),
    },
    contact: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        h.contactsInScope.has(where.id) ? { id: where.id } : null,
      ),
    },
    $queryRaw: h.queryRaw,
  },
}));

import { findUserIdByEmailCI, resolveUserIdInOrg } from "@/lib/import-helpers";
import {
  assertDealRefsInOrg,
  clearTenantRefsMemoForTests,
  TenantRefError,
  userBelongsToCurrentOrg,
} from "@/lib/tenant-refs";

beforeEach(() => {
  clearTenantRefsMemoForTests();
  h.ctx = { organizationId: "org-a" };
  h.queryRaw.mockReset();
  h.queryRaw.mockResolvedValue([]);
});

describe("userBelongsToCurrentOrg / assertDealRefsInOrg", () => {
  it("usuário da org passa; de outra org não", async () => {
    expect(await userBelongsToCurrentOrg("u-a")).toBe(true);
    expect(await userBelongsToCurrentOrg("u-b")).toBe(false);
  });

  it("ownerId de outra org → TenantRefError com code P2003 (400 'Referência inválida' nas rotas)", async () => {
    const err = await assertDealRefsInOrg({ ownerId: "u-b" }).catch((e) => e);
    expect(err).toBeInstanceOf(TenantRefError);
    expect(err.code).toBe("P2003");
    expect(err.reason).toBe("INVALID_OWNER");
  });

  it("contactId de outra org → INVALID_CONTACT", async () => {
    const err = await assertDealRefsInOrg({ contactId: "c-b" }).catch((e) => e);
    expect(err.reason).toBe("INVALID_CONTACT");
  });

  it("refs da org (ou ausentes/null) passam", async () => {
    await expect(assertDealRefsInOrg({ ownerId: "u-a", contactId: "c-a" })).resolves.toBeUndefined();
    await expect(assertDealRefsInOrg({ ownerId: null, contactId: undefined })).resolves.toBeUndefined();
  });

  it("memo é por org: o mesmo id não 'vaza' o resultado entre orgs", async () => {
    expect(await userBelongsToCurrentOrg("u-a")).toBe(true);
    h.ctx = { organizationId: "org-b" };
    expect(await userBelongsToCurrentOrg("u-a")).toBe(false);
  });

  it("super-admin sem org (bypass, igual à extension) não é bloqueado", async () => {
    h.ctx = { organizationId: null };
    expect(await userBelongsToCurrentOrg("u-b")).toBe(true);
  });
});

describe("import — owner_id cru e owner_email", () => {
  it("owner_id de outra org vira 'sem responsável'", async () => {
    expect(await resolveUserIdInOrg("u-b")).toBeUndefined();
    expect(await resolveUserIdInOrg("u-a")).toBe("u-a");
  });

  it("busca por e-mail filtra a org no SQL", async () => {
    await findUserIdByEmailCI("diretor@empresa-a.com");
    const [strings, ...values] = h.queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(strings.join("?")).toMatch(/"organizationId" = \?/);
    expect(values).toContain("org-a");
  });
});
