/**
 * GET /api/health/deploy-integrity: só com HEALTH_TOKEN ou super-admin; a
 * resposta traz SHAs e estados, nunca valor de variável de ambiente.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SHA = "f4fd2c96ef23aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OLD = "2b5f61d2aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), instances: [] as unknown[] }));

vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("ioredis", () => ({
  default: class {
    status = "ready";
    on() {
      return this;
    }
    connect() {
      return Promise.resolve();
    }
    set() {
      return Promise.resolve("OK");
    }
    del() {
      return Promise.resolve(1);
    }
    zadd() {
      return Promise.resolve(1);
    }
    zrem() {
      return Promise.resolve(1);
    }
    zremrangebyscore() {
      return Promise.resolve(0);
    }
    zrangebyscore() {
      return Promise.resolve(mocks.instances.map((_, i) => `deploy-integrity:hb:k${i}`));
    }
    mget() {
      return Promise.resolve(mocks.instances.map((v) => JSON.stringify(v)));
    }
    disconnect() {}
  },
}));

import { resetRuntimeHeartbeatForTests } from "@/lib/deploy-integrity/heartbeat";

import { GET } from "./route";

const saved = { ...process.env };

function req(headers: Record<string, string> = {}, qs = ""): Request {
  return new Request(`https://api.bwipo.com/api/health/deploy-integrity${qs}`, { headers });
}
function live(appMode: string, gitSha: string, id = "h:1") {
  const now = new Date().toISOString();
  // Já renovou o sinal (uptime > 25 s): conta como instância assentada.
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  return { appMode, gitSha, instanceId: id, startedAt, lastSeenAt: now };
}

beforeEach(() => {
  process.env.REDIS_URL = "redis://localhost:6379";
  process.env.HEALTH_TOKEN = "token-de-teste";
  process.env.GIT_SHA = SHA;
  process.env.DATABASE_URL = "postgres://usuario:SENHA-SECRETA-123@db/crm";
  process.env.RUNTIME_HEARTBEAT = "0";
  mocks.auth.mockResolvedValue(null);
  mocks.instances = [];
  resetRuntimeHeartbeatForTests();
});
afterEach(() => {
  process.env = { ...saved };
  vi.clearAllMocks();
});

describe("GET /api/health/deploy-integrity", () => {
  it("sem credencial: 401 e nenhum dado", async () => {
    const res = await GET(req());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("token errado: 401", async () => {
    const res = await GET(req({ "x-health-token": "outro" }));
    expect(res.status).toBe(401);
  });

  it("com token: relatório por serviço, workers velhos acusados", async () => {
    mocks.instances = [live("api", SHA), live("worker-campaigns", OLD), live("worker-distribution", SHA)];
    const res = await GET(req({ "x-health-token": "token-de-teste" }, `?expected=${SHA}`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.expectedSource).toBe("param");
    expect(body.ok).toBe(false);
    const byName = Object.fromEntries(body.services.map((s: { name: string; state: string }) => [s.name, s.state]));
    expect(byName["worker-campaigns"]).toBe("DIVERGENTE");
    expect(byName["worker-distribution"]).toBe("OK");
    expect(byName["worker-leads"]).toBe("SEM_SINAL");
    // serviços do manifesto aparecem mesmo sem nenhum sinal
    expect(body.services.length).toBe(11);
  });

  it("env=dev cobra só os serviços obrigatórios do DEV", async () => {
    mocks.instances = [live("api", SHA)];
    const res = await GET(req({ "x-health-token": "token-de-teste" }, `?expected=${SHA}&env=dev`));
    const body = await res.json();
    expect(body.env).toBe("dev");
    const names = body.services.map((s: { name: string }) => s.name);
    expect(names).not.toContain("api-public");
    expect(names).not.toContain("worker-distribution");
    expect(names).not.toContain("crm-mcp");
    expect(names).toContain("worker-campaigns");
    const prod = await (await GET(req({ "x-health-token": "token-de-teste" }, `?expected=${SHA}&env=prod`))).json();
    expect(prod.services.length).toBe(11);
  });

  it("sem ?expected usa o SHA da própria API e diz isso", async () => {
    const res = await GET(req({ authorization: "Bearer token-de-teste" }));
    const body = await res.json();
    expect(body.expectedSource).toBe("api-self");
    expect(body.expectedSha).toBe(SHA);
  });

  it("super-admin com sessão também acessa", async () => {
    mocks.auth.mockResolvedValue({ user: { isSuperAdmin: true } });
    const res = await GET(req({ cookie: "authjs.session-token=x" }));
    expect(res.status).toBe(200);
  });

  it("a resposta não contém valor de variável de ambiente", async () => {
    mocks.instances = [live("api", SHA)];
    const res = await GET(req({ "x-health-token": "token-de-teste" }));
    const text = await res.text();
    expect(text).not.toContain("SENHA-SECRETA-123");
    expect(text).not.toContain("token-de-teste");
    expect(text).not.toContain("redis://");
  });

  it("sem REDIS_URL: 503", async () => {
    delete process.env.REDIS_URL;
    const res = await GET(req({ "x-health-token": "token-de-teste" }));
    expect(res.status).toBe(503);
  });
});
