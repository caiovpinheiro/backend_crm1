/**
 * Encerrar conversas (`bulk-resolve-conversations`) e ganhar/perder
 * (`bulk-mark-status`) em massa: as regras do um a um continuam, e o número
 * de comandos no banco por bloco não cresce com o tamanho do bloco.
 *
 * Roda o código real dos jobs, de `deals.ts`, `conversations.ts`,
 * `activity-log.ts` e do espelho no chat sobre um prisma falso que conta cada
 * chamada. Ficam fora da conta, por mock: o disparo das automações
 * (`fireTrigger`), os efeitos de estoque/cotas/pós-venda de quem os usa, o
 * card do SSE (lido dentro do barramento) e a telemetria de desfecho.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Args = Record<string, any>;

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";

  const calls: { op: string; args: Args }[] = [];
  const handlers = new Map<string, (args: any) => unknown>();

  const defaults = (method: string, args: Record<string, any>): unknown => {
    if (method === "findMany" || method === "groupBy" || method === "$queryRaw") return [];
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
  const run = (op: string, method: string, args: any) => {
    calls.push({ op, args });
    const fn = handlers.get(op);
    return fn ? fn(args) : defaults(method, args);
  };
  const model = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async (args: Record<string, any> = {}) =>
          run(`${name}.${method}`, method, args),
      },
    );
  const prisma: Record<string, any> = new Proxy(
    {},
    {
      get: (_t, key: string) => {
        if (key === "then") return undefined;
        if (key === "$transaction") {
          return async (fn: (tx: unknown) => Promise<unknown>) => {
            calls.push({ op: "$transaction", args: {} });
            return fn(prisma);
          };
        }
        if (key === "$queryRaw") return async (sql: unknown) => run("$queryRaw", "$queryRaw", sql);
        if (key === "$executeRaw") return async (sql: TemplateStringsArray) => run(sql.join(""), "$executeRaw", sql);
        return model(key);
      },
    },
  );
  // Progresso da operação e escopo do board saem pelo client sem org.
  const prismaBase: Record<string, any> = new Proxy(
    {},
    {
      get: (_t, key: string) => {
        if (key === "then") return undefined;
        if (key === "$queryRaw") return async (sql: unknown) => run("prismaBase.$queryRaw", "$queryRaw", sql);
        if (key === "$executeRaw") return async (sql: unknown) => run("prismaBase.$executeRaw", "$executeRaw", sql);
        return model(`prismaBase.${key}`);
      },
    },
  );

  return {
    calls,
    handlers,
    prisma,
    prismaBase,
    ssePublish: vi.fn(),
    invalidateBoardData: vi.fn().mockResolvedValue(undefined),
    fireTrigger: vi.fn(),
    notifyDealStageChanged: vi.fn().mockResolvedValue(undefined),
    resolveTabulationForStep: vi.fn(),
    assertLostReason: vi.fn(),
    onDealWon: vi.fn(),
    onDealReverted: vi.fn(),
    onCommercialDealWon: vi.fn(),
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
  invalidateInboxTabCounts: vi.fn(),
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
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: h.fireTrigger,
  notifyDealStageChanged: h.notifyDealStageChanged,
}));
vi.mock("@/services/tabulations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/tabulations")>()),
  resolveTabulationForStep: h.resolveTabulationForStep,
}));
vi.mock("@/services/analytics", () => ({ getStageMetrics: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingBool: vi.fn().mockResolvedValue(true),
  getOrgSetting: vi.fn().mockResolvedValue(null),
  getOrgSettingFor: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/services/loss-reasons", () => ({
  assertLostReasonAllowedForPipeline: h.assertLostReason,
  isPipelineLossReasonAllowOther: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/services/product-fulfillment", () => ({
  onDealWon: h.onDealWon,
  onDealReverted: h.onDealReverted,
  onCandidateStageMove: vi.fn(),
}));
vi.mock("@/services/fulfillment", () => ({ onCommercialDealWon: h.onCommercialDealWon }));
vi.mock("@/services/ai/replay-sandbox", () => ({
  isReplaySandboxActive: () => false,
  recordBlockedEffect: vi.fn(),
}));

import type { Job } from "bullmq";

import { processBulkMarkStatus } from "@/jobs/leads/bulk-mark-status.job";
import { processBulkResolveConversations } from "@/jobs/leads/bulk-resolve-conversations.job";
import { runWithContext } from "@/lib/request-context";
import { resolveConversationsInline } from "@/services/conversations";
import { markDealsTerminalBatch } from "@/services/deals";

const ORG = "org-a";
const JOB = { id: "j1", attemptsMade: 0 } as Job<any>;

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

const ops = (op?: string) => h.calls.filter((c) => !op || c.op === op);
const opNames = () => h.calls.map((c) => c.op).sort();
const rowsOf = (op: string) => ops(op).flatMap((c) => c.args.data as Args[]);
const sseEvents = (name: string) => h.ssePublish.mock.calls.filter((c) => c[0] === name);

type DealRow = {
  id: string;
  ownerId?: string | null;
  contactId?: string | null;
  status?: "OPEN" | "WON" | "LOST";
  /** `<funil>-<etapa>`; etapa `won`/`lost` é a final. */
  stageId: string;
  createdAt?: number;
};
type ConvRow = {
  id: string;
  contactId: string;
  assignedToId: string | null;
  status?: string;
  tabulationId?: string | null;
};
type Db = {
  deals?: DealRow[];
  convs?: ConvRow[];
  contactOwner?: Record<string, string | null>;
  /** Funis sem etapa final. */
  noFinals?: string[];
  reasonRequired?: string[];
  /** Maior posição por etapa. */
  ends?: Record<string, number>;
  products?: string[];
  quotas?: string[];
  movements?: string[];
};

