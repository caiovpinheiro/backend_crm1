/**
 * Matriz de evidência do kill switch (E0.1) nas três filas de envio, com os
 * PROCESSADORES REAIS dos consumidores (`meta-outbound`, `meta-attach`,
 * `baileys-outbound`): a chave e a validade são relidas antes de cada
 * tentativa (inclusive a retentativa do BullMQ), retido não gasta tentativa,
 * retido além da validade é descartado com registro (também na 1ª leitura
 * depois da retirada), sem organização tem limite de 1 h, humano não é
 * afetado. O provedor é simulado: nada sai.
 *
 * Parte "fila real" só roda com `PROACTIVE_REDIS_TEST_URL`.
 */
import { DelayedError, Queue, Worker, type Job } from "bullmq";
import IORedis from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    stopped: new Set<string>(),
    reads: 0,
    owner: "org-1" as string | null,
    provider: vi.fn(async (..._a: unknown[]) => undefined as unknown),
    messageUpdateMany: vi.fn(async (_a: unknown) => ({ count: 1 })),
    messageUpdate: vi.fn(async (_a: unknown) => ({})),
  };
});

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async (a: { where: { organizationId: string; key: string } }) => {
        h.reads++;
        if (a.where.key !== "proactive.sendsStopped") return null;
        return h.stopped.has(a.where.organizationId) ? { value: "true" } : null;
      }),
    },
    conversation: { findUnique: vi.fn(async () => (h.owner ? { organizationId: h.owner } : null)) },
    channel: { findUnique: vi.fn(async () => (h.owner ? { organizationId: h.owner } : null)) },
    message: {
      findUnique: vi.fn(async () => ({ organizationId: "org-1", conversationId: "c-1", conversation: { contactId: "ct-1", contact: null } })),
    },
    $disconnect: vi.fn(),
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: { updateMany: h.messageUpdateMany, update: h.messageUpdate },
    conversation: { update: vi.fn(async () => ({})) },
  },
}));
vi.mock("@/jobs/whatsapp/meta-attach.job", () => ({ processMetaAttach: (...a: unknown[]) => h.provider("meta-attach", ...a) }));
vi.mock("@/jobs/whatsapp/meta-outbound.job", () => ({ processMetaOutbound: (...a: unknown[]) => h.provider("meta-outbound", ...a) }));
vi.mock("@/lib/sse-bus", () => ({ startWhatsappOwnedSweepers: vi.fn() }));
vi.mock("@/services/activity-log", () => ({ logMessageFailed: vi.fn(async () => undefined) }));
vi.mock("@/lib/realtime-events", () => ({ publishMessageStatus: vi.fn() }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { metaAttachProcessor, metaOutboundProcessor } from "@/workers/campaign-worker";
import { baileysOutboundProcessor } from "@/workers/baileys/outbound-consumer";
import { assertOutboundAllowed } from "@/lib/outbound-decision";

type AnyProcessor = (job: Job, token?: string) => Promise<unknown>;

const HOUR = 3_600_000;
const mark = { origin: "automation" as const, organizationId: "org-1" };

// Sessão Baileys simulada que, como a real, relê a chave no último passo.
const manager = {
  getSession: () => ({
    socket: {},
    sendMessage: async (..._a: unknown[]) => {
      await assertOutboundAllowed({ point: "baileys", destination: {}, content: { kind: "livre" } });
      await h.provider("baileys-outbound");
      return { key: { id: "wa-1" } };
    },
  }),
};

const QUEUES: Array<{ name: "meta-outbound" | "meta-attach" | "baileys-outbound"; processor: AnyProcessor; data: (extra?: Record<string, unknown>) => Record<string, unknown> }> = [
  {
    name: "meta-outbound",
    processor: metaOutboundProcessor as unknown as AnyProcessor,
    data: (extra = {}) => ({ conversationId: "c-1", messageId: "m-1", organizationId: "org-1", contactId: "ct-1", content: "oi", guardVersion: 1, ...extra }),
  },
  {
    name: "meta-attach",
    processor: metaAttachProcessor as unknown as AnyProcessor,
    data: (extra = {}) => ({ conversationId: "c-1", messageId: "m-1", organizationId: "org-1", originalName: "a.pdf", mime: "application/pdf", caption: "", guardVersion: 1, ...extra }),
  },
  {
    name: "baileys-outbound",
    processor: baileysOutboundProcessor(manager as never) as unknown as AnyProcessor,
    data: (extra = {}) => ({ channelId: "ch-1", to: "5511999999999", content: "oi", messageType: "text", guardVersion: 1, ...extra }),
  },
];

function fakeJob(data: Record<string, unknown>, over: Record<string, unknown> = {}) {
  const job = {
    id: "job-1",
    data,
    timestamp: Date.now(),
    attemptsMade: 0,
    moveToDelayed: vi.fn(async (_ts: number, _t?: string) => undefined),
    updateData: vi.fn(async (d: Record<string, unknown>) => {
      job.data = d;
    }),
    ...over,
  };
  return job;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.stopped.clear();
  h.reads = 0;
  h.owner = "org-1";
  h.provider.mockImplementation(async () => undefined);
});

describe.each(QUEUES)("fila $name — processador real (jobs simulados)", ({ name, processor, data }) => {
  it("retentativa: tentativa 1 falha no provedor com a chave liberada; acionada antes da tentativa 2, a 2 é retida sem chamar o provedor", async () => {
    const job = fakeJob(data({ proactive: mark }));
    h.provider.mockRejectedValueOnce(new Error("503 transitório"));
    await expect(processor(job as never, "tok")).rejects.toThrow("503");
    expect(h.provider).toHaveBeenCalledTimes(1);
    const readsAfter1 = h.reads;
    h.stopped.add("org-1");
    job.attemptsMade = 1;
    await expect(processor(job as never, "tok")).rejects.toBeInstanceOf(DelayedError);
    expect(h.provider).toHaveBeenCalledTimes(1);
    expect(h.reads).toBeGreaterThan(readsAfter1); // chave relida na tentativa 2
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
    expect((job.data as { proactiveHeldSince?: number }).proactiveHeldSince).toBeGreaterThan(0);
  });

  it("acionada no meio da tentativa (entre a guarda e o provedor): retida, não falha", async () => {
    const job = fakeJob(data({ proactive: mark }));
    h.provider.mockImplementationOnce(async () => {
      h.stopped.add("org-1");
      await assertOutboundAllowed({ point: name === "baileys-outbound" ? "baileys" : "meta", destination: {}, content: { kind: "livre" } });
    });
    await expect(processor(job as never, "tok")).rejects.toBeInstanceOf(DelayedError);
    expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
  });

  it("validade: retido há mais de 24 h é descartado e a mensagem marcada como não enviada", async () => {
    h.stopped.add("org-1");
    const job = fakeJob(data({ proactive: mark, messageId: "m-1" }), { timestamp: Date.now() - 25 * HOUR });
    await expect(processor(job as never, "tok")).resolves.toBeUndefined();
    expect(h.provider).not.toHaveBeenCalled();
    expect(job.moveToDelayed).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.messageUpdateMany.mock.calls.length + h.messageUpdate.mock.calls.length).toBeGreaterThan(0);
  });

  it("validade relida na 1ª tentativa depois da retirada: retido além do prazo não sai", async () => {
    const job = fakeJob(data({ proactive: mark, proactiveHeldSince: Date.now() - 25 * HOUR }));
    await expect(processor(job as never, "tok")).resolves.toBeUndefined();
    expect(h.provider).not.toHaveBeenCalled();
  });

  it("retido dentro da validade e liberado: sai uma vez", async () => {
    const job = fakeJob(data({ proactive: mark, proactiveHeldSince: Date.now() - 2 * HOUR }));
    await processor(job as never, "tok");
    expect(h.provider).toHaveBeenCalledTimes(1);
  });

  it("sem organização: retém até 1 h; depois descarta (não gira para sempre)", async () => {
    h.owner = null;
    const fresh = fakeJob(data({ proactive: { origin: "campaign", organizationId: null } }), { timestamp: Date.now() - 30 * 60_000 });
    await expect(processor(fresh as never, "tok")).rejects.toBeInstanceOf(DelayedError);
    const old = fakeJob(data({ proactive: { origin: "campaign", organizationId: null } }), { timestamp: Date.now() - 2 * HOUR });
    await expect(processor(old as never, "tok")).resolves.toBeUndefined();
    expect(h.provider).not.toHaveBeenCalled();
  });

  it("job legado (sem guardVersion) de org parada: retido; liberada, sai", async () => {
    h.stopped.add("org-1");
    const legacy = data();
    delete (legacy as { guardVersion?: number }).guardVersion;
    await expect(processor(fakeJob(legacy) as never, "tok")).rejects.toBeInstanceOf(DelayedError);
    h.stopped.clear();
    await processor(fakeJob(legacy) as never, "tok");
    expect(h.provider).toHaveBeenCalledTimes(1);
  });

  it("humano/reativo (job novo sem carimbo proativo): sai mesmo acionado, sem ler a chave", async () => {
    h.stopped.add("org-1");
    await processor(fakeJob(data()) as never, "tok");
    expect(h.provider).toHaveBeenCalledTimes(1);
    expect(h.reads).toBe(0);
  });
});

