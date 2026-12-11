import { DelayedError } from "bullmq";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Soltura do freio de envio proativo em ritmo controlado, teto de atraso e
 * backoff (opcionais por org). Banco simulado em memória, compartilhado
 * entre "réplicas" (chamadas concorrentes), com troca condicional como o
 * Postgres.
 */
const db = vi.hoisted(() => ({
  rows: new Map<string, { id: string; organizationId: string; key: string; value: string; updatedAt?: Date }>(),
  seq: 0,
}));

const k = (org: string, key: string) => `${org}|${key}`;
function setting(org: string, key: string, value: string | null) {
  if (value === null) db.rows.delete(k(org, key));
  else db.rows.set(k(org, key), { id: `row-${++db.seq}`, organizationId: org, key, value });
}
const tick = () => new Promise((r) => setImmediate(r));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async (a: { where: { organizationId: string; key: string } }) => {
        await tick();
        const r = db.rows.get(k(a.where.organizationId, a.where.key));
        return r ? { ...r } : null;
      }),
      create: vi.fn(async (a: { data: { organizationId: string; key: string; value: string } }) => {
        await tick();
        if (db.rows.has(k(a.data.organizationId, a.data.key))) throw new Error("P2002");
        db.rows.set(k(a.data.organizationId, a.data.key), { id: `row-${++db.seq}`, ...a.data });
        return {};
      }),
      updateMany: vi.fn(async (a: { where: { id: string; value: string }; data: { value: string } }) => {
        await tick();
        for (const r of db.rows.values()) {
          if (r.id === a.where.id && r.value === a.where.value) {
            r.value = a.data.value;
            return { count: 1 };
          }
        }
        return { count: 0 };
      }),
    },
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import {
  clearReleaseSlotCounter,
  gateReleasedItem,
  holdRequeueDelayMs,
  parseHoldBackoffMaxMs,
  parseHoldMaxDelayMs,
  parseReleaseRatePerMinute,
  PROACTIVE_HOLD_BACKOFF_MAX_MINUTES_KEY,
  PROACTIVE_HOLD_BASE_REQUEUE_MS,
  PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY,
  PROACTIVE_RELEASE_NEXT_SLOT_KEY,
  PROACTIVE_RELEASE_RATE_KEY,
  reserveReleaseSlot,
} from "./proactive-release";
import { PROACTIVE_SENDS_STOPPED_KEY, readProactiveHoldLimitMs } from "./proactive-send-guard";
import { guardQueueJob, PROACTIVE_HOLD_REQUEUE_MS, type QueueGuardInput } from "./proactive-send-queue";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;

beforeEach(() => {
  db.rows.clear();
});

describe("leitura das chaves (padrão = comportamento anterior)", () => {
  it("ausente ou inválido não muda nada", () => {
    for (const v of [null, undefined, "", "0", "-1", "abc", "1.5", "601", "99999"]) {
      expect(parseReleaseRatePerMinute(v)).toBeNull();
    }
    for (const v of [null, "0", "x", "4321"]) expect(parseHoldMaxDelayMs(v)).toBeNull();
    for (const v of [null, "x", "4", "241"]) expect(parseHoldBackoffMaxMs(v)).toBe(PROACTIVE_HOLD_BASE_REQUEUE_MS);
  });

  it("valores válidos", () => {
    expect(parseReleaseRatePerMinute("30")).toBe(30);
    expect(parseHoldMaxDelayMs("90")).toBe(90 * MIN);
    expect(parseHoldBackoffMaxMs("60")).toBe(60 * MIN);
  });

  it("teto efetivo = menor entre horas e minutos; sem a chave nova, só as horas", async () => {
    expect(await readProactiveHoldLimitMs("org-1")).toBe(24 * HOUR);
    setting("org-1", PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY, "90");
    expect(await readProactiveHoldLimitMs("org-1")).toBe(90 * MIN);
    setting("org-1", PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY, "4000");
    expect(await readProactiveHoldLimitMs("org-1")).toBe(24 * HOUR);
    setting("org-2", "proactive.holdMaxHours", "2");
    setting("org-2", PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY, "180");
    expect(await readProactiveHoldLimitMs("org-2")).toBe(2 * HOUR);
  });
});

