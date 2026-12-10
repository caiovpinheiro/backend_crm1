import { beforeEach, describe, expect, it, vi } from "vitest";

/** P3: a rota de teste da gaveta roda com o mesmo rastro da produção, sem gravar log. */

const mocks = vi.hoisted(() => ({
  requireAuth: vi.fn(),
  requirePermission: vi.fn(async (): Promise<Response | null> => null),
  getV2Agent: vi.fn(),
  simulateV2Turn: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: mocks.requireAuth,
  requirePermission: mocks.requirePermission,
  runInSessionContext: (_s: unknown, fn: () => Promise<Response>) => fn(),
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/services/ai-v2/agents", () => ({ getV2Agent: mocks.getV2Agent }));
vi.mock("@/services/ai-v2/ensure-schema", () => ({ ensureV2AgentSchema: vi.fn(async () => undefined) }));
vi.mock("@/services/ai-v2/model-catalog", () => ({ isModelAvailableForOrg: vi.fn(async () => false) }));
vi.mock("@/services/ai-v2/test-turn", () => ({ simulateV2Turn: mocks.simulateV2Turn }));

import { POST } from "./route";
import { noteV2Fact, peekV2Fact, traceStep, takeV2TraceForLog } from "@/services/ai-v2/trace";

describe("POST /api/ai-agents-v2/[id]/test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAuth.mockResolvedValue({ ok: true, session: { user: { organizationId: "org-1" } } });
    mocks.getV2Agent.mockResolvedValue({ draftConfig: { name: "Agente" }, publishedConfig: null });
  });

  it("o turno simulado roda dentro do rastro: passos e fatos ficam disponíveis", async () => {
    let steps: unknown[] | undefined;
    mocks.simulateV2Turn.mockImplementation(async () => {
      noteV2Fact("verification", { unsupported: ["trecho"] });
      traceStep("verificação", "passo do turno");
      steps = takeV2TraceForLog();
      return { ok: true, seen: peekV2Fact("verification") };
    });
    const res = await POST(new Request("http://t/test", { method: "POST", body: JSON.stringify({ userMessage: "oi" }) }), { params: Promise.resolve({ id: "ag-1" }) });
    const body = await res.json();
    expect(body.seen).toEqual({ unsupported: ["trecho"] });
    expect(steps).toHaveLength(1);
    // Fora da rota, o rastro não vaza.
    expect(peekV2Fact("verification")).toBeUndefined();
  });
});
