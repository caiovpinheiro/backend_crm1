import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * E0.7c — "Aprender com conversas": sem `who` no corpo, a busca usa só as
 * falas da equipe. A IA entra só quando pedida (`agent` ou `both`).
 */

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requirePermission: vi.fn(async (): Promise<Response | null> => null),
  startLearnRun: vi.fn(async (_a: unknown): Promise<{ runId: string }> => ({ runId: "run-1" })),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: mocks.requireAuth,
  requirePermission: mocks.requirePermission,
  runInSessionContext: (_s: unknown, fn: () => Promise<Response>) => fn(),
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/services/ai-v2/learn", () => ({
  startLearnRun: mocks.startLearnRun,
  listLearnRuns: vi.fn(async () => []),
  listLearnTabulations: vi.fn(async () => []),
}));

const params = () => ({ params: Promise.resolve({ id: "agent-1" }) });
const post = (body: unknown) => new Request("http://x/api/ai-agents-v2/agent-1/learn", { method: "POST", body: JSON.stringify(body) });
const sentWho = () => (mocks.startLearnRun.mock.calls.at(-1)![0] as { params: { who: string } }).params.who;

describe("POST /api/ai-agents-v2/[id]/learn — de quem se aprende", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAuth.mockResolvedValue({ ok: true, session: { user: { id: "u1", organizationId: "org-1" } } });
    mocks.requirePermission.mockResolvedValue(null);
  });

  it("sem who: só a equipe (padrão mudou de 'both' para 'human')", async () => {
    const { POST } = await import("./route");
    const res = await POST(post({ topic: "segunda via de boleto" }), params());
    expect(res.status).toBe(202);
    expect(sentWho()).toBe("human");
  });

  it("who desconhecido: também só a equipe", async () => {
    const { POST } = await import("./route");
    await POST(post({ topic: "segunda via de boleto", who: "todos" }), params());
    expect(sentWho()).toBe("human");
  });

  it("pedido explícito continua valendo: both, agent e human", async () => {
    const { POST } = await import("./route");
    for (const who of ["both", "agent", "human"]) {
      await POST(post({ topic: "segunda via de boleto", who }), params());
      expect(sentWho()).toBe(who);
    }
  });
});
