/**
 * Os relatórios passam pela proteção de sobrecarga e pela cota de relatório.
 *
 * Estes cinco GET usavam `auth()` puro, e só `requireAuth` e
 * `authenticateApiRequest` chamam `enforceApiCostLimits` — então a regra de
 * `/api/analytics/**` e `/api/reports/**` nunca valia para eles (um deles
 * carrega até 200 mil mensagens). Aqui o handler real de cada rota roda com o
 * limitador e a guarda de sobrecarga REAIS (nada de `enforceApiCostLimits`
 * espiado): se alguém voltar para `auth()` puro, o 503/429 deixa de sair e o
 * teste falha. Também confere que, recusado, o trabalho pesado nem começa.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    auth: vi.fn(),
    headers: new Headers(),
    getSalesForecast: vi.fn(),
    getTeamPerformance: vi.fn(),
    aggregateMetaPricing: vi.fn(),
    getLastPricingSyncAt: vi.fn(),
    db: {
      stageFindMany: vi.fn(),
      dealFindMany: vi.fn(),
      messageCount: vi.fn(),
      messageFindMany: vi.fn(),
      templateConfigFindMany: vi.fn(),
      phoneChangeCount: vi.fn(),
      phoneChangeFindMany: vi.fn(),
    },
  };
});

vi.mock("next/headers", () => ({ headers: async () => h.headers }));
vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
}));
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
vi.mock("@/lib/prisma", () => ({
  prisma: {
    stage: { findMany: h.db.stageFindMany },
    deal: { findMany: h.db.dealFindMany },
    message: { count: h.db.messageCount, findMany: h.db.messageFindMany },
    whatsAppTemplateConfig: { findMany: h.db.templateConfigFindMany },
    contactPhoneChange: { count: h.db.phoneChangeCount, findMany: h.db.phoneChangeFindMany },
  },
}));
vi.mock("@/services/analytics", () => ({
  getSalesForecast: h.getSalesForecast,
  getTeamPerformance: h.getTeamPerformance,
}));
vi.mock("@/services/meta-pricing-sync", () => ({
  aggregateMetaPricing: h.aggregateMetaPricing,
  getLastPricingSyncAt: h.getLastPricingSyncAt,
}));

import { GET as forecast } from "@/app/api/analytics/forecast/route";
import { GET as stageRanking } from "@/app/api/analytics/stage-ranking/route";
import { GET as team } from "@/app/api/analytics/team/route";
import { GET as messaging } from "@/app/api/reports/messaging/route";
import { GET as phoneChanges } from "@/app/api/reports/phone-changes/route";
import { resetApiCostLimitForTests } from "@/lib/api-cost-limit";
import { clearSessionVersionCacheForTests } from "@/lib/auth/session-version";
import { OverloadGuard, getOverloadConfig, setOverloadGuardForTests } from "@/lib/overload-guard";

const SESSION = {
  user: { id: "u1", organizationId: "org1", isSuperAdmin: false, role: "MEMBER", name: "A", email: "a@x.com" },
};

type Route = {
  name: string;
  path: string;
  query: string;
  handler: (req: Request) => Promise<Response>;
  /** O trabalho que a recusa tem de evitar. */
  work: () => ReturnType<typeof vi.fn>;
};

const ROUTES: Route[] = [
  { name: "analytics/forecast", path: "/api/analytics/forecast", query: "", handler: forecast, work: () => h.getSalesForecast },
  { name: "analytics/team", path: "/api/analytics/team", query: "", handler: team, work: () => h.getTeamPerformance },
  {
    name: "analytics/stage-ranking",
    path: "/api/analytics/stage-ranking",
    query: "?pipelineId=p1",
    handler: stageRanking,
    work: () => h.db.stageFindMany,
  },
  { name: "reports/messaging", path: "/api/reports/messaging", query: "", handler: messaging, work: () => h.db.messageCount },
  {
    name: "reports/phone-changes",
    path: "/api/reports/phone-changes",
    query: "",
    handler: phoneChanges,
    work: () => h.db.phoneChangeCount,
  },
];

// O ambiente de teste desliga o limitador por cota; aqui ele precisa valer.
const ENV_KEYS = [
  "API_COST_LIMIT_DISABLED",
  "API_COST_CACHED_READ_PER_MIN",
  "SESSION_RATE_LIMIT_RPM",
  "API_COST_REPORT_CAPACITY",
  "API_COST_REPORT_REFILL_PER_SEC",
] as const;
const savedEnv: Record<string, string | undefined> = {};

