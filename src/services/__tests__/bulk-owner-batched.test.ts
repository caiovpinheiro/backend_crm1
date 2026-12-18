/**
 * Troca de responsável em lote (jobs `bulk-change-owner` e
 * `bulk-assign-conversations`): as regras de `assignDealOwner` /
 * `assignConversationAssignedTo` continuam, e o número de comandos no banco
 * por bloco não cresce com o tamanho do bloco.
 *
 * Roda o código real de `deals.ts`, `conversations.ts`, `activity-log.ts`,
 * do espelho no chat e de `conversation-events.ts` sobre um prisma falso que
 * conta cada chamada.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Args = Record<string, any>;
type Handler = (args: Args) => unknown;

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";

  const calls: { op: string; args: Args }[] = [];
  const handlers = new Map<string, (args: Record<string, any>) => unknown>();

  const defaults = (method: string, args: Record<string, any>): unknown => {
    if (method === "findMany") return [];
    if (method === "findUnique" || method === "findFirst") return null;
    if (method === "createManyAndReturn") {
      const data = (args.data ?? []) as Record<string, unknown>[];
      return data.map((row, i) => ({
        id: `m${calls.length}-${i}`,
        externalId: null,
        createdAt: new Date(),
        ...row,
      }));
    }
    return { count: 0 };
  };

  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async (args: Record<string, any> = {}) => {
          const op = `${name}.${method}`;
          calls.push({ op, args });
          const fn = handlers.get(op);
          return fn ? fn(args) : defaults(method, args);
        },
      },
    );

  const prisma: Record<string, any> = new Proxy(
    {},
    {
      get: (_t, key: string) => {
        if (key === "$transaction") {
          return async (fn: (tx: unknown) => Promise<unknown>) => {
            calls.push({ op: "$transaction", args: {} });
            return fn(prisma);
          };
        }
        if (key === "then") return undefined;
        return model(key);
      },
    },
  );

  const prismaBase = {
    $queryRaw: async () => {
      calls.push({ op: "prismaBase.$queryRaw", args: {} });
      return [];
    },
  };

  return {
    calls,
    handlers,
    prisma,
    prismaBase,
    ssePublish: vi.fn(),
    invalidateBoardData: vi.fn().mockResolvedValue(undefined),
    cancelAiReplyDebounceMany: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: h.prisma, allocateOrgNumber: vi.fn() }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: h.prismaBase }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: h.ssePublish } }));
vi.mock("@/lib/cache", () => ({
  cache: {
    wrap: vi.fn(async (_k: string, _t: number, loader: () => Promise<unknown>) => loader()),
    get: vi.fn().mockResolvedValue(undefined),
    set: vi.fn().mockResolvedValue(undefined),
    del: vi.fn().mockResolvedValue(undefined),
    delPattern: vi.fn().mockResolvedValue(0),
  },
}));
vi.mock("@/lib/cache/keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache/keys")>()),
  invalidateBoardData: h.invalidateBoardData,
  scheduleTabCountsInvalidation: vi.fn(),
}));
vi.mock("@/lib/cache/message-versions", () => ({
  noteMessageChange: vi.fn().mockResolvedValue(undefined),
  noteMessageChanges: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/deal-outcome/record", () => ({
  noteDealEventForOutcome: vi.fn(),
  noteDealStatusForOutcome: vi.fn(),
}));
vi.mock("@/services/ai/inbound-debounce", () => ({
  cancelAiReplyDebounce: vi.fn(),
  cancelAiReplyDebounceMany: h.cancelAiReplyDebounceMany,
}));
vi.mock("@/services/analytics", () => ({ getStageMetrics: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingBool: vi.fn().mockResolvedValue(true),
  getOrgSetting: vi.fn().mockResolvedValue(null),
  getOrgSettingFor: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/services/kanban-filters", () => ({
  buildDealWhereFromFilters: vi.fn().mockResolvedValue([]),
  buildDealSearchOr: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/services/loss-reasons", () => ({
  assertLostReasonAllowedForPipeline: vi.fn().mockResolvedValue(undefined),
  isPipelineLossReasonAllowOther: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/services/product-fulfillment", () => ({
  onDealWon: vi.fn(),
  onDealReverted: vi.fn(),
  onCandidateStageMove: vi.fn(),
}));
vi.mock("@/services/fulfillment", () => ({ onCommercialDealWon: vi.fn() }));
vi.mock("@/services/ai/replay-sandbox", () => ({
  isReplaySandboxActive: () => false,
  recordBlockedEffect: vi.fn(),
}));
vi.mock("@/lib/contact-avatar-fallback", () => ({
  enrichContactsWithUserAvatarFallback: vi.fn(async (c: unknown[]) => c),
}));

import { runWithContext } from "@/lib/request-context";
import { assignConversationsBatch } from "@/services/conversations";
import {
  assignDealOwnersBatch,
  createDealEventsMany,
  logConversationAssigneeChangesMany,
  type DealEventInput,
} from "@/services/deals";

const ORG = "org-a";

function inOrg<T>(fn: () => Promise<T>): Promise<T> {
  return runWithContext(
    {
      organizationId: ORG,
      userId: "admin-1",
      isSuperAdmin: false,
      actor: { type: "HUMAN", label: "Isabela Souza" },
    },
    fn,
  ) as Promise<T>;
}

function ops(prefix?: string) {
  return h.calls.filter((c) => !prefix || c.op.startsWith(prefix));
}
function lastArgs(op: string): Args {
  const hit = [...h.calls].reverse().find((c) => c.op === op);
  if (!hit) throw new Error(`${op} não chamado`);
  return hit.args;
}
function sseEvents(name: string) {
  return h.ssePublish.mock.calls.filter((c) => c[0] === name);
}

type DealRow = {
  id: string;
  ownerId: string | null;
  contactId: string | null;
  status: "OPEN" | "WON" | "LOST";
  pipelineId: string;
};
type ConvRow = { id: string; contactId: string; assignedToId: string | null; departmentId?: string | null };

/** Banco mínimo: negócios, conversas e usuários, lidos pelos `where` usados no lote. */
function seed(db: { deals: DealRow[]; convs: ConvRow[]; users?: Record<string, { type: string; name: string }> }) {
  const users = db.users ?? {};
  const asDeal = (d: DealRow) => ({
    id: d.id,
    ownerId: d.ownerId,
    contactId: d.contactId,
    status: d.status,
    stage: { pipelineId: d.pipelineId },
  });
  h.handlers.set("deal.findMany", (args) => {
    const w = args.where ?? {};
    let rows = db.deals;
    if (w.id?.in) rows = rows.filter((d) => w.id.in.includes(d.id));
    if (w.id?.notIn) rows = rows.filter((d) => !w.id.notIn.includes(d.id));
    if (w.contactId?.in) rows = rows.filter((d) => d.contactId && w.contactId.in.includes(d.contactId));
    if (w.status) rows = rows.filter((d) => d.status === w.status);
    if (w.owner?.type) rows = rows.filter((d) => d.ownerId && users[d.ownerId]?.type === w.owner.type);
    return rows.map(asDeal);
  });
  h.handlers.set("conversation.findMany", (args) => {
    const w = args.where ?? {};
    let rows = db.convs;
    if (w.id?.in) rows = rows.filter((c) => w.id.in.includes(c.id));
    if (w.contactId?.in) rows = rows.filter((c) => w.contactId.in.includes(c.contactId));
    if (w.assignedToId?.not === null) rows = rows.filter((c) => c.assignedToId !== null);
    if (Array.isArray(w.OR)) {
      const not = w.OR[1]?.assignedToId?.not;
      rows = rows.filter((c) => c.assignedToId === null || c.assignedToId !== not);
    }
    return rows.map((c) => ({
      id: c.id,
      contactId: c.contactId,
      departmentId: c.departmentId ?? null,
      externalId: `ext-${c.id}`,
      organizationId: ORG,
      assignedToId: c.assignedToId,
      assignedTo: c.assignedToId ? { id: c.assignedToId, name: users[c.assignedToId]?.name ?? null } : null,
    }));
  });
  h.handlers.set("user.findUnique", (args) => {
    const u = users[args.where?.id];
    return u ? { id: args.where.id, ...u } : null;
  });
  h.handlers.set("department.findMany", (args) =>
    (args.where?.id?.in ?? [])
      .filter((id: string) => id.startsWith("keep-"))
      .map((id: string) => ({ id })),
  );
}

