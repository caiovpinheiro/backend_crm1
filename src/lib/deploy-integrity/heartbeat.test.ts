import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  HEARTBEAT_INDEX_KEY,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_KEY_PREFIX,
  HEARTBEAT_TTL_SEC,
  buildInstanceRecord,
  heartbeatEnabled,
  normalizeGitSha,
  parseInstance,
  readFleetSignals,
  readRuntimeInstances,
  resetRuntimeHeartbeatForTests,
  startRuntimeHeartbeat,
  stopRuntimeHeartbeat,
  type HeartbeatRedis,
} from "./heartbeat";

class FakeRedis implements HeartbeatRedis {
  store = new Map<string, { value: string; ttl: number }>();
  fail = false;
  async set(key: string, value: string, _mode: "EX", ttl: number) {
    if (this.fail) throw new Error("redis fora");
    this.store.set(key, { value, ttl });
    return "OK";
  }
  async del(key: string) {
    this.store.delete(key);
    return 1;
  }
  index = new Map<string, number>();
  scanCalls = 0;
  async zadd(_k: string, score: number, member: string) {
    this.index.set(member, score);
    return 1;
  }
  async zrem(_k: string, member: string) {
    this.index.delete(member);
    return 1;
  }
  async zremrangebyscore(_k: string, _min: string | number, max: string | number) {
    for (const [m, sc] of this.index) if (sc <= Number(max)) this.index.delete(m);
    return 0;
  }
  async zrangebyscore(_k: string, min: string | number, _max: string | number) {
    return [...this.index].filter(([, sc]) => sc >= Number(min)).map(([m]) => m);
  }
  async scan() {
    this.scanCalls += 1;
    return ["0", []] as [string, string[]];
  }
  async mget(...keys: string[]) {
    return keys.map((k) => this.store.get(k)?.value ?? null);
  }
}

const SHA = "f4fd2c96ef23aaaaaaaaaaaaaaaaaaaaaaaaaaaa";

beforeEach(() => {
  vi.useFakeTimers();
  resetRuntimeHeartbeatForTests();
});
afterEach(() => {
  resetRuntimeHeartbeatForTests();
  vi.useRealTimers();
});

describe("sinal de vida", () => {
  it("declara no boot, renova a cada 30 s e apaga no shutdown", async () => {
    const redis = new FakeRedis();
    expect(
      startRuntimeHeartbeat({ appMode: "worker-campaigns", redis, env: { GIT_SHA: SHA } }),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(redis.store.size).toBe(1);
    const [key, entry] = [...redis.store.entries()][0];
    expect(key.startsWith(`${HEARTBEAT_KEY_PREFIX}worker-campaigns:`)).toBe(true);
    expect(entry.ttl).toBe(HEARTBEAT_TTL_SEC);
    const first = parseInstance(entry.value)!;
    expect(first.gitSha).toBe(SHA);
    expect(first.appMode).toBe("worker-campaigns");

    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    const second = parseInstance(redis.store.get(key)!.value)!;
    expect(Date.parse(second.lastSeenAt)).toBeGreaterThan(Date.parse(first.lastSeenAt));
    expect(second.startedAt).toBe(first.startedAt);

    expect(redis.index.has(key)).toBe(true);
    await stopRuntimeHeartbeat();
    expect(redis.store.size).toBe(0);
    expect(redis.index.size).toBe(0);
  });

  it("é idempotente: segunda chamada não cria outro timer nem outra chave", async () => {
    const redis = new FakeRedis();
    startRuntimeHeartbeat({ appMode: "api", redis, env: { GIT_SHA: SHA } });
    startRuntimeHeartbeat({ appMode: "api", redis, env: { GIT_SHA: SHA } });
    await vi.advanceTimersByTimeAsync(1);
    expect(redis.store.size).toBe(1);
  });

  it("RUNTIME_HEARTBEAT=0 desliga", () => {
    expect(heartbeatEnabled({ RUNTIME_HEARTBEAT: "0" })).toBe(false);
    expect(heartbeatEnabled({})).toBe(true);
    const redis = new FakeRedis();
    expect(
      startRuntimeHeartbeat({ appMode: "api", redis, env: { RUNTIME_HEARTBEAT: "0", GIT_SHA: SHA } }),
    ).toBe(false);
    expect(redis.store.size).toBe(0);
  });

  it("sem REDIS_URL não faz nada e não lança", () => {
    const prev = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
      expect(startRuntimeHeartbeat({ appMode: "api", env: {} })).toBe(false);
    } finally {
      if (prev !== undefined) process.env.REDIS_URL = prev;
    }
  });

  it("Redis fora do ar não derruba o processo e volta no ciclo seguinte", async () => {
    const redis = new FakeRedis();
    redis.fail = true;
    startRuntimeHeartbeat({ appMode: "worker-etl", redis, env: { GIT_SHA: SHA } });
    await vi.advanceTimersByTimeAsync(1);
    expect(redis.store.size).toBe(0);
    redis.fail = false;
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(redis.store.size).toBe(1);
  });

  it("não grava credencial: o registro tem só modo, SHA, host e horários", () => {
    const rec = buildInstanceRecord({
      appMode: "api",
      startedAt: new Date(0),
      now: new Date(1000),
      env: { GIT_SHA: SHA, DATABASE_URL: "postgres://u:senha@h/db", REDIS_URL: "redis://:x@h" },
      host: "abc",
      pid: 7,
      boot: "b00t",
    });
    expect(Object.keys(rec).sort()).toEqual(["appMode", "gitSha", "instanceId", "lastSeenAt", "startedAt"]);
    expect(JSON.stringify(rec)).not.toContain("senha");
    expect(rec.instanceId).toBe("abc:7:b00t");
  });
});