let clock = 0;
let p99 = 0;
let guard: OverloadGuard;

/** Headers como o middleware os deixa para o handler Node. */
function asMiddleware(path: string) {
  h.headers = new Headers({ "x-crm-api-path": path, "x-crm-http-method": "GET" });
}

function request(route: Route): Request {
  return new Request(`https://api.test${route.path}${route.query}`);
}

/** Sobe a guarda de sobrecarga (event loop) ao nível 1: 503 para relatório. */
function overloadToLevel1() {
  p99 = 250;
  clock += 2_000;
  guard.tick();
  expect(guard.snapshot().level).toBe(1);
}

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  vi.clearAllMocks();
  clock = 1_000_000;
  p99 = 20;
  h.auth.mockResolvedValue(SESSION);
  h.getSalesForecast.mockResolvedValue({ ok: true });
  h.getTeamPerformance.mockResolvedValue({ ok: true });
  h.aggregateMetaPricing.mockResolvedValue({});
  h.getLastPricingSyncAt.mockResolvedValue(null);
  h.db.stageFindMany.mockResolvedValue([]);
  h.db.dealFindMany.mockResolvedValue([]);
  h.db.messageCount.mockResolvedValue(0);
  h.db.messageFindMany.mockResolvedValue([]);
  h.db.templateConfigFindMany.mockResolvedValue([]);
  h.db.phoneChangeCount.mockResolvedValue(0);
  h.db.phoneChangeFindMany.mockResolvedValue([]);
  clearSessionVersionCacheForTests();
  guard = new OverloadGuard(
    () => ({ p50Ms: p99 / 4, p99Ms: p99 }),
    () => clock,
    () => getOverloadConfig({}),
  );
  setOverloadGuardForTests(guard);
  resetApiCostLimitForTests({ redis: null, now: () => clock, emit: () => undefined });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  setOverloadGuardForTests(null);
  resetApiCostLimitForTests();
});

describe.each(ROUTES)("$name (GET)", (route) => {
  it("sem sobrecarga atende normalmente (controle: a recusa vem da proteção, não do teste)", async () => {
    asMiddleware(route.path);
    const res = await route.handler(request(route));
    expect(res.status).not.toBe(503);
    expect(res.status).not.toBe(429);
    expect(route.work()).toHaveBeenCalled();
  });

  it("com o servidor sobrecarregado devolve 503 OVERLOADED (classe report_read) e não começa o trabalho", async () => {
    overloadToLevel1();
    asMiddleware(route.path);
    const res = await route.handler(request(route));
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("5");
    expect(await res.json()).toMatchObject({ code: "OVERLOADED", class: "report_read" });
    expect(route.work()).not.toHaveBeenCalled();
  });

  it("estourada a cota de relatório devolve 429 RATE_LIMITED (classe report_read) e não começa o trabalho", async () => {
    process.env.API_COST_REPORT_CAPACITY = "1";
    process.env.API_COST_REPORT_REFILL_PER_SEC = "0.01";
    asMiddleware(route.path);
    const first = await route.handler(request(route));
    expect(first.status).not.toBe(429);
    route.work().mockClear();
    asMiddleware(route.path); // outra requisição = outro objeto de headers (a cobrança é uma por requisição)
    const second = await route.handler(request(route));
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ code: "RATE_LIMITED", class: "report_read" });
    expect(route.work()).not.toHaveBeenCalled();
  });

  it("sem sessão continua 401 (a proteção não troca a autenticação)", async () => {
    h.auth.mockResolvedValue(null);
    asMiddleware(route.path);
    const res = await route.handler(request(route));
    expect(res.status).toBe(401);
    expect(route.work()).not.toHaveBeenCalled();
  });
});

describe("a cota de relatório é uma só para os relatórios do mesmo usuário", () => {
  it("gastar a cota num relatório recusa os outros — e não encosta no que não é relatório", async () => {
    process.env.API_COST_REPORT_CAPACITY = "2";
    process.env.API_COST_REPORT_REFILL_PER_SEC = "0.01";
    for (const route of ROUTES.slice(0, 2)) {
      asMiddleware(route.path);
      expect((await route.handler(request(route))).status).not.toBe(429);
    }
    for (const route of ROUTES.slice(2)) {
      asMiddleware(route.path);
      expect((await route.handler(request(route))).status).toBe(429);
    }
  });
});
