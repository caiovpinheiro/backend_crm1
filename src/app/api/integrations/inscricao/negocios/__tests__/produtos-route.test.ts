/**
 * Rota `/api/integrations/inscricao/negocios/:dealId/produtos`:
 *   - só Bearer (sem token 401, sessão 401), permissões `deal:view` + `product:view`;
 *   - negócio de outra org 404; CUID ou número público;
 *   - produto com e sem configuração de curso, na ordem em que foi adicionado;
 *   - produto de outra org nunca aparece.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", async () => (await import("@/app/api/integrations/__tests__/harness")).prismaModule);
vi.mock("@/lib/analytics", async () => (await import("@/app/api/integrations/__tests__/harness")).analyticsModule);
vi.mock("@/lib/auth", async () => (await import("@/app/api/integrations/__tests__/harness")).authModule);
vi.mock("@/services/api-tokens", async () => (await import("@/app/api/integrations/__tests__/harness")).apiTokensModule);
vi.mock("@/lib/queue", async () => (await import("@/app/api/integrations/__tests__/harness")).queueModule);
vi.mock("@/lib/api-access-audit", async () => (await import("@/app/api/integrations/__tests__/harness")).auditModule);
vi.mock("@/lib/rate-limit", async () => (await import("@/app/api/integrations/__tests__/harness")).rateLimitModule);
vi.mock("@/lib/authz", async (importOriginal) =>
  (await import("@/app/api/integrations/__tests__/harness")).authzModule(await importOriginal<typeof import("@/lib/authz")>()),
);
vi.mock("@/lib/cache", async (importOriginal) =>
  (await import("@/app/api/integrations/__tests__/harness")).cacheModule(await importOriginal<typeof import("@/lib/cache")>()),
);
vi.mock("@/lib/metrics", () => ({ observeHttpRequest: vi.fn() }));
vi.mock("@/lib/org-rate-limit", () => ({ enforceOrgApiRateLimit: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/rate-limit-reject-log", () => ({ logRateLimitReject: vi.fn() }));
vi.mock("@/lib/api-cost-limit", () => ({ enforceApiCostLimits: vi.fn().mockResolvedValue(null) }));

import {
  request,
  resetWorld,
  TOKEN_A,
  TOKEN_A_SEM_PERMISSAO,
  TOKEN_B,
  USER_A,
  world,
} from "@/app/api/integrations/__tests__/harness";

import { GET } from "../[dealId]/produtos/route";

const BASE = "/api/integrations/inscricao/negocios";
const ctx = (dealId: string) => ({ params: Promise.resolve({ dealId }) });

beforeEach(() => {
  resetWorld();
  world.db.insert(
    "deal",
    { id: "deal-1", organizationId: "org-a", number: 1389, contactId: "contact-1" },
    { id: "deal-vazio", organizationId: "org-a", number: 1390, contactId: "contact-2" },
    { id: "deal-b", organizationId: "org-b", number: 5, contactId: "contact-b" },
  );
  world.db.insert(
    "product",
    { id: "prod-edf", organizationId: "org-a", name: "Educação Física", sku: " 3276 ", kind: "COURSE", isActive: true },
    { id: "prod-kit", organizationId: "org-a", name: "Kit boas-vindas", sku: null, kind: "PHYSICAL", isActive: false },
    { id: "prod-b", organizationId: "org-b", name: "Outro", sku: "x", kind: "COURSE", isActive: true },
  );
  world.db.insert("courseConfig", {
    id: "cfg-1",
    organizationId: "org-a",
    productId: "prod-edf",
    level: "GRADUATION",
    mode: "HYBRID",
    grau: " Licenciatura ",
    semester: 8,
  });
  world.db.insert(
    "dealProduct",
    { id: "dp-2", organizationId: "org-a", dealId: "deal-1", productId: "prod-kit", quantity: "1", createdAt: new Date("2026-12-09T12:00:00Z") },
    { id: "dp-1", organizationId: "org-a", dealId: "deal-1", productId: "prod-edf", quantity: "1", createdAt: new Date("2026-12-09T11:00:00Z") },
    // item apontando para produto de outra org (não deveria existir; nunca aparece)
    { id: "dp-x", organizationId: "org-a", dealId: "deal-1", productId: "prod-b", quantity: "1", createdAt: new Date("2026-12-09T13:00:00Z") },
  );
});

describe("autenticação e permissão", () => {
  it("sem token: 401", async () => {
    const res = await GET(request(`${BASE}/deal-1/produtos`), ctx("deal-1"));
    expect(res.status).toBe(401);
  });

  it("sessão (sem Bearer): 401 bearer_required", async () => {
    world.session = { user: { ...USER_A } };
    const res = await GET(request(`${BASE}/deal-1/produtos`), ctx("deal-1"));
    expect(res.status).toBe(401);
    expect((await res.json()).code).toBe("bearer_required");
  });

  it("sem permissão: 403", async () => {
    const res = await GET(request(`${BASE}/deal-1/produtos`, { token: TOKEN_A_SEM_PERMISSAO }), ctx("deal-1"));
    expect(res.status).toBe(403);
  });

  it("só deal:view (sem product:view): 403", async () => {
    world.permissions.set(USER_A.id, ["deal:view"]);
    const res = await GET(request(`${BASE}/deal-1/produtos`, { token: TOKEN_A }), ctx("deal-1"));
    expect(res.status).toBe(403);
  });
});

describe("GET produtos", () => {
  it("negócio de outra org: 404", async () => {
    const a = await GET(request(`${BASE}/deal-b/produtos`, { token: TOKEN_A }), ctx("deal-b"));
    expect(a.status).toBe(404);
    const b = await GET(request(`${BASE}/deal-1/produtos`, { token: TOKEN_B }), ctx("deal-1"));
    expect(b.status).toBe(404);
  });

  it("aceita o número público e devolve o contrato, na ordem em que foram adicionados", async () => {
    const res = await GET(request(`${BASE}/1389/produtos`, { token: TOKEN_A }), ctx("1389"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dealId).toBe("deal-1");
    expect(body.produtos).toEqual([
      {
        id: "dp-1",
        produtoId: "prod-edf",
        nome: "Educação Física",
        sku: "3276",
        tipo: "COURSE",
        ativo: true,
        quantidade: 1,
        adicionadoEm: "2026-12-09T11:00:00.000Z",
        curso: { nivel: "GRADUATION", modalidade: "HYBRID", grau: "Licenciatura", semestre: 8 },
      },
      {
        id: "dp-2",
        produtoId: "prod-kit",
        nome: "Kit boas-vindas",
        sku: null,
        tipo: "PHYSICAL",
        ativo: false,
        quantidade: 1,
        adicionadoEm: "2026-12-09T12:00:00.000Z",
        curso: null,
      },
    ]);
  });

  it("negócio sem produtos: lista vazia", async () => {
    const res = await GET(request(`${BASE}/deal-vazio/produtos`, { token: TOKEN_A }), ctx("deal-vazio"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dealId: "deal-vazio", produtos: [] });
  });
});
