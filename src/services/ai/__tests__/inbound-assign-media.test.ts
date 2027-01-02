import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Atribuir a conversa à IA (`kickAiAfterInboxAssign`) com mídia pendente: o
 * turno leva os ids e o tipo, como o do recebimento. Sem mídia, nada muda.
 */

const db = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const turns = new Map<string, Row>();
  const messages: Row[] = [];
  const state = { seq: 0 };
  const statusOk = (row: Row, where: Row) => {
    const st = where.status as { in?: string[] } | string | undefined;
    if (st === undefined) return true;
    return typeof st === "string" ? row.status === st : (st.in ?? []).includes(row.status as string);
  };
  const conversationTurn = {
    create: async ({ data }: { data: Row }) => {
      state.seq += 1;
      const row: Row = { id: `turn-${state.seq}`, createdAt: new Date(), attempts: 0, ...data };
      turns.set(row.id as string, row);
      return { ...row };
    },
    findUnique: async ({ where }: { where: Row }) => {
      const row = turns.get(where.id as string);
      return row ? { ...row } : null;
    },
    findFirst: async ({ where }: { where: Row }) => {
      const hit = [...turns.values()].reverse().find((t) => statusOk(t, where));
      return hit ? { ...hit } : null;
    },
    findMany: async ({ where }: { where: Row }) =>
      [...turns.values()]
        .filter((t) => statusOk(t, where) && t.id !== (where.id as { not?: string } | undefined)?.not)
        .map((t) => ({ ...t })),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const row = turns.get(where.id as string);
      if (!row || !statusOk(row, where)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  };
  const filter = (where: Row) =>
    messages.filter((m) => {
      const ids = (where.id as { in?: string[] } | string | undefined);
      if (typeof ids === "string" && m.id !== ids) return false;
      if (typeof ids === "object" && ids.in && !ids.in.includes(m.id as string)) return false;
      if (where.direction && m.direction !== where.direction) return false;
      if (where.authorType && m.authorType !== where.authorType) return false;
      const gt = (where.createdAt as { gt?: Date } | undefined)?.gt;
      return !gt || (m.createdAt as Date).getTime() > gt.getTime();
    });
  const message = {
    findFirst: async ({ where }: { where: Row }) => filter(where).at(-1) ?? null,
    findMany: async ({ where, orderBy, take }: { where: Row; orderBy?: { createdAt: string }; take?: number }) => {
      const rows = filter(where);
      if (orderBy?.createdAt === "desc") rows.reverse();
      return rows.slice(0, take ?? 1000);
    },
  };
  const conversation = {
    findUnique: async () => ({
      id: "conv-1",
      contactId: "ct-1",
      channelRef: { type: "WHATSAPP", provider: "META_CLOUD_API" },
      assignedTo: { type: "AI", aiAgentConfig: { engine: "simple" } },
    }),
  };
  return { turns, messages, state, client: { conversationTurn, message, conversation } };
});

vi.mock("@/lib/prisma", () => ({ prisma: db.client }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: db.client }));
vi.mock("@/lib/prisma-helpers", () => ({
  withOrgFromCtx: (data: Record<string, unknown>) => ({ ...data, organizationId: "org-1" }),
}));
vi.mock("@/lib/request-context", () => ({
  getOrgIdOrNull: () => "org-1",
  getRequestContext: () => null,
  runWithContext: async (_c: unknown, fn: () => Promise<void>) => fn(),
}));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<void>) => fn() }));
vi.mock("@/lib/org-settings", () => ({ getOrgSetting: vi.fn(async () => null), getOrgSettingBool: vi.fn(async () => false) }));
vi.mock("@/lib/cache", () => ({ cache: { tryClaim: vi.fn(async () => true), del: vi.fn() } }));
vi.mock("@/services/ai/phone-allowlist", () => ({ isContactAllowedForAi: vi.fn(async () => true) }));
vi.mock("@/services/ai-v2/agent-resolver", () => ({
  queueOnlyV2Agent: vi.fn(async () => null),
  resolveV2AgentForConversation: vi.fn(async () => null),
}));
vi.mock("@/services/ai/turn-sweeper", () => ({ startAiTurnSweeper: vi.fn() }));
const engine = vi.hoisted(() => ({ processV2Turn: vi.fn(async () => {}) }));
vi.mock("@/services/ai-v2/engine", () => engine);
const entry = vi.hoisted(() => ({ onInbound: vi.fn(async () => {}) }));
vi.mock("@/services/ai/turn-manager", async (original) => ({
  ...(await original<typeof import("@/services/ai/turn-manager")>()),
  onInboundMessageForAi: entry.onInbound,
}));

import { kickAiAfterInboxAssign } from "@/services/ai/inbound-debounce";
import { clearFastPathTimers } from "@/services/ai/turn-manager";

const T0 = new Date("2026-09-06T12:00:00.000Z").getTime();
function msg(id: string, minutesAgo: number, messageType: string, content: string, direction = "in") {
  db.messages.push({
    id,
    organizationId: "org-1",
    conversationId: "conv-1",
    direction,
    authorType: direction === "in" ? "human" : "bot",
    messageType,
    content,
    createdAt: new Date(T0 - minutesAgo * 60_000),
  });
}

async function assignAndRun() {
  kickAiAfterInboxAssign({ conversationId: "conv-1", contactId: "ct-1" });
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.dynamicImportSettled();
}
const turnIds = () => [...db.turns.values()].map((t) => t.messageIds);

describe("atribuição à IA com mídia pendente", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    db.turns.clear();
    db.messages.length = 0;
    db.state.seq = 0;
    vi.clearAllMocks();
  });
  afterEach(() => {
    clearFastPathTimers();
    vi.useRealTimers();
  });

  it("áudio sem texto: turno com o id e o tipo", async () => {
    msg("out-1", 10, "text", "saída", "out");
    msg("a1", 1, "audio", "");
    await assignAndRun();
    expect(turnIds()).toEqual([["a1"]]);
    expect(engine.processV2Turn).toHaveBeenCalledWith(
      expect.objectContaining({ messageIds: ["a1"], messageType: "audio", userMessage: "[audio]" }),
    );
  });

  it("texto e áudio pendentes: os dois ids vão", async () => {
    msg("t1", 2, "text", "primeira");
    msg("a1", 1, "audio", "[audio]");
    await assignAndRun();
    expect(engine.processV2Turn).toHaveBeenCalledWith(
      expect.objectContaining({ messageIds: ["t1", "a1"], messageType: "audio", userMessage: "primeira\n[audio]" }),
    );
    expect(entry.onInbound).not.toHaveBeenCalled();
  });

  it("só texto: chamada igual à anterior", async () => {
    msg("t1", 2, "text", "primeira");
    msg("t2", 1, "text", "segunda");
    await assignAndRun();
    expect(entry.onInbound.mock.calls).toEqual([
      [{ conversationId: "conv-1", contactId: "ct-1", userMessage: "primeira\nsegunda", channel: "meta" }],
    ]);
    expect(db.turns.size).toBe(0);
  });

  it("nada pendente: não abre turno", async () => {
    msg("a1", 5, "audio", "[audio]");
    msg("out-1", 1, "text", "saída", "out");
    await assignAndRun();
    expect(db.turns.size).toBe(0);
    expect(entry.onInbound).not.toHaveBeenCalled();
  });

  it("mídia mais antiga que a janela fica de fora", async () => {
    msg("a-old", 40, "audio", "[audio]");
    msg("i1", 1, "image", "[image]");
    await assignAndRun();
    expect(turnIds()).toEqual([["i1"]]);
  });
});
