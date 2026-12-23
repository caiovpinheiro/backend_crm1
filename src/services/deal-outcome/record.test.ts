import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ deal: { findUnique: vi.fn(), findMany: vi.fn() } }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: mocks }));
vi.mock("@/lib/conversation-last-message", () => ({
  NON_CHAT_MESSAGE_TYPES: ["note", "ai_draft", "ai_summary", "whatsapp_call", "whatsapp_call_recording"],
}));

import {
  dealOutcomeAttributionEnabled,
  dealOutcomeLookbackDays,
} from "./config";
import {
  enqueueDealOutcome,
  noteDealEventForOutcome,
  noteDealStatusForOutcome,
  recordDealOutcome,
  recordDealOutcomesBatch,
  resetDealOutcomeQueueForTest,
} from "./record";

const T = new Date("2026-12-10T12:00:00Z");

function fakeDb(over: Record<string, unknown> = {}) {
  const create = vi.fn().mockResolvedValue({ count: 1 });
  const db = {
    deal: {
      findUnique: vi.fn().mockResolvedValue({
        organizationId: "org1",
        contactId: "ct1",
        stageId: "st1",
        ownerId: "u9",
        dealRole: "COMMERCIAL",
        status: "WON",
        closedAt: T,
        stage: { pipelineId: "pl1" },
      }),
    },
    user: { findFirst: vi.fn().mockResolvedValue({ id: "u2" }) },
    conversation: {
      findMany: vi.fn().mockResolvedValue([
        { id: "cv1", status: "RESOLVED", closedAt: new Date("2026-12-08T00:00:00Z"), updatedAt: new Date("2026-12-08T00:00:00Z") },
      ]),
      findFirst: vi.fn().mockResolvedValue({
        id: "cv1",
        channel: "whatsapp",
        channelId: "ch1",
        departmentId: "dp1",
        status: "RESOLVED",
        assignedToId: "u2",
        createdAt: new Date("2026-12-01T00:00:00Z"),
        closedAt: new Date("2026-12-08T00:00:00Z"),
        firstInboundAt: new Date("2026-12-01T00:00:00Z"),
      }),
    },
    message: {
      findFirst: vi
        .fn()
        .mockResolvedValueOnce({ id: "m1", authorType: "bot", aiAgentUserId: "ag1", createdAt: new Date("2026-12-01T00:01:00Z") })
        .mockResolvedValueOnce({ id: "m2", authorType: "human", aiAgentUserId: null, createdAt: new Date("2026-12-07T00:00:00Z") }),
      groupBy: vi.fn().mockResolvedValue([
        { authorType: "bot", aiAgentUserId: "ag1", _count: { _all: 4 } },
        { authorType: "human", aiAgentUserId: null, _count: { _all: 2 } },
        { authorType: "bot", aiAgentUserId: null, _count: { _all: 1 } },
      ]),
    },
    activityEvent: { findFirst: vi.fn().mockResolvedValue({ actorUserId: "u7" }) },
    dealConversationOutcome: { createMany: create },
    ...over,
  };
  return { db: db as never, create, raw: db };
}