/** `n` contatos, cada um com 1 negócio pedido, 1 irmão OPEN e 1 conversa de outra pessoa. */
function contacts(n: number) {
  const deals: DealRow[] = [];
  const convs: ConvRow[] = [];
  for (let i = 0; i < n; i++) {
    deals.push({ id: `d${i}`, ownerId: "old", contactId: `c${i}`, status: "OPEN", pipelineId: "p1" });
    deals.push({ id: `s${i}`, ownerId: "old", contactId: `c${i}`, status: "OPEN", pipelineId: "p2" });
    convs.push({ id: `v${i}`, contactId: `c${i}`, assignedToId: "old" });
  }
  return {
    deals,
    convs,
    users: {
      old: { type: "HUMAN", name: "Ana Antiga" },
      admin: { type: "HUMAN", name: "Admin Sistema" },
      bot: { type: "AI", name: "Agente Comercial" },
    },
  };
}

/** O bloco inteiro do job `bulk-change-owner` depois da leitura do bloco. */
async function changeOwnerBlock(dealIds: string[], ownerId: string | null) {
  const owner = ownerId ? { type: "HUMAN", name: "Admin Sistema" } : null;
  const batch = await assignDealOwnersBatch(dealIds, ownerId, { owner });
  await logConversationAssigneeChangesMany(batch.conversationChanges);
  const events: DealEventInput[] = dealIds.map((dealId) => ({
    dealId,
    userId: "admin-1",
    type: "OWNER_CHANGED",
    meta: { from: { id: "old", name: "Ana Antiga" }, to: { id: ownerId, name: "Admin Sistema" } },
  }));
  await createDealEventsMany(events);
  return batch;
}