const pipelineOf = (stageId: string) => stageId.split("-")[0]!;
const NAMES: Record<string, string> = { old: "Ana Antiga", other: "Bia Outra" };

/** Banco mínimo, lido pelos `where` usados nos dois fluxos. */
function seed(db: Db) {
  const deals = (db.deals ?? []).map((d) => ({ status: "OPEN", ownerId: null, contactId: null, ...d }));
  const convs = (db.convs ?? []).map((c) => ({ status: "OPEN", tabulationId: null, ...c }));
  const owner = (id: string | null) => (id ? { id, name: NAMES[id] ?? id } : null);

  h.handlers.set("deal.findMany", ({ where: w = {}, orderBy, distinct }) => {
    let rows = deals;
    if (w.id?.in) rows = rows.filter((d) => w.id.in.includes(d.id));
    if (w.contactId?.in) rows = rows.filter((d) => d.contactId && w.contactId.in.includes(d.contactId));
    if (w.status) rows = rows.filter((d) => d.status === w.status);
    if (w.ownerId?.in) rows = rows.filter((d) => d.ownerId && w.ownerId.in.includes(d.ownerId));
    if (orderBy?.createdAt === "desc") {
      rows = [...rows].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    }
    if (distinct?.includes("contactId")) {
      const seen = new Set<string | null>();
      rows = rows.filter((d) => !seen.has(d.contactId) && seen.add(d.contactId));
    }
    return rows.map((d) => ({
      ...d,
      owner: owner(d.ownerId),
      stage: {
        pipelineId: pipelineOf(d.stageId),
        isWon: d.stageId.endsWith("-won"),
        isLost: d.stageId.endsWith("-lost"),
      },
    }));
  });
  h.handlers.set("conversation.findMany", ({ where: w = {} }) => {
    let rows = convs;
    if (w.id?.in) rows = rows.filter((c) => w.id.in.includes(c.id));
    if (w.contactId?.in) rows = rows.filter((c) => w.contactId.in.includes(c.contactId));
    if (w.assignedToId?.in) rows = rows.filter((c) => c.assignedToId && w.assignedToId.in.includes(c.assignedToId));
    if (w.status?.not) rows = rows.filter((c) => c.status !== w.status.not);
    return rows.map((c) => ({
      ...c,
      number: 7,
      externalId: `ext-${c.id}`,
      organizationId: ORG,
      departmentId: null,
      contact: { name: `Contato ${c.contactId}` },
      assignedTo: owner(c.assignedToId),
    }));
  });
  h.handlers.set("conversation.updateMany", ({ where: w, data }) => {
    for (const c of convs) if (w.id?.in?.includes(c.id)) Object.assign(c, data);
    return { count: w.id?.in?.length ?? 0 };
  });
  h.handlers.set("contact.findMany", ({ where: w = {} }) =>
    Object.entries(db.contactOwner ?? {})
      .filter(([id, o]) => (w.id?.in ?? []).includes(id) && (!w.assignedToId?.in || w.assignedToId.in.includes(o)))
      .map(([id, o]) => ({ id, name: `Contato ${id}`, assignedToId: o, assignedTo: owner(o) })),
  );
  h.handlers.set("stage.findMany", ({ where: w = {} }) =>
    ((w.pipelineId?.in ?? []) as string[])
      .filter((p) => !db.noFinals?.includes(p))
      .map((p) => ({ id: `${p}-${w.isWon ? "won" : "lost"}`, pipelineId: p })),
  );
  h.handlers.set("deal.groupBy", ({ where: w = {} }) =>
    ((w.stageId?.in ?? []) as string[])
      .filter((s) => db.ends?.[s] !== undefined)
      .map((s) => ({ stageId: s, _max: { position: db.ends![s] } })),
  );
  h.handlers.set("pipeline.findMany", ({ where: w = {} }) =>
    ((w.id?.in ?? []) as string[]).filter((p) => db.reasonRequired?.includes(p)).map((id) => ({ id })),
  );
  const withDeal = (ids?: string[]) => ({ where: w }: Args) =>
    (ids ?? []).filter((d) => w.dealId.in.includes(d)).map((dealId) => ({ dealId }));
  h.handlers.set("dealProduct.findMany", withDeal(db.products));
  h.handlers.set("dealQuota.findMany", withDeal(db.quotas));
  h.handlers.set("inventoryMovement.findMany", withDeal(db.movements));
  // O UPDATE do lote: devolve todas as linhas pedidas, na etapa de destino.
  h.handlers.set("$queryRaw", (sql) => updateRows(sql).map((r) => ({ id: r.id, stageId: r.toStageId })));
}