describe("config", () => {
  it("liga por padrão e desliga por env", () => {
    expect(dealOutcomeAttributionEnabled({} as NodeJS.ProcessEnv)).toBe(true);
    for (const v of ["0", "false", "off", "NO"]) {
      expect(dealOutcomeAttributionEnabled({ DEAL_OUTCOME_ATTRIBUTION: v } as unknown as NodeJS.ProcessEnv)).toBe(false);
    }
    expect(dealOutcomeAttributionEnabled({ DEAL_OUTCOME_ATTRIBUTION: "1" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });
  it("janela padrão 30, limitada a 1..365", () => {
    expect(dealOutcomeLookbackDays({} as NodeJS.ProcessEnv)).toBe(30);
    expect(dealOutcomeLookbackDays({ DEAL_OUTCOME_LOOKBACK_DAYS: "7" } as unknown as NodeJS.ProcessEnv)).toBe(7);
    expect(dealOutcomeLookbackDays({ DEAL_OUTCOME_LOOKBACK_DAYS: "9999" } as unknown as NodeJS.ProcessEnv)).toBe(365);
    expect(dealOutcomeLookbackDays({ DEAL_OUTCOME_LOOKBACK_DAYS: "x" } as unknown as NodeJS.ProcessEnv)).toBe(30);
    expect(dealOutcomeLookbackDays({ DEAL_OUTCOME_LOOKBACK_DAYS: "0" } as unknown as NodeJS.ProcessEnv)).toBe(30);
  });
});

describe("recordDealOutcome", () => {
  beforeEach(() => resetDealOutcomeQueueForTest());

  it("grava a linha com primeiro/último atendente, contagens e janela", async () => {
    const { db, create } = fakeDb();
    const r = await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, { DEAL_OUTCOME_LOOKBACK_DAYS: "14" } as unknown as NodeJS.ProcessEnv);
    expect(r).toEqual({ recorded: true, conversationId: "cv1" });
    const row = create.mock.calls[0][0].data[0];
    expect(row).toMatchObject({
      organizationId: "org1",
      dealId: "d1",
      contactId: "ct1",
      conversationId: "cv1",
      outcome: "WON",
      outcomeAt: T,
      lookbackDays: 14,
      linkReason: "closed_in_window",
      firstAttendantKind: "ai",
      firstAttendantId: "ag1",
      lastAttendantKind: "human",
      lastAttendantId: "u7",
      lastAttendantIdSource: "event",
      firstAttendantIdSource: null,
      aiOutCount: 4,
      humanOutCount: 2,
      botOutCount: 1,
      attendanceKind: "ai_then_human",
    });
    expect(create.mock.calls[0][0].skipDuplicates).toBe(true);
  });

  it("limita mensagens, eventos e conversas ao instante do fechamento", async () => {
    const { db, raw } = fakeDb();
    await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, {} as unknown as NodeJS.ProcessEnv);
    const r = raw as unknown as {
      conversation: { findMany: { mock: { calls: [{ where: Record<string, unknown> }][] } } };
      message: { findFirst: { mock: { calls: [{ where: Record<string, unknown> }][] } }; groupBy: { mock: { calls: [{ where: Record<string, unknown> }][] } } };
      activityEvent: { findFirst: { mock: { calls: [{ where: Record<string, unknown> }][] } } };
    };
    expect(r.conversation.findMany.mock.calls[0][0].where.createdAt).toEqual({ lte: T });
    for (const c of [...r.message.findFirst.mock.calls, ...r.message.groupBy.mock.calls]) {
      expect(c[0].where.createdAt).toEqual({ lte: T });
    }
    for (const c of r.activityEvent.findFirst.mock.calls) {
      // Casa o evento com a mensagem (não "o último da conversa") e poda a partição pelo início da conversa.
      expect(c[0].where.entityId).toBe("m2");
      expect(c[0].where.entityType).toBe("MESSAGE");
      expect(c[0].where.occurredAt).toEqual({ gte: new Date("2026-12-01T00:00:00Z") });
    }
  });

  it("envio humano sem evento humano (Meta, ator SISTEMA): id nulo; último cai no responsável com origem explícita", async () => {
    const { db, create } = fakeDb({
      message: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: "m1", authorType: "human", aiAgentUserId: null, createdAt: new Date("2026-12-01T00:01:00Z") })
          .mockResolvedValueOnce({ id: "m2", authorType: "human", aiAgentUserId: null, createdAt: new Date("2026-12-07T00:00:00Z") }),
        groupBy: vi.fn().mockResolvedValue([{ authorType: "human", aiAgentUserId: null, _count: { _all: 2 } }]),
      },
      activityEvent: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, {} as NodeJS.ProcessEnv);
    expect(create.mock.calls[0][0].data[0]).toMatchObject({
      firstAttendantKind: "human",
      firstAttendantId: null,
      firstAttendantIdSource: null,
      lastAttendantId: "u2",
      lastAttendantIdSource: "assignee",
    });
  });

  it("último atendente: responsável que é agente de IA não vira id do humano", async () => {
    const { db, create } = fakeDb({
      message: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: "m1", authorType: "human", aiAgentUserId: null, createdAt: new Date("2026-12-01T00:01:00Z") })
          .mockResolvedValueOnce({ id: "m2", authorType: "human", aiAgentUserId: null, createdAt: new Date("2026-12-07T00:00:00Z") }),
        groupBy: vi.fn().mockResolvedValue([{ authorType: "human", aiAgentUserId: null, _count: { _all: 2 } }]),
      },
      activityEvent: { findFirst: vi.fn().mockResolvedValue(null) },
      user: { findFirst: vi.fn().mockResolvedValue(null) },
    });
    await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, {} as NodeJS.ProcessEnv);
    expect(create.mock.calls[0][0].data[0]).toMatchObject({ lastAttendantId: null, lastAttendantIdSource: null });
    const q = JSON.stringify((db as any).user.findFirst.mock.calls[0][0].where);
    expect(q).toContain('"type":"HUMAN"');
  });

  it("não lê nem grava Contact.source (pode ter nome de pessoa)", async () => {
    const { db, raw, create } = fakeDb();
    await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, {} as NodeJS.ProcessEnv);
    expect(JSON.stringify(create.mock.calls[0][0].data[0])).not.toContain("contactSource");
    expect((raw as any).contact).toBeUndefined();
  });

  it("nunca lê texto: nenhuma consulta seleciona content/nome/telefone", async () => {
    const { db, raw } = fakeDb();
    await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, {} as NodeJS.ProcessEnv);
    const selects = JSON.stringify([
      (raw as any).deal.findUnique.mock.calls,
      (raw as any).conversation.findMany.mock.calls,
      (raw as any).conversation.findFirst.mock.calls,
      (raw as any).message.findFirst.mock.calls,
      (raw as any).message.groupBy.mock.calls,
      (raw as any).activityEvent.findFirst.mock.calls,
    ]);
    for (const banned of ['"content"', '"name"', '"phone', '"email"', "waJid", "senderName", "preview"]) {
      expect(selects).not.toContain(banned);
    }
  });

  it("sem contato: grava sem conversa (none)", async () => {
    const { db, create } = fakeDb({
      deal: {
        findUnique: vi.fn().mockResolvedValue({
          organizationId: "org1", contactId: null, stageId: "st1", ownerId: null,
          dealRole: "COMMERCIAL", status: "LOST", closedAt: new Date("2026-12-08T00:00:00Z"), stage: { pipelineId: "pl1" },
        }),
      },
    });
    const r = await recordDealOutcome({ dealId: "d1", outcome: "LOST" }, db);
    expect(r).toEqual({ recorded: true, conversationId: null });
    expect(create.mock.calls[0][0].data[0]).toMatchObject({
      linkReason: "none", conversationId: null, attendanceKind: "none", firstAttendantKind: "none",
    });
  });

  it("não grava se desligado, sem negócio, status mudou ou duplicado", async () => {
    const off = fakeDb();
    expect(await recordDealOutcome({ dealId: "d1", outcome: "WON" }, off.db, { DEAL_OUTCOME_ATTRIBUTION: "0" } as unknown as NodeJS.ProcessEnv))
      .toEqual({ recorded: false, reason: "disabled" });
    expect((off.raw as any).deal.findUnique).not.toHaveBeenCalled();

    const none = fakeDb({ deal: { findUnique: vi.fn().mockResolvedValue(null) } });
    expect(await recordDealOutcome({ dealId: "d1", outcome: "WON" }, none.db)).toEqual({ recorded: false, reason: "deal_not_found" });

    const reopened = fakeDb();
    expect(await recordDealOutcome({ dealId: "d1", outcome: "LOST" }, reopened.db)).toEqual({ recorded: false, reason: "status_mismatch" });

    const noDate = fakeDb({
      deal: {
        findUnique: vi.fn().mockResolvedValue({
          organizationId: "org1", contactId: "c1", stageId: "st1", ownerId: null,
          dealRole: "COMMERCIAL", status: "WON", closedAt: null, stage: { pipelineId: "pl1" },
        }),
      },
    });
    expect(await recordDealOutcome({ dealId: "d1", outcome: "WON" }, noDate.db)).toEqual({ recorded: false, reason: "no_closed_at" });
    expect(noDate.create).not.toHaveBeenCalled();

    const dup = fakeDb();
    dup.create.mockResolvedValue({ count: 0 });
    expect(await recordDealOutcome({ dealId: "d1", outcome: "WON" }, dup.db)).toEqual({ recorded: false, reason: "duplicate" });
  });

  it("falha do banco não lança", async () => {
    const { db } = fakeDb({ deal: { findUnique: vi.fn().mockRejectedValue(new Error("boom")) } });
    await expect(recordDealOutcome({ dealId: "d1", outcome: "WON" }, db)).resolves.toEqual({ recorded: false, reason: "error" });
  });
});

