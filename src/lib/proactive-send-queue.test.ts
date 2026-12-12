import { DelayedError } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Kill switch de envio proativo (E0.1) na saída das filas: mensagem já
 * enfileirada, job legado sem carimbo (transição do deploy), org do carimbo
 * divergente, retentativa e acionamento no meio do envio.
 */
const mocks = vi.hoisted(() => ({
  stopped: new Set<string>(),
  fail: false,
  reads: [] as string[],
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async (a: { where: { organizationId: string } }) => {
        if (mocks.fail) throw new Error("db down");
        mocks.reads.push(a.where.organizationId);
        return mocks.stopped.has(a.where.organizationId) ? { value: "true" } : null;
      }),
    },
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { assertOutboundAllowed } from "./outbound-decision";
import {
  currentProactiveSendScope,
  ProactiveSendHeldError,
  type ProactivePayloadMark,
} from "./proactive-send-guard";
import {
  guardQueueJob,
  isLegacyUnstampedJob,
  PROACTIVE_HOLD_REQUEUE_MS,
  runProactiveAwareJob,
  type QueueGuardInput,
} from "./proactive-send-queue";

const NOW = 1_800_000_000_000;
const mark: ProactivePayloadMark = { origin: "automation", organizationId: "org-1" };
const job = () => ({ id: "job-1", moveToDelayed: vi.fn(async (_ts: number, _token?: string) => undefined) });
const input = (payload: QueueGuardInput["payload"], owner: string | null = "org-1"): QueueGuardInput => ({
  queue: "baileys-outbound",
  payload,
  resolveOrganizationId: vi.fn(async () => owner),
});

beforeEach(() => {
  mocks.stopped.clear();
  mocks.fail = false;
  mocks.reads.length = 0;
});

describe("guardQueueJob", () => {
  it("job novo não proativo (humano/reativo): segue sem ler a chave nem a org", async () => {
    mocks.stopped.add("org-1");
    const j = job();
    const inp = input({ guardVersion: 1 });
    expect(await guardQueueJob(j, "tok", inp, () => NOW)).toEqual({ action: "proceed", mark: null });
    expect(j.moveToDelayed).not.toHaveBeenCalled();
    expect(inp.resolveOrganizationId).not.toHaveBeenCalled();
    expect(mocks.reads).toEqual([]);
  });

  it("mensagem proativa já enfileirada e kill switch acionado depois: delayed +5 min, sem gastar tentativa", async () => {
    mocks.stopped.add("org-1");
    const j = job();
    const err = await guardQueueJob(j, "tok", input({ guardVersion: 1, proactive: mark }), () => NOW).catch((e) => e);
    expect(err).toBeInstanceOf(DelayedError);
    expect(j.moveToDelayed).toHaveBeenCalledWith(NOW + PROACTIVE_HOLD_REQUEUE_MS, "tok");
  });

  it("lê a chave da org DONA do recurso (canônica), não só a do carimbo", async () => {
    await guardQueueJob(job(), "tok", input({ guardVersion: 1, proactive: mark }), () => NOW);
    expect(mocks.reads).toEqual(["org-1"]);
  });

  it("org do carimbo diverge da dona do canal/conversa: retém (falha fechada)", async () => {
    const j = job();
    const err = await guardQueueJob(j, "tok", input({ guardVersion: 1, proactive: mark }, "org-2"), () => NOW).catch((e) => e);
    expect(err).toBeInstanceOf(DelayedError);
    expect(mocks.reads).toEqual([]);
  });

  it("leitura falha: retém", async () => {
    mocks.fail = true;
    await expect(guardQueueJob(job(), "tok", input({ guardVersion: 1, proactive: mark }), () => NOW)).rejects.toBeInstanceOf(DelayedError);
  });

  it("retentativa depois da retirada: segue, devolvendo o carimbo com a org canônica", async () => {
    mocks.stopped.add("org-1");
    const j = job();
    await guardQueueJob(j, "tok", input({ guardVersion: 1, proactive: mark }), () => NOW).catch(() => undefined);
    mocks.stopped.clear();
    expect(await guardQueueJob(j, "tok", input({ guardVersion: 1, proactive: mark }), () => NOW)).toEqual({ action: "proceed", mark });
    expect(j.moveToDelayed).toHaveBeenCalledTimes(1);
  });

  describe("transição do deploy: job legado sem carimbo (P0 da revisão)", () => {
    it("org parada: retém o job legado, mesmo sem saber se é proativo", async () => {
      mocks.stopped.add("org-1");
      const j = job();
      await expect(guardQueueJob(j, "tok", input({}), () => NOW)).rejects.toBeInstanceOf(DelayedError);
      expect(j.moveToDelayed).toHaveBeenCalledTimes(1);
    });

    it("org liberada: segue sem escopo", async () => {
      expect(await guardQueueJob(job(), "tok", input({}), () => NOW)).toEqual({ action: "proceed", mark: null });
    });

    it("org dona não resolvida: retém (falha fechada)", async () => {
      await expect(guardQueueJob(job(), "tok", input({}, null), () => NOW)).rejects.toBeInstanceOf(DelayedError);
    });

    it("isLegacyUnstampedJob: sem guardVersion e sem carimbo", () => {
      expect(isLegacyUnstampedJob({})).toBe(true);
      expect(isLegacyUnstampedJob({ guardVersion: 1 })).toBe(false);
      expect(isLegacyUnstampedJob({ proactive: mark })).toBe(false);
      expect(isLegacyUnstampedJob(null)).toBe(false);
    });
  });
});

describe("runProactiveAwareJob", () => {
  it("acionado antes: o processamento (provedor) nem roda", async () => {
    mocks.stopped.add("org-1");
    const fn = vi.fn(async () => "sent");
    await expect(runProactiveAwareJob(job(), "tok", input({ guardVersion: 1, proactive: mark }), fn, () => NOW)).rejects.toBeInstanceOf(DelayedError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("liberado: roda no escopo da origem com a org canônica; o ponto de estrangulamento lê essa org sem contexto de requisição", async () => {
    let seen: unknown = null;
    const out = await runProactiveAwareJob(job(), "tok", input({ guardVersion: 1, proactive: mark }), async () => {
      seen = currentProactiveSendScope();
      await assertOutboundAllowed({ point: "baileys", destination: {}, content: { kind: "livre" } });
      return "sent";
    });
    expect(out).toBe("sent");
    expect(seen).toEqual({ origin: "automation", organizationId: "org-1" });
    expect(mocks.reads).toEqual(["org-1", "org-1"]);
  });

  it("acionado no meio do envio: o provedor recusa e o job é retido, não falha", async () => {
    const j = job();
    const err = await runProactiveAwareJob(
      j,
      "tok",
      input({ guardVersion: 1, proactive: mark }),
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
    await expect(runProactiveAwareJob(job(), "tok", input({ guardVersion: 1, proactive: mark }), async () => { throw boom; })).rejects.toBe(boom);
  });

  it("job novo humano: roda sem escopo", async () => {
    let seen: unknown = "unset";
    await runProactiveAwareJob(job(), "tok", input({ guardVersion: 1 }), async () => {
      seen = currentProactiveSendScope();
    });
    expect(seen).toBeUndefined();
  });
});

describe("validade da retenção na fila (E0.1, ajuste do dono)", () => {
  const HOUR = 3_600_000;
  const oldJob = (ageMs: number, data: Record<string, unknown> = {}) => ({
    id: "job-old",
    timestamp: NOW - ageMs,
    data,
    moveToDelayed: vi.fn(async (_ts: number, _token?: string) => undefined),
    updateData: vi.fn(async (_d: never) => undefined),
  });

  it("proativo retido há mais de 24 h: descartado (onExpired), sem voltar para a fila", async () => {
    mocks.stopped.add("org-1");
    const j = oldJob(25 * HOUR);
    const inp = { ...input({ guardVersion: 1, proactive: mark }), onExpired: vi.fn(async () => undefined) };
    expect(await guardQueueJob(j, "tok", inp, () => NOW)).toEqual({ action: "discard" });
    expect(inp.onExpired).toHaveBeenCalledWith({ origin: "automation", reason: "stopped" });
    expect(j.moveToDelayed).not.toHaveBeenCalled();
  });

  it("1ª retenção grava proactiveHeldSince no job", async () => {
    mocks.stopped.add("org-1");
    const j = oldJob(10_000, { guardVersion: 1, proactive: mark });
    await guardQueueJob(j, "tok", input({ guardVersion: 1, proactive: mark }), () => NOW).catch(() => undefined);
    expect(j.updateData).toHaveBeenCalledWith(expect.objectContaining({ proactiveHeldSince: NOW }));
  });

  it("liberado, mas retido antes há mais da validade: descartado, não enviado (sem lote de vencidas)", async () => {
    const inp = { ...input({ guardVersion: 1, proactive: mark, proactiveHeldSince: NOW - 25 * HOUR }), onExpired: vi.fn(async () => undefined) };
    expect(await guardQueueJob(oldJob(25 * HOUR), "tok", inp, () => NOW)).toEqual({ action: "discard" });
    expect(inp.onExpired).toHaveBeenCalledTimes(1);
  });

  it("liberado e retido dentro da validade: segue", async () => {
    const inp = input({ guardVersion: 1, proactive: mark, proactiveHeldSince: NOW - 2 * HOUR });
    expect(await guardQueueJob(oldJob(2 * HOUR), "tok", inp, () => NOW)).toEqual({ action: "proceed", mark });
  });

  it("job legado de org parada, antigo: descartado", async () => {
    mocks.stopped.add("org-1");
    expect(await guardQueueJob(oldJob(25 * HOUR), "tok", input({}), () => NOW)).toEqual({ action: "discard" });
  });

  it("runProactiveAwareJob: descartado não chama o provedor e conclui o job", async () => {
    mocks.stopped.add("org-1");
    const fn = vi.fn(async () => "sent");
    expect(await runProactiveAwareJob(oldJob(25 * HOUR), "tok", input({ guardVersion: 1, proactive: mark }), fn, () => NOW)).toBeUndefined();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("retenção sem organização tem limite (E0.1, ajuste do dono)", () => {
  const HOUR = 3_600_000;
  const j = (ageMs: number) => ({ id: "j", timestamp: NOW - ageMs, moveToDelayed: vi.fn(async () => undefined) });

  it("no_org há menos de 1 h: retém", async () => {
    await expect(guardQueueJob(j(30 * 60_000), "tok", input({}, null), () => NOW)).rejects.toBeInstanceOf(DelayedError);
  });

  it("no_org há mais de 1 h: descartado com registro, para de girar", async () => {
    const inp = { ...input({ guardVersion: 1, proactive: { origin: "campaign" as const, organizationId: null } }, null), onExpired: vi.fn(async () => undefined) };
    expect(await guardQueueJob(j(2 * HOUR), "tok", inp, () => NOW)).toEqual({ action: "discard" });
    expect(inp.onExpired).toHaveBeenCalledWith({ origin: "campaign", reason: "no_org" });
  });

  it("org do carimbo divergente da dona conta como sem organização: limite de 1 h", async () => {
    const inp = input({ guardVersion: 1, proactive: mark }, "org-2");
    expect(await guardQueueJob(j(2 * HOUR), "tok", inp, () => NOW)).toEqual({ action: "discard" });
  });
});