/** Linhas do `VALUES` do UPDATE em lote, na ordem (quatro parâmetros por linha). */
function updateRows(sql: { strings: string[]; values: unknown[] }) {
  const first = sql.strings.findIndex((s) => s.includes("VALUES"));
  const rows: { id: string; fromStageId: string; toStageId: string; position: number | null }[] = [];
  for (let i = first; sql.strings[i + 1]?.startsWith("::text") && i + 4 < sql.strings.length; i += 4) {
    const [id, fromStageId, toStageId, position] = sql.values.slice(i, i + 4) as any[];
    rows.push({ id, fromStageId, toStageId, position });
  }
  return rows;
}
const savedRows = () => updateRows(ops("$queryRaw")[0]!.args as never);

beforeEach(() => {
  vi.clearAllMocks();
  h.calls.length = 0;
  h.handlers.clear();
  h.fireTrigger.mockResolvedValue(undefined);
  h.notifyDealStageChanged.mockResolvedValue(undefined);
  h.assertLostReason.mockResolvedValue(undefined);
  h.resolveTabulationForStep.mockResolvedValue(null);
});

const TAB = { tabulationId: "t1", departmentId: "dep", name: "Venda", number: 4, ancestorIds: ["t0"] };

function resolveJob(ids: string[], extra: Args = {}) {
  return inOrg(() =>
    processBulkResolveConversations(
      {
        operationId: "op1",
        organizationId: ORG,
        initiatedByUserId: "admin-1",
        conversationIds: ids,
        keepAgent: false,
        keepDepartment: true,
        ...extra,
      } as never,
      JOB,
    ),
  );
}

