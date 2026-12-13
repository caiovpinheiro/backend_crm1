/**
 * Etapa 1 / B2 — `POST /api/channels` exige `channel:create` ou
 * `settings:channels`. Antes bastava sessão: qualquer operador conectava
 * canal novo na org. Os presets reais decidem: ADMIN (`*`) e Gestor
 * (`settings:channels`) continuam criando; Operador não.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PRESET_PERMISSIONS } from "@/lib/authz/presets";

const h = vi.hoisted(() => ({
  role: "MEMBER" as "ADMIN" | "MANAGER" | "MEMBER",
  createChannel: vi.fn(),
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
vi.mock("@/services/channels", () => ({
  createChannel: h.createChannel,
  getChannels: vi.fn(),
  withWebchatDefaults: vi.fn(async (c: unknown) => c),
}));

import { POST } from "../route";

const req = () =>
  new Request("http://crm.test/api/channels", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Novo", type: "WHATSAPP", provider: "META_CLOUD_API" }),
  });

beforeEach(() => {
  h.createChannel.mockReset();
  h.createChannel.mockResolvedValue({ id: "ch1" });
});

describe("POST /api/channels — autorização", () => {
  it("Operador (MEMBER) → 403, canal não é criado", async () => {
    h.role = "MEMBER";
    const res = await POST(req());
    expect(res.status).toBe(403);
    expect(h.createChannel).not.toHaveBeenCalled();
  });

  it("Gestor (settings:channels) continua criando", async () => {
    h.role = "MANAGER";
    const res = await POST(req());
    expect(res.status).toBe(201);
    expect(h.createChannel).toHaveBeenCalledTimes(1);
  });

  it("ADMIN continua criando", async () => {
    h.role = "ADMIN";
    const res = await POST(req());
    expect(res.status).toBe(201);
  });
});