describe("noteDealEventForOutcome", () => {
  beforeEach(() => {
    resetDealOutcomeQueueForTest();
    mocks.deal.findUnique.mockReset().mockResolvedValue(null);
    mocks.deal.findMany.mockReset().mockResolvedValue([]);
  });

  it("só reage a STATUS_CHANGED para WON/LOST com origem diferente", async () => {
    noteDealEventForOutcome("d1", "STAGE_CHANGED", { from: "OPEN", to: "WON" });
    noteDealEventForOutcome("d1", "STATUS_CHANGED", { from: "WON", to: "OPEN" });
    noteDealEventForOutcome("d1", "STATUS_CHANGED", { from: "WON", to: "WON" });
    noteDealEventForOutcome("d1", "STATUS_CHANGED", undefined);
    await new Promise((r) => setTimeout(r, 5));
    expect(mocks.deal.findUnique).not.toHaveBeenCalled();

    noteDealEventForOutcome("d2", "STATUS_CHANGED", { from: "OPEN", to: "LOST" });
    await new Promise((r) => setTimeout(r, 5));
    expect(mocks.deal.findUnique).toHaveBeenCalledTimes(1);
  });

  it("origem: bulk (dica), automation (meta.automationId) ou status_changed (individual)", async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    Object.assign(mocks, { dealConversationOutcome: { createMany } });
    mocks.deal.findMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) =>
      where.id.in.map((id) => ({
        id, organizationId: "org1", contactId: null, stageId: "st1", ownerId: null, dealRole: null,
        status: "WON", closedAt: T, stage: { pipelineId: "pl1" },
      })),
    );
    noteDealEventForOutcome("d1", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, "bulk");
    noteDealEventForOutcome("d2", "STATUS_CHANGED", { from: "OPEN", to: "WON", automationId: "a1" });
    noteDealEventForOutcome("d3", "STATUS_CHANGED", { from: "OPEN", to: "WON" });
    noteDealEventForOutcome("d4", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, undefined, "INTEGRATION");
    noteDealEventForOutcome("d5", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, undefined, "AUTOMATION");
    noteDealEventForOutcome("d6", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, undefined, "AI");
    noteDealEventForOutcome("d7", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, undefined, "HUMAN");
    noteDealEventForOutcome("d8", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, "bulk", "INTEGRATION");
    await new Promise((r) => setTimeout(r, 60));
    // Enfileirados juntos: um INSERT só, na ordem do pedido.
    expect(createMany).toHaveBeenCalledTimes(1);
    expect(createMany.mock.calls[0]![0].data.map((r: { source: string }) => r.source)).toEqual([
      "bulk", "automation", "status_changed", "integration", "automation", "ai", "status_changed", "bulk",
    ]);
  });

  it("lote grande vai em blocos de 50, um por vez", async () => {
    let live = 0;
    let peak = 0;
    mocks.deal.findMany.mockReset().mockImplementation(async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 2));
      live--;
      return [];
    });
    for (let i = 0; i < 120; i++) enqueueDealOutcome({ dealId: `d${i}`, outcome: "WON" });
    await new Promise((r) => setTimeout(r, 60));
    expect(mocks.deal.findMany.mock.calls.map((c) => c[0].where.id.in.length)).toEqual([50, 50, 20]);
    expect(peak).toBe(1);
    expect(mocks.deal.findUnique).not.toHaveBeenCalled();
  });

  it("um negócio só segue o caminho individual", async () => {
    mocks.deal.findMany.mockReset();
    enqueueDealOutcome({ dealId: "d1", outcome: "WON" });
    await new Promise((r) => setTimeout(r, 5));
    expect(mocks.deal.findUnique).toHaveBeenCalledTimes(1);
    expect(mocks.deal.findMany).not.toHaveBeenCalled();
  });
});

