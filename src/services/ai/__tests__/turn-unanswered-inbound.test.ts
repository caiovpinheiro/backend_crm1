import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `enqueueTurnForUnansweredInbound`: o responsável IA responde já as
 * mensagens do cliente que ficaram sem resposta (passo "Transferir para
 * agente IA" com `replyNow`). Entra pelo mesmo `appendToOpenTurn` do
 * inbound, então bolha já no turno aberto não entra de novo.
 */

const db = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const turns = new Map<string, Row>();
  const messages: Row[] = [];
  const conversations = new Map<string, Row>();
  const state = { seq: 0 };

  class UniqueViolation extends Error {
    code = "P2002";
  }

  const statusIn = (row: Row, where: Row) => {
    const st = where.status as { in?: string[] } | string | undefined;
    if (st === undefined) return true;
    if (typeof st === "string") return row.status === st;
    return (st.in ?? []).includes(row.status as string);
  };

  const conversationTurn = {
    create: async ({ data }: { data: Row }) => {
      const openKey = (data.openKey as string | null) ?? null;
      if (openKey && [...turns.values()].some((t) => t.openKey === openKey)) throw new UniqueViolation("unique");
      state.seq += 1;
      const row: Row = { id: `turn-${state.seq}`, createdAt: new Date(), ...data, openKey };
      turns.set(row.id as string, row);
      return { ...row };
    },
    findFirst: async ({ where }: { where: Row }) => {
      const hit = [...turns.values()].reverse().find((t) => t.conversationId === where.conversationId && statusIn(t, where));
      return hit ? { ...hit } : null;
    },
    findMany: async ({ where }: { where: Row }) =>
      [...turns.values()].filter((t) => t.conversationId === where.conversationId && statusIn(t, where)).map((t) => ({ ...t })),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const row = turns.get(where.id as string);
      if (!row || !statusIn(row, where)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  };

  const filterMessages = (where: Row) =>
    messages.filter((m) => {
      if (m.conversationId !== where.conversationId) return false;
      if (where.direction && m.direction !== where.direction) return false;
      if (where.authorType && m.authorType !== where.authorType) return false;
      if (where.isPrivate === false && m.isPrivate) return false;
      if ((where.messageType as { not?: string } | undefined)?.not && m.messageType === "note") return false;
      const gt = (where.createdAt as { gt?: Date } | undefined)?.gt;
      if (gt && (m.createdAt as Date).getTime() <= gt.getTime()) return false;
      return true;
    });
  const byCreated = (rows: Row[], dir: "asc" | "desc") =>
    [...rows].sort((a, b) => ((a.createdAt as Date).getTime() - (b.createdAt as Date).getTime()) * (dir === "desc" ? -1 : 1));

  const message = {
    findFirst: async ({ where }: { where: Row }) => byCreated(filterMessages(where), "desc")[0] ?? null,
    findMany: async ({ where, take }: { where: Row; take?: number }) => byCreated(filterMessages(where), "desc").slice(0, take ?? 1000),
  };

  const conversation = {
    findUnique: async ({ where }: { where: { id: string } }) => conversations.get(where.id) ?? null,
  };

  return { turns, messages, conversations, conversationTurn, message, conversation };
});

vi.mock("@/lib/prisma", () => ({
  prisma: { conversationTurn: db.conversationTurn, message: db.message, conversation: db.conversation },
}));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { conversationTurn: db.conversationTurn, message: db.message, conversation: db.conversation },
}));
vi.mock("@/lib/prisma-helpers", () => ({
  withOrgFromCtx: (data: Record<string, unknown>) => ({ ...data, organizationId: "org-1" }),
}));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org-1", getRequestContext: () => null }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<void>) => fn() }));
vi.mock("@/lib/org-settings", () => ({ getOrgSetting: vi.fn(async () => null), getOrgSettingBool: vi.fn(async () => false) }));
const allow = vi.hoisted(() => ({ isContactAllowedForAi: vi.fn(async () => true) }));
vi.mock("@/services/ai/phone-allowlist", () => allow);
vi.mock("@/services/ai/inbound-debounce", () => ({
  claimInboundMessageForAi: vi.fn(async () => true),
  collectUnansweredInboundText: vi.fn(async () => ""),
}));
vi.mock("@/services/ai-v2/agent-resolver", () => ({
  queueOnlyV2Agent: vi.fn(async () => null),
  resolveV2AgentForConversation: vi.fn(async () => null),
}));
const sweeper = vi.hoisted(() => ({ startAiTurnSweeper: vi.fn() }));
vi.mock("@/services/ai/turn-sweeper", () => sweeper);
vi.mock("@/services/ai-v2/engine", () => ({ processV2Turn: vi.fn() }));