beforeEach(() => {
  h.calls.length = 0;
  h.handlers.clear();
  h.ssePublish.mockClear();
  h.invalidateBoardData.mockClear();
  h.cancelAiReplyDebounceMany.mockClear();
});

describe("assignDealOwnersBatch — mesmas regras do assignDealOwner", () => {
  it("negócios pedidos + irmãos OPEN, contatos e conversas: um update de cada", async () => {
    seed(contacts(3));
    const r = await inOrg(() => assignDealOwnersBatch(["d0", "d1", "d2"], "admin"));

    const dealUpdate = lastArgs("deal.updateMany");
    expect([...dealUpdate.where.id.in].sort()).toEqual(["d0", "d1", "d2", "s0", "s1", "s2"]);
    // `assignedVia` do negócio não muda (singular sem `via`).
    expect(dealUpdate.data).toEqual({ ownerId: "admin" });

    expect(lastArgs("contact.updateMany")).toEqual({
      where: { id: { in: ["c0", "c1", "c2"] } },
      data: { assignedToId: "admin" },
    });

    // Conversa sem responsável também entra (bug de NULL do SQL).
    const convWhere = ops("conversation.findMany")[0]!.args.where;
    expect(convWhere).toEqual({
      contactId: { in: ["c0", "c1", "c2"] },
      OR: [{ assignedToId: null }, { assignedToId: { not: "admin" } }],
    });
    // Dono humano: consome a rota pendente, não apaga a saudação da IA.
    expect(lastArgs("conversation.updateMany").data).toEqual({
      assignedToId: "admin",
      assignedVia: null,
      routeMode: null,
    });

    expect(r.pipelineIds.sort()).toEqual(["p1", "p2"]);
    expect(r.conversationChanges).toHaveLength(3);
    expect(r.conversationChanges[0]).toMatchObject({
      conversationId: "v0",
      fromUserId: "old",
      fromName: "Ana Antiga",
      toUserId: "admin",
      toName: "Admin Sistema",
    });
    expect(ops("$transaction")).toHaveLength(1);
  });

  it("novo dono IA zera aiGreetedAt; remover dono não mexe em routeMode", async () => {
    seed(contacts(1));
    await inOrg(() => assignDealOwnersBatch(["d0"], "bot"));
    expect(lastArgs("conversation.updateMany").data).toEqual({
      assignedToId: "bot",
      assignedVia: null,
      routeMode: null,
      aiGreetedAt: null,
    });

    h.calls.length = 0;
    await inOrg(() => assignDealOwnersBatch(["d0"], null));
    expect(ops("conversation.findMany")[0]!.args.where).toEqual({
      contactId: { in: ["c0"] },
      assignedToId: { not: null },
    });
    expect(lastArgs("conversation.updateMany").data).toEqual({
      assignedToId: null,
      assignedVia: null,
    });
  });

  it("agent_changed: o segundo negócio OPEN do mesmo contato não dispara (já veio pela propagação)", async () => {
    seed({
      deals: [
        { id: "a", ownerId: "old", contactId: "c1", status: "OPEN", pipelineId: "p1" },
        { id: "b", ownerId: "old", contactId: "c1", status: "OPEN", pipelineId: "p1" },
        { id: "won", ownerId: "old", contactId: "c1", status: "WON", pipelineId: "p1" },
        { id: "x", ownerId: null, contactId: null, status: "OPEN", pipelineId: "p1" },
      ],
      convs: [],
      users: { admin: { type: "HUMAN", name: "Admin" } },
    });
    const r = await inOrg(() => assignDealOwnersBatch(["a", "b", "won", "x", "sumiu"], "admin"));
    // `b` já recebeu o dono pelo `a`; o ganho não é irmão OPEN, dispara.
    expect(r.agentChanged).toEqual([
      { dealId: "a", contactId: "c1", fromOwnerId: "old" },
      { dealId: "won", contactId: "c1", fromOwnerId: "old" },
      { dealId: "x", contactId: null, fromOwnerId: null },
    ]);
    expect(r.missingDealIds).toEqual(["sumiu"]);
  });
});