describe("recordDealOutcomesBatch", () => {
  /** Cada negócio tem contato, conversa encerrada na janela, IA primeiro e pessoa por último. */
  function batchDb(n: number) {
    const calls: string[] = [];
    const at = (iso: string) => new Date(iso);
    const ids = Array.from({ length: n }, (_, i) => i);
    const track = <T,>(name: string, value: T) =>
      vi.fn(async (..._args: unknown[]) => {
        calls.push(name);
        return value;
      });
    const createMany = track("outcome.createMany", { count: n });
    const $queryRaw = vi.fn(async (query: { sql: string }) => {
      if (query.sql.includes("activity_events")) {
        calls.push("raw.activity_events");
        return ids.filter((i) => i % 2 === 0).map((i) => ({ messageId: `last${i}`, actorUserId: "u7" }));
      }
      calls.push("raw.messages");
      return ids.flatMap((i) => [
        { dealId: `d${i}`, authorType: "human", aiAgentUserId: null, total: 2, firstId: `h${i}`, firstAt: at("2026-12-03T00:00:00Z"), lastId: `last${i}`, lastAt: at("2026-12-07T00:00:00Z") },
        { dealId: `d${i}`, authorType: "bot", aiAgentUserId: "ag1", total: 4, firstId: `a${i}`, firstAt: at("2026-12-01T00:01:00Z"), lastId: `b${i}`, lastAt: at("2026-12-06T00:00:00Z") },
      ]);
    });
    const db = {
      $queryRaw,
      deal: {
        findMany: track("deal.findMany", ids.map((i) => ({
          id: `d${i}`, organizationId: "org1", contactId: `ct${i}`, stageId: "st1", ownerId: "u9", dealRole: "COMMERCIAL",
          status: "WON", closedAt: T, stage: { pipelineId: "pl1" },
        }))),
        findUnique: track("deal.findUnique", null),
      },
      conversation: {
        findMany: track("conversation.findMany", ids.map((i) => ({
          id: `cv${i}`, contactId: `ct${i}`, channel: "whatsapp", channelId: "ch1", departmentId: "dp1", status: "RESOLVED",
          assignedToId: i % 4 === 1 ? "u2" : "ia9", createdAt: at("2026-12-01T00:00:00Z"), closedAt: at("2026-12-08T00:00:00Z"),
          updatedAt: at("2026-12-08T00:00:00Z"), firstInboundAt: at("2026-12-01T00:00:00Z"),
        }))),
      },
      user: { findMany: track("user.findMany", [{ id: "u2" }]) },
      dealConversationOutcome: { createMany },
    };
    return { db: db as never, calls, createMany, inputs: ids.map((i) => ({ dealId: `d${i}`, outcome: "WON" as const, source: "bulk" })) };
  }

  it("o número de comandos não cresce com o número de negócios", async () => {
    const small = batchDb(5);
    const big = batchDb(50);
    await recordDealOutcomesBatch(small.inputs, small.db);
    await recordDealOutcomesBatch(big.inputs, big.db);
    expect(big.calls).toEqual(small.calls);
    expect(big.calls).toEqual([
      "deal.findMany", "conversation.findMany", "raw.messages", "raw.activity_events", "user.findMany", "outcome.createMany",
    ]);
  });

  it("mesma linha do um a um: IA primeiro, pessoa por último, id do evento ou do responsável", async () => {
    const { db, createMany, inputs } = batchDb(4);
    await recordDealOutcomesBatch(inputs, db);
    const rows = (createMany.mock.calls[0]![0] as { data: Record<string, unknown>[] }).data;
    expect(rows[0]).toMatchObject({
      organizationId: "org1", dealId: "d0", conversationId: "cv0", linkReason: "closed_in_window", source: "bulk",
      firstAttendantKind: "ai", firstAttendantId: "ag1", firstAttendantIdSource: null, firstAttendantAt: new Date("2026-12-01T00:01:00Z"),
      lastAttendantKind: "human", lastAttendantId: "u7", lastAttendantIdSource: "event", lastAttendantAt: new Date("2026-12-07T00:00:00Z"),
      aiOutCount: 4, humanOutCount: 2, botOutCount: 0, attendanceKind: "ai_then_human",
    });
    expect(rows[1]).toMatchObject({ lastAttendantId: "u2", lastAttendantIdSource: "assignee" });
    // Responsável é agente de IA: sem vínculo confiável.
    expect(rows[3]).toMatchObject({ lastAttendantId: null, lastAttendantIdSource: null });
  });

  it("sumiu, reaberto ou sem closedAt fica de fora; falha do bloco refaz um a um e não lança", async () => {
    const off = batchDb(3);
    (off.db as unknown as { deal: { findMany: unknown } }).deal.findMany = vi.fn().mockResolvedValue([
      { id: "d0", organizationId: "org1", contactId: null, stageId: "st1", ownerId: null, dealRole: null, status: "OPEN", closedAt: null, stage: null },
      { id: "d1", organizationId: "org1", contactId: null, stageId: "st1", ownerId: null, dealRole: null, status: "WON", closedAt: null, stage: null },
    ]);
    await recordDealOutcomesBatch(off.inputs, off.db);
    expect(off.createMany).not.toHaveBeenCalled();

    const broken = batchDb(3);
    broken.createMany.mockRejectedValueOnce(new Error("boom"));
    await expect(recordDealOutcomesBatch(broken.inputs, broken.db)).resolves.toBeUndefined();
    expect(broken.calls.filter((c) => c === "deal.findUnique")).toHaveLength(3);

    const disabled = batchDb(3);
    await recordDealOutcomesBatch(disabled.inputs, disabled.db, { DEAL_OUTCOME_ATTRIBUTION: "0" } as unknown as NodeJS.ProcessEnv);
    expect(disabled.calls).toEqual([]);
  });
});

