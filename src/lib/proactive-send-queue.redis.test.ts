/**
 * Kill switch de envio proativo (E0.1) com Redis e BullMQ REAIS: dois
 * workers com concorrência 4 consumindo a mesma fila. Prova que o job
 * retido vai para "delayed" sem gastar tentativa, que o provedor (simulado)
 * nunca é chamado para proativo com a chave acionada, que a retirada libera
 * cada job exatamente uma vez, que o acionamento no meio do processamento
 * retém e que erro comum continua gastando tentativa.
 *
 * Só roda com `PROACTIVE_REDIS_TEST_URL` (ex.: redis://127.0.0.1:6391/15).
 * Banco simulado: nenhum dado real, nenhum envio real.
 */
import { Queue, QueueEvents, Worker, type Job } from "bullmq";
import IORedis from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const REDIS_URL = process.env.PROACTIVE_REDIS_TEST_URL;

const h = vi.hoisted(() => ({ stopped: new Set<string>() }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async (a: { where: { organizationId: string } }) =>
        h.stopped.has(a.where.organizationId) ? { value: "true" } : null,
      ),
    },
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { assertOutboundAllowed } from "./outbound-decision";
import type { ProactivePayloadMark } from "./proactive-send-guard";
import { runProactiveAwareJob } from "./proactive-send-queue";

