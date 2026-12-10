/**
 * Armazenamento Redis da trava: reserva atômica compartilhada entre réplicas
 * e comportamento na falha do Redis (fail-open com alerta, memória por
 * processo). O "Redis" é um simulador em memória com a mesma semântica de
 * SET NX / ZSET / script da janela deslizante.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const strings = new Map<string, string>();
  const zsets = new Map<string, Array<{ s: number; m: string }>>();
  const state = { down: false, client: null as unknown };
  const registered: Array<{ origin: string; weakDuplicate?: boolean }> = [];
  const fake = {
    async set(k: string, v: string, _ex: string, _ttl: number, _nx: string) {
      if (state.down) throw new Error("ECONNRESET");
      if (strings.has(k)) return null;
      strings.set(k, v);
      return "OK";
    },
    async del(k: string) {
      if (state.down) throw new Error("ECONNRESET");
      strings.delete(k);
      zsets.delete(k);
      return 1;
    },
    // Simula SLIDE_LUA: KEYS[1]=k, ARGV = now, win, max, member.
    async eval(_script: string, _n: number, k: string, now: number, win: number, max: number, member: string) {
      if (state.down) throw new Error("ECONNRESET");
      const arr = (zsets.get(k) ?? []).filter((e) => e.s > now - win);
      if (arr.length >= max) {
        zsets.set(k, arr);
        return 0;
      }
      arr.push({ s: now, m: member });
      zsets.set(k, arr);
      return 1;
    },
    multi() {
      const ops: Array<() => unknown> = [];
      const chain = {
        zadd: (k: string, s: number, m: string) => (ops.push(() => zsets.set(k, [...(zsets.get(k) ?? []), { s, m }])), chain),
        zremrangebyscore: (k: string, _a: string, max: number) => (ops.push(() => zsets.set(k, (zsets.get(k) ?? []).filter((e) => e.s > max))), chain),
        pexpire: () => (ops.push(() => 1), chain),
        // Índices do Redis: negativos contam do fim (-1 = último); fim inclusivo.
        zrange: (k: string, a: number, b: number) =>
          (ops.push(() => {
            const arr = zsets.get(k) ?? [];
            const from = a < 0 ? Math.max(arr.length + a, 0) : a;
            const to = b < 0 ? arr.length + b + 1 : b + 1;
            return arr.slice(from, to).map((e) => e.m);
          }), chain),
        async exec() {
          if (state.down) throw new Error("ECONNRESET");
          return ops.map((o) => [null, o()]);
        },
      };
      return chain;
    },
  };
  state.client = fake;
  return { strings, zsets, state, registered };
});

vi.mock("@/lib/cache/redis-client", () => ({
  circuitIsOpen: () => false,
  getCacheClient: () => h.state.client,
  noteFailure: vi.fn(),
  noteSuccess: vi.fn(),
}));
vi.mock("@/lib/outbound-guard-breaker", () => ({
  registerOutboundBlock: vi.fn(async (a: { origin: string; weakDuplicate?: boolean }) => void h.registered.push({ origin: a.origin, weakDuplicate: !!a.weakDuplicate })),
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { organizationSetting: { findFirst: vi.fn(async () => null) } } }));
const logSpy = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn() }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: logSpy.warn, error: logSpy.error, debug: vi.fn() }) }));

import { __resetOutboundGuardForTests, fingerprintMetaBody, guardedOutboundSend, guardStoreOp, isOutboundGuardBlockedError } from "./outbound-guard";
import { runWithContext } from "./request-context";

const body = (to: string, t: string) => JSON.stringify({ to, type: "text", text: { body: t } });
const send = (org: string, to: string, t: string, sent: string[]) =>
  runWithContext({ organizationId: org, userId: "u", isSuperAdmin: false, actor: { type: "AI" } }, () =>
    guardedOutboundSend({ point: "meta", channelKey: "c", fingerprint: fingerprintMetaBody(body(to, t)) }, async () => void sent.push(t)),
  ) as Promise<void>;

beforeEach(() => {
  vi.stubEnv("OUTBOUND_GUARD_DISABLED", "");
  h.strings.clear();
  h.zsets.clear();
  h.state.down = false;
  logSpy.error.mockClear();
  __resetOutboundGuardForTests();
});
afterEach(() => vi.unstubAllEnvs());

describe("Redis da trava", () => {
  it("leitura da janela com mais de 500 membros vê os mais NOVOS", async () => {
    let last: string[] = [];
    for (let i = 0; i < 600; i++) {
      last = await guardStoreOp("t", (st) => st.record("br:org-1", `m${i}`, 1_000_000 + i, 60_000, 500));
    }
    expect(last).toHaveLength(500);
    expect(last[0]).toBe("m100");
    expect(last[499]).toBe("m599");
  });

  it("disjuntor: duplicata de IA conta cheia, de automação é fraca, de campanha não registra", async () => {
    const sendAs = (type: "AI" | "AUTOMATION", to: string) =>
      (
        runWithContext({ organizationId: "org-1", userId: "u", isSuperAdmin: false, actor: { type } }, () =>
          guardedOutboundSend({ point: "meta", channelKey: "c", fingerprint: fingerprintMetaBody(body(to, "igual")) }, async () => undefined),
        ) as Promise<void>
      ).catch(() => undefined);
    const phones = { AI: ["5511900000010", "5511900000011"], AUTOMATION: ["5511900000012", "5511900000013"] } as const;
    for (const t of ["AI", "AUTOMATION"] as const) {
      const [a, b] = phones[t];
      await sendAs(t, a);
      await sendAs(t, b);
      await sendAs(t, a);
      await sendAs(t, b);
    }
    expect(h.registered.map((r) => [r.origin, r.weakDuplicate] as const)).toEqual([
      ["ai", false],
      ["ai", false],
      ["automation", true],
      ["automation", true],
    ]);
    h.registered.length = 0;
    const { withProactiveSendScope } = await import("./proactive-send-guard");
    await withProactiveSendScope("campaign", async () => {
      await sendAs("AUTOMATION", "5511900000013");
      await sendAs("AUTOMATION", "5511900000013");
    }, "org-1");
    expect(h.registered).toHaveLength(0);
  });

  it("reserva atômica: 10 simultâneos, 1 vence (mesmo Redis, qualquer réplica)", async () => {
    const sent: string[] = [];
    const rs = await Promise.allSettled(Array.from({ length: 10 }, () => send("org-1", "5511900000001", "igual", sent)));
    expect(sent).toHaveLength(1);
    expect(rs.filter((r) => r.status === "rejected" && isOutboundGuardBlockedError(r.reason))).toHaveLength(9);
    expect([...h.strings.keys()].every((k) => k.startsWith("outbound-guard:"))).toBe(true);
  });

  it("teto por conversa na janela deslizante do Redis: 7ª retida", async () => {
    const sent: string[] = [];
    for (let i = 1; i <= 6; i++) await send("org-1", "5511900000002", `b${i}`, sent);
    await expect(send("org-1", "5511900000002", "b7", sent)).rejects.toMatchObject({ reason: "conversation_cap" });
    expect(sent).toHaveLength(6);
  });

  it("Redis fora do ar: não derruba o envio, alerta em log e protege em memória do processo", async () => {
    h.state.down = true;
    const sent: string[] = [];
    await send("org-1", "5511900000003", "oi", sent);
    expect(sent).toEqual(["oi"]);
    expect(logSpy.error).toHaveBeenCalledWith(expect.objectContaining({ op: expect.any(String) }), expect.stringContaining("ALERTA: Redis indisponível"));
    // fallback em memória do processo ainda barra a repetição imediata
    await expect(send("org-1", "5511900000003", "oi", sent)).rejects.toSatisfy(isOutboundGuardBlockedError);
  });
});
