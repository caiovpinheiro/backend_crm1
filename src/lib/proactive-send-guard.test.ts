import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Kill switch de envio proativo (E0.1): leitura direta, falha fechada,
 * escopo da origem e carimbo de fila. Banco simulado.
 */
const mocks = vi.hoisted(() => ({
  value: null as string | null,
  findFirst: vi.fn(),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { contactProactiveOptOut: { findFirst: async () => null }, organizationSetting: { findFirst: mocks.findFirst } },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import {
  assertProactiveSendAllowed,
  checkProactiveSend,
  currentProactiveSendScope,
  isProactiveSendHeldError,
  parseProactiveSendsStopped,
  proactivePayloadMark,
  PROACTIVE_SENDS_STOPPED_KEY,
  ProactiveSendHeldError,
  withProactiveSendScope,
} from "./proactive-send-guard";
import { runWithContext } from "./request-context";

const inOrg = <T>(org: string | null, fn: () => Promise<T>) =>
  runWithContext({ organizationId: org, userId: "u", isSuperAdmin: false }, fn) as Promise<T>;

describe("parseProactiveSendsStopped", () => {
  it("ausente e \"false\" liberam; \"true\" e qualquer outro valor acionam", () => {
    expect(parseProactiveSendsStopped(null)).toBe(false);
    expect(parseProactiveSendsStopped(undefined)).toBe(false);
    expect(parseProactiveSendsStopped("false")).toBe(false);
    expect(parseProactiveSendsStopped(" FALSE ")).toBe(false);
    expect(parseProactiveSendsStopped("true")).toBe(true);
    expect(parseProactiveSendsStopped("")).toBe(true);
    expect(parseProactiveSendsStopped("0")).toBe(true);
    expect(parseProactiveSendsStopped("sim")).toBe(true);
  });
});

describe("checkProactiveSend", () => {
  beforeEach(() => {
    mocks.value = null;
    mocks.findFirst.mockReset();
    mocks.findFirst.mockImplementation(async () => (mocks.value === null ? null : { value: mocks.value }));
  });

  it("lê a chave da org pedida, direto no banco", async () => {
    expect(await checkProactiveSend({ organizationId: "org-1", origin: "campaign" })).toEqual({ allowed: true });
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: { organizationId: "org-1", key: PROACTIVE_SENDS_STOPPED_KEY },
      select: { value: true, updatedAt: true },
    });
  });

  it("acionado → retido com motivo stopped", async () => {
    mocks.value = "true";
    expect(await checkProactiveSend({ organizationId: "org-1", origin: "agenda" })).toMatchObject({ allowed: false, reason: "stopped", maxHoldMs: 24 * 3_600_000 });
  });

  it("erro de leitura → retido (falha fechada)", async () => {
    mocks.findFirst.mockRejectedValueOnce(new Error("timeout"));
    expect(await checkProactiveSend({ organizationId: "org-1", origin: "agenda" })).toMatchObject({ allowed: false, reason: "read_failed", maxHoldMs: 24 * 3_600_000 });
  });

  it("sem organização → retido sem ler o banco", async () => {
    expect(await checkProactiveSend({ organizationId: null, origin: "agenda" })).toMatchObject({ allowed: false, reason: "no_org", maxHoldMs: 3_600_000 });
    expect(await checkProactiveSend({ organizationId: "  ", origin: "agenda" })).toMatchObject({ allowed: false, reason: "no_org" });
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });

  it("sem cache: acionar vale na decisão seguinte, e um valor antigo nunca libera", async () => {
    expect((await checkProactiveSend({ organizationId: "org-1", origin: "campaign" })).allowed).toBe(true);
    mocks.value = "true";
    expect((await checkProactiveSend({ organizationId: "org-1", origin: "campaign" })).allowed).toBe(false);
    mocks.value = "false";
    expect((await checkProactiveSend({ organizationId: "org-1", origin: "campaign" })).allowed).toBe(true);
    // 3 decisões; a acionada lê também a validade em horas e o teto de atraso
    // opcional (2ª e 3ª consultas). Nenhum cache.
    expect(mocks.findFirst).toHaveBeenCalledTimes(5);
  });

  it("assertProactiveSendAllowed lança ProactiveSendHeldError com origem e motivo", async () => {
    mocks.value = "true";
    const err = await assertProactiveSendAllowed({ organizationId: "org-1", origin: "campaign" }).catch((e) => e);
    expect(err).toBeInstanceOf(ProactiveSendHeldError);
    expect(err).toMatchObject({ origin: "campaign", reason: "stopped", code: "PROACTIVE_SENDS_STOPPED" });
    expect(isProactiveSendHeldError(err)).toBe(true);
    expect(isProactiveSendHeldError({ code: "PROACTIVE_SENDS_STOPPED" })).toBe(true);
    expect(isProactiveSendHeldError(new Error("x"))).toBe(false);
  });
});

describe("escopo da origem e ponto de estrangulamento", () => {
  beforeEach(() => {
    mocks.value = null;
    mocks.findFirst.mockReset();
    mocks.findFirst.mockImplementation(async () => (mocks.value === null ? null : { value: mocks.value }));
  });

  it("escopo atravessa awaits e o mais interno vence; termina com o callback", async () => {
    await withProactiveSendScope("automation", async () => {
      await Promise.resolve();
      expect(currentProactiveSendScope()).toEqual({ origin: "automation" });
      await withProactiveSendScope("automation_email", async () => {
        // O interno é a origem do envio, mas herda a restrição do externo (nunca afrouxa).
        expect(currentProactiveSendScope()).toEqual({ origin: "automation_email", floor: "proativa" });
      });
    });
    expect(currentProactiveSendScope()).toBeUndefined();
  });

  it("carimbo de fila: só dentro do escopo, com a org do contexto ou a informada", async () => {
    expect(proactivePayloadMark("org-x")).toBeUndefined();
    await inOrg("org-1", async () => {
      expect(proactivePayloadMark()).toBeUndefined();
      await withProactiveSendScope("campaign", async () => {
        expect(proactivePayloadMark()).toEqual({ origin: "campaign", organizationId: "org-1" });
        expect(proactivePayloadMark("org-2")).toEqual({ origin: "campaign", organizationId: "org-2" });
      });
    });
  });
});

describe("fronteiras do escopo assíncrono (revisão independente)", () => {
  it("atravessa setTimeout, setImmediate, Promise.all e EventEmitter disparado dentro do escopo", async () => {
    const { EventEmitter } = await import("node:events");
    const seen: unknown[] = [];
    await withProactiveSendScope("campaign", async () => {
      await new Promise<void>((r) => setTimeout(() => { seen.push(currentProactiveSendScope()); r(); }, 1));
      await new Promise<void>((r) => setImmediate(() => { seen.push(currentProactiveSendScope()); r(); }));
      await Promise.all([1, 2].map(async () => seen.push(currentProactiveSendScope())));
      const ee = new EventEmitter();
      const done = new Promise<void>((r) => ee.on("x", () => { seen.push(currentProactiveSendScope()); r(); }));
      ee.emit("x");
      await done;
    });
    expect(seen).toEqual(Array(5).fill({ origin: "campaign" }));
  });

  it("trabalho iniciado FORA do escopo não herda o escopo (reativo não é bloqueado por engano)", async () => {
    const { EventEmitter } = await import("node:events");
    const ee = new EventEmitter();
    let seen: unknown = "unset";
    ee.on("inbound", () => { seen = currentProactiveSendScope(); });
    await withProactiveSendScope("automation", async () => undefined);
    ee.emit("inbound");
    expect(seen).toBeUndefined();
    const later = await new Promise((r) => setTimeout(() => r(currentProactiveSendScope()), 1));
    expect(later).toBeUndefined();
  });

  it("fire-and-forget lançado dentro do escopo continua proativo (falha para o lado seguro)", async () => {
    let seen: unknown = null;
    let done!: () => void;
    const finished = new Promise<void>((r) => (done = r));
    await withProactiveSendScope("agenda", async () => {
      void (async () => {
        await Promise.resolve();
        seen = currentProactiveSendScope();
        done();
      })();
    });
    await finished;
    expect(seen).toEqual({ origin: "agenda" });
  });
});

describe("validade (E0.1, ajuste do dono)", () => {
  const HOUR = 3_600_000;
  const NOWT = Date.UTC(2026, 10, 30, 12);
  it("parseProactiveHoldMaxMs: horas inteiras em [1, 72]; resto = 24 h", async () => {
    const { parseProactiveHoldMaxMs } = await import("./proactive-send-guard");
    expect(parseProactiveHoldMaxMs("6")).toBe(6 * HOUR);
    expect(parseProactiveHoldMaxMs("72")).toBe(72 * HOUR);
    for (const v of [null, "", "0", "73", "1.5", "-2", "abc", "999"]) expect(parseProactiveHoldMaxMs(v)).toBe(24 * HOUR);
  });

  it("proactiveHoldExpired conta do mais tardio entre o item e o acionamento", async () => {
    const { proactiveHoldExpired } = await import("./proactive-send-guard");
    const stopped = (stoppedAgoH: number) => ({ allowed: false as const, reason: "stopped" as const, stoppedAt: new Date(NOWT - stoppedAgoH * HOUR), maxHoldMs: 24 * HOUR });
    expect(proactiveHoldExpired(stopped(30), NOWT - 40 * HOUR, NOWT)).toBe(true);
    expect(proactiveHoldExpired(stopped(2), NOWT - 40 * HOUR, NOWT)).toBe(false); // item velho, acionamento recente
    expect(proactiveHoldExpired(stopped(30), NOWT - 2 * HOUR, NOWT)).toBe(false); // item novo, acionamento velho
    expect(proactiveHoldExpired({ allowed: true }, NOWT - 99 * HOUR, NOWT)).toBe(false);
    expect(proactiveHoldExpired({ allowed: false, reason: "no_org", stoppedAt: null, maxHoldMs: HOUR }, NOWT - 2 * HOUR, NOWT)).toBe(true);
  });

  it("acionado: decisão traz quando foi acionado (updatedAt) e a validade da org", async () => {
    const at = new Date(NOWT - 5 * HOUR);
    mocks.findFirst.mockReset();
    mocks.findFirst.mockImplementation(async (a: { where: { key: string } }) =>
      a.where.key === "proactive.sendsStopped"
        ? { value: "true", updatedAt: at }
        : a.where.key === "proactive.holdMaxHours"
          ? { value: "6" }
          : null,
    );
    expect(await checkProactiveSend({ organizationId: "org-1", origin: "agenda" })).toEqual({ allowed: false, reason: "stopped", stoppedAt: at, maxHoldMs: 6 * HOUR });
  });
});