describe("noteDealStatusForOutcome", () => {
  beforeEach(() => {
    resetDealOutcomeQueueForTest();
    mocks.deal.findUnique.mockReset();
    mocks.deal.findUnique.mockResolvedValue(null);
    mocks.deal.findMany.mockReset();
    mocks.deal.findMany.mockResolvedValue([]);
  });

  it("só enfileira quando o status vira WON/LOST", async () => {
    noteDealStatusForOutcome("a", "OPEN", "OPEN", "update_deal");
    noteDealStatusForOutcome("b", "WON", "WON", "update_deal");
    noteDealStatusForOutcome("c", "OPEN", undefined, "update_deal");
    await new Promise((r) => setTimeout(r, 5));
    expect(mocks.deal.findUnique).not.toHaveBeenCalled();

    noteDealStatusForOutcome("d", "OPEN", "LOST", "automation_move_stage");
    noteDealStatusForOutcome("e", "OPEN", "WON", "created_closed");
    noteDealStatusForOutcome("f", null, "WON", "update_deal");
    noteDealStatusForOutcome("g", undefined, "LOST", "automation_move_stage");
    await new Promise((r) => setTimeout(r, 10));
    expect(mocks.deal.findMany.mock.calls.map((c) => c[0].where.id.in)).toEqual([["d", "e"]]);
  });
});

