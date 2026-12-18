/** Contar e encerrar as execuções que ainda estão numa versão antiga: acesso, organização e histórico. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  user: { id: "u1", organizationId: "org1" } as Record<string, unknown>,
  permissions: new Set<string>(),
  end: vi.fn(),
  count: vi.fn(),
  audit: vi.fn(),
  find: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: (fn: (s: unknown) => unknown) => fn({ user: h.user }),
}));
vi.mock("@/lib/authz", () => ({
  requirePermission: async (_u: unknown, key: string) =>
    h.permissions.has(key) ? null : Response.json({ message: "Sem permissão", required: key }, { status: 403 }),
}));
vi.mock("@/services/automation-context", () => ({ endOldAutomationRuns: h.end }));
vi.mock("@/services/automation-pinned-run", () => ({ countOldRuns: h.count }));
vi.mock("@/services/automation-versions", () => ({ findAutomationId: h.find }));
vi.mock("@/lib/audit/log", () => ({ logAudit: h.audit }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { DELETE, GET } from "@/app/api/automations/[id]/old-runs/route";

const ctx = (id = "a1") => ({ params: Promise.resolve({ id }) });
const req = new Request("http://x/api");

beforeEach(() => {
  vi.clearAllMocks();
  h.permissions = new Set(["automation:view", "automation:edit"]);
  h.find.mockImplementation(async (org: string, id: string) => (org === "org1" && id === "a1" ? { id: "a1" } : null));
  h.count.mockResolvedValue(3);
  h.end.mockResolvedValue(3);
});

describe("/api/automations/:id/old-runs", () => {
  it("GET conta com automation:view", async () => {
    h.permissions = new Set(["automation:view"]);
    const res = await GET(req, ctx());
    expect(await res.json()).toEqual({ count: 3 });
    expect(h.end).not.toHaveBeenCalled();
  });

  it("DELETE exige automation:edit", async () => {
    h.permissions = new Set(["automation:view"]);
    expect((await DELETE(req, ctx())).status).toBe(403);
    expect(h.end).not.toHaveBeenCalled();
  });

  it("DELETE encerra e registra quantas no histórico", async () => {
    const res = await DELETE(req, ctx());
    expect(await res.json()).toEqual({ ended: 3 });
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        entity: "automation",
        action: "end_old_runs",
        entityId: "a1",
        organizationId: "org1",
        metadata: expect.objectContaining({ ended: 3 }),
      }),
    );
  });

  it("DELETE sem ninguém na versão antiga não registra nada", async () => {
    h.end.mockResolvedValue(0);
    expect(await (await DELETE(req, ctx())).json()).toEqual({ ended: 0 });
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("automação de outra organização: 404 nas duas", async () => {
    expect((await GET(req, ctx("de-fora"))).status).toBe(404);
    expect((await DELETE(req, ctx("de-fora"))).status).toBe(404);
    expect(h.end).not.toHaveBeenCalled();
  });
});
