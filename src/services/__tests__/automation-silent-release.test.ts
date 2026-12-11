import { beforeEach, describe, expect, it, vi } from "vitest";

type SkipRow = { id: string; organizationId: string; conversationId: string; reason: string; createdAt: Date; detail?: unknown };
type Cand = { skip_id: string; conversation_id: string; contact_id: string; message_id: string | null; skip_at: Date; inbound_at: Date; context_id?: string | null; automation_id?: string | null };

const h = vi.hoisted(() => ({
  skips: [] as SkipRow[],
  orgSetting: new Map<string, string | null>(),
  candidatesByOrg: new Map<string, Cand[]>(),
  queries: [] as Array<{ sql: string; values: unknown[] }>,
  org: null as string | null,
  aiCalls: [] as any[],
  agent: true,
  queued: [] as any[],
  distributions: [] as any[],
  distributionOk: false,
  events: [] as string[],
  convStillOrphan: true,
  waiting: false,
  failAi: false,
  failQueue: false,
  releasedBy: [] as Array<string | null>,
  dept: null as string | null,
  humanReply: false,
  queueOnlyAgent: false,
  aiOwned: true,
  aiTurn: false,
  queueNoEffect: false,
  staleRevertCalls: [] as any[],
  engineActs: true,
  orgMode: "smart" as string,
  routeMode: null as string | null,
  deptMode: null as string | null,
  pendingWheres: [] as any[],
  ctxWheres: [] as any[],
  afterSiblingsRead: null as null | (() => void),
  settingByKey: new Map<string, string>(),
  /** Valor da chave de minutos quando a org não tem o seu; undefined = chave ausente (padrão, desligada). */
  defaultMinutes: undefined as string | undefined,
  eventTexts: [] as string[],
  rawCalls: [] as Array<{ strings: string[]; values: unknown[] }>,
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    aiInboundSkip: {
      findMany: vi.fn(async (args: any) => {
        const w = args.where;
        let rows = h.skips.filter(
          (r) =>
            (w.reason?.in ? w.reason.in.includes(r.reason) : r.reason === w.reason) &&
            (!w.organizationId || r.organizationId === w.organizationId) &&
            (!w.conversationId || r.conversationId === w.conversationId) &&
            (!w.createdAt?.lte || r.createdAt <= w.createdAt.lte) &&
            (!w.createdAt?.gt || r.createdAt > w.createdAt.gt),
        );
        if (args.distinct) rows = rows.filter((r, i) => rows.findIndex((x) => x.organizationId === r.organizationId) === i);
        const snapshot = rows.map((r) => ({ id: r.id, organizationId: r.organizationId, detail: r.detail ?? null }));
        if (args.where.conversationId && h.afterSiblingsRead) {
          const hook = h.afterSiblingsRead;
          h.afterSiblingsRead = null;
          hook(); // outra réplica liquida a linha depois desta leitura
        }
        return snapshot;
      }),
      create: vi.fn(async (args: any) => {
        h.skips.push({ id: `new-${h.skips.length}`, createdAt: NOW, ...args.data });
        return { id: "n" };
      }),
      updateMany: vi.fn(async (args: any) => {
        if (!args.where.id) {
          // retomada de reservas vencidas
          h.staleRevertCalls.push(args.where);
          const limit = args.where.detail.lt as number;
          let n = 0;
          for (const r of h.skips) {
            const at = (r.detail as any)?.claimedAtMs;
            if (r.reason === args.where.reason && r.organizationId === args.where.organizationId && typeof at === "number" && at < limit) {
              r.reason = args.data.reason;
              n++;
            }
          }
          return { count: n };
        }
        const ids: string[] = args.where.id.in;
        let count = 0;
        for (const r of h.skips) {
          if (ids.includes(r.id) && r.reason === args.where.reason) {
            r.reason = args.data.reason;
            if (args.data.detail) r.detail = args.data.detail;
            count++;
          }
        }
        return { count };
      }),
    },
    conversation: {
      findFirst: vi.fn(async (args: any) => {
        const a = args.where.assignedToId;
        if (a === null) return h.convStillOrphan ? { id: args.where.id } : null; // stillOrphan
        if (typeof a === "string") return h.aiOwned ? { id: args.where.id } : null; // IA é dona
        if (a?.not === null) return h.distributionOk ? { id: args.where.id } : null; // pessoa virou dona
        return null;
      }),
      findUnique: vi.fn(async (args: any) =>
        args.select?.routeMode !== undefined
          ? { routeMode: h.routeMode, department: h.deptMode ? { distributionMode: h.deptMode } : null }
          : {
        departmentId: h.dept,
        hasHumanReply: h.humanReply,
        channelRef: { type: "WHATSAPP", provider: "META" },
      },
      ),
    },
    conversationTurn: { findFirst: vi.fn(async () => (h.aiTurn ? { id: "t1" } : null)) },
    automationContext: {
      findFirst: vi.fn(async (args: any) => {
        h.ctxWheres.push(args.where);
        return h.waiting ? { id: "ctx" } : null;
      }),
    },
    distributionPending: {
      findFirst: vi.fn(async (args: any) => {
        h.pendingWheres.push(args.where);
        return h.queued.length > 0 && !h.queueNoEffect ? { id: "p1" } : null;
      }),
    },
    message: { findFirst: vi.fn(async () => ({ id: "m1", content: "oi" })) },
    // Reserva atômica: values = [reason novo, claimedAtMs, id, org, reason esperado]; exige handledAtMs ausente.
    $executeRaw: vi.fn(async (q: { strings?: string[]; sql?: string; values: unknown[] }) => {
      h.rawCalls.push({ strings: q.strings ?? [q.sql ?? ""], values: q.values });
      const [newReason, claimedAtMs, id, org, expected] = q.values as [string, number, string, string, string];
      const r = h.skips.find((x) => x.id === id && x.organizationId === org);
      if (!r || r.reason !== expected || (r.detail as any)?.handledAtMs != null) return 0;
      r.reason = newReason;
      r.detail = { ...((r.detail as object) ?? {}), claimedAtMs };
      return 1;
    }),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      h.queries.push({ sql: strings.join("?"), values });
      return h.candidatesByOrg.get(values[0] as string) ?? [];
    }),
  },
}));
vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: async (org: string, fn: () => Promise<unknown>) => {
    h.org = org;
    try { return await fn(); } finally { h.org = null; }
  },
}));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingOrDefault: vi.fn(async (k: string, d: string) =>
    h.settingByKey.get(`${h.org}:${k}`) ??
    (k === "automation.silentReleaseMinutes" ? (h.orgSetting.get(h.org ?? "") ?? h.defaultMinutes) : undefined) ??
    d),
}));
vi.mock("@/services/ai-v2/agent-resolver", () => ({
  resolveV2AgentForConversation: vi.fn(async () => (h.agent ? { userId: "ai", agentConfigId: "cfg", wasAssigned: false, queueOnly: h.queueOnlyAgent } : null)),
}));
vi.mock("@/services/ai/turn-manager", () => ({
  onInboundMessageForAi: vi.fn(async (a: any) => {
    if (h.failAi) throw new Error("boom");
    h.aiCalls.push({ ...a, org: h.org });
  }),
  turnChannelOf: () => "meta",
}));
vi.mock("@/services/ai/stuck-inbound-distribution", () => ({ canEngineAct: vi.fn(async () => h.engineActs) }));
vi.mock("@/services/distribution/mode", () => ({ getOrgDistributionModeFresh: vi.fn(async () => h.orgMode) }));
vi.mock("@/services/distribution/engine", () => ({
  executeDistribution: vi.fn(async (a: any) => {
    h.distributions.push(a);
    return { success: h.distributionOk };
  }),
}));
vi.mock("@/services/distribution/pending-shared", () => ({
  ensureConversationInWaitingQueue: vi.fn(async (a: any) => { if (h.failQueue) throw new Error("boom"); h.queued.push({ ...a, org: h.org }); }),
}));
vi.mock("@/services/conversation-events", () => ({
  createConversationEvent: vi.fn(async (a: { conversationId: string; text: string }) => { h.events.push(a.conversationId); h.eventTexts.push(a.text); return { id: "e" }; }),
}));