describe("ritmo respeitado com duas réplicas", () => {
  it("16 reservas concorrentes de duas réplicas: horários distintos, no mínimo 2 s entre si (30/min)", async () => {
    const replica = () => Promise.all(Array.from({ length: 8 }, () => reserveReleaseSlot({ organizationId: "org-1", ratePerMinute: 30, now: NOW })));
    const [a, b] = await Promise.all([replica(), replica()]);
    const all = [...a, ...b];
    expect(all.every((s) => s !== null)).toBe(true);
    const slots = all.filter((s): s is number => s !== null).sort((x, y) => x - y);
    expect(new Set(slots).size).toBe(slots.length);
    for (let i = 1; i < slots.length; i++) expect(slots[i] - slots[i - 1]).toBeGreaterThanOrEqual(2000);
    expect(slots).toHaveLength(16);
    // Nunca mais de 30 por janela de 60 s.
    for (let i = 0; i + 30 < slots.length; i++) expect(slots[i + 30] - slots[i]).toBeGreaterThanOrEqual(60_000);
  });

  it("gate: com ritmo, o 1º sai já e os seguintes são adiados para horários próprios; com horário reservado, sai sem reservar de novo", async () => {
    setting("org-1", PROACTIVE_RELEASE_RATE_KEY, "30");
    const g1 = await gateReleasedItem({ organizationId: "org-1", now: NOW });
    const g2 = await gateReleasedItem({ organizationId: "org-1", now: NOW });
    const g3 = await gateReleasedItem({ organizationId: "org-1", now: NOW });
    expect(g1).toEqual({ go: true });
    expect(g2).toMatchObject({ go: false, at: NOW + 2000, slot: NOW + 2000 });
    expect(g3).toMatchObject({ go: false, at: NOW + 4000, slot: NOW + 4000 });
    const before = db.rows.get(k("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY))!.value;
    expect(await gateReleasedItem({ organizationId: "org-1", now: NOW + 2000, reservedSlot: NOW + 2000 })).toEqual({ go: true });
    expect(db.rows.get(k("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY))!.value).toBe(before);
  });

  it("sem a chave: tudo sai na hora e nada é gravado (padrão)", async () => {
    for (let i = 0; i < 5; i++) expect(await gateReleasedItem({ organizationId: "org-1", now: NOW })).toEqual({ go: true });
    expect(db.rows.size).toBe(0);
  });

  it("cross-org: o ritmo e o contador de uma org não afetam a outra", async () => {
    setting("org-a", PROACTIVE_RELEASE_RATE_KEY, "1");
    expect(await gateReleasedItem({ organizationId: "org-a", now: NOW })).toEqual({ go: true });
    expect(await gateReleasedItem({ organizationId: "org-a", now: NOW })).toMatchObject({ go: false, at: NOW + MIN });
    // org-b sem ritmo: sai na hora, sem tocar na linha da org-a.
    expect(await gateReleasedItem({ organizationId: "org-b", now: NOW })).toEqual({ go: true });
    // org-c com ritmo próprio: contador próprio.
    setting("org-c", PROACTIVE_RELEASE_RATE_KEY, "60");
    expect(await gateReleasedItem({ organizationId: "org-c", now: NOW })).toEqual({ go: true });
    expect(await gateReleasedItem({ organizationId: "org-c", now: NOW })).toMatchObject({ go: false, at: NOW + 1000 });
    expect(db.rows.has(k("org-b", PROACTIVE_RELEASE_NEXT_SLOT_KEY))).toBe(false);
  });
});

describe("backoff da nova leitura do retido", () => {
  it("sem teto configurado: 5 min fixos (como antes)", () => {
    for (const h of [0, 1, 10, 600]) expect(holdRequeueDelayMs({ sinceMs: NOW - h * MIN, nowMs: NOW, capMs: PROACTIVE_HOLD_BASE_REQUEUE_MS })).toBe(5 * MIN);
  });

  it("20 h retido: 240 leituras fixas viram poucas com teto de 60 min", () => {
    const run = (cap: number) => {
      let t = 0;
      let n = 0;
      while (t < 20 * HOUR) {
        n++;
        t += holdRequeueDelayMs({ sinceMs: n === 1 ? null : 0, nowMs: t, capMs: cap });
      }
      return n;
    };
    expect(run(5 * MIN)).toBe(240);
    expect(run(60 * MIN)).toBeLessThan(30);
  });
});

describe("backoff respeita o prazo do teto", () => {
  it("backoff 240 e teto 30 min: nunca passa do prazo; leituras em 5, 10, 20 e depois no prazo", () => {
    const cap = 240 * MIN;
    const deadline = 30 * MIN;
    let t = 0;
    const reads = [0];
    while (t < deadline) {
      t += holdRequeueDelayMs({ sinceMs: 0, nowMs: t, capMs: cap, deadlineMs: deadline });
      reads.push(t);
    }
    // 1ª leitura (t=0, since=0) usa o piso de 5 min; o prazo é lido sem pulo.
    expect(reads.every((r, i) => i === 0 || r - reads[i - 1] >= 5 * MIN)).toBe(true);
    expect(reads.filter((r) => r <= deadline + 5 * MIN).length).toBe(reads.length);
    expect(Math.min(...reads.filter((r) => r >= deadline))).toBeLessThanOrEqual(deadline + 5 * MIN);
  });

  it("item liberado aos 21 min é relido em 9 min (aos 30), não aos 40", () => {
    expect(holdRequeueDelayMs({ sinceMs: 0, nowMs: 21 * MIN, capMs: 240 * MIN, deadlineMs: 30 * MIN })).toBe(9 * MIN);
  });

  it("piso de 5 min e sem prazo = backoff antigo", () => {
    expect(holdRequeueDelayMs({ sinceMs: 0, nowMs: 29 * MIN, capMs: 240 * MIN, deadlineMs: 30 * MIN })).toBe(5 * MIN);
    expect(holdRequeueDelayMs({ sinceMs: 0, nowMs: 21 * MIN, capMs: 240 * MIN })).toBe(21 * MIN);
    expect(holdRequeueDelayMs({ sinceMs: 0, nowMs: 21 * MIN, capMs: 5 * MIN, deadlineMs: 30 * MIN })).toBe(5 * MIN);
  });
});

describe("contador de horários ao mudar o freio", () => {
  it("clearReleaseSlotCounter apaga só a chave do contador da org", async () => {
    const calls: unknown[] = [];
    await clearReleaseSlotCounter({ organizationSetting: { deleteMany: async (a) => void calls.push(a) } }, "org-1");
    expect(calls).toEqual([{ where: { organizationId: "org-1", key: PROACTIVE_RELEASE_NEXT_SLOT_KEY } }]);
  });
});

describe("fila: soltura em ritmo, teto e backoff", () => {
  const job = (data: Record<string, unknown>) => {
    const j = {
      id: "job-1",
      data,
      moveToDelayed: vi.fn(async (_ts: number, _t?: string) => undefined),
      updateData: vi.fn(async (d: Record<string, unknown>) => {
        j.data = d;
      }),
    };
    return j;
  };
  const input = (j: { data: Record<string, unknown> }, org = "org-1", onExpired = vi.fn(async () => undefined)): QueueGuardInput => ({
    queue: "meta-outbound",
    payload: j.data as QueueGuardInput["payload"],
    resolveOrganizationId: async () => org,
    onExpired,
  });
  const mark = (org: string) => ({ origin: "automation" as const, organizationId: org });
  const held = (org: string, since: number) => ({ guardVersion: 1, proactive: mark(org), proactiveHeldSince: since });

  it("padrão sem config: retido e liberado sai na hora, como hoje", async () => {
    const j = job(held("org-1", NOW - 3 * HOUR));
    const r = await guardQueueJob(j, "t", input(j), () => NOW);
    expect(r).toEqual({ action: "proceed", mark: mark("org-1") });
    expect(j.moveToDelayed).not.toHaveBeenCalled();
    expect(j.updateData).not.toHaveBeenCalled();
    expect(db.rows.size).toBe(0);
  });

  it("com ritmo, duas réplicas: 10 retidos liberados saem a 30/min; cada job adiado volta no seu horário e sai sem reservar de novo", async () => {
    setting("org-1", PROACTIVE_RELEASE_RATE_KEY, "30");
    const jobs = Array.from({ length: 10 }, () => job(held("org-1", NOW - HOUR)));
    const run = async (j: ReturnType<typeof job>, at: number) => {
      try {
        const r = await guardQueueJob(j, "t", input(j), () => at);
        return { sentAt: at, r };
      } catch (e) {
        expect(e).toBeInstanceOf(DelayedError);
        return { delayedTo: j.moveToDelayed.mock.calls.at(-1)![0] };
      }
    };
    const replicaA = Promise.all(jobs.slice(0, 5).map((j) => run(j, NOW)));
    const replicaB = Promise.all(jobs.slice(5).map((j) => run(j, NOW)));
    const first = [...(await replicaA), ...(await replicaB)];
    const sentNow = first.filter((x) => "sentAt" in x).length;
    const delayed = first.flatMap((x) => ("delayedTo" in x ? [x.delayedTo as number] : [])).sort((a, b) => a - b);
    expect(sentNow).toBe(1);
    expect(delayed).toHaveLength(9);
    expect(new Set(delayed).size).toBe(9);
    delayed.forEach((d, i) => expect(d).toBe(NOW + 2000 * (i + 1)));
    // Voltam nos horários reservados: saem todos, sem nova reserva.
    const slotBefore = db.rows.get(k("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY))!.value;
    const sentTimes: number[] = [NOW];
    for (const j of jobs.filter((x) => (x.data as { proactiveReleaseSlot?: number }).proactiveReleaseSlot !== undefined)) {
      const slot = (j.data as { proactiveReleaseSlot: number }).proactiveReleaseSlot;
      const r = await guardQueueJob(j, "t", input(j), () => slot);
      expect(r).toMatchObject({ action: "proceed" });
      sentTimes.push(slot);
    }
    sentTimes.sort((a, b) => a - b);
    expect(sentTimes).toHaveLength(10);
    for (let i = 1; i < sentTimes.length; i++) expect(sentTimes[i] - sentTimes[i - 1]).toBeGreaterThanOrEqual(2000);
    expect(db.rows.get(k("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY))!.value).toBe(slotBefore);
  });

  it("job novo (nunca retido) não é segurado pelo ritmo", async () => {
    setting("org-1", PROACTIVE_RELEASE_RATE_KEY, "1");
    setting("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY, String(NOW + HOUR));
    const j = job({ guardVersion: 1, proactive: mark("org-1") });
    expect(await guardQueueJob(j, "t", input(j), () => NOW)).toMatchObject({ action: "proceed" });
  });

  it("teto de atraso: além dele descarta e registra; dentro dele envia; sem a chave vale só a validade de 24 h", async () => {
    setting("org-1", PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY, "30");
    const over = job(held("org-1", NOW - 31 * MIN));
    const onExpired = vi.fn(async () => undefined);
    expect(await guardQueueJob(over, "t", input(over, "org-1", onExpired), () => NOW)).toEqual({ action: "discard" });
    expect(onExpired).toHaveBeenCalledWith({ origin: "automation", reason: "stopped" });
    const within = job(held("org-1", NOW - 29 * MIN));
    expect(await guardQueueJob(within, "t", input(within), () => NOW)).toMatchObject({ action: "proceed" });
    // outra org, sem a chave: 31 min retido ainda sai (padrão).
    const other = job(held("org-2", NOW - 31 * MIN));
    expect(await guardQueueJob(other, "t", input(other, "org-2"), () => NOW)).toMatchObject({ action: "proceed" });
  });

  it("ritmo + teto: 1/min, teto 30 min, 500 retidos há 20 min: quem não cabe no prazo é descartado já e o contador fica em agora + teto", async () => {
    setting("org-1", PROACTIVE_RELEASE_RATE_KEY, "1");
    setting("org-1", PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY, "30");
    const jobs = Array.from({ length: 500 }, () => job(held("org-1", NOW - 20 * MIN)));
    let sent = 0;
    let delayed = 0;
    let discarded = 0;
    let maxDelayedTo = 0;
    const onExpired = vi.fn(async () => undefined);
    for (const j of jobs) {
      try {
        const r = await guardQueueJob(j, "t", input(j, "org-1", onExpired), () => NOW);
        if (r.action === "discard") discarded++;
        else sent++;
      } catch (e) {
        expect(e).toBeInstanceOf(DelayedError);
        delayed++;
        maxDelayedTo = Math.max(maxDelayedTo, j.moveToDelayed.mock.calls.at(-1)![0]);
      }
    }
    // Prazo = NOW + 10 min: horários NOW..NOW+10 min (11 itens) cabem; o resto é descartado.
    expect(sent).toBe(1);
    expect(delayed).toBe(10);
    expect(discarded).toBe(489);
    expect(onExpired).toHaveBeenCalledTimes(489);
    expect(maxDelayedTo).toBe(NOW + 10 * MIN);
    // O contador nunca passa de prazo + 1 intervalo; um item novo liberado depois não fica atrás de fantasmas.
    expect(Number(db.rows.get(k("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY))!.value)).toBe(NOW + 11 * MIN);
    const fresh = job(held("org-1", NOW + HOUR - 1 * MIN));
    await expect(guardQueueJob(fresh, "t", input(fresh), () => NOW + HOUR)).resolves.toMatchObject({ action: "proceed" });
  });

  it("gate: sem prazo (padrão) a reserva segue sem descartar; descarte não avança o contador", async () => {
    setting("org-1", PROACTIVE_RELEASE_RATE_KEY, "1");
    setting("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY, String(NOW + 5 * MIN));
    expect(await gateReleasedItem({ organizationId: "org-1", now: NOW })).toMatchObject({ go: false, slot: NOW + 5 * MIN });
    const before = db.rows.get(k("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY))!.value;
    expect(
      await gateReleasedItem({ organizationId: "org-1", now: NOW, resolveDeadline: async () => NOW + 2 * MIN }),
    ).toEqual({ go: false, expired: true });
    expect(db.rows.get(k("org-1", PROACTIVE_RELEASE_NEXT_SLOT_KEY))!.value).toBe(before);
    // Org sem ritmo: o prazo nem é lido.
    const resolve = vi.fn(async () => NOW);
    expect(await gateReleasedItem({ organizationId: "org-2", now: NOW, resolveDeadline: resolve })).toEqual({ go: true });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("teto de atraso também vale com o freio ainda ligado (descarta em vez de segurar)", async () => {
    setting("org-1", PROACTIVE_HOLD_MAX_DELAY_MINUTES_KEY, "30");
    setting("org-1", PROACTIVE_SENDS_STOPPED_KEY, "true");
    const j = job(held("org-1", NOW - 45 * MIN));
    const onExpired = vi.fn(async () => undefined);
    expect(await guardQueueJob(j, "t", input(j, "org-1", onExpired), () => NOW)).toEqual({ action: "discard" });
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it("backoff na fila: padrão 5 min; com teto de 60 min cresce até ele", async () => {
    setting("org-1", PROACTIVE_SENDS_STOPPED_KEY, "true");
    const j0 = job(held("org-1", NOW - 20 * MIN));
    await expect(guardQueueJob(j0, "t", input(j0), () => NOW)).rejects.toBeInstanceOf(DelayedError);
    expect(j0.moveToDelayed.mock.calls[0][0]).toBe(NOW + PROACTIVE_HOLD_REQUEUE_MS);

    setting("org-1", PROACTIVE_HOLD_BACKOFF_MAX_MINUTES_KEY, "60");
    const j1 = job(held("org-1", NOW - 20 * MIN));
    await expect(guardQueueJob(j1, "t", input(j1), () => NOW)).rejects.toBeInstanceOf(DelayedError);
    expect(j1.moveToDelayed.mock.calls[0][0]).toBe(NOW + 20 * MIN);
    const j2 = job(held("org-1", NOW - 10 * HOUR));
    await expect(guardQueueJob(j2, "t", input(j2), () => NOW)).rejects.toBeInstanceOf(DelayedError);
    expect(j2.moveToDelayed.mock.calls[0][0]).toBe(NOW + 60 * MIN);
  });

  it("cross-org na fila: freio e ritmo da org A não seguram o job da org B", async () => {
    setting("org-a", PROACTIVE_SENDS_STOPPED_KEY, "true");
    setting("org-a", PROACTIVE_RELEASE_RATE_KEY, "1");
    const jb = job(held("org-b", NOW - HOUR));
    expect(await guardQueueJob(jb, "t", input(jb, "org-b"), () => NOW)).toMatchObject({ action: "proceed" });
  });
});
