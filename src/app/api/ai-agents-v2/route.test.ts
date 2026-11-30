/** POST /api/ai-agents-v2 — E0.2: agente nasce desligado; ligar exige versão publicada. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ ok: true, session: { user: { id: "u-1", organizationId: "org-1", isSuperAdmin: false } } }),
  requirePermission: async () => null,
  runInSessionContext: (_s: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/services/ai-v2/ensure-schema", () => ({ ensureV2AgentSchema: async () => undefined }));
vi.mock("@/services/ai-v2/agents", async (orig) => ({
  ...(await orig<typeof import("@/services/ai-v2/agents")>()),
  createV2Agent: mocks.create,
}));

import { POST } from "./route";

const post = (body: unknown) => POST(new Request("http://x/api/ai-agents-v2", { method: "POST", body: JSON.stringify(body) }));

describe("POST /api/ai-agents-v2", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockResolvedValue({ id: "ag", config: {} });
  });

  it("criar já ligado: 400, nada criado", async () => {
    const res = await post({ name: "Bia", preset: "blank", active: true });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("ACTIVE_ON_CREATE_REFUSED");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("criação da tela (nome e modelo) segue e nasce desligada", async () => {
    const res = await post({ name: "Bia", preset: "blank" });
    expect(res.status).toBe(201);
    expect(mocks.create.mock.calls[0][1]).toMatchObject({ name: "Bia", preset: "blank", active: false });
  });
});
