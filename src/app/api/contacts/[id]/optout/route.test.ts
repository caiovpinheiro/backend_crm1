/**
 * Marcar e liberar o pedido de não receber proativas: GET lê (contact:view),
 * PUT grava com origem "human" (contact:edit), DELETE libera e exige
 * contact:optout_revoke. O registro usa a organização do usuário.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ allowed: new Set<string>(), contactExists: true }));

vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: { contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(), organizationSetting: { findFirst: vi.fn(async () => null) } },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { contact: { findUnique: vi.fn(async () => (h.contactExists ? { id: "ct-1" } : null)) } } }));
vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock("@/lib/api-auth", () => ({
  withApiAuthContext: async (_req: Request, handler: (u: unknown) => unknown) =>
    handler({ id: "u1", role: "MANAGER", name: "Ana", email: "a@x", organizationId: "org-1", isSuperAdmin: false }),
}));
vi.mock("@/lib/authz/resource-policy", async () => {
  const { NextResponse } = await import("next/server");
  return {
    requirePermissionForUser: vi.fn(async (_u: unknown, key: string) =>
      h.allowed.has(key) ? null : NextResponse.json({ message: "Sem permissão" }, { status: 403 }),
    ),
  };
});

import { DELETE, GET, PUT } from "./route";
import { getOptOutFake, resetOptOutFake } from "@/test-setup/contact-optout-fake";
import { MANAGER_PERMISSIONS, MEMBER_PERMISSIONS } from "@/lib/authz/presets";
import { PERMISSION_CATALOG } from "@/lib/authz/permissions";

const call = (fn: typeof GET) => fn(new Request("http://x/api/contacts/ct-1/optout", { method: "PUT", body: "{}" }), { params: Promise.resolve({ id: "ct-1" }) });

beforeEach(() => {
  resetOptOutFake();
  h.allowed = new Set(["contact:view", "contact:edit", "contact:optout_revoke"]);
  h.contactExists = true;
});

describe("/api/contacts/:id/optout", () => {
  it("PUT grava com origem human e a org do usuário; GET devolve só códigos e datas", async () => {
    const put = (await call(PUT)) as Response;
    expect(put.status).toBe(200);
    expect(getOptOutFake().rows[0]).toMatchObject({ organizationId: "org-1", contactId: "ct-1", source: "human", actorUserId: "u1", active: true });
    const body = await ((await call(GET)) as Response).json();
    expect(body).toMatchObject({ optedOut: true, source: "human" });
  });

  it("DELETE sem contact:optout_revoke: 403 e o registro continua", async () => {
    await call(PUT);
    h.allowed.delete("contact:optout_revoke");
    expect(((await call(DELETE)) as Response).status).toBe(403);
    expect(getOptOutFake().rows[0].active).toBe(true);
  });

  it("DELETE com a permissão: 200, active=false e o contato volta a ser livre", async () => {
    await call(PUT);
    await new Promise((r) => setTimeout(r, 5));
    const res = (await call(DELETE)) as Response;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ optedOut: false });
    expect(getOptOutFake().rows[0]).toMatchObject({ active: false, revokedSource: "human", revokedByUserId: "u1" });
  });

  it("PUT exige contact:edit; contato de outra organização (não encontrado) dá 404", async () => {
    h.allowed.delete("contact:edit");
    expect(((await call(PUT)) as Response).status).toBe(403);
    h.allowed.add("contact:edit");
    h.contactExists = false;
    expect(((await call(PUT)) as Response).status).toBe(404);
    expect(getOptOutFake().rows).toHaveLength(0);
  });

  it("a permissão existe no catálogo e vem no perfil de gestor, não no de operador", () => {
    expect(PERMISSION_CATALOG.find((r) => r.resource === "contact")?.actions.some((a) => a.action === "optout_revoke")).toBe(true);
    expect(MANAGER_PERMISSIONS).toContain("contact:optout_revoke");
    expect(MEMBER_PERMISSIONS).not.toContain("contact:optout_revoke");
  });
});
