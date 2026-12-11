import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  agents: [] as Array<{ id: string; organizationId: string; userId: string; simpleConfig: unknown }>,
  agentWhere: undefined as any,
  queries: [] as Array<{ sql: string; values: unknown[] }>,
  rowsByUser: new Map<string, Array<{ conversation_id: string; contact_id: string; last_inbound_at: Date }>>(),
  handoffs: [] as Array<{ org: string | null; conversationId: string }>,
  org: null as string | null,
  events: [] as string[],
  failFor: new Set<string>(),
  stale: new Set<string>(),
  rechecks: [] as any[],
  upserts: [] as any[],
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    aIAgentConfig: {
      findMany: vi.fn(async (args: any) => {
        h.agentWhere = args.where;
        return args.where.organizationId ? h.agents.filter((a) => a.organizationId === args.where.organizationId) : h.agents;
      }),
    },
    conversation: {
      findFirst: vi.fn(async (args: any) => {
        h.rechecks.push(args.where);
        return h.stale.has(args.where.id) ? null : { id: args.where.id };
      }),
    },
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      h.queries.push({ sql: strings.join("?"), values });
      const userId = values[1] as string;
      return h.rowsByUser.get(userId) ?? [];
    }),
  },
}));
vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: async (org: string, fn: () => Promise<unknown>) => {
    h.org = org;
    try { return await fn(); } finally { h.org = null; }
  },
}));
vi.mock("@/services/ai/department-handoff", () => ({
  executeGenericDepartmentHandoff: vi.fn(async (a: { conversationId: string }) => {
    if (h.failFor.has(a.conversationId)) throw new Error("boom");
    h.handoffs.push({ org: h.org, conversationId: a.conversationId });
  }),
}));
vi.mock("@/services/conversation-events", () => ({
  createConversationEvent: vi.fn(async (a: { conversationId: string }) => { h.events.push(a.conversationId); return { id: "e" }; }),
}));

vi.mock("@/services/ai-v2/state", () => ({
  upsertV2ConversationState: vi.fn(async (a: any) => { h.upserts.push(a); return a; }),
}));

import { releaseSilentAiConversations, silenceNetMinutes } from "../silence-safety-net";

const full = (silenceSafetyNet?: Record<string, unknown>) => ({
  name: "a", tone: "x",
  handoff: { defaultDestination: { type: "department" }, message: "m", ...(silenceSafetyNet ? { silenceSafetyNet } : {}) },
});
const NOW = new Date("2026-12-11T12:00:00Z");
const row = (id: string) => ({ conversation_id: id, contact_id: `ct-${id}`, last_inbound_at: new Date("2026-12-11T10:00:00Z") });

beforeEach(() => {
  h.agents = [];
  h.queries = [];
  h.rowsByUser.clear();
  h.handoffs = [];
  h.events = [];
  h.failFor.clear();
  h.stale.clear();
  h.rechecks = [];
  h.upserts = [];
});

describe("silenceNetMinutes", () => {
  it("padrão desligada: sem a chave, desligada ou config ilegível = null", () => {
    expect(silenceNetMinutes(full())).toBeNull();
    expect(silenceNetMinutes(full({ enabled: false, afterMinutes: 10 }))).toBeNull();
    expect(silenceNetMinutes("lixo")).toBeNull();
  });
  it("ligada: usa N configurado, ou 30 min", () => {
    expect(silenceNetMinutes(full({ enabled: true, afterMinutes: 90 }))).toBe(90);
    expect(silenceNetMinutes(full({ enabled: true }))).toBe(30);
  });
});

