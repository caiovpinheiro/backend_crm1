import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * E0.7d — GET de uma revisão: cada sugestão que tocaria campo protegido vem
 * com `protegidos` e `aplicavel: false`, conferida contra a configuração de
 * hoje (vale para revisão gravada antes da lista ampliada).
 */

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requirePermission: vi.fn(async (): Promise<Response | null> => null),
  getConfigReview: vi.fn(),
  currentReviewConfig: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: mocks.requireAuth,
  requirePermission: mocks.requirePermission,
  runInSessionContext: (_s: unknown, fn: () => Promise<Response>) => fn(),
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/services/ai-v2/config-review", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai-v2/config-review")>()),
  getConfigReview: mocks.getConfigReview,
  currentReviewConfig: mocks.currentReviewConfig,
}));

const run = {
  id: "run-1", status: "done", params: {}, resumo: "r", error: null, costUsd: 0, createdAt: "", finishedAt: null, configHash: null, descartadas: 0,
  suggestions: [
    { id: "S01", titulo: "Guarda", gravidade: "media", area: "", problema: "", evidencia: "", correcao: "", aplicavel: true, alteracoes: [{ path: "allowedDomains", op: "add", value: "a.test", before: [] }] },
    { id: "S02", titulo: "Livre", gravidade: "media", area: "", problema: "", evidencia: "", correcao: "", aplicavel: true, alteracoes: [{ path: "tone", op: "set", value: "Direto", before: "Cordial" }] },
  ],
};

describe("GET /api/ai-agents-v2/[id]/review/[runId] (E0.7d)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAuth.mockResolvedValue({ ok: true, session: { user: { id: "u1", organizationId: "org-1" } } });
    mocks.getConfigReview.mockResolvedValue(structuredClone(run));
    mocks.currentReviewConfig.mockResolvedValue({ name: "Agente", tone: "Cordial", allowedDomains: [] });
  });

  it("marca a sugestão protegida e deixa a livre como estava", async () => {
    const { GET } = await import("./route");
    const res = await GET(new Request("http://x"), { params: Promise.resolve({ id: "agent-1", runId: "run-1" }) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { run: { suggestions: Array<Record<string, unknown>> } };
    expect(body.run.suggestions[0]).toMatchObject({ id: "S01", aplicavel: false, protegidos: ["allowedDomains"], erro: expect.stringMatching(/edição manual.*publicação/) });
    expect(body.run.suggestions[1]).toMatchObject({ id: "S02", aplicavel: true });
    expect(body.run.suggestions[1].protegidos).toBeUndefined();
    expect(mocks.currentReviewConfig).toHaveBeenCalledWith("org-1", "agent-1");
  });
});