describe("ganchos de status", () => {
  it("updateDeal, createDeal e automação chamam o gancho de status", async () => {
    const { readFileSync } = await import("node:fs");
    const deals = readFileSync(new URL("../deals.ts", import.meta.url), "utf8");
    expect(deals.match(/noteDealStatusForOutcome\(/g)?.length).toBe(2);
    const auto = readFileSync(new URL("../automation-executor.ts", import.meta.url), "utf8");
    expect(auto.match(/noteDealStatusForOutcome\(/g)?.length).toBe(2);
  });
});

describe("gancho em services/deals.ts", () => {
  it("createDealEvent e createDealEventsMany chamam o gancho do desfecho", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../deals.ts", import.meta.url), "utf8");
    expect(src.match(/noteDealEventForOutcome\(/g)?.length).toBe(2);
  });

  it("rota bulk e jobs bulk marcam o fechamento como source bulk", async () => {
    const { readFileSync } = await import("node:fs");
    const route = readFileSync(new URL("../../app/api/deals/bulk/route.ts", import.meta.url), "utf8");
    expect(route.match(/"STATUS_CHANGED", \{[^\n]*"bulk"/g)?.length).toBe(3);
    for (const f of ["bulk-mark-status", "bulk-move-stage"]) {
      const job = readFileSync(new URL(`../../jobs/leads/${f}.job.ts`, import.meta.url), "utf8");
      expect(job).toContain('outcomeSource: "bulk"');
    }
  });
});
