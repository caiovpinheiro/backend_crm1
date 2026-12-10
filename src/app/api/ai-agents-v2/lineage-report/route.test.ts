import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requirePermission: vi.fn(async (): Promise<Response | null> => null),
  getLineageReport: vi.fn(async (): Promise<unknown> => ({ days: [], findings: [] })),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: mocks.requireAuth,
  requirePermission: mocks.requirePermission,
  runInSessionContext: (_s: unknown, fn: () => Promise<Response>) => fn(),
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/services/ai-v2/lineage-report", async (orig) => ({
  ...(await orig<typeof import("@/services/ai-v2/lineage-report")>()),
  getLineageReport: mocks.getLineageReport,
}));

describe("GET /api/ai-agents-v2/lineage-report", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAuth.mockResolvedValue({ ok: true, session: { user: { id: "u1", organizationId: "org-1" } } });
  });

  it("a organização vem da sessão, mesmo com outra na URL", async () => {
    const { GET } = await import("./route");
    const res = await GET(new Request("http://x/api/ai-agents-v2/lineage-report?organizationId=org-2&from=2026-12-01&to=2026-12-01&agentId=a9"));
    expect(res.status).toBe(200);
    expect(mocks.getLineageReport).toHaveBeenCalledWith({
      organizationId: "org-1",
      agentId: "a9",
      from: new Date("2026-12-01T03:00:00.000Z"),
      to: new Date("2026-12-02T03:00:00.000Z"),
    });
  });

  it("sem permissão de configuração da IA, nega", async () => {
    mocks.requirePermission.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const { GET } = await import("./route");
    expect((await GET(new Request("http://x"))).status).toBe(403);
    expect(mocks.getLineageReport).not.toHaveBeenCalled();
  });
});
