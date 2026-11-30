/** PUT /api/ai-agents-v2/:id — E0.2: `config` é recusada; nome, estado e chaves seguem. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ update: vi.fn(), auditSafe: vi.fn(), requirePermission: vi.fn() }));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ ok: true, session: { user: { id: "u-1", organizationId: "org-1", isSuperAdmin: false } } }),
  requirePermission: mocks.requirePermission,
  runInSessionContext: (_s: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/services/ai/knowledge-docs", () => ({ reindexFailedKnowledgeDocs: vi.fn() }));
vi.mock("@/services/ai-v2/ensure-schema", () => ({ ensureV2AgentSchema: async () => undefined }));
vi.mock("@/services/ai-v2/publish-guard", async (orig) => ({
  ...(await orig<typeof import("@/services/ai-v2/publish-guard")>()),
  writeConfigAuditSafe: mocks.auditSafe,
}));
vi.mock("@/services/ai-v2/agents", async (orig) => ({
  ...(await orig<typeof import("@/services/ai-v2/agents")>()),
  updateV2Agent: mocks.update,
}));

import { PUT } from "./route";

const put = (body: unknown) =>
  PUT(new Request("http://x/api/ai-agents-v2/ag", { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id: "ag" }) });

describe("PUT /api/ai-agents-v2/:id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePermission.mockResolvedValue(null);
    mocks.update.mockResolvedValue({ id: "ag", config: { name: "A" } });
  });

  it("com `config`: 400, nada gravado, recusa na trilha", async () => {
    const res = await put({ name: "A", config: { name: "A", tone: "t" } });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("CONFIG_VIA_PUT_REFUSED");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.auditSafe).toHaveBeenCalledWith({}, expect.objectContaining({ agentId: "ag", organizationId: "org-1", userId: "u-1", event: "put_refused" }));
  });

  it("`config: null` também é recusado", async () => {
    expect((await put({ config: null })).status).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("nome, estado e chaves (o que a tela manda) seguem, com o autor", async () => {
    const res = await put({ name: "Bia", active: true });
    expect(res.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith("ag", "org-1", { name: "Bia", active: true }, "u-1");
    expect(mocks.auditSafe).not.toHaveBeenCalled();
  });
});