import {
  AI_AGE_SLACK_MINUTES,
  effectiveMaxAiAgeMinutes,
  parseSilentReleaseMaxAiAgeMinutes,
  parseSilentReleaseMinutes,
  releaseSilentAutomationConversations,
} from "../automation-silent-release";

const NOW = new Date("2026-12-11T18:00:00Z");
const at = (minAgo: number) => new Date(NOW.getTime() - minAgo * 60_000);

function seed(org: string, conv: string, minAgo = 15, skipId = `s-${conv}`, ids: { automationId?: string; contextId?: string } = {}) {
  h.skips.push({ id: skipId, organizationId: org, conversationId: conv, reason: "automation_consumed_silent", createdAt: at(minAgo), ...(ids.contextId ? { detail: { ...ids } } : {}) });
  const list = h.candidatesByOrg.get(org) ?? [];
  list.push({ skip_id: skipId, conversation_id: conv, contact_id: `ct-${conv}`, message_id: `m-${conv}`, skip_at: at(minAgo), inbound_at: at(minAgo), context_id: ids.contextId ?? null, automation_id: ids.automationId ?? null });
  h.candidatesByOrg.set(org, list);
}

beforeEach(() => {
  h.skips = [];
  h.orgSetting.clear();
  h.candidatesByOrg.clear();
  h.queries = [];
  h.aiCalls = [];
  h.agent = true;
  h.queued = [];
  h.distributions = [];
  h.distributionOk = false;
  h.events = [];
  h.convStillOrphan = true;
  h.waiting = false;
  h.failAi = false;
  h.failQueue = false;
  h.dept = null;
  h.humanReply = false;
  h.queueOnlyAgent = false;
  h.aiOwned = true;
  h.aiTurn = false;
  h.queueNoEffect = false;
  h.staleRevertCalls = [];
  h.engineActs = true;
  h.orgMode = "smart";
  h.routeMode = null;
  h.deptMode = null;
  h.pendingWheres = [];
  h.ctxWheres = [];
  h.afterSiblingsRead = null;
  h.settingByKey.clear();
  // Os testes de mecanismo presumem a soltura ligada com 10 min; a chave ausente tem testes próprios.
  h.defaultMinutes = "10";
  h.eventTexts = [];
  h.rawCalls = [];
});