type Data = {
  id: string;
  org: string;
  guardVersion?: number;
  proactive?: ProactivePayloadMark;
  /** Aciona a chave da org depois do claim, antes do provedor. */
  flipBeforeSend?: boolean;
  /** Provedor falha com erro comum. */
  providerError?: boolean;
  /** Dono do recurso não resolvido (conversa/canal apagado). */
  noOwner?: boolean;
  proactiveHeldSince?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!REDIS_URL)("fila real (Redis + BullMQ, 2 workers × concorrência 4)", () => {
  const name = `e01-kill-switch-${Date.now()}`;
  let connection: IORedis;
  let queue: Queue<Data>;
  let events: QueueEvents;
  const workers: Worker<Data>[] = [];
  const providerCalls: string[] = [];
  const expired: string[] = [];

  async function processor(job: Job<Data>, token?: string) {
    return runProactiveAwareJob(
      job,
      token,
      {
        queue: "baileys-outbound",
        payload: job.data,
        resolveOrganizationId: async () => (job.data.noOwner ? null : job.data.org),
        onExpired: async ({ reason }) => {
          expired.push(`${job.data.id}:${reason}`);
        },
      },
      async () => {
        if (job.data.flipBeforeSend) h.stopped.add(job.data.org);
        await sleep(5);
        await assertOutboundAllowed({ point: "baileys", destination: {}, content: { kind: "livre" } }); // último passo antes do provedor
        if (job.data.providerError) throw new Error("provedor fora");
        providerCalls.push(job.data.id);
      },
    );
  }

  async function waitFor(pred: () => Promise<boolean>, ms = 15_000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await pred()) return;
      await sleep(50);
    }
    throw new Error("tempo esgotado esperando a fila");
  }

  const stateOf = async (id: string) => (await queue.getJob(id))?.getState();

  beforeAll(async () => {
    connection = new IORedis(REDIS_URL!, { maxRetriesPerRequest: null });
    queue = new Queue<Data>(name, { connection });
    events = new QueueEvents(name, { connection: connection.duplicate() });
    for (let i = 0; i < 2; i++) {
      workers.push(new Worker<Data>(name, processor, { connection: connection.duplicate(), concurrency: 4 }));
    }
    await Promise.all(workers.map((w) => w.waitUntilReady()));
  });

  afterAll(async () => {
    await Promise.all(workers.map((w) => w.close()));
    await events?.close();
    await queue?.obliterate({ force: true }).catch(() => undefined);
    await queue?.close();
    await connection?.quit();
  });

  it("acionado: proativos e legados da org parada vão para delayed sem gastar tentativa; humanos e outras orgs saem", async () => {
    h.stopped.clear();
    h.stopped.add("org-1");
    const add = (d: Data) => queue.add("send", d, { jobId: d.id, attempts: 3, backoff: { type: "fixed", delay: 50 } });
    for (let i = 0; i < 10; i++) {
      await add({ id: `pro-${i}`, org: "org-1", guardVersion: 1, proactive: { origin: "automation", organizationId: "org-1" } });
      await add({ id: `hum-${i}`, org: "org-1", guardVersion: 1 });
      await add({ id: `leg2-${i}`, org: "org-2" });
      await add({ id: `leg1-${i}`, org: "org-1" });
    }
    await waitFor(async () => {
      const c = await queue.getJobCounts("completed", "delayed");
      return c.completed === 20 && c.delayed === 20;
    });
    expect(providerCalls.filter((id) => id.startsWith("pro-") || id.startsWith("leg1-"))).toEqual([]);
    expect(providerCalls.filter((id) => id.startsWith("hum-")).length).toBe(10);
    expect(providerCalls.filter((id) => id.startsWith("leg2-")).length).toBe(10);
    for (let i = 0; i < 10; i++) {
      const j = await queue.getJob(`pro-${i}`);
      expect(await j!.getState()).toBe("delayed");
      expect(j!.attemptsMade).toBe(0);
    }
  });

  it("retirada: cada job retido sai exatamente uma vez, sem tentativa gasta", async () => {
    h.stopped.delete("org-1");
    const delayed = await queue.getJobs(["delayed"]);
    await Promise.all(delayed.map((j) => j.promote()));
    await waitFor(async () => (await queue.getJobCounts("completed")).completed === 40);
    const pro = providerCalls.filter((id) => id.startsWith("pro-") || id.startsWith("leg1-"));
    expect(pro.length).toBe(20);
    expect(new Set(pro).size).toBe(20);
    // O BullMQ conta a execução que concluiu como 1 tentativa; a retenção não somou nada.
    for (let i = 0; i < 10; i++) {
      expect((await queue.getJob(`pro-${i}`))!.attemptsMade).toBe(1);
    }
  });

  it("retido três vezes seguidas e depois liberado: conclui com 1 tentativa (attempts: 1 não esgota)", async () => {
    h.stopped.add("org-5");
    await queue.add("send", { id: "rep-1", org: "org-5", guardVersion: 1, proactive: { origin: "agenda", organizationId: "org-5" } }, { jobId: "rep-1", attempts: 1 });
    for (let k = 0; k < 3; k++) {
      await waitFor(async () => (await stateOf("rep-1")) === "delayed");
      expect((await queue.getJob("rep-1"))!.attemptsMade).toBe(0);
      if (k < 2) await (await queue.getJob("rep-1"))!.promote();
      await sleep(100);
    }
    h.stopped.delete("org-5");
    await (await queue.getJob("rep-1"))!.promote();
    await waitFor(async () => (await stateOf("rep-1")) === "completed");
    expect((await queue.getJob("rep-1"))!.attemptsMade).toBe(1);
    expect(providerCalls.filter((id) => id === "rep-1")).toEqual(["rep-1"]);
  });

  it("acionado entre o claim e o provedor: retido, provedor não chamado", async () => {
    await queue.add("send", { id: "mid-1", org: "org-3", guardVersion: 1, proactive: { origin: "campaign", organizationId: "org-3" }, flipBeforeSend: true }, { jobId: "mid-1", attempts: 3 });
    await waitFor(async () => (await stateOf("mid-1")) === "delayed");
    expect(providerCalls).not.toContain("mid-1");
    expect((await queue.getJob("mid-1"))!.attemptsMade).toBe(0);
  });

  it("validade: job retido criado há mais de 24 h é descartado e registrado, sem provedor", async () => {
    h.stopped.add("org-6");
    await queue.add("send", { id: "old-1", org: "org-6", guardVersion: 1, proactive: { origin: "campaign", organizationId: "org-6" } }, { jobId: "old-1", attempts: 3, timestamp: Date.now() - 25 * 3_600_000 });
    await waitFor(async () => (await stateOf("old-1")) === "completed");
    expect(providerCalls).not.toContain("old-1");
    expect(expired).toContain("old-1:stopped");
  });

  it("liberada a chave, job retido além da validade não sai (sem lote de vencidas)", async () => {
    h.stopped.add("org-7");
    await queue.add("send", { id: "rel-1", org: "org-7", guardVersion: 1, proactive: { origin: "automation", organizationId: "org-7" } }, { jobId: "rel-1", attempts: 3 });
    await waitFor(async () => (await stateOf("rel-1")) === "delayed");
    const held = await queue.getJob("rel-1");
    expect(held!.data.proactiveHeldSince).toBeGreaterThan(0);
    // Simula 25 h de retenção: recua o início gravado no próprio job.
    await held!.updateData({ ...held!.data, proactiveHeldSince: Date.now() - 25 * 3_600_000 });
    h.stopped.delete("org-7");
    await held!.promote();
    await waitFor(async () => (await stateOf("rel-1")) === "completed");
    expect(providerCalls).not.toContain("rel-1");
    expect(expired).toContain("rel-1:stopped");
  });

  it("sem organização: retém até 1 h e depois descarta com registro (não gira para sempre)", async () => {
    await queue.add("send", { id: "noorg-new", org: "org-8", guardVersion: 1, proactive: { origin: "campaign", organizationId: null as never }, noOwner: true }, { jobId: "noorg-new", attempts: 3 });
    await queue.add("send", { id: "noorg-old", org: "org-8", guardVersion: 1, proactive: { origin: "campaign", organizationId: null as never }, noOwner: true }, { jobId: "noorg-old", attempts: 3, timestamp: Date.now() - 2 * 3_600_000 });
    await waitFor(async () => (await stateOf("noorg-new")) === "delayed" && (await stateOf("noorg-old")) === "completed");
    expect(expired).toContain("noorg-old:no_org");
    expect(providerCalls).not.toContain("noorg-old");
    expect(providerCalls).not.toContain("noorg-new");
  });

  it("erro comum do provedor continua gastando tentativa até falhar", async () => {
    await queue.add("send", { id: "err-1", org: "org-4", guardVersion: 1, proactive: { origin: "automation", organizationId: "org-4" }, providerError: true }, { jobId: "err-1", attempts: 2, backoff: { type: "fixed", delay: 20 } });
    await waitFor(async () => (await stateOf("err-1")) === "failed");
    expect((await queue.getJob("err-1"))!.attemptsMade).toBe(2);
  });
});
