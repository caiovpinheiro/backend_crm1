import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Dublê do `conversation_turns` com o que importa para absorver: UNIQUE (org, openKey) NULLS DISTINCT,
 * `updateMany` guardado por `where` (status, igualdade de JSON), `$transaction` com rollback.
 */
const ORG = "org-1", CONV = "conv-1";
const db = vi.hoisted(() => {
  const turns = new Map<string, Record<string, any>>();
  const messages = new Map<string, Record<string, any>>();
  const st = { seq: 0, clock: 0 };
  class Uniq extends Error { code = "P2002"; }
  const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const matches = (row: Record<string, any>, where: Record<string, any> = {}) => {
    for (const [k, c] of Object.entries(where)) {
      const v = row[k];
      if (c === null) { if (v !== null) return false; continue; }
      if (c instanceof Date) { if (!(v instanceof Date) || v.getTime() !== c.getTime()) return false; continue; }
      if (typeof c === "object" && !Array.isArray(c)) {
        if ("in" in c && !c.in.includes(v)) return false;
        if ("startsWith" in c && !(typeof v === "string" && v.startsWith(c.startsWith))) return false;
        if ("gte" in c && !(v instanceof Date && v.getTime() >= c.gte.getTime())) return false;
        if ("equals" in c && !eq(v, c.equals)) return false;
        continue;
      }
      if (v !== c) return false;
    }
    return true;
  };
  const sort = (rows: Record<string, any>[], ob?: Record<string, string>) => {
    const [k, d] = Object.entries(ob ?? {})[0] ?? [];
    return k ? [...rows].sort((a, b) => (d === "desc" ? -1 : 1) * (a[k].getTime() - b[k].getTime())) : rows;
  };
  const conversationTurn = {
    create: async ({ data }: any) => {
      if (data.openKey != null && [...turns.values()].some((r) => r.organizationId === data.organizationId && r.openKey === data.openKey)) throw new Uniq("dup");
      st.seq += 1;
      const row = { id: `turn-${st.seq}`, status: "RECEIVING", openKey: null, messageIds: [], aggregatedText: null, claimedAt: null, claimedBy: null, completedAt: null, attempts: 0, lastError: null, createdAt: new Date(1_000 + st.seq), ...data };
      turns.set(row.id, row); return { ...row };
    },
    findUnique: async ({ where }: any) => { const r = turns.get(where.id); return r ? { ...r } : null; },
    findFirst: async ({ where, orderBy }: any) => { const r = sort([...turns.values()].filter((x) => matches(x, where)), orderBy)[0]; return r ? { ...r } : null; },
    findMany: async ({ where, orderBy }: any) => sort([...turns.values()].filter((x) => matches(x, where)), orderBy).map((r) => ({ ...r })),
    updateMany: async ({ where, data }: any) => {
      const hits = [...turns.values()].filter((x) => matches(x, where));
      for (const r of hits) Object.assign(r, data);
      return { count: hits.length };
    },
  };
  const message = { findMany: async ({ where }: any) => where.id.in.map((id: string) => messages.get(id)).filter(Boolean).map((m: any) => ({ ...m })) };
  const $transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
    const snap = new Map([...turns].map(([k, v]) => [k, { ...v }]));
    try { return await fn({ conversationTurn }); } catch (e) { turns.clear(); for (const [k, v] of snap) turns.set(k, v); throw e; }
  };
  return { turns, messages, st, conversationTurn, message, $transaction };
});
vi.mock("@/lib/prisma", () => ({ prisma: { conversationTurn: db.conversationTurn, message: db.message } }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { conversationTurn: db.conversationTurn, message: db.message, $transaction: db.$transaction } }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: Record<string, unknown>) => ({ ...d, organizationId: "org-1" }) }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org-1", getRequestContext: () => ({ userId: "system", organizationId: "org-1" }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<void>) => fn() }));
vi.mock("@/lib/org-settings", () => ({ getOrgSetting: vi.fn(async () => null), getOrgSettingBool: vi.fn(async () => false) }));
vi.mock("@/services/ai-v2/inbound-skip", () => ({ recordAiInboundSkip: vi.fn() }));
vi.mock("@/services/ai/phone-allowlist", () => ({ isContactAllowedForAi: vi.fn(async () => true) }));
vi.mock("@/services/ai/inbound-debounce", () => ({ claimInboundMessageForAi: vi.fn(async () => true), collectUnansweredInboundText: vi.fn(async () => "") }));
vi.mock("@/services/ai-v2/agent-resolver", () => ({ queueOnlyV2Agent: vi.fn(async () => null), resolveV2AgentForConversation: vi.fn(async () => null) }));
vi.mock("@/services/ai-v2/engine", () => ({ processV2Turn: vi.fn() }));

import { absorbNewerTurn, appendToOpenTurn, claimTurn, peekNewerWaitingTurn, promoteTurnToReady, requeueProcessingTurn } from "@/services/ai/turn-manager";
import { checkpointBeforeSend, classifyCheckpoint } from "../merge";