describe("parseSilentReleaseMinutes", () => {
  it("padrão 0 (desligada): ausente, vazio ou inválido = 0; valor explícito vale; teto de 24 h", () => {
    expect(parseSilentReleaseMinutes(null)).toBe(0);
    expect(parseSilentReleaseMinutes(undefined)).toBe(0);
    expect(parseSilentReleaseMinutes("")).toBe(0);
    expect(parseSilentReleaseMinutes("0")).toBe(0);
    expect(parseSilentReleaseMinutes("10")).toBe(10);
    expect(parseSilentReleaseMinutes("25")).toBe(25);
    expect(parseSilentReleaseMinutes("abc")).toBe(0);
    expect(parseSilentReleaseMinutes("-5")).toBe(0);
    expect(parseSilentReleaseMinutes("999999")).toBe(1440);
  });
});

describe("releaseSilentAutomationConversations", () => {
  it("chave ausente (padrão): nenhum candidato é solto, nenhuma consulta de candidatos, nenhum evento, fila, IA ou linha nova", async () => {
    h.defaultMinutes = undefined;
    seed("orgA", "c1", 600);
    seed("orgB", "c2", 600);
    const before = JSON.stringify(h.skips);
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toEqual({ orgs: 0, released: 0, skipped: 0, failed: 0 });
    expect(h.queries).toHaveLength(0);
    expect(h.aiCalls).toHaveLength(0);
    expect(h.queued).toHaveLength(0);
    expect(h.distributions).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.rawCalls).toHaveLength(0);
    expect(h.staleRevertCalls).toHaveLength(0);
    expect(JSON.stringify(h.skips)).toBe(before);
    // dry-run também não conta candidatos
    expect(await releaseSilentAutomationConversations({ now: NOW, apply: false })).toEqual({ orgs: 0, released: 0, skipped: 0, failed: 0 });
    expect(h.queries).toHaveLength(0);
  });


  it("silêncio + 10 min sem saída, com agente de IA: a IA responde ao último inbound", async () => {
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 1, failed: 0 });
    expect(h.aiCalls).toEqual([
      expect.objectContaining({ organizationId: "orgA", conversationId: "c1", messageId: "m1", org: "orgA" }),
    ]);
    expect(h.queued).toHaveLength(0);
    expect(h.skips[0]).toMatchObject({ reason: "automation_consumed_silent", detail: { handled: "released", via: "ai", minutes: 10 } });
    expect(h.skips[1]).toMatchObject({
      reason: "automation_silent_released",
      detail: { skipId: "s-c1", via: "ai", minutes: 10, releasedAtMs: expect.any(Number) },
    });
    // cutoff = agora - 10 min
    const cutoff = h.queries[0].values[2] as Date;
    expect(cutoff.getTime()).toBe(NOW.getTime() - 10 * 60_000);
  });

  it("sem agente de IA: fila humana com origem AUTOMATION", async () => {
    h.agent = false;
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r.released).toBe(1);
    expect(h.aiCalls).toHaveLength(0);
    expect(h.distributions[0]).toMatchObject({ triggerSource: "AUTOMATION", conversationId: "c1", departmentId: null });
    expect(h.queued).toEqual([expect.objectContaining({ conversationId: "c1", triggerSource: "AUTOMATION" })]);
    expect(h.skips[0]).toMatchObject({ reason: "automation_consumed_silent", detail: { handled: "released", via: "queue", minutes: 10 } });
    expect(h.skips[1]).toMatchObject({ reason: "automation_silent_released", detail: { via: "queue" } });
    expect(h.events).toEqual(["c1"]);
  });

  it("distribuição que atribui não enfileira de novo", async () => {
    h.agent = false;
    h.distributionOk = true;
    seed("orgA", "c1");
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.queued).toHaveLength(0);
  });

  it("consulta exclui automação ainda esperando com prazo, fila, resposta e dono", async () => {
    await releaseSilentAutomationConversations({ now: NOW, organizationId: "orgA" });
    h.skips.push({ id: "x", organizationId: "orgA", conversationId: "c9", reason: "automation_consumed_silent", createdAt: at(30) });
    await releaseSilentAutomationConversations({ now: NOW, organizationId: "orgA" });
    const sql = h.queries[0].sql;
    expect(sql).toContain('ac."timeoutAt" IS NOT NULL');
    expect(sql).toContain("ac.status IN ('RUNNING', 'PAUSED')");
    expect(sql).toContain("m.direction = 'out'");
    expect(sql).toContain('c."assignedToId" IS NULL');
    expect(sql).toContain("c.status = 'OPEN'");
    expect(sql).toContain("distribution_pending");
  });

  it("automação passou a esperar com prazo depois da consulta: nada, linhas voltam", async () => {
    seed("orgA", "c1");
    h.waiting = true;
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 0, skipped: 1 });
    expect(h.aiCalls).toHaveLength(0);
    expect(h.queued).toHaveLength(0);
    expect(h.skips[0].reason).toBe("automation_consumed_silent");
  });

  it("resposta enviada (ou conversa fechada/com dono) depois da consulta: nada", async () => {
    seed("orgA", "c1");
    h.convStillOrphan = false;
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 0, skipped: 1 });
    expect(h.aiCalls).toHaveLength(0);
    expect(h.queued).toHaveLength(0);
    expect(h.skips[0].reason).toBe("automation_consumed_silent");
  });

  it('"0" desliga: nem consulta candidatos', async () => {
    h.orgSetting.set("orgA", "0");
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ orgs: 0, released: 0 });
    expect(h.queries).toHaveLength(0);
    expect(h.aiCalls).toHaveLength(0);
    expect(h.skips[0].reason).toBe("automation_consumed_silent");
  });

  it("minutos da org mudam o corte", async () => {
    h.orgSetting.set("orgA", "30");
    seed("orgA", "c1", 40);
    await releaseSilentAutomationConversations({ now: NOW });
    expect((h.queries[0].values[2] as Date).getTime()).toBe(NOW.getTime() - 30 * 60_000);
  });

  it("duas réplicas na mesma conversa: uma liberação só", async () => {
    seed("orgA", "c1");
    const [a, b] = await Promise.all([
      releaseSilentAutomationConversations({ now: NOW }),
      releaseSilentAutomationConversations({ now: NOW }),
    ]);
    expect(a.released + b.released).toBe(1);
    expect(a.skipped + b.skipped).toBe(1);
    expect(h.aiCalls).toHaveLength(1);
    expect(h.events).toHaveLength(1);
  });

  it("fluxo roteou para departamento: vai para a fila daquele departamento, nunca para a IA", async () => {
    h.dept = "dep1";
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r.released).toBe(1);
    expect(h.aiCalls).toHaveLength(0);
    expect(h.distributions[0]).toMatchObject({ departmentId: "dep1", triggerSource: "AUTOMATION" });
    expect(h.queued).toHaveLength(1);
    expect(h.skips[0]).toMatchObject({ detail: { handled: "released", via: "queue" } });
  });

  it("pessoa já respondeu (hasHumanReply): fila, nunca IA", async () => {
    h.humanReply = true;
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r.released).toBe(1);
    expect(h.aiCalls).toHaveLength(0);
    expect(h.queued).toHaveLength(1);
  });

  it("resolver devolve só o aviso de fila (queueOnly): não é IA, vai para a fila", async () => {
    h.queueOnlyAgent = true;
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r.released).toBe(1);
    expect(h.aiCalls).toHaveLength(0);
    expect(h.queued).toHaveLength(1);
    expect(h.skips[0]).toMatchObject({ detail: { via: "queue" } });
  });

  it("IA que estoura exceção cai para a fila em vez de perder a conversa", async () => {
    h.failAi = true;
    h.aiOwned = false;
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r.released).toBe(1);
    expect(h.queued).toHaveLength(1);
  });

  it("IA saiu calada (sem dono, sem turno): cai para a fila e confere a pendência", async () => {
    h.aiOwned = false;
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(h.aiCalls).toHaveLength(1);
    expect(r.released).toBe(1);
    expect(h.queued).toHaveLength(1);
    expect(h.skips[0]).toMatchObject({ detail: { handled: "released", via: "queue" } });
  });

  it("IA sem dono mas com turno aberto: conta como IA", async () => {
    h.aiOwned = false;
    h.aiTurn = true;
    seed("orgA", "c1");
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.queued).toHaveLength(0);
    expect(h.skips[0]).toMatchObject({ detail: { handled: "released", via: "ai" } });
  });

  it("fila sem efeito (sem dono, sem pendência): a linha volta, não vira released", async () => {
    h.agent = false;
    h.queueNoEffect = true;
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 0, skipped: 1 });
    expect(h.events).toHaveLength(0);
    expect(h.skips[0].reason).toBe("automation_consumed_silent");
  });

  it("motor parado (widget ou distribuição desligados): não enfileira, não marca released, não repete", async () => {
    h.agent = false;
    h.engineActs = false;
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 0, skipped: 1 });
    expect(h.queued).toHaveLength(0);
    expect(h.distributions).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.skips).toHaveLength(1);
    expect(h.skips[0]).toMatchObject({
      reason: "automation_consumed_silent",
      detail: { handled: "unreleasable_engine_off", handledAtMs: expect.any(Number) },
    });
  });

  it("org, conversa ou departamento no modo leads: não enfileira e não repete", async () => {
    h.agent = false;
    for (const set of [() => (h.orgMode = "leads"), () => (h.routeMode = "leads"), () => (h.deptMode = "leads")]) {
      h.skips = [];
      h.candidatesByOrg.clear();
      h.orgMode = "smart";
      h.routeMode = null;
      h.deptMode = null;
      set();
      seed("orgA", "c1");
      const r = await releaseSilentAutomationConversations({ now: NOW });
      expect(r).toMatchObject({ released: 0, skipped: 1 });
      expect(h.queued).toHaveLength(0);
      expect((h.skips[0].detail as any).handled).toMatch(/^unreleasable_/);
      expect(h.skips).toHaveLength(1);
    }
  });

  it("linha já tratada (handledAtMs) não é reservada de novo", async () => {
    seed("orgA", "c1");
    (h.skips[0] as any).detail = { messageType: "text", handledAtMs: 1, handled: "released" };
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 0, skipped: 1 });
    expect(h.aiCalls).toHaveLength(0);
  });

  it("preserva o detalhe original (messageType) na linha do skip", async () => {
    seed("orgA", "c1");
    (h.skips[0] as any).detail = { messageType: "interactive" };
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.skips[0].detail).toMatchObject({ messageType: "interactive", handled: "released" });
    expect((h.skips[0].detail as any).claimedAtMs).toBeUndefined();
  });

  it("consultas de pendência filtram por organização e o SQL exclui linhas tratadas", async () => {
    h.agent = false;
    seed("orgA", "c1");
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.pendingWheres.every((w) => w.organizationId === "orgA")).toBe(true);
    expect(h.queries[0].sql).toContain(`s.detail->>'handledAtMs' IS NULL`);
    expect(h.queries[0].sql).toContain('dp."organizationId" = c."organizationId"');
  });

  it("reserva grava claimedAtMs e a vencida (>5 min) é retomada na rodada seguinte", async () => {
    h.skips.push({
      id: "old",
      organizationId: "orgA",
      conversationId: "c7",
      reason: "automation_silent_releasing",
      createdAt: at(30),
      detail: { claimedAtMs: NOW.getTime() - 6 * 60_000 },
    });
    h.skips.push({
      id: "fresh",
      organizationId: "orgA",
      conversationId: "c8",
      reason: "automation_silent_releasing",
      createdAt: at(30),
      detail: { claimedAtMs: NOW.getTime() - 60_000 },
    });
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.skips.find((x) => x.id === "old")!.reason).toBe("automation_consumed_silent");
    expect(h.skips.find((x) => x.id === "fresh")!.reason).toBe("automation_silent_releasing");
    expect(h.staleRevertCalls[0].detail).toEqual({ path: ["claimedAtMs"], lt: NOW.getTime() - 5 * 60_000 });
  });

  it("dry-run não retoma reservas", async () => {
    seed("orgA", "c1");
    await releaseSilentAutomationConversations({ now: NOW, apply: false });
    expect(h.staleRevertCalls).toHaveLength(0);
  });

  it("falha na soltura devolve as linhas para a próxima rodada", async () => {
    seed("orgA", "c1");
    h.agent = false;
    h.failQueue = true;
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 0, failed: 1 });
    expect(h.skips[0].reason).toBe("automation_consumed_silent");
    h.failQueue = false;
    const r2 = await releaseSilentAutomationConversations({ now: NOW });
    expect(r2.released).toBe(1);
  });

  it("cross-org: cada org usa a própria configuração, o próprio contexto e nunca mistura conversas", async () => {
    h.orgSetting.set("orgA", "0");
    seed("orgA", "cA");
    seed("orgB", "cB");
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ orgs: 1, released: 1 });
    expect(h.queries).toHaveLength(1);
    expect(h.queries[0].values[0]).toBe("orgB");
    expect(h.aiCalls).toEqual([expect.objectContaining({ conversationId: "cB", organizationId: "orgB", org: "orgB" })]);
    expect(h.skips.find((s) => s.conversationId === "cA")!.reason).toBe("automation_consumed_silent");
    expect(h.skips.find((s) => s.conversationId === "cB")!.detail).toMatchObject({ handled: "released" });
  });

  it("filtro por organização não toca nas outras", async () => {
    seed("orgA", "cA");
    seed("orgB", "cB");
    await releaseSilentAutomationConversations({ now: NOW, organizationId: "orgB" });
    expect(h.aiCalls.map((c) => c.organizationId)).toEqual(["orgB"]);
    expect(h.queries).toHaveLength(1);
  });

  it("dry-run (apply=false) conta e não age", async () => {
    seed("orgA", "c1");
    const r = await releaseSilentAutomationConversations({ now: NOW, apply: false });
    expect(r.released).toBe(1);
    expect(h.aiCalls).toHaveLength(0);
    expect(h.skips[0].reason).toBe("automation_consumed_silent");
  });
});

