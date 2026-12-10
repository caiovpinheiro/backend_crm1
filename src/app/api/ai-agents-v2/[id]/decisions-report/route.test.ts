import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requirePermission: vi.fn(async (): Promise<Response | null> => null),
  getDecisionReport: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: mocks.requireAuth,
  requirePermission: mocks.requirePermission,
  runInSessionContext: (_s: unknown, fn: () => Promise<Response>) => fn(),
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/services/ai-v2/decision-report", () => ({ getDecisionReport: mocks.getDecisionReport }));

const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe("GET /api/ai-agents-v2/[id]/decisions-report", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAuth.mockResolvedValue({ ok: true, session: { user: { id: "u1", organizationId: "org-1" } } });
    mocks.requirePermission.mockResolvedValue(null);
  });

  it("a organização vem da sessão, nunca da URL; agente de outra organização dá 404", async () => {
    mocks.getDecisionReport.mockResolvedValueOnce(null);
    const { GET } = await import("./route");
    const res = await GET(new Request("http://x/api/ai-agents-v2/agente-org-2/decisions-report?organizationId=org-2&from=2026-12-01&to=2026-12-01"), params("agente-org-2"));
    expect(res.status).toBe(404);
    expect(mocks.getDecisionReport).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org-1", agentId: "agente-org-2" }));
  });

  it("devolve o relatório do agente da organização", async () => {
    mocks.getDecisionReport.mockResolvedValueOnce({ agentId: "a1", versions: [] });
    const { GET } = await import("./route");
    const res = await GET(new Request("http://x/api/ai-agents-v2/a1/decisions-report"), params("a1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agentId: "a1", versions: [] });
  });

  it("sem permissão de configuração da IA, nega", async () => {
    mocks.requirePermission.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const { GET } = await import("./route");
    const res = await GET(new Request("http://x"), params("a1"));
    expect(res.status).toBe(403);
    expect(mocks.getDecisionReport).not.toHaveBeenCalled();
  });
});
