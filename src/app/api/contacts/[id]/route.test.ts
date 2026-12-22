/**
 * GET /api/contacts/:id — `deals[].stageEnteredAt` (Kanban D4).
 *
 * Uma consulta para todos os negócios do contato; falha nela não derruba a
 * ficha (campo `null`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  getContactById: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: h.queryRaw } }));
vi.mock("@/lib/api-auth", async () => {
  const { runWithContext } = await import("@/lib/request-context");
  return {
    authenticateApiRequest: vi.fn(async () => ({
      ok: true,
      user: { id: "user_a", role: "MEMBER", organizationId: "org_1", isSuperAdmin: false },
    })),
    runWithApiUserContext: (user: { id: string; organizationId: string }, fn: () => unknown) =>
      runWithContext(
        { organizationId: user.organizationId, userId: user.id, isSuperAdmin: false } as never,
        fn,
      ),
  };
});
vi.mock("@/lib/authz/resource-policy", () => ({
  requirePermissionForUser: vi.fn(async () => null),
}));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/services/activity-log", () => ({ logEvent: vi.fn() }));
vi.mock("@/services/contacts", () => ({
  getContactById: h.getContactById,
  contactExists: vi.fn(async () => true),
  deleteContact: vi.fn(),
  updateContact: vi.fn(),
  isValidLifecycleStage: vi.fn(() => true),
}));

import { GET } from "@/app/api/contacts/[id]/route";

const call = () =>
  GET(new Request("http://localhost/api/contacts/ct_1"), {
    params: Promise.resolve({ id: "ct_1" }),
  });

beforeEach(() => {
  h.queryRaw.mockReset();
  h.getContactById.mockReset().mockResolvedValue({
    id: "ct_1",
    name: "Cliente",
    deals: [
      { id: "d1", stageName: "Proposta" },
      { id: "d2", stageName: "Ganho" },
    ],
  });
});

describe("GET /api/contacts/:id — deals[].stageEnteredAt", () => {
  it("uma consulta para todos os negócios, escopada à organização", async () => {
    h.queryRaw.mockResolvedValueOnce([
      { id: "d1", entered_at: new Date("2026-12-01T10:00:00.000Z") },
      { id: "d2", entered_at: null },
    ]);
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deals).toEqual([
      { id: "d1", stageName: "Proposta", stageEnteredAt: "2026-12-01T10:00:00.000Z" },
      { id: "d2", stageName: "Ganho", stageEnteredAt: null },
    ]);
    expect(h.queryRaw).toHaveBeenCalledTimes(1);
    const sql = h.queryRaw.mock.calls[0]![0] as { values: unknown[] };
    expect(sql.values).toContain("org_1");
    expect(sql.values).toContainEqual(["d1", "d2"]);
  });

  it("contato sem negócio: nenhuma consulta", async () => {
    h.getContactById.mockResolvedValueOnce({ id: "ct_1", deals: [] });
    const res = await call();
    expect((await res.json()).deals).toEqual([]);
    expect(h.queryRaw).not.toHaveBeenCalled();
  });

  it("falha na consulta: ficha sai, data null", async () => {
    h.queryRaw.mockRejectedValueOnce(new Error("timeout"));
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deals.map((d: { stageEnteredAt: unknown }) => d.stageEnteredAt)).toEqual([
      null,
      null,
    ]);
  });
});