describe("espera do próprio contexto (a)", () => {
  it("a consulta só bloqueia pela espera do contexto gravado no skip", async () => {
    seed("orgA", "c1", 15, "s1", { automationId: "au1", contextId: "cx1" });
    await releaseSilentAutomationConversations({ now: NOW });
    const sql = h.queries[0].sql;
    expect(sql).toMatch(/s\.detail->>'contextId' IS NULL\s+OR ac\.id = s\.detail->>'contextId'\s+(?:--[^\n]*\n\s*)+OR ac\."createdAt" >= COALESCE\(mi\."createdAt", s\."createdAt"\)/);
    expect(sql).toContain(`s.detail->>'contextId' AS context_id`);
  });

  it("reconferência filtra pelo contexto do skip: espera alheia não adia", async () => {
    seed("orgA", "c1", 15, "s1", { automationId: "au1", contextId: "cx1" });
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.ctxWheres[0]).toMatchObject({ organizationId: "orgA", contactId: "ct-c1" });
    // Próprio contexto ou contexto criado depois do inbound (transfer_automation); espera antiga alheia não adia.
    expect(h.ctxWheres[0].OR).toEqual([{ id: "cx1" }, { createdAt: { gte: expect.any(Date) } }]);
  });

  it("espera do mesmo contexto ainda com prazo: nada, linha volta", async () => {
    seed("orgA", "c1", 15, "s1", { automationId: "au1", contextId: "cx1" });
    h.waiting = true;
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 0, skipped: 1 });
    expect(h.skips[0].reason).toBe("automation_consumed_silent");
    expect(h.aiCalls).toHaveLength(0);
  });

  it("linha antiga sem contexto gravado mantém a checagem do contato inteiro", async () => {
    seed("orgA", "c1");
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.ctxWheres[0].id).toBeUndefined();
    expect(h.ctxWheres[0].OR).toBeUndefined();
    expect(h.ctxWheres[0].contactId).toBe("ct-c1");
  });
});

