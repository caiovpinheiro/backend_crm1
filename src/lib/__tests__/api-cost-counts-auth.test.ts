/**
 * `counts=1` chega à classe de custo pelos DOIS caminhos de autenticação:
 *  - `requireAuth` (auth-helpers): lê o sinal que o middleware grava no
 *    header `x-crm-api-counts` (via `readApiAccessHeaders`, real aqui);
 *  - `authenticateApiRequest` (api-auth): monta os campos à mão a partir da
 *    URL da requisição.
 * O `enforceApiCostLimits` é espiado: o que importa é a classe que chega nele.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    auth: vi.fn(),
    enforce: vi.fn().mockResolvedValue(null),
    headers: new Headers(),
  };
});

vi.mock("next/headers", () => ({ headers: async () => h.headers }));
vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/api-cost-limit", () => ({ enforceApiCostLimits: h.enforce }));
vi.mock("@/lib/org-rate-limit", () => ({ enforceOrgApiRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/rate-limit", () => ({ consumeRateLimit: vi.fn() }));
vi.mock("@/lib/rate-limit-reject-log", () => ({ logRateLimitReject: vi.fn() }));
vi.mock("@/lib/api-public-access", () => ({
  bearerRequiresPublicApiMessage: () => "x",
  isBearerAllowedOnThisProcess: () => true,
}));
vi.mock("@/services/api-tokens", () => ({ validateToken: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    userRoleAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    role: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { authenticateApiRequest } from "@/lib/api-auth";
import { requireAuth } from "@/lib/auth-helpers";
import { clearSessionVersionCacheForTests } from "@/lib/auth/session-version";

const SESSION = {
  user: { id: "u1", organizationId: "org1", isSuperAdmin: false, role: "MEMBER", name: "A", email: "a@x.com" },
};

/** Headers como o middleware os deixa para o handler Node. */
function middlewareHeaders(method: string, path: string, extra: Record<string, string> = {}) {
  h.headers = new Headers({
    "x-crm-api-path": path,
    "x-crm-http-method": method,
    ...extra,
  });
}

const lastClass = () => h.enforce.mock.calls.at(-1)?.[0]?.cls;

beforeEach(() => {
  vi.clearAllMocks();
  h.enforce.mockResolvedValue(null);
  h.auth.mockResolvedValue(SESSION);
  clearSessionVersionCacheForTests();
});

describe("requireAuth (headers do middleware)", () => {
  it("GET /api/conversations com o sinal de counts → report_read", async () => {
    middlewareHeaders("GET", "/api/conversations", { "x-crm-api-counts": "1" });
    const r = await requireAuth();
    expect(r.ok).toBe(true);
    expect(lastClass()).toBe("report_read");
  });

  it("sem o sinal (a lista do inbox) → cached_read", async () => {
    middlewareHeaders("GET", "/api/conversations");
    await requireAuth();
    expect(lastClass()).toBe("cached_read");
  });

  it("o sinal só vale como \"1\"; outro valor no header não conta", async () => {
    middlewareHeaders("GET", "/api/conversations", { "x-crm-api-counts": "true" });
    await requireAuth();
    expect(lastClass()).toBe("cached_read");
  });

  it("o sinal em outra rota não muda a classe (histórico segue pesado, escrita essencial)", async () => {
    middlewareHeaders("GET", "/api/conversations/c1/messages", { "x-crm-api-counts": "1" });
    await requireAuth();
    expect(lastClass()).toBe("heavy_read");
    middlewareHeaders("POST", "/api/conversations", { "x-crm-api-counts": "1" });
    await requireAuth();
    expect(lastClass()).toBe("essential");
  });

  it("rotas de relatório pelo caminho (sem sinal): lista de negócios sem busca, painel", async () => {
    middlewareHeaders("GET", "/api/deals");
    await requireAuth();
    expect(lastClass()).toBe("report_read");
    middlewareHeaders("GET", "/api/painel/service");
    await requireAuth();
    expect(lastClass()).toBe("report_read");
  });

  it("a lista de negócios COM busca (sinal do middleware) é leitura pesada; /api/dashboard/me é leitura comum", async () => {
    middlewareHeaders("GET", "/api/deals", { "x-crm-api-search": "1" });
    await requireAuth();
    expect(lastClass()).toBe("heavy_read");
    middlewareHeaders("GET", "/api/dashboard/me");
    await requireAuth();
    expect(lastClass()).toBe("cached_read");
  });
});

describe("authenticateApiRequest (sessão por cookie, monta os campos à mão)", () => {
  const req = (url: string, method = "GET") => new Request(`https://api.test${url}`, { method });

  it("?counts=1 → report_read; sem ela → cached_read", async () => {
    expect((await authenticateApiRequest(req("/api/conversations?counts=1"))).ok).toBe(true);
    expect(lastClass()).toBe("report_read");
    await authenticateApiRequest(req("/api/conversations?tab=abertas&counts=1&search=ana"));
    expect(lastClass()).toBe("report_read");
    await authenticateApiRequest(req("/api/conversations"));
    expect(lastClass()).toBe("cached_read");
  });

  it("counts com valor diferente de 1 não conta; header forjado na requisição é ignorado", async () => {
    await authenticateApiRequest(req("/api/conversations?counts=0"));
    expect(lastClass()).toBe("cached_read");
    const forged = new Request("https://api.test/api/conversations", {
      headers: { "x-crm-api-counts": "1" },
    });
    await authenticateApiRequest(forged);
    expect(lastClass()).toBe("cached_read");
  });

  it("lista de negócios sem busca é relatório, com busca (`search` ou `q`) é pesada; negócio e escrita não", async () => {
    await authenticateApiRequest(req("/api/deals?search=ana"));
    expect(lastClass()).toBe("heavy_read");
    await authenticateApiRequest(req("/api/deals?q=ana"));
    expect(lastClass()).toBe("heavy_read");
    await authenticateApiRequest(req("/api/deals?search="));
    expect(lastClass()).toBe("report_read"); // busca vazia não conta
    await authenticateApiRequest(req("/api/deals"));
    expect(lastClass()).toBe("report_read");
    await authenticateApiRequest(req("/api/dashboard/me"));
    expect(lastClass()).toBe("cached_read");
    await authenticateApiRequest(req("/api/deals/d1"));
    expect(lastClass()).toBe("heavy_read");
    await authenticateApiRequest(req("/api/deals", "POST"));
    expect(lastClass()).toBe("essential");
  });
});