describe("bloco do bulk-change-owner — comandos e avisos", () => {
  async function runBlock(n: number) {
    h.calls.length = 0;
    h.ssePublish.mockClear();
    seed(contacts(n));
    await inOrg(() => changeOwnerBlock(Array.from({ length: n }, (_, i) => `d${i}`), "admin"));
    return h.calls.map((c) => c.op);
  }

  it("o número de comandos no banco não cresce com o tamanho do bloco", async () => {
    const five = await runBlock(5);
    const fifty = await runBlock(50);
    expect(fifty.sort()).toEqual(five.sort());
    expect(fifty.length).toBeLessThanOrEqual(15);
  });

  it("mantém os avisos de hoje: new_message (texto no chat) e timeline por conversa", async () => {
    await runBlock(4);
    expect(sseEvents("new_message")).toHaveLength(4);
    expect(sseEvents("conversation_timeline_updated")).toHaveLength(4);
    const msg = sseEvents("new_message")[0]![1];
    expect(msg).toMatchObject({
      organizationId: ORG,
      conversationId: "v0",
      contactId: "c0",
      messageType: "event:transferencia",
      content: "Transferida de Ana Antiga para Admin Sistema",
      senderName: "Isabela Souza",
    });

    const chat = lastArgs("message.createManyAndReturn").data as Args[];
    expect(chat).toHaveLength(4);
    expect(chat[0]).toMatchObject({
      organizationId: ORG,
      isPrivate: true,
      authorType: "system",
      messageType: "event:transferencia",
    });

    const activity = ops("activityEvent.createMany").map((c) => c.args.data as Args[]);
    expect(activity).toHaveLength(2);
    const conv = activity.flat().filter((r) => r.entityType === "CONVERSATION");
    expect(conv[0]).toMatchObject({
      type: "ASSIGNEE_CHANGED",
      conversationId: "v0",
      oldValue: "Ana Antiga",
      newValue: "Admin Sistema",
      actorType: "HUMAN",
      actorLabel: "Isabela Souza",
      meta: { fromUserId: "old", toUserId: "admin" },
    });
    expect(activity.flat().filter((r) => r.type === "OWNER_CHANGED")).toHaveLength(4);
  });

  it("dedupe do chat: evento igual recente não repete", async () => {
    seed(contacts(2));
    h.handlers.set("message.findMany", () => [
      { conversationId: "v0", content: "Transferida de Ana Antiga para Admin Sistema", createdAt: new Date() },
    ]);
    await inOrg(() => changeOwnerBlock(["d0", "d1"], "admin"));
    const chat = lastArgs("message.createManyAndReturn").data as Args[];
    expect(chat.map((r) => r.conversationId)).toEqual(["v1"]);
  });
});