describe("corrida na reserva (b)", () => {
  it("réplica atrasada não reserva linha já liquidada nem apaga a marca de auditoria", async () => {
    seed("orgA", "c1");
    const settled = { handledAtMs: 123, handled: "released", via: "ai", minutes: 10 };
    // A leitura da réplica B é anterior à liquidação da réplica A.
    h.afterSiblingsRead = () => {
      h.skips[0].detail = settled;
    };
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r).toMatchObject({ released: 0, skipped: 1 });
    expect(h.aiCalls).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.skips[0].reason).toBe("automation_consumed_silent");
    expect(h.skips[0].detail).toEqual(settled);
  });

  it("a reserva exige handledAtMs nulo na condição", async () => {
    seed("orgA", "c1");
    await releaseSilentAutomationConversations({ now: NOW });
    const q = h.rawCalls[0];
    expect(q.strings.join("?")).toContain(`detail->>'handledAtMs' IS NULL`);
    expect(q.values).toContain("orgA");
  });
});

describe("mensagem antiga demais para a IA (c)", () => {
  it("parse: padrão 60, 0 desliga, inválido volta ao padrão, teto 48 h", () => {
    expect(parseSilentReleaseMaxAiAgeMinutes(null)).toBe(60);
    expect(parseSilentReleaseMaxAiAgeMinutes("abc")).toBe(60);
    expect(parseSilentReleaseMaxAiAgeMinutes("0")).toBe(0);
    expect(parseSilentReleaseMaxAiAgeMinutes("30")).toBe(30);
    expect(parseSilentReleaseMaxAiAgeMinutes("999999")).toBe(2880);
  });

  it("mensagem com mais de 60 min: fila humana, a IA não responde, motivo no evento", async () => {
    seed("orgA", "c1", 120);
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r.released).toBe(1);
    expect(h.aiCalls).toHaveLength(0);
    expect(h.queued).toHaveLength(1);
    const released = h.skips.find((x) => x.reason === "automation_silent_released")!;
    expect(released.detail).toMatchObject({ via: "queue", aiSkipped: "message_too_old", maxAiAgeMinutes: 60 });
    expect(h.eventTexts[0]).toContain("a IA não responde");
  });

  it("mensagem dentro do limite continua indo para a IA", async () => {
    seed("orgA", "c1", 50);
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.aiCalls).toHaveLength(1);
  });

  it("limite configurável por organização", async () => {
    seed("orgA", "c1", 45);
    seed("orgB", "c2", 45);
    h.settingByKey.set("orgA:automation.silentReleaseMaxAiAgeMinutes", "20");
    // A fila do mock é global; roda uma org por vez para não cruzar a pendência.
    await releaseSilentAutomationConversations({ now: NOW, organizationId: "orgB" });
    expect(h.queued).toHaveLength(0);
    expect(h.aiCalls.map((c) => c.conversationId)).toEqual(["c2"]);
    await releaseSilentAutomationConversations({ now: NOW, organizationId: "orgA" });
    expect(h.queued.map((q) => q.conversationId)).toEqual(["c1"]);
  });

  it("limite efetivo nunca fica abaixo de silentReleaseMinutes + folga", async () => {
    expect(effectiveMaxAiAgeMinutes(60, 10)).toBe(60);
    expect(effectiveMaxAiAgeMinutes(60, 90)).toBe(90 + AI_AGE_SLACK_MINUTES);
    expect(effectiveMaxAiAgeMinutes(0, 90)).toBe(0);
    // silentReleaseMinutes=90 com o limite padrão: soltura de 95 min ainda usa a IA.
    h.settingByKey.set("orgA:automation.silentReleaseMinutes", "90");
    seed("orgA", "c1", 95);
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.aiCalls.map((c) => c.conversationId)).toEqual(["c1"]);
    expect(h.queued).toHaveLength(0);
  });

  it("mensagem velha com a fila bloqueada: a IA responde em vez de deixar órfã", async () => {
    h.engineActs = false;
    seed("orgA", "c1", 120);
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r.released).toBe(1);
    expect(h.aiCalls.map((c) => c.conversationId)).toEqual(["c1"]);
    expect(h.skips[0].detail).toMatchObject({ via: "ai", handled: "released" });
  });

  it("mensagem velha, fila bloqueada e sem IA: unreleasable, como antes", async () => {
    h.engineActs = false;
    h.agent = false;
    seed("orgA", "c1", 120);
    const r = await releaseSilentAutomationConversations({ now: NOW });
    expect(r.released).toBe(0);
    expect(h.skips[0].detail).toMatchObject({ handled: "unreleasable_engine_off" });
  });

  it("sem agente de IA, mensagem velha vai para a fila sem aiSkipped", async () => {
    h.agent = false;
    seed("orgA", "c1", 120);
    await releaseSilentAutomationConversations({ now: NOW });
    const released = h.skips.find((x) => x.reason === "automation_silent_released")!;
    expect(released.detail).toMatchObject({ via: "queue" });
    expect((released.detail as any).aiSkipped).toBeUndefined();
  });

  it('"0" desliga o limite: mensagem antiga ainda vai para a IA', async () => {
    seed("orgA", "c1", 600);
    h.settingByKey.set("orgA:automation.silentReleaseMaxAiAgeMinutes", "0");
    await releaseSilentAutomationConversations({ now: NOW });
    expect(h.aiCalls).toHaveLength(1);
    expect(h.queued).toHaveLength(0);
  });
});