describe("identidade da instância", () => {
  it("dois boots com o mesmo host e PID geram instâncias e chaves distintas", async () => {
    const mk = () =>
      buildInstanceRecord({ appMode: "worker-etl", startedAt: new Date(0), now: new Date(0), env: { GIT_SHA: SHA }, host: "worker-etl", pid: 1 });
    const a = mk();
    const b = mk();
    expect(a.instanceId).not.toBe(b.instanceId);
    expect(a.instanceId.startsWith("worker-etl:1:")).toBe(true);
  });
});

describe("leitura", () => {
  it("lista só registros válidos e ignora lixo", async () => {
    const redis = new FakeRedis();
    redis.store.set(`${HEARTBEAT_KEY_PREFIX}api:a`, {
      value: JSON.stringify({ appMode: "api", gitSha: SHA, instanceId: "a", startedAt: "2026-01-01T00:00:00Z", lastSeenAt: "2026-01-01T00:00:10Z" }),
      ttl: 90,
    });
    redis.store.set(`${HEARTBEAT_KEY_PREFIX}api:b`, { value: "{nao é json", ttl: 90 });
    redis.index.set(`${HEARTBEAT_KEY_PREFIX}api:a`, Date.now());
    redis.index.set(`${HEARTBEAT_KEY_PREFIX}api:b`, Date.now());
    redis.index.set(`${HEARTBEAT_KEY_PREFIX}api:expirada`, Date.now());
    const list = await readRuntimeInstances(redis);
    expect(list).toHaveLength(1);
    expect(list[0].gitSha).toBe(SHA);
  });

  it("acha os 11 serviços com 200 mil outras chaves no Redis, sem varrer", async () => {
    vi.useRealTimers();
    const redis = new FakeRedis();
    for (let i = 0; i < 200_000; i++) redis.store.set(`outbound-guard:${i}`, { value: "1", ttl: 60 });
    const modes = ["api","api-public","mcp","worker-whatsapp","worker-meta-webhook","worker-automations","worker-leads","worker-etl","worker-baileys","worker-distribution","worker-campaigns"];
    for (const m of modes) {
      const k = `${HEARTBEAT_KEY_PREFIX}${m}:h:1:x`;
      redis.store.set(k, { value: JSON.stringify({ appMode: m, gitSha: SHA, instanceId: "h:1:x", startedAt: "2026-01-01T00:00:00Z", lastSeenAt: "2026-01-01T00:00:10Z" }), ttl: 90 });
      redis.index.set(k, Date.now());
    }
    const list = await readRuntimeInstances(redis);
    expect(list).toHaveLength(11);
    expect(redis.scanCalls).toBe(0);
    expect(HEARTBEAT_INDEX_KEY.startsWith(HEARTBEAT_KEY_PREFIX)).toBe(false);
  });

  it("conta boots por modo no índice, inclusive os que já expiraram", async () => {
    vi.useRealTimers();
    const redis = new FakeRedis();
    for (const id of ["a", "b", "c"]) redis.index.set(`${HEARTBEAT_KEY_PREFIX}worker-etl:${id}`, Date.now() - 200_000);
    const k = `${HEARTBEAT_KEY_PREFIX}api:vivo`;
    redis.index.set(k, Date.now());
    redis.store.set(k, { value: JSON.stringify({ appMode: "api", gitSha: SHA, instanceId: "vivo", startedAt: "2026-01-01T00:00:00Z", lastSeenAt: "2026-01-01T00:00:10Z" }), ttl: 90 });
    redis.index.set(`${HEARTBEAT_KEY_PREFIX}worker-etl:velho`, Date.now() - 11 * 60_000); // fora da janela
    const sig = await readFleetSignals(redis);
    expect(sig.bootsByMode).toEqual({ "worker-etl": 3, api: 1 });
    expect(sig.instances).toHaveLength(1);
  });

  it("estado em globalThis: o módulo carregado duas vezes no processo declara uma instância só", async () => {
    const redis = new FakeRedis();
    expect(startRuntimeHeartbeat({ appMode: "api", redis, env: { GIT_SHA: SHA } })).toBe(true);
    vi.resetModules();
    const second = await import("./heartbeat");
    expect(second.startRuntimeHeartbeat({ appMode: "api", redis, env: { GIT_SHA: SHA } })).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(redis.store.size).toBe(1);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    expect(redis.store.size).toBe(1);
    await second.stopRuntimeHeartbeat();
    expect(redis.store.size).toBe(0);
    expect(redis.index.size).toBe(0);
  });

  it("encerramento no meio de uma batida em andamento não deixa chave fantasma", async () => {
    class SlowRedis extends FakeRedis {
      release: (() => void) | null = null;
      async set(key: string, value: string, mode: "EX", ttl: number) {
        await new Promise<void>((res) => {
          this.release = res;
        });
        return super.set(key, value, mode, ttl);
      }
    }
    const redis = new SlowRedis();
    startRuntimeHeartbeat({ appMode: "api", redis, env: { GIT_SHA: SHA } });
    await vi.advanceTimersByTimeAsync(1); // batida parada dentro do SET
    const stopping = stopRuntimeHeartbeat();
    redis.release?.(); // o SET termina depois do encerramento
    await stopping;
    await vi.advanceTimersByTimeAsync(10);
    expect(redis.store.size).toBe(0);
    expect(redis.index.size).toBe(0);
  });

  it("encerramento espera o desfazer da batida em voo ANTES de desconectar", async () => {
    const events: string[] = [];
    class SlowRedis extends FakeRedis {
      status = "ready";
      release: (() => void) | null = null;
      disconnected = false;
      async set(key: string, value: string, mode: "EX", ttl: number) {
        await new Promise<void>((res) => {
          this.release = res;
        });
        return super.set(key, value, mode, ttl);
      }
      async zadd(k: string, score: number, member: string) {
        // a batida ainda escreve no índice depois que o encerramento começou
        await new Promise((res) => setTimeout(res, 100));
        return super.zadd(k, score, member);
      }
      async del(key: string) {
        // desfaz lento: o disconnect não pode passar na frente
        await new Promise((res) => setTimeout(res, 50));
        if (this.disconnected) throw new Error("conexão fechada");
        events.push("del");
        return super.del(key);
      }
      async zrem(k: string, member: string) {
        await new Promise((res) => setTimeout(res, 50));
        if (this.disconnected) throw new Error("conexão fechada");
        events.push("zrem");
        return super.zrem(k, member);
      }
      disconnect() {
        events.push("disconnect");
        this.disconnected = true;
      }
    }
    const redis = new SlowRedis();
    startRuntimeHeartbeat({ appMode: "api", redis, ownsRedis: true, env: { GIT_SHA: SHA } });
    await vi.advanceTimersByTimeAsync(1); // batida parada dentro do SET
    const stopping = stopRuntimeHeartbeat();
    redis.release?.();
    await vi.advanceTimersByTimeAsync(500);
    await stopping;
    expect(redis.store.size).toBe(0);
    expect(redis.index.size).toBe(0);
    expect(events[events.length - 1]).toBe("disconnect");
    expect(events.filter((e) => e !== "disconnect").length).toBeGreaterThanOrEqual(2);
  });

  it("batida em voo travada não segura o encerramento além do teto", async () => {
    class StuckRedis extends FakeRedis {
      status = "ready";
      disconnected = false;
      async set(): Promise<string> {
        return new Promise(() => {});
      }
      disconnect() {
        this.disconnected = true;
      }
    }
    const redis = new StuckRedis();
    startRuntimeHeartbeat({ appMode: "api", redis, ownsRedis: true, env: { GIT_SHA: SHA } });
    await vi.advanceTimersByTimeAsync(1);
    const stopping = stopRuntimeHeartbeat();
    await vi.advanceTimersByTimeAsync(5_000);
    await stopping;
    expect(redis.disconnected).toBe(true);
  });

  it("normalizeGitSha rejeita unknown e lixo", () => {
    expect(normalizeGitSha("unknown")).toBeNull();
    expect(normalizeGitSha("")).toBeNull();
    expect(normalizeGitSha("xyz")).toBeNull();
    expect(normalizeGitSha(SHA.toUpperCase())).toBe(SHA);
  });
});