describe("assignConversationsBatch — reatribuição do inbox em lote", () => {
  const ADMIN = { id: "admin-1", role: "ADMIN" as const, canReassignOthers: true };

  async function runAssign(n: number, extra?: Partial<Parameters<typeof assignConversationsBatch>[0]>) {
    h.calls.length = 0;
    h.ssePublish.mockClear();
    const db = contacts(n);
    seed(db);
    const r = await inOrg(() =>
      assignConversationsBatch({
        ids: db.convs.map((c) => c.id),
        assignedToId: "admin",
        actor: ADMIN,
        organizationId: ORG,
        source: "bulk-async",
        ...extra,
      }),
    );
    return { r, ops: h.calls.map((c) => c.op) };
  }

  it("mesmas gravações do assign individual, sem crescer com o bloco", async () => {
    const five = await runAssign(5);
    const fifty = await runAssign(50);
    expect(fifty.r).toEqual({ updated: 50, skipped: [] });
    expect([...fifty.ops].sort()).toEqual([...five.ops].sort());
    expect(fifty.ops.length).toBeLessThanOrEqual(16);

    // Troca real: zera origem do motor, rota pendente e saudação da IA.
    expect(ops("conversation.updateMany")[0]!.args.data).toEqual({
      assignedToId: "admin",
      assignedVia: null,
      routeMode: null,
      aiGreetedAt: null,
    });
    expect(lastArgs("deal.updateMany").data).toEqual({ ownerId: "admin", assignedVia: null });
    expect(lastArgs("contact.updateMany").data).toEqual({ assignedToId: "admin" });
    expect(h.cancelAiReplyDebounceMany).toHaveBeenLastCalledWith(
      expect.arrayContaining(["v0", "v49"]),
      "assignee_changed",
    );
    expect(sseEvents("conversation_updated")).toHaveLength(50);
    expect(sseEvents("conversation_timeline_updated")).toHaveLength(50);
    expect(sseEvents("new_message")).toHaveLength(50);
    // ASSIGNEE_CHANGED em cada negócio OPEN do contato (2 por contato).
    const dealEvents = lastArgs("dealEvent.createMany").data as Args[];
    expect(dealEvents).toHaveLength(100);
    expect(dealEvents[0]).toMatchObject({ type: "ASSIGNEE_CHANGED", meta: { conversationId: "v0" } });
  });

  it("conversa que já é do responsável: grava sem zerar a saudação e sem eventos", async () => {
    seed({
      deals: [],
      convs: [{ id: "v0", contactId: "c0", assignedToId: "admin" }],
      users: { admin: { type: "HUMAN", name: "Admin" } },
    });
    const r = await inOrg(() =>
      assignConversationsBatch({ ids: ["v0", "sumiu"], assignedToId: "admin", actor: ADMIN, organizationId: ORG }),
    );
    expect(r).toEqual({ updated: 1, skipped: ["sumiu"] });
    expect(lastArgs("conversation.updateMany").data).toEqual({
      assignedToId: "admin",
      assignedVia: null,
      routeMode: null,
    });
    expect(sseEvents("conversation_updated")).toHaveLength(0);
    expect(ops("activityEvent.createMany")).toHaveLength(0);
  });

  it("departamento que mantém o dono: contato com negócio de dono humano fica de fora", async () => {
    seed({
      deals: [
        { id: "d0", ownerId: "old", contactId: "c0", status: "OPEN", pipelineId: "p1" },
        { id: "d1", ownerId: null, contactId: "c1", status: "OPEN", pipelineId: "p1" },
      ],
      convs: [
        { id: "v0", contactId: "c0", assignedToId: "old", departmentId: "keep-fin" },
        { id: "v1", contactId: "c1", assignedToId: "old", departmentId: "keep-fin" },
        { id: "v2", contactId: "c2", assignedToId: "old", departmentId: "comercial" },
      ],
      users: { old: { type: "HUMAN", name: "Ana" }, admin: { type: "HUMAN", name: "Admin" } },
    });
    await inOrg(() =>
      assignConversationsBatch({ ids: ["v0", "v1", "v2"], assignedToId: "admin", actor: ADMIN, organizationId: ORG }),
    );
    // c0 tem dono humano num depto que mantém → fica; c1 (sem dono) e c2 (outro depto) vão.
    expect(lastArgs("contact.updateMany").where).toEqual({ id: { in: ["c1", "c2"] } });

    h.calls.length = 0;
    await inOrg(() =>
      assignConversationsBatch({
        ids: ["v0", "v1", "v2"],
        assignedToId: "admin",
        actor: ADMIN,
        organizationId: ORG,
        keepDealOwner: true,
      }),
    );
    // "Só a conversa" escolhido no lote: nenhum contato nem negócio.
    expect(ops("contact.updateMany")).toHaveLength(0);
    expect(ops("deal.updateMany")).toHaveLength(0);
  });

  it("quem não é ADMIN segue o caminho de um por um (RBAC por conversa)", async () => {
    seed(contacts(2));
    await inOrg(() =>
      assignConversationsBatch({
        ids: ["v0", "v1"],
        assignedToId: "admin",
        actor: { id: "mgr", role: "MANAGER", canReassignOthers: true },
        organizationId: ORG,
      }),
    );
    expect(ops("conversation.findUnique").length).toBeGreaterThanOrEqual(2);
    expect(ops("conversation.updateMany")).toHaveLength(0);
  });
});