const REDIS_URL = process.env.PROACTIVE_REDIS_TEST_URL;

describe.skipIf(!REDIS_URL)("filas reais (Redis + BullMQ): retentativa do BullMQ relê chave e validade", () => {
  let connection: IORedis;
  const queues: Queue[] = [];
  const workers: Worker[] = [];

  beforeAll(() => {
    connection = new IORedis(REDIS_URL!, { maxRetriesPerRequest: null });
  });
  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    for (const q of queues) {
      await q.obliterate({ force: true }).catch(() => undefined);
      await q.close();
    }
    await connection?.quit();
  });

  const waitFor = async (pred: () => Promise<boolean>, ms = 15_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await pred()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("tempo esgotado esperando a fila");
  };

  it.each(QUEUES)("$name: falha transitória → retentativa automática com a chave acionada fica retida; liberada além da validade, descartada", async ({ name, processor, data }) => {
    const qname = `e01-${name}-${Date.now()}`;
    const queue = new Queue(qname, { connection });
    queues.push(queue);
    const worker = new Worker(qname, processor as never, { connection: connection.duplicate(), concurrency: 2 });
    workers.push(worker);
    await worker.waitUntilReady();

    // Tentativa 1: provedor falha; o operador aciona a chave nesse instante.
    h.provider.mockImplementationOnce(async () => {
      h.stopped.add("org-1");
      throw new Error("503 transitório");
    });
    await queue.add("send", data({ proactive: mark }), { jobId: "j1", attempts: 3, backoff: { type: "fixed", delay: 30 } });
    // Tentativa 2 (retentativa do BullMQ): guarda relê a chave → delayed, sem provedor.
    await waitFor(async () => (await (await queue.getJob("j1"))?.getState()) === "delayed" && (await queue.getJob("j1"))!.attemptsMade === 1 && h.provider.mock.calls.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    const held = await queue.getJob("j1");
    expect(await held!.getState()).toBe("delayed");
    expect(held!.attemptsMade).toBe(1); // só a tentativa que falhou no provedor
    expect(h.provider).toHaveBeenCalledTimes(1);
    expect(held!.data.proactiveHeldSince).toBeGreaterThan(0);

    // 25 h depois (início recuado no próprio job), chave retirada: validade relida → descartado.
    await held!.updateData({ ...held!.data, proactiveHeldSince: Date.now() - 25 * HOUR });
    h.stopped.delete("org-1");
    await held!.promote();
    await waitFor(async () => (await (await queue.getJob("j1"))?.getState()) === "completed");
    expect(h.provider).toHaveBeenCalledTimes(1);
    await worker.close();
  });
});