import { clearFastPathTimers, enqueueTurnForUnansweredInbound } from "@/services/ai/turn-manager";

const CONV = "conv-1";
let clock = 1_000_000;
function msg(id: string, direction: "in" | "out", over: Record<string, unknown> = {}) {
  clock += 1000;
  db.messages.push({
    id,
    conversationId: CONV,
    direction,
    authorType: direction === "in" ? "human" : "bot",
    messageType: "text",
    isPrivate: false,
    content: id,
    createdAt: new Date(clock),
    ...over,
  });
}
const turnRows = () => [...db.turns.values()];

describe("enqueueTurnForUnansweredInbound", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    db.turns.clear();
    db.messages.length = 0;
    db.conversations.clear();
    db.conversations.set(CONV, { id: CONV, contactId: "ct-1", channelRef: { type: "WHATSAPP", provider: "META_CLOUD_API" } });
    allow.isContactAllowedForAi.mockResolvedValue(true);
    sweeper.startAiTurnSweeper.mockClear();
  });
  afterEach(() => {
    clearFastPathTimers();
    vi.useRealTimers();
  });

  it("abre turno com as mensagens do cliente depois da última saída, na ordem", async () => {
    msg("m-old", "in");
    msg("out-1", "out");
    msg("m-1", "in");
    msg("note", "in", { messageType: "note" });
    msg("m-2", "in");
    const turnId = await enqueueTurnForUnansweredInbound(CONV);
    expect(turnId).toBe("turn-1");
    expect(turnRows()).toHaveLength(1);
    expect(turnRows()[0]).toEqual(expect.objectContaining({ conversationId: CONV, contactId: "ct-1", channel: "meta", messageIds: ["m-1", "m-2"] }));
  });

  it("canal do turno segue o canal da conversa (Baileys)", async () => {
    db.conversations.set(CONV, { id: CONV, contactId: "ct-1", channelRef: { type: "WHATSAPP", provider: "BAILEYS_MD" } });
    msg("m-1", "in");
    await enqueueTurnForUnansweredInbound(CONV);
    expect(turnRows()[0].channel).toBe("baileys");
  });

  it("nada sem resposta: não abre turno", async () => {
    msg("m-1", "in");
    msg("out-1", "out");
    expect(await enqueueTurnForUnansweredInbound(CONV)).toBeNull();
    expect(turnRows()).toHaveLength(0);
  });

  it("mensagem já no turno aberto: não duplica (mesmo turno)", async () => {
    msg("m-1", "in");
    const first = await enqueueTurnForUnansweredInbound(CONV);
    const second = await enqueueTurnForUnansweredInbound(CONV);
    expect(second).toBe(first);
    expect(turnRows()).toHaveLength(1);
    expect(turnRows()[0].messageIds).toEqual(["m-1"]);
  });

  it("turno em execução já leva a mensagem: não abre outro", async () => {
    msg("m-1", "in");
    db.turns.set("turn-x", { id: "turn-x", conversationId: CONV, status: "PROCESSING", openKey: null, messageIds: ["m-1"] });
    expect(await enqueueTurnForUnansweredInbound(CONV)).toBeNull();
    expect(turnRows()).toHaveLength(1);
  });

  it("contato fora da lista permitida para IA: não abre turno", async () => {
    msg("m-1", "in");
    allow.isContactAllowedForAi.mockResolvedValue(false);
    expect(await enqueueTurnForUnansweredInbound(CONV)).toBeNull();
    expect(turnRows()).toHaveLength(0);
  });

  it("conversa inexistente: nada", async () => {
    expect(await enqueueTurnForUnansweredInbound("conv-x")).toBeNull();
  });
});