describe("encerrar conversas em massa", () => {
  /** `n` contatos com dono `old`: 2 negócios OPEN e 1 conversa cada. */
  async function runBlock(n: number) {
    h.calls.length = 0;
    h.ssePublish.mockClear();
    h.fireTrigger.mockClear();
    const idx = Array.from({ length: n }, (_, i) => i);
    seed({
      deals: idx.flatMap((i) => [
        { id: `d${i}`, ownerId: "old", contactId: `c${i}`, stageId: "p1-a", createdAt: 1 },
        { id: `e${i}`, ownerId: "old", contactId: `c${i}`, stageId: "p2-a", createdAt: 2 },
      ]),
      convs: idx.map((i) => ({ id: `v${i}`, contactId: `c${i}`, assignedToId: "old", tabulationId: "t-old" })),
      contactOwner: Object.fromEntries(idx.map((i) => [`c${i}`, "old"])),
    });
    await resolveJob(idx.map((i) => `v${i}`), {
      tabulationId: TAB.tabulationId,
      tabulationDepartmentId: TAB.departmentId,
      tabulationName: TAB.name,
      tabulationNumber: TAB.number,
      tabulationAncestorIds: TAB.ancestorIds,
    });
    return opNames();
  }

  it("o número de comandos no banco não cresce com o tamanho do bloco", async () => {
    const five = await runBlock(5);
    const fifty = await runBlock(50);
    expect(fifty).toEqual(five);
    expect(fifty.length).toBeLessThanOrEqual(30);
  });

  it("mesmo histórico, texto no chat, avisos e gatilho por conversa", async () => {
    await runBlock(3);

    const activity = rowsOf("activityEvent.createMany");
    const ofConv = activity.filter((r) => r.conversationId === "v1");
    expect(ofConv.map((r) => r.type)).toEqual([
      "ASSIGNEE_CHANGED",
      "CONVERSATION_TABULATED",
      "CONVERSATION_CLOSED",
    ]);
    expect(ofConv[0]).toMatchObject({
      entityLabel: "Contato c1",
      oldValue: "Ana Antiga",
      newValue: null,
      meta: { fromUserId: "old", toUserId: null, reason: "conversation_closed", source: "bulk-sync" },
    });
    expect(activity.filter((r) => r.type === "CONTACT_OWNER_CHANGED")).toHaveLength(3);
    const dealLog = activity.filter((r) => r.type === "OWNER_CHANGED");
    expect(dealLog.map((r) => r.dealId).sort()).toEqual(["d0", "d1", "d2", "e0", "e1", "e2"]);
    expect(dealLog[0]!.meta).toEqual({
      from: { id: "old", name: "Ana Antiga" },
      to: null,
      source: "conversation_closed",
    });

    const chat = rowsOf("message.createManyAndReturn").filter((r) => r.conversationId === "v1");
    expect(chat).toHaveLength(3);

    expect(sseEvents("conversation_updated")).toHaveLength(3);
    // Um `new_message` por texto gravado no chat.
    expect(sseEvents("new_message")).toHaveLength(9);
    // Uma invalidação do board por funil, não por negócio.
    expect(h.invalidateBoardData.mock.calls.map((c) => c[1]).sort()).toEqual(["p1", "p2"]);

    expect(h.fireTrigger).toHaveBeenCalledTimes(3);
    expect(h.fireTrigger).toHaveBeenCalledWith("conversation_tabulated", {
      contactId: "c1",
      // O OPEN mais recente por criação.
      dealId: "e1",
      data: {
        tabulationId: "t1",
        ancestorIds: ["t0"],
        departmentId: "dep",
        conversationId: "v1",
        closedBy: "user",
      },
    });
  });

  it("limpa só quem é o responsável removido e não tem outra conversa aberta com o contato", async () => {
    seed({
      deals: [
        { id: "limpa", ownerId: "old", contactId: "c0", stageId: "p1-a" },
        { id: "de-outro", ownerId: "other", contactId: "c0", stageId: "p1-a" },
        { id: "ganho", ownerId: "old", contactId: "c0", stageId: "p1-won", status: "WON" },
        { id: "com-conversa", ownerId: "old", contactId: "c1", stageId: "p1-a" },
        { id: "cruzado", ownerId: "other", contactId: "c2", stageId: "p1-a" },
      ],
      convs: [
        { id: "v0", contactId: "c0", assignedToId: "old" },
        { id: "v1", contactId: "c1", assignedToId: "old" },
        { id: "v1-fora", contactId: "c1", assignedToId: "old" },
        { id: "v2", contactId: "c2", assignedToId: "old" },
        { id: "v3", contactId: "c3", assignedToId: "other" },
      ],
      contactOwner: { c0: "old", c1: "old", c2: "other", c3: null },
    });
    await resolveJob(["v0", "v1", "v2", "v3"]);

    expect(ops("deal.updateMany").map((c) => c.args)).toEqual([
      { where: { id: { in: ["limpa"] } }, data: { ownerId: null } },
    ]);
    expect(ops("contact.updateMany").map((c) => c.args)).toEqual([
      { where: { id: { in: ["c0"] } }, data: { assignedToId: null } },
    ]);
  });

  it("limpeza em lote falhou: refaz contato a contato e encerra do mesmo jeito", async () => {
    seed({
      deals: [
        { id: "d0", ownerId: "old", contactId: "c0", stageId: "p1-a" },
        { id: "d1", ownerId: "old", contactId: "c1", stageId: "p1-a" },
      ],
      convs: [
        { id: "v0", contactId: "c0", assignedToId: "old" },
        { id: "v1", contactId: "c1", assignedToId: "old" },
      ],
      contactOwner: { c0: "old", c1: "old" },
    });
    h.handlers.set("deal.updateMany", ({ where: w }) => {
      if (w.id?.in?.length === 2) throw new Error("deadlock");
      return { count: 1 };
    });
    await resolveJob(["v0", "v1"]);

    expect(ops("deal.updateMany").length).toBeGreaterThan(1);
    expect(rowsOf("activityEvent.createMany").filter((r) => r.type === "CONVERSATION_CLOSED")).toHaveLength(2);
  });

  it("sem tabulação no encerramento: a já gravada é lida uma vez por id", async () => {
    h.resolveTabulationForStep.mockResolvedValue({ tabulationId: "t-old", ancestorIds: ["raiz"] });
    seed({
      convs: [
        { id: "v0", contactId: "c0", assignedToId: null, tabulationId: "t-old" },
        { id: "v1", contactId: "c1", assignedToId: null, tabulationId: "t-old" },
        { id: "v2", contactId: "c2", assignedToId: null },
      ],
    });
    await resolveJob(["v0", "v1", "v2"]);

    expect(h.resolveTabulationForStep).toHaveBeenCalledTimes(1);
    expect(
      Object.fromEntries(h.fireTrigger.mock.calls.map((c) => [c[1].data.conversationId, c[1].data.tabulationId])),
    ).toEqual({ v0: "t-old", v1: "t-old", v2: null });
  });

  it("no máximo 3 gatilhos em voo; o worker espera no fim, a rota não", async () => {
    let inFlight = 0;
    let peak = 0;
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    h.fireTrigger.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      await gate;
      inFlight--;
    });
    const convs = Array.from({ length: 8 }, (_, i) => ({ id: `v${i}`, contactId: `c${i}`, assignedToId: null }));
    const ids = convs.map((c) => c.id);

    // Rota e motor de IA: voltam com o gatilho ainda em voo.
    seed({ convs });
    const r = await inOrg(() =>
      resolveConversationsInline({ ids, keepAgent: false, keepDepartment: true, tabulation: TAB }),
    );
    expect(r).toEqual({ updated: 8, missing: 0 });
    await vi.waitFor(() => expect(h.fireTrigger).toHaveBeenCalledTimes(3));

    let done = false;
    seed({ convs: convs.map((c) => ({ ...c })) });
    const job = resolveJob(ids).then(() => (done = true));
    await vi.waitFor(() => expect(h.fireTrigger).toHaveBeenCalledTimes(6));
    expect(done).toBe(false);

    release();
    await job;
    await vi.waitFor(() => expect(h.fireTrigger).toHaveBeenCalledTimes(16));
    expect(peak).toBe(6); // 3 de cada chamada
  });
});

