/**
 * Etapa 1 / B4 — `TagOnContact` não carrega `organizationId`, então a
 * extension não o filtra. A rota confere contato e tag na org da sessão
 * (via `prisma` escopado: id de outra org = inexistente) antes de gravar.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  // ids que o `prisma` escopado enxerga (org da sessão)
  contactsInOrg: new Set<string>(["c-org-a"]),
  tagsInOrg: new Set<string>(["t-org-a"]),
  upsert: vi.fn(),
  del: vi.fn(),
}));

vi.mock("@/lib/api-auth", () => ({
  withApiAuthContext: (_req: Request, fn: (u: unknown) => unknown) =>
    fn({ id: "u1", role: "MEMBER", organizationId: "org-a" }),
}));
vi.mock("@/lib/authz/resource-policy", () => ({
  requirePermissionForUser: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org-a" }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: object) => d }));
vi.mock("@/services/activity-log", () => ({ logEvent: vi.fn() }));
vi.mock("@/services/automation-triggers", () => ({ notifyTagAdded: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    contact: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        h.contactsInOrg.has(where.id) ? { id: where.id } : null,
      ),
      findUnique: vi.fn(async () => ({ name: "C" })),
    },
    tag: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        h.tagsInOrg.has(where.id) ? { id: where.id } : null,
      ),
      findUnique: vi.fn(async () => ({ name: "T" })),
    },
    tagOnContact: {
      findUnique: vi.fn(async () => null),
      upsert: h.upsert,
      delete: h.del,
    },
  },
}));

import { DELETE, POST } from "../route";

const call = (fn: typeof POST, contactId: string, body: unknown) =>
  fn(
    new Request(`http://crm.test/api/contacts/${contactId}/tags`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: contactId }) },
  );

beforeEach(() => {
  h.upsert.mockReset();
  h.del.mockReset();
  h.del.mockResolvedValue({});
});

describe("POST /api/contacts/:id/tags — isolamento", () => {
  it("contato de outra org → 404, nada gravado", async () => {
    const res = await call(POST, "c-org-b", { tagId: "t-org-a" });
    expect(res.status).toBe(404);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("tag de outra org → 404, nada gravado", async () => {
    const res = await call(POST, "c-org-a", { tagId: "t-org-b" });
    expect(res.status).toBe(404);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it("contato e tag da org → grava", async () => {
    const res = await call(POST, "c-org-a", { tagId: "t-org-a" });
    expect(res.status).toBe(200);
    expect(h.upsert).toHaveBeenCalledTimes(1);
  });
});

describe("DELETE /api/contacts/:id/tags — isolamento", () => {
  it("contato de outra org → 404, nada removido", async () => {
    const res = await call(DELETE, "c-org-b", { tagId: "t-org-a" });
    expect(res.status).toBe(404);
    expect(h.del).not.toHaveBeenCalled();
  });

  it("tag de outra org → 404, nada removido", async () => {
    const res = await call(DELETE, "c-org-a", { tagId: "t-org-b" });
    expect(res.status).toBe(404);
    expect(h.del).not.toHaveBeenCalled();
  });

  it("contato e tag da org → remove", async () => {
    const res = await call(DELETE, "c-org-a", { tagId: "t-org-a" });
    expect(res.status).toBe(200);
    expect(h.del).toHaveBeenCalledTimes(1);
  });
});
