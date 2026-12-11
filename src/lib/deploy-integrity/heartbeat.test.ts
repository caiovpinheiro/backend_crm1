import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_KEY_PREFIX,
  HEARTBEAT_TTL_SEC,
  buildInstanceRecord,
  heartbeatEnabled,
  normalizeGitSha,
  parseInstance,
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
  async scan(_c: string, _m: "MATCH", pattern: string) {
    const prefix = pattern.replace(/\*$/, "");
    return ["0", [...this.store.keys()].filter((k) => k.startsWith(prefix))] as [string, string[]];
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

    await stopRuntimeHeartbeat();
    expect(redis.store.size).toBe(0);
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
    });
    expect(Object.keys(rec).sort()).toEqual(["appMode", "gitSha", "instanceId", "lastSeenAt", "startedAt"]);
    expect(JSON.stringify(rec)).not.toContain("senha");
    expect(rec.instanceId).toBe("abc:7");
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
    const list = await readRuntimeInstances(redis);
    expect(list).toHaveLength(1);
    expect(list[0].gitSha).toBe(SHA);
  });

  it("normalizeGitSha rejeita unknown e lixo", () => {
    expect(normalizeGitSha("unknown")).toBeNull();
    expect(normalizeGitSha("")).toBeNull();
    expect(normalizeGitSha("xyz")).toBeNull();
    expect(normalizeGitSha(SHA.toUpperCase())).toBe(SHA);
  });
});
