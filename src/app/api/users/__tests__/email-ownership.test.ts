/**
 * Etapa 1 / B3 — o admin define o e-mail de um usuário (criação direta ou
 * edição), mas isso não prova que a pessoa é a titular da caixa. Trocar o
 * e-mail zera `emailOwnershipVerifiedAt`, que a troca de organização exige.
 * Manter o mesmo e-mail não mexe no campo (compatibilidade).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  target: { id: "u2", email: "Pessoa@Org.com" },
  update: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireAdmin: async () => ({
    ok: true,
    session: { user: { id: "admin", role: "ADMIN", organizationId: "org-b", isSuperAdmin: false } },
  }),
  userOrgFilter: () => ({ organizationId: "org-b" }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findFirst: vi.fn(async () => h.target), findUnique: vi.fn() },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({ user: { update: h.update } }),
    ),
  },
}));
vi.mock("@/lib/cache/response-families", () => ({
  bumpMeBootstrap: vi.fn(),
  bumpResponseFamilies: vi.fn(),
  RESPONSE_FAMILIES: { users: "users" },
}));
vi.mock("@/lib/cache/scheduled-versions", () => ({ bumpScheduledMessages: vi.fn() }));
vi.mock("@/lib/auth/lockout", () => ({ clearLoginLockout: vi.fn() }));
vi.mock("@/lib/authz/sync-user-role", () => ({ syncUserRoleAssignment: vi.fn() }));
vi.mock("@/services/api4com/provisioning", () => ({ disableTelephony: vi.fn() }));

import { PUT } from "@/app/api/users/[id]/route";

const put = (body: unknown) =>
  PUT(
    new Request("http://crm.test/api/users/u2", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "u2" }) },
  );

beforeEach(() => {
  h.update.mockReset();
  h.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "u2",
    email: data.email ?? h.target.email,
    organizationId: "org-b",
  }));
});

describe("PUT /api/users/:id — e-mail", () => {
  it("e-mail novo zera a posse comprovada", async () => {
    const res = await put({ email: "vitima@outra.com" });
    expect(res.status).toBe(200);
    const data = h.update.mock.calls[0][0].data;
    expect(data.email).toBe("vitima@outra.com");
    expect(data).toHaveProperty("emailOwnershipVerifiedAt", null);
  });

  it("mesmo e-mail (só caixa diferente) não mexe na posse", async () => {
    const res = await put({ email: "pessoa@org.com", name: "Pessoa" });
    expect(res.status).toBe(200);
    const data = h.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("emailOwnershipVerifiedAt");
  });
});

describe("POST /api/users — criação direta pelo admin", () => {
  it("não marca a posse do e-mail (só libera o login)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("src/app/api/users/route.ts", "utf8");
    expect(src).toContain("emailVerifiedAt: new Date()");
    expect(src).not.toContain("emailOwnershipVerifiedAt");
  });
});