const turns = db.turns;
function msg(id: string, content: string) { db.messages.set(id, { id, organizationId: ORG, content, authorType: "contact", messageType: "text" }); return id; }
async function ingest(id: string, text: string) { msg(id, text); return appendToOpenTurn({ conversationId: CONV, contactId: "c1", messageId: id, userMessage: text, channel: "meta" }); }
/** Turno A em voo (claimado) com a mensagem m1. */
async function inFlight() {
  const a = (await ingest("m1", "primeira"))!;
  await promoteTurnToReady(a.turnId, ORG);
  const claimed = await claimTurn(a.turnId, ORG, "w1");
  expect(claimed?.status).toBe("PROCESSING");
  return claimed!;
}
const base = (a: { id: string; claimedAt: Date | null }, state: { executedActions: boolean; sent: boolean }) => ({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt, userMessage: "primeira", state });

beforeEach(() => { turns.clear(); db.messages.clear(); db.st.seq = 0; });

describe("três situações do ponto de conferência", () => {
  it("classifica pelo estado de quem chama", () => {
    expect(classifyCheckpoint({ executedActions: false, sent: false })).toBe("clean");
    expect(classifyCheckpoint({ executedActions: true, sent: false })).toBe("executed_unsent");
    expect(classifyCheckpoint({ executedActions: true, sent: true })).toBe("sent");
    expect(classifyCheckpoint({ executedActions: false, sent: true })).toBe("sent");
  });
  it("nada executado, nada enviado: redo_all com as mensagens novas", async () => {
    const a = await inFlight();
    await ingest("m2", "segunda");
    const out = await checkpointBeforeSend(base(a, { executedActions: false, sent: false }));
    expect(out).toMatchObject({ kind: "redo_all", absorbedMessageIds: ["m2"], absorbedText: "segunda", mergedUserMessage: "primeira\nsegunda" });
    expect(turns.get(a.id)!.messageIds).toEqual(["m1", "m2"]);
  });
  it("ação executada, mensagem não enviada: rewrite (mantém o feito)", async () => {
    const a = await inFlight();
    await ingest("m2", "segunda");
    const out = await checkpointBeforeSend(base(a, { executedActions: true, sent: false }));
    expect(out.kind).toBe("rewrite");
    expect(turns.get(a.id)!.messageIds).toEqual(["m1", "m2"]);
  });
  it("mensagem já enviada: não absorve; o turno novo continua esperando e roda depois", async () => {
    const a = await inFlight();
    const b = (await ingest("m2", "segunda"))!;
    const out = await checkpointBeforeSend(base(a, { executedActions: true, sent: true }));
    expect(out).toMatchObject({ kind: "keep", reason: "sent" });
    expect(turns.get(a.id)!.messageIds).toEqual(["m1"]);
    expect(["RECEIVING", "STABILIZING", "READY"]).toContain(turns.get(b.turnId)!.status);
  });
  it("sem turno esperando: keep", async () => {
    const a = await inFlight();
    expect(await checkpointBeforeSend(base(a, { executedActions: false, sent: false }))).toMatchObject({ kind: "keep", reason: "none_waiting" });
  });
});

