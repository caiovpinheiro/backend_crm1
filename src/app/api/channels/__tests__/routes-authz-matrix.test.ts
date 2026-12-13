/**
 * Etapa 1.1 — permissão em TODAS as rotas que criam, editam, conectam,
 * desconectam ou expõem detalhe de canal. Presets reais: Operador (MEMBER)
 * é barrado; Gestor (`settings:channels` + `channel:edit`) e Admin (`*`)
 * passam pelo portão (o que vem depois do portão não é assunto deste teste).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PRESET_PERMISSIONS } from "@/lib/authz/presets";

const h = vi.hoisted(() => ({
  role: "MEMBER" as "ADMIN" | "MANAGER" | "MEMBER",
  touched: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({
    user: { id: "u1", role: h.role, organizationId: "org-a", isSuperAdmin: false, sessionVersion: 0 },
  }),
}));
vi.mock("@/lib/auth/session-version-check", () => ({
  isSessionVersionCurrent: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/api-access-audit", () => ({
  logApiAccessRequireAuthFail: vi.fn(),
  logApiAccessCompleted: vi.fn(),
  shouldLogApiAccessSuccess: vi.fn().mockReturnValue(false),
  resolveResponseStatus: vi.fn().mockReturnValue(200),
  readApiAccessHeaders: vi.fn().mockResolvedValue({ method: "POST", path: "/api/channels" }),
}));
vi.mock("@/lib/api-cost-limit", () => ({ enforceApiCostLimits: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/org-rate-limit", () => ({ enforceOrgApiRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/metrics", () => ({ observeHttpRequest: vi.fn() }));
vi.mock("@/lib/authz", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/authz")>();
  return {
    ...real,
    loadAuthzContext: vi.fn(async () => ({
      userId: "u1",
      organizationId: "org-a",
      isSuperAdmin: false,
      isAdmin: h.role === "ADMIN",
      permissions: new Set(PRESET_PERMISSIONS[h.role]),
    })),
  };
});
// Depois do portão nada deve ser alcançado pelo Operador: qualquer serviço de
// canal chamado marca `touched` e falha.
const boom = () => {
  h.touched();
  throw new Error("alcançou o serviço");
};
vi.mock("@/services/channels", () => new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : boom) }));
vi.mock("@/services/channels-meta-provision", () => ({
  provisionMetaCloudChannel: boom,
  MetaProvisionError: class extends Error {},
}));

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const ctx = { params: Promise.resolve({ id: "ch-1", kind: "identity" }) };
const req = (method: string) =>
  new Request("http://crm.test/api/channels/x", {
    method,
    headers: { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify({ name: "x", code: "c", phoneNumberId: "p", wabaId: "w" }),
  });

const ROUTES: Array<[string, string, () => Promise<Record<string, unknown>>]> = [
  ["POST /channels/manual-cloud", "POST", () => import("../manual-cloud/route")],
  ["POST /channels/embedded-signup", "POST", () => import("../embedded-signup/route")],
  ["POST /channels/instagram/manual", "POST", () => import("../instagram/manual/route")],
  ["POST /channels/meta-messaging/connect", "POST", () => import("../meta-messaging/connect/route")],
  ["GET /channels/instagram/oauth/start", "GET", () => import("../instagram/oauth/start/route")],
  ["POST /channels/meta/webhook-info", "POST", () => import("../meta/webhook-info/route")],
  ["GET /channels/meta/webhook-info", "GET", () => import("../meta/webhook-info/route")],
  ["GET /channels/:id", "GET", () => import("../[id]/route")],
  ["PUT /channels/:id", "PUT", () => import("../[id]/route")],
  ["DELETE /channels/:id", "DELETE", () => import("../[id]/route")],
  ["POST /channels/:id/connect", "POST", () => import("../[id]/connect/route")],
  ["GET /channels/:id/qr", "GET", () => import("../[id]/qr/route")],
  ["POST /channels/:id/disconnect", "POST", () => import("../[id]/disconnect/route")],
  ["GET /channels/:id/webchat-secrets", "GET", () => import("../[id]/webchat-secrets/route")],
  ["POST /channels/:id/webchat-secrets/:kind", "POST", () => import("../[id]/webchat-secrets/[kind]/route")],
  ["GET /channels/:id/meta-health", "GET", () => import("../[id]/meta-health/route")],
];

async function call(load: () => Promise<Record<string, unknown>>, method: string): Promise<Response> {
  const mod = await load();
  return (mod[method] as Handler)(req(method), ctx);
}

beforeEach(() => {
  h.touched.mockReset();
});

describe("rotas de canal — Operador (MEMBER) é barrado antes de qualquer serviço", () => {
  it.each(ROUTES)("%s → 403", async (_name, method, load) => {
    h.role = "MEMBER";
    const res = await call(load, method);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { required?: string }).required).toMatch(/^channel:/);
    expect(h.touched).not.toHaveBeenCalled();
  });
});

describe.each(["MANAGER", "ADMIN"] as const)("rotas de canal — %s passa pelo portão", (role) => {
  it.each(ROUTES)("%s", async (_name, method, load) => {
    h.role = role;
    let res: Response | null = null;
    try {
      res = await call(load, method);
    } catch {
      // passou do portão e chegou ao serviço (mockado para falhar)
    }
    if (res?.status === 403) {
      const body = (await res.json()) as { required?: string };
      expect(body.required ?? "").not.toMatch(/^channel:/);
    }
  });
});
