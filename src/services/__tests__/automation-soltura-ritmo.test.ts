/**
 * Soltura do freio de proativos (opcional por org) no passo de automação
 * retido: ritmo na retomada (duas réplicas), teto de atraso com registro
 * `expired_on_hold`, backoff da nova leitura e isolamento entre orgs.
 * Banco simulado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    settings: new Map<string, { id: string; value: string }>(),
    seq: 0,
    ctxRows: new Map<string, Record<string, unknown>>(),
    ctxUpdateMany: vi.fn(),
    ctxUpdate: vi.fn(),
    logCreate: vi.fn(async (..._a: unknown[]) => ({ id: "log" })),
    continueFromStep: vi.fn(async () => undefined),
  };
});
const sk = (org: string, key: string) => `${org}|${key}`;
const tick = () => new Promise((r) => setImmediate(r));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: {
      findFirst: vi.fn(async (a: { where: { organizationId: string; key: string } }) => {
        await tick();
        const r = h.settings.get(sk(a.where.organizationId, a.where.key));
        return r ? { ...r } : null;
      }),
      create: vi.fn(async (a: { data: { organizationId: string; key: string; value: string } }) => {
        await tick();
        const key = sk(a.data.organizationId, a.data.key);
        if (h.settings.has(key)) throw new Error("P2002");
        h.settings.set(key, { id: `s-${++h.seq}`, value: a.data.value });
        return {};
      }),
      updateMany: vi.fn(async (a: { where: { id: string; value: string }; data: { value: string } }) => {
        await tick();
        for (const r of h.settings.values()) {
          if (r.id === a.where.id && r.value === a.where.value) {
            r.value = a.data.value;
            return { count: 1 };
          }
        }
        return { count: 0 };
      }),
    },
    automationContext: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    automationContext: {
      findUnique: vi.fn(async (a: { where: { id: string } }) => h.ctxRows.get(a.where.id) ?? null),
      updateMany: (...args: unknown[]) => h.ctxUpdateMany(...args),
      update: (...args: unknown[]) => h.ctxUpdate(...args),
    },
    automationLog: { create: (...args: unknown[]) => h.logCreate(...args) },
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/services/automation-executor", () => ({ continueFromStep: h.continueFromStep }));

import { runWithContext } from "@/lib/request-context";
import { PROACTIVE_RELEASE_SLOT_VAR, processTimeout } from "@/services/automation-context";

const NOW = new Date("2026-12-11T12:00:00Z");
const MIN = 60_000;
const HOUR = 3_600_000;
const sset = (org: string, key: string, value: string) => h.settings.set(sk(org, key), { id: `s-${++h.seq}`, value });

function addCtx(id: string, org: string, over: Record<string, unknown> = {}, sinceAgoMs = 2 * HOUR) {
  h.ctxRows.set(id, {
    id,
    organizationId: org,
    automationId: "auto-1",
    contactId: `ct-${id}`,
    status: "RUNNING",
    currentStepId: "step-send",
    timeoutAt: new Date(NOW.getTime() - 1000),
    variables: {
      conversationId: "c",
      __proactiveHoldStepId: "step-send",
      __proactiveHoldSince: new Date(NOW.getTime() - sinceAgoMs).toISOString(),
    },
    createdAt: NOW,
    updatedAt: NOW,
    automation: { id: "auto-1", name: "Régua", steps: [{ id: "step-send", type: "send_whatsapp_message", position: 0, config: {} }] },
    ...over,
  });
}
const run = (id: string) =>
  runWithContext({ organizationId: String(h.ctxRows.get(id)!.organizationId), userId: "system", isSuperAdmin: false }, () => processTimeout(id));
const deferrals = () =>
  h.ctxUpdateMany.mock.calls.filter((c) => (c[0] as { data: Record<string, unknown> }).data.variables !== undefined);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.clearAllMocks();
  h.settings.clear();
  h.ctxRows.clear();
  // Reserva do timeout (claim): conta 1; adiamento: aplica ao registro.
  h.ctxUpdateMany.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => {
    const row = h.ctxRows.get(a.where.id);
    if (row) Object.assign(row, a.data);
    return { count: 1 };
  });
  h.ctxUpdate.mockImplementation(async (a: { where: { id: string }; data: Record<string, unknown> }) => ({ ...h.ctxRows.get(a.where.id), ...a.data }));
});

describe("soltura em ritmo — passo de automação retido", () => {
  it("padrão sem config: todos os retidos liberados executam na hora, como hoje", async () => {
    for (let i = 0; i < 5; i++) addCtx(`c${i}`, "org-1");
    await Promise.all([0, 1, 2, 3, 4].map((i) => run(`c${i}`)));
    expect(h.continueFromStep).toHaveBeenCalledTimes(5);
    expect(deferrals()).toHaveLength(0);
    expect([...h.settings.keys()]).toEqual([]);
  });

  it("30/min com duas réplicas: 1 sai agora, os demais voltam em horários distintos de 2 s; no horário saem sem nova reserva", async () => {
    sset("org-1", "proactive.release.ratePerMinute", "30");
    for (let i = 0; i < 6; i++) addCtx(`c${i}`, "org-1");
    await Promise.all([run("c0"), run("c1"), run("c2"), run("c3"), run("c4"), run("c5")]);
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    const slots = deferrals().map((c) => (c[0] as { data: { timeoutAt: Date } }).data.timeoutAt.getTime()).sort((a, b) => a - b);
    expect(slots).toEqual([2, 4, 6, 8, 10].map((n) => NOW.getTime() + n * 1000));
    const next = h.settings.get(sk("org-1", "proactive.release.nextSlotAt"))!.value;

    // Passa o tempo: cada um volta no seu horário e executa, sem reservar de novo.
    vi.setSystemTime(new Date(NOW.getTime() + 11_000));
    for (const [id, row] of h.ctxRows) {
      if ((row.variables as Record<string, unknown>)[PROACTIVE_RELEASE_SLOT_VAR] !== undefined) await run(id);
    }
    expect(h.continueFromStep).toHaveBeenCalledTimes(6);
    expect(h.settings.get(sk("org-1", "proactive.release.nextSlotAt"))!.value).toBe(next);
    // O horário reservado não vai junto para o passo.
    for (const c of h.continueFromStep.mock.calls) expect(JSON.stringify(c)).not.toContain(PROACTIVE_RELEASE_SLOT_VAR);
  });

  it("cross-org: o ritmo da org A não atrasa a org B", async () => {
    sset("org-a", "proactive.release.ratePerMinute", "1");
    addCtx("a1", "org-a");
    addCtx("a2", "org-a");
    addCtx("b1", "org-b");
    addCtx("b2", "org-b");
    await Promise.all([run("a1"), run("a2"), run("b1"), run("b2")]);
    const done = h.continueFromStep.mock.calls.map((c) => (c as unknown as string[])[1]);
    expect(done.sort()).toEqual(["ct-a1", "ct-b1", "ct-b2"]);
    expect(deferrals()).toHaveLength(1);
  });

  it("teto de atraso: além dele o fluxo é encerrado sem envio e fica registrado (expired_on_hold); dentro dele envia", async () => {
    sset("org-1", "proactive.hold.maxDelayMinutes", "30");
    addCtx("late", "org-1", {}, 31 * MIN);
    addCtx("ok", "org-1", {}, 29 * MIN);
    await run("late");
    expect(h.continueFromStep).not.toHaveBeenCalled();
    expect(h.ctxUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ currentStepId: null }) }));
    expect(h.logCreate).toHaveBeenCalledTimes(1);
    expect(h.logCreate.mock.calls[0]![0]).toMatchObject({
      data: { status: "HELD_EXPIRED", payload: { reason: "expired_on_hold" } },
    });
    await run("ok");
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
  });

  it("sem a chave de teto, 31 min retido ainda envia (só vale a validade de 24 h); outra org com teto não interfere", async () => {
    sset("org-a", "proactive.hold.maxDelayMinutes", "10");
    addCtx("b", "org-b", {}, 31 * MIN);
    await run("b");
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.logCreate).not.toHaveBeenCalled();
  });

  it("o teto também vale para quem está esperando o horário de soltura", async () => {
    sset("org-1", "proactive.release.ratePerMinute", "1");
    sset("org-1", "proactive.hold.maxDelayMinutes", "30");
    addCtx("x1", "org-1", {}, 20 * MIN);
    addCtx("x2", "org-1", {}, 20 * MIN);
    await run("x1");
    await run("x2");
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    // x2 foi adiado 1 min; volta 15 min depois do horário, retido há 36 min > 30.
    vi.setSystemTime(new Date(NOW.getTime() + 16 * MIN));
    await run("x2");
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(h.logCreate).toHaveBeenCalledTimes(1);
  });

  it("ritmo + teto: quem não cabe no prazo é encerrado já (expired_on_hold), sem reservar horário nem ficar RUNNING além do teto", async () => {
    sset("org-1", "proactive.release.ratePerMinute", "1");
    sset("org-1", "proactive.hold.maxDelayMinutes", "30");
    for (let i = 0; i < 20; i++) addCtx(`y${i}`, "org-1", {}, 20 * MIN);
    for (let i = 0; i < 20; i++) await run(`y${i}`);
    // Prazo = agora + 10 min: 11 horários (1 agora + 10 adiados); os outros 9 encerrados.
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    expect(deferrals()).toHaveLength(10);
    const latest = Math.max(...deferrals().map((c) => (c[0] as { data: { timeoutAt: Date } }).data.timeoutAt.getTime()));
    expect(latest).toBe(NOW.getTime() + 10 * MIN);
    expect(h.logCreate).toHaveBeenCalledTimes(9);
    expect(h.logCreate.mock.calls[0]![0]).toMatchObject({ data: { status: "HELD_EXPIRED", payload: { reason: "expired_on_hold" } } });
    expect(Number(h.settings.get(sk("org-1", "proactive.release.nextSlotAt"))!.value)).toBe(NOW.getTime() + 11 * MIN);
  });
});

describe("passo retido pelo teto por conversa da trava de envio", () => {
  const capVars = { conversationId: "c", __guardCapHoldStepId: "step-send", __guardCapHoldTries: 1 };

  it("janela esvaziou: executa o MESMO passo de novo, sem a marca de retenção e sem ler o freio de proativos", async () => {
    addCtx("g1", "org-1", { variables: capVars });
    await run("g1");
    expect(h.continueFromStep).toHaveBeenCalledTimes(1);
    const [automationId, contactId, stepId, vars] = h.continueFromStep.mock.calls[0] as unknown as [string, string, string, Record<string, unknown>];
    expect([automationId, contactId, stepId]).toEqual(["auto-1", "ct-g1", "step-send"]);
    expect(vars.__guardCapHoldStepId).toBeUndefined();
    expect(vars.__guardCapHoldTries).toBe(1);
    expect(deferrals()).toHaveLength(0);
    expect(h.logCreate).not.toHaveBeenCalled();
  });
});
