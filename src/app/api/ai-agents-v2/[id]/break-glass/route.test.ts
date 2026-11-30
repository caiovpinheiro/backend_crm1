/** POST /api/ai-agents-v2/:id/break-glass — permissão separada, motivo, validade, trilha e alerta. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ requirePermission: vi.fn(), open: vi.fn(), logAudit: vi.fn(), alert: vi.fn() }));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ ok: true, session: { user: { id: "u-1", organizationId: "org-1", isSuperAdmin: false, email: "a@b.c" } } }),
  requirePermission: mocks.requirePermission,
  runInSessionContext: (_s: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/audit/log", () => ({ logAudit: mocks.logAudit }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/services/ai-v2/ensure-schema", () => ({ ensureV2AgentSchema: async () => undefined }));
vi.mock("@/services/ai-v2/publish-guard", async (orig) => ({
  ...(await orig<typeof import("@/services/ai-v2/publish-guard")>()),
  openPublishBreakGlass: mocks.open,
  alertBreakGlass: mocks.alert,
}));

import { POST } from "./route";

const post = (body: unknown) =>
  POST(new Request("http://x/api/ai-agents-v2/ag/break-glass", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: "ag" }) });
const BODY = { category: "destino_removido", note: "conversas sem resposta desde 9h" };

describe("POST /api/ai-agents-v2/:id/break-glass", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePermission.mockResolvedValue(null);
    mocks.open.mockResolvedValue({ grantId: "g1", expiresAt: new Date("2026-11-30T12:30:00Z") });
  });

  it("sem a permissão de quebra de vidro: 403, nada aberto", async () => {
    mocks.requirePermission.mockImplementation(async (_u: unknown, key: string) =>
      key === "ai_agent:publish_break_glass" ? new Response(JSON.stringify({ message: "Acesso negado.", required: key }), { status: 403 }) : null,
    );
    const res = await post(BODY);
    expect(res.status).toBe(403);
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("sem categoria, com dado pessoal ou com validade acima do teto: 400", async () => {
    expect((await post({ note: "urgente" })).status).toBe(400);
    expect((await post({ ...BODY, note: "cliente 11 98765-4321" })).status).toBe(400);
    expect((await post({ ...BODY, minutes: 120 })).status).toBe(400);
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("abre com validade padrão, grava auditoria central e alerta", async () => {
    const res = await post(BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ grantId: "g1", expiresAt: "2026-11-30T12:30:00.000Z", minutes: 30 });
    expect(mocks.open).toHaveBeenCalledWith({ organizationId: "org-1", agentId: "ag", userId: "u-1", category: "destino_removido", note: "conversas sem resposta desde 9h", minutes: 30 });
    expect(mocks.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "publish_break_glass_open", entityId: "ag", organizationId: "org-1", actorId: "u-1" }));
    expect(mocks.alert).toHaveBeenCalledWith("open", expect.objectContaining({ grantId: "g1" }));
  });

  it("agente fora da organização: 404", async () => {
    mocks.open.mockRejectedValue(new Error("Agente não encontrado."));
    expect((await post(BODY)).status).toBe(404);
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });
});