function markJob(dealIds: string[], status: "WON" | "LOST", lostReason?: string) {
  return inOrg(() =>
    processBulkMarkStatus(
      { operationId: "op1", organizationId: ORG, initiatedByUserId: "admin-1", dealIds, status, lostReason },
      JOB,
    ),
  );
}

describe("ganhar/perder em massa", () => {
  async function runBlock(n: number, status: "WON" | "LOST") {
    h.calls.length = 0;
    h.invalidateBoardData.mockClear();
    const deals = Array.from({ length: n }, (_, i) => ({
      id: `d${i}`,
      contactId: `c${i}`,
      stageId: i % 2 ? "p1-a" : "p2-a",
    }));
    seed({ deals, ends: { "p1-won": 3, "p1-lost": 3 } });
    await markJob(deals.map((d) => d.id), status, status === "LOST" ? "Preço" : undefined);
    return opNames();
  }

  it.each(["WON", "LOST"] as const)(
    "%s: o número de comandos no banco não cresce com o tamanho do bloco",
    async (status) => {
      const five = await runBlock(5, status);
      const fifty = await runBlock(50, status);
      expect(fifty).toEqual(five);
      expect(fifty.length).toBeLessThanOrEqual(20);
      expect(ops("$queryRaw")).toHaveLength(1);
      // Motivo validado por funil, board uma vez por funil.
      expect(h.assertLostReason).toHaveBeenCalledTimes(status === "LOST" ? 4 : 0);
      expect(h.invalidateBoardData.mock.calls.map((c) => c[1]).sort()).toEqual(["p1", "p2"]);
    },
  );

  it("etapa final e posição no fim da coluna, na ordem do um a um", async () => {
    seed({
      deals: [
        { id: "a", stageId: "p1-a" },
        { id: "ja-na-final", stageId: "p1-won" },
        { id: "b", stageId: "p1-b" },
        { id: "sem-final", stageId: "p3-a" },
        { id: "coluna-vazia", stageId: "p2-a" },
      ],
      ends: { "p1-won": 7.5 },
      noFinals: ["p3"],
    });
    const r = await inOrg(() =>
      markDealsTerminalBatch(["a", "ja-na-final", "b", "sem-final", "coluna-vazia", "sumiu"], "WON"),
    );

    expect(savedRows()).toEqual([
      { id: "a", fromStageId: "p1-a", toStageId: "p1-won", position: 8.5 },
      { id: "ja-na-final", fromStageId: "p1-won", toStageId: "p1-won", position: null },
      { id: "b", fromStageId: "p1-b", toStageId: "p1-won", position: 9.5 },
      { id: "sem-final", fromStageId: "p3-a", toStageId: "p3-a", position: null },
      { id: "coluna-vazia", fromStageId: "p2-a", toStageId: "p2-won", position: 0 },
    ]);
    expect(r.skipped).toEqual(["sumiu"]);
    expect(r.pipelineIds.sort()).toEqual(["p1", "p2", "p3"]);
    expect(r.effects).toHaveLength(0);
  });

  it("motivo obrigatório e catálogo recusam só os negócios daquele funil", async () => {
    const deals = [
      { id: "exige", stageId: "p1-a" },
      { id: "livre", stageId: "p2-a" },
    ];
    seed({ deals, reasonRequired: ["p1"] });
    const semMotivo = await inOrg(() => markDealsTerminalBatch(["exige", "livre"], "LOST", "  "));
    expect(semMotivo.rejected.map((x) => [x.dealId, x.error.message])).toEqual([
      ["exige", "LOST_REASON_REQUIRED"],
    ]);
    expect(semMotivo.updated).toEqual([{ dealId: "livre", stageId: "p2-lost" }]);
    expect(semMotivo.skipped).toEqual([]);

    h.assertLostReason.mockImplementation(async (pipelineId: string) => {
      if (pipelineId === "p2") throw new Error("INVALID_LOST_REASON");
    });
    const foraDoCatalogo = await inOrg(() => markDealsTerminalBatch(["exige", "livre"], "LOST", "Outro"));
    expect(foraDoCatalogo.rejected.map((x) => [x.dealId, x.error.message])).toEqual([
      ["livre", "INVALID_LOST_REASON"],
    ]);
    expect(foraDoCatalogo.updated.map((u) => u.dealId)).toEqual(["exige"]);
  });

  it("estoque, cotas e pós-venda só para os negócios que têm com o que mexer", async () => {
    const deals = ["produto", "cota", "movimento", "nada"].map((id) => ({ id, stageId: "p1-a" }));
    const ids = deals.map((d) => d.id);
    const uso = { products: ["produto"], quotas: ["cota"], movements: ["movimento"] };

    seed({ deals, ...uso });
    const ganhos = await inOrg(() => markDealsTerminalBatch(ids, "WON"));
    for (const effect of ganhos.effects) await effect();
    expect(h.onDealWon.mock.calls).toEqual([["produto"], ["cota"]]);
    expect(h.onCommercialDealWon.mock.calls).toEqual([["produto"]]);
    // Quem tem produto ou cota tem o preço gravado pelo serviço, não pelo lote.
    expect(ops("deal.updateMany").map((c) => c.args)).toEqual([
      { where: { id: { in: ["movimento", "nada"] } }, data: { priceFullSnapshot: 0, priceFinalSnapshot: 0 } },
    ]);
    // Lido depois do UPDATE: o que entrou enquanto ele esperava a linha conta.
    expect(h.calls.map((c) => c.op).slice(-6)).toEqual([
      "$queryRaw",
      "SAVEPOINT terminal_effects",
      "dealProduct.findMany",
      "dealQuota.findMany",
      "deal.updateMany",
      "RELEASE SAVEPOINT terminal_effects",
    ]);

    seed({ deals, ...uso });
    const perdidos = await inOrg(() => markDealsTerminalBatch(ids, "LOST", "Preço"));
    for (const effect of perdidos.effects) await effect();
    expect(h.onDealReverted.mock.calls).toEqual([["produto"], ["cota"], ["movimento"]]);
  });

  it("leitura dos efeitos falhou: volta ao savepoint, grava o lote e chama para todos", async () => {
    const deals = ["a", "b"].map((id) => ({ id, stageId: "p1-a" }));
    seed({ deals });
    h.handlers.set("dealQuota.findMany", () => {
      throw new Error("db");
    });
    const r = await inOrg(() => markDealsTerminalBatch(["a", "b"], "WON"));
    expect(r.updated.map((u) => u.dealId)).toEqual(["a", "b"]);
    expect(h.calls.at(-1)?.op).toBe("ROLLBACK TO SAVEPOINT terminal_effects");
    expect(ops("deal.updateMany")).toHaveLength(0);
    for (const effect of r.effects) await effect();
    expect(h.onDealWon.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("mesmo histórico e mesmos gatilhos, com a etapa de origem e a final", async () => {
    seed({ deals: [{ id: "a", stageId: "p1-a" }, { id: "ja-perdido", stageId: "p1-lost", status: "LOST" }] });
    await markJob(["a", "ja-perdido"], "LOST", "Preço");

    expect(rowsOf("dealEvent.createMany")).toEqual([
      expect.objectContaining({
        dealId: "a",
        userId: "admin-1",
        type: "STATUS_CHANGED",
        meta: { from: "OPEN", to: "LOST", lostReason: "Preço" },
      }),
    ]);
    expect(h.fireTrigger.mock.calls).toEqual([
      ["deal_lost", { dealId: "a", data: { fromStatus: "OPEN", lostReason: "Preço" } }],
    ]);
    expect(h.notifyDealStageChanged.mock.calls).toEqual([["a", "p1-a", "p1-lost"]]);
  });
});
