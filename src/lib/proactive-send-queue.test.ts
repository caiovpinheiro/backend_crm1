import { DelayedError } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Kill switch de envio proativo (E0.1) na saída das filas: mensagem já
 * enfileirada, retentativa e acionamento no meio do envio.
 */
const mocks = vi.hoisted(() => ({ value: null as string | null, fail: false }));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async () => {
        if (mocks.fail) throw new Error("db down");
        return mocks.value === null ? null : { value: mocks.value };
      }),
    },
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import {
  currentProactiveSendScope,
  ProactiveSendHeldError,
  type ProactivePayloadMark,
} from "./proactive-send-guard";
import { holdProactiveJobIfStopped, noteLegacyJobIfUnstamped, PROACTIVE_HOLD_REQUEUE_MS, runProactiveAwareJob } from "./proactive-send-queue";

const NOW = 1_800_000_000_000;
const mark: ProactivePayloadMark = { origin: "automation", organizationId: "org-1" };
const job = () => ({ id: "job-1", moveToDelayed: vi.fn(async (_ts: number, _token?: string) => undefined) });

describe("holdProactiveJobIfStopped", () => {
  beforeEach(() => {
    mocks.value = null;
    mocks.fail = false;
  });

  it("job sem carimbo (reativo/humano ou anterior ao campo): segue, sem ler a chave", async () => {
    const j = job();
    await holdProactiveJobIfStopped(j, "tok", undefined, () => NOW);
    expect(j.moveToDelayed).not.toHaveBeenCalled();
  });

  it("mensagem já enfileirada e kill switch acionado depois: volta para a fila com atraso, sem gastar tentativa", async () => {
    mocks.value = "true";
    const j = job();
    const err = await holdProactiveJobIfStopped(j, "tok", mark, () => NOW).catch((e) => e);
    expect(err).toBeInstanceOf(DelayedError);
    expect(j.moveToDelayed).toHaveBeenCalledWith(NOW + PROACTIVE_HOLD_REQUEUE_MS, "tok");
  });

  it("leitura falha: retém", async () => {
    mocks.fail = true;
    const j = job();
    await expect(holdProactiveJobIfStopped(j, "tok", mark, () => NOW)).rejects.toBeInstanceOf(DelayedError);
  });

  it("retentativa depois da retirada: segue", async () => {
    mocks.value = "true";
    const j = job();
    await holdProactiveJobIfStopped(j, "tok", mark, () => NOW).catch(() => undefined);
    mocks.value = "false";
    await holdProactiveJobIfStopped(j, "tok", mark, () => NOW);
    expect(j.moveToDelayed).toHaveBeenCalledTimes(1);
  });
});

describe("runProactiveAwareJob", () => {
  beforeEach(() => {
    mocks.value = null;
    mocks.fail = false;
  });

  it("acionado antes: o processamento (provedor) nem roda", async () => {
    mocks.value = "true";
    const fn = vi.fn(async () => "sent");
    const j = job();
    await expect(runProactiveAwareJob(j, "tok", mark, fn, () => NOW)).rejects.toBeInstanceOf(DelayedError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("liberado: roda no escopo da origem carimbada (o provedor relê a chave)", async () => {
    let seen: unknown = null;
    const out = await runProactiveAwareJob(job(), "tok", mark, async () => {
      seen = currentProactiveSendScope();
      return "sent";
    });
    expect(out).toBe("sent");
    expect(seen).toEqual({ origin: "automation" });
  });

  it("acionado no meio do envio: o provedor recusa e o job é retido, não falha", async () => {
    const j = job();
    const err = await runProactiveAwareJob(
      j,
      "tok",
      mark,
      async () => {
        throw new ProactiveSendHeldError("automation", "stopped");
      },
      () => NOW,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(DelayedError);
    expect(j.moveToDelayed).toHaveBeenCalledWith(NOW + PROACTIVE_HOLD_REQUEUE_MS, "tok");
  });

  it("erro comum do provedor continua sendo falha (retentativa normal do BullMQ)", async () => {
    const boom = new Error("131047");
    await expect(runProactiveAwareJob(job(), "tok", mark, async () => { throw boom; })).rejects.toBe(boom);
  });

  it("sem carimbo: roda sem escopo", async () => {
    let seen: unknown = "unset";
    await runProactiveAwareJob(job(), "tok", undefined, async () => {
      seen = currentProactiveSendScope();
    });
    expect(seen).toBeUndefined();
  });
});

describe("noteLegacyJobIfUnstamped (transição do deploy)", () => {
  it("só conta job sem guardVersion e sem carimbo proativo", () => {
    expect(noteLegacyJobIfUnstamped("baileys-outbound", {})).toBe(true);
    expect(noteLegacyJobIfUnstamped("meta-outbound", { guardVersion: 1 })).toBe(false);
    expect(noteLegacyJobIfUnstamped("meta-attach", { proactive: mark })).toBe(false);
    expect(noteLegacyJobIfUnstamped("meta-attach", null)).toBe(false);
  });
});