describe("absorção", () => {
  it("o turno absorvido fica INVALIDATED, sem sentinela, e nunca roda depois", async () => {
    const a = await inFlight();
    const b = (await ingest("m2", "segunda"))!;
    await promoteTurnToReady(b.turnId, ORG);
    await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt });
    const row = turns.get(b.turnId)!;
    expect(row).toMatchObject({ status: "INVALIDATED", openKey: null });
    expect(row.lastError).toBe(`absorbed_into:${a.id};`);
    expect(await claimTurn(b.turnId, ORG, "w2")).toBeNull();
    expect(await promoteTurnToReady(b.turnId, ORG)).toBe(false);
  });
  it("no máximo uma absorção por turno, inclusive em nova tentativa", async () => {
    const a = await inFlight();
    await ingest("m2", "segunda");
    expect((await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt })).absorbed).toBe(true);
    await ingest("m3", "terceira");
    expect(await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt })).toEqual({ absorbed: false, reason: "already_absorbed" });
    expect(turns.get(a.id)!.messageIds).toEqual(["m1", "m2"]);
    // Falhou e voltou à fila: a nova tentativa também não absorve de novo (m3 espera o seu turno).
    await requeueProcessingTurn({ where: { id: a.id }, conversationId: CONV });
    const again = await claimTurn(a.id, ORG, "w2");
    expect(again?.status).toBe("PROCESSING");
    expect(await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: again!.claimedAt })).toEqual({ absorbed: false, reason: "already_absorbed" });
    expect(turns.get(a.id)!.messageIds).toEqual(["m1", "m2"]);
  });
  it("duas absorções concorrentes: só uma vence, sem mensagem duplicada", async () => {
    const a = await inFlight();
    await ingest("m2", "segunda");
    const [r1, r2] = await Promise.all([
      absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt }),
      absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt }),
    ]);
    expect([r1.absorbed, r2.absorbed].filter(Boolean)).toHaveLength(1);
    expect(turns.get(a.id)!.messageIds).toEqual(["m1", "m2"]);
  });
  it("quem perdeu a posse (claim diferente) não absorve", async () => {
    const a = await inFlight();
    await ingest("m2", "segunda");
    const r = await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: new Date(a.claimedAt!.getTime() + 1) });
    expect(r).toEqual({ absorbed: false, reason: "not_owner" });
    expect(turns.get(a.id)!.messageIds).toEqual(["m1"]);
  });
  it("falha no meio faz rollback: o turno esperando continua esperando", async () => {
    const a = await inFlight();
    const b = (await ingest("m2", "segunda"))!;
    const real = db.conversationTurn.updateMany;
    let n = 0;
    db.conversationTurn.updateMany = async (x: any) => { n += 1; if (n === 2) return { count: 0 }; return real(x); };
    try {
      const r = await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt });
      expect(r).toEqual({ absorbed: false, reason: "lost_race" });
    } finally { db.conversationTurn.updateMany = real; }
    expect(turns.get(b.turnId)!.status).not.toBe("INVALIDATED");
    expect(turns.get(a.id)!.messageIds).toEqual(["m1"]);
  });
  it("mensagem que chega depois da absorção abre turno novo (nada se perde)", async () => {
    const a = await inFlight();
    await ingest("m2", "segunda");
    await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt });
    const c = (await ingest("m3", "terceira"))!;
    expect(c.created).toBe(true);
    expect(turns.get(c.turnId)!.messageIds).toEqual(["m3"]);
  });
  it("peek não altera nada", async () => {
    const a = await inFlight();
    await ingest("m2", "segunda");
    const before = JSON.stringify([...turns.values()]);
    const p = await peekNewerWaitingTurn({ turnId: a.id, organizationId: ORG });
    expect(p).toMatchObject({ waiting: true, alreadyAbsorbed: false });
    expect(JSON.stringify([...turns.values()])).toBe(before);
  });
  it("erro de banco no ponto de conferência vira keep/error (nunca perde a resposta)", async () => {
    const a = await inFlight();
    await ingest("m2", "segunda");
    const real = db.conversationTurn.findMany;
    db.conversationTurn.findMany = async () => { throw new Error("db down"); };
    try { expect(await checkpointBeforeSend(base(a, { executedActions: false, sent: false }))).toMatchObject({ kind: "keep", reason: "error" }); }
    finally { db.conversationTurn.findMany = real; }
  });
});

describe("turno que absorveu e falhou de vez (M6)", () => {
  it("falha definitiva: o turno absorvido volta a READY, com o próprio texto, e pode ser claimado", async () => {
    const { failOrRetryTurn } = await import("@/services/ai/turn-manager");
    const a = await inFlight();
    const b = (await ingest("m2", "segunda"))!;
    await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt });
    expect(turns.get(b.turnId)!.status).toBe("INVALIDATED");
    turns.get(a.id)!.attempts = 2; // última tentativa
    expect(await failOrRetryTurn(a.id, ORG, "erro")).toBe("FAILED");
    const row = turns.get(b.turnId)!;
    expect(row).toMatchObject({ status: "READY", lastError: null, aggregatedText: "segunda" });
    expect(row.attempts).toBeGreaterThanOrEqual(1); // nova tentativa: a regra "já respondido" do motor se aplica (N3)
    const claimed = await claimTurn(b.turnId, ORG, "w2");
    expect(claimed?.status).toBe("PROCESSING");
  });
  it("tentativa com retry pela frente não revive (o turno em voo ainda cobre as mensagens)", async () => {
    const { failOrRetryTurn } = await import("@/services/ai/turn-manager");
    const a = await inFlight();
    const b = (await ingest("m2", "segunda"))!;
    await absorbNewerTurn({ turnId: a.id, organizationId: ORG, claimedAt: a.claimedAt });
    expect(await failOrRetryTurn(a.id, ORG, "erro")).toBe("READY");
    expect(turns.get(b.turnId)!.status).toBe("INVALIDATED");
    expect(turns.get(a.id)!.messageIds).toEqual(["m1", "m2"]);
  });
  it("sem turno absorvido, a falha definitiva não toca em nenhum outro turno", async () => {
    const { failOrRetryTurn } = await import("@/services/ai/turn-manager");
    const a = await inFlight();
    turns.get(a.id)!.attempts = 2;
    const other = await db.conversationTurn.create({ data: { organizationId: ORG, conversationId: CONV, status: "INVALIDATED", lastError: "invalidated: humano", messageIds: ["x"] } });
    await failOrRetryTurn(a.id, ORG, "erro");
    expect(turns.get(other.id)!.status).toBe("INVALIDATED");
  });
});