describe("releaseSilentAiConversations", () => {
  const on = (n?: number) => full({ enabled: true, ...(n ? { afterMinutes: n } : {}) });

  it("só consulta agentes ativos, do motor simples, com IA como usuário e a opção ligada no banco", async () => {
    await releaseSilentAiConversations({ now: NOW });
    expect(h.agentWhere).toMatchObject({ active: true, engine: "simple", user: { type: "AI" } });
    expect(h.agentWhere.simpleConfig).toEqual({ path: ["handoff", "silenceSafetyNet", "enabled"], equals: true });
  });

  it("sem agente com a opção: não consulta conversa nem solta nada (padrão sem mudança)", async () => {
    const r = await releaseSilentAiConversations({ now: NOW });
    expect(r).toEqual({ agents: 0, released: 0, failed: 0 });
    expect(h.queries).toHaveLength(0);
  });

  it("agente com a opção desligada na config lida é ignorado", async () => {
    h.agents = [{ id: "a1", organizationId: "o1", userId: "u1", simpleConfig: full({ enabled: false }) }];
    h.rowsByUser.set("u1", [row("c1")]);
    const r = await releaseSilentAiConversations({ now: NOW });
    expect(r.agents).toBe(0);
    expect(h.handoffs).toEqual([]);
  });

  it("respeita N: o corte da consulta é agora menos N minutos, por agente", async () => {
    h.agents = [
      { id: "a1", organizationId: "o1", userId: "u1", simpleConfig: on(45) },
      { id: "a2", organizationId: "o1", userId: "u2", simpleConfig: on() },
    ];
    await releaseSilentAiConversations({ now: NOW });
    const cut = (u: string) => (h.queries.find((q) => q.values[1] === u)!.values[2] as Date).toISOString();
    expect(cut("u1")).toBe("2026-12-11T11:15:00.000Z");
    expect(cut("u2")).toBe("2026-12-11T11:30:00.000Z");
  });

  it("só age com a IA dona e sem saída: a consulta exige dono = agente, aberta, sem saída depois do inbound e fora da fila", async () => {
    h.agents = [{ id: "a1", organizationId: "o1", userId: "u1", simpleConfig: on() }];
    await releaseSilentAiConversations({ now: NOW });
    const sql = h.queries[0].sql.replace(/\s+/g, " ");
    expect(sql).toContain(`c."assignedToId" = ?`);
    expect(sql).toContain(`c."organizationId" = ?`);
    expect(sql).toContain(`c.status = 'OPEN'`);
    expect(sql).toContain(`m.direction = 'out'`);
    expect(sql).toContain(`m."createdAt" > c."lastInboundAt"`);
    expect(sql).toContain(`distribution_pending`);
    expect(sql).not.toContain("hasHumanReply");
  });

  it("solta cada conversa uma vez, com evento, dentro do contexto da org do agente", async () => {
    h.agents = [{ id: "a1", organizationId: "o1", userId: "u1", simpleConfig: on() }];
    h.rowsByUser.set("u1", [row("c1"), row("c2")]);
    const r = await releaseSilentAiConversations({ now: NOW });
    expect(r).toEqual({ agents: 1, released: 2, failed: 0 });
    expect(h.handoffs).toEqual([{ org: "o1", conversationId: "c1" }, { org: "o1", conversationId: "c2" }]);
    expect(h.events).toEqual(["c1", "c2"]);
  });

  it("cross-org: cada agente só olha a própria org e solta no contexto dela", async () => {
    h.agents = [
      { id: "a1", organizationId: "o1", userId: "u1", simpleConfig: on() },
      { id: "a2", organizationId: "o2", userId: "u2", simpleConfig: on() },
    ];
    h.rowsByUser.set("u1", [row("c-o1")]);
    h.rowsByUser.set("u2", [row("c-o2")]);
    await releaseSilentAiConversations({ now: NOW });
    expect(h.queries.map((q) => [q.values[0], q.values[1]])).toEqual([["o1", "u1"], ["o2", "u2"]]);
    expect(h.handoffs).toEqual([{ org: "o1", conversationId: "c-o1" }, { org: "o2", conversationId: "c-o2" }]);
    h.handoffs = [];
    await releaseSilentAiConversations({ now: NOW, organizationId: "o2" });
    expect(h.handoffs).toEqual([{ org: "o2", conversationId: "c-o2" }]);
  });

  it("dry-run (apply=false) só conta; falha numa conversa não para as outras", async () => {
    h.agents = [{ id: "a1", organizationId: "o1", userId: "u1", simpleConfig: on() }];
    h.rowsByUser.set("u1", [row("c1"), row("c2")]);
    expect((await releaseSilentAiConversations({ now: NOW, apply: false })).released).toBe(2);
    expect(h.handoffs).toEqual([]);
    h.failFor.add("c1");
    const r = await releaseSilentAiConversations({ now: NOW });
    expect(r).toEqual({ agents: 1, released: 1, failed: 1 });
    expect(h.handoffs.map((x) => x.conversationId)).toEqual(["c2"]);
  });

  it("reconfere antes do handoff: conversa que uma pessoa pegou ou que a IA respondeu depois da consulta não é solta", async () => {
    h.agents = [{ id: "a1", organizationId: "o1", userId: "u1", simpleConfig: on() }];
    h.rowsByUser.set("u1", [row("c1"), row("c2")]);
    h.stale.add("c1");
    const r = await releaseSilentAiConversations({ now: NOW });
    expect(r).toEqual({ agents: 1, released: 1, failed: 0 });
    expect(h.handoffs.map((x) => x.conversationId)).toEqual(["c2"]);
    expect(h.events).toEqual(["c2"]);
    expect(h.rechecks[0]).toMatchObject({
      id: "c1", organizationId: "o1", assignedToId: "u1", status: "OPEN",
      lastInboundAt: new Date("2026-12-11T10:00:00Z"),
    });
    expect(h.rechecks[0].messages.none).toMatchObject({ direction: "out", createdAt: { gt: new Date("2026-12-11T10:00:00Z") } });
  });

  it("depois do handoff grava o estado com dono 'pessoa' (o resolver não devolve a conversa à IA), só das soltas", async () => {
    h.agents = [{ id: "a1", organizationId: "o1", userId: "u1", simpleConfig: on() }];
    h.rowsByUser.set("u1", [row("c1"), row("c2")]);
    h.stale.add("c1");
    await releaseSilentAiConversations({ now: NOW });
    expect(h.upserts).toEqual([{ organizationId: "o1", conversationId: "c2", agentId: "a1", owner: "pessoa" }]);
  });
});
