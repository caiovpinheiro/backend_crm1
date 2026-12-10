import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ deal: { findUnique: vi.fn() } }));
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
    contact: {
      findUnique: vi.fn().mockResolvedValue({ source: "site" }),
      findMany: vi.fn().mockResolvedValue([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }]),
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
      contactSource: "site",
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

  it("contactSource: origem rara (só 1 contato) fica nula, mesmo parecendo código", async () => {
    const { db, create } = fakeDb({
      contact: {
        findUnique: vi.fn().mockResolvedValue({ source: "Indicacao de Fulano Silva" }),
        findMany: vi.fn().mockResolvedValue([{ id: "a" }]),
      },
    });
    await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, {} as NodeJS.ProcessEnv);
    expect(create.mock.calls[0][0].data[0].contactSource).toBeNull();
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

  it("contactSource grava só código normalizado, nunca e-mail ou número", async () => {
    for (const raw of [
      "Integração X - disparador (fulano@exemplo.test)",
      "lead 5511999990000",
    ]) {
      const { db, create } = fakeDb({
        contact: {
          findUnique: vi.fn().mockResolvedValue({ source: raw }),
          findMany: vi.fn().mockResolvedValue([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }]),
        },
      });
      await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, {} as NodeJS.ProcessEnv);
      const v = create.mock.calls[0][0].data[0].contactSource;
      expect(v === null || /^[a-z0-9_]+$/.test(v)).toBe(true);
      expect(String(v)).not.toMatch(/@|\d{4}/);
    }
  });

  it("nunca lê texto: nenhuma consulta seleciona content/nome/telefone", async () => {
    const { db, raw } = fakeDb();
    await recordDealOutcome({ dealId: "d1", outcome: "WON" }, db, {} as NodeJS.ProcessEnv);
    const selects = JSON.stringify([
      (raw as any).deal.findUnique.mock.calls,
      (raw as any).contact.findUnique.mock.calls,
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
    mocks.deal.findUnique.mockResolvedValue({
      organizationId: "org1", contactId: null, stageId: "st1", ownerId: null, dealRole: null,
      status: "WON", closedAt: T, stage: { pipelineId: "pl1" },
    });
    noteDealEventForOutcome("d1", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, "bulk");
    noteDealEventForOutcome("d2", "STATUS_CHANGED", { from: "OPEN", to: "WON", automationId: "a1" });
    noteDealEventForOutcome("d3", "STATUS_CHANGED", { from: "OPEN", to: "WON" });
    noteDealEventForOutcome("d4", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, undefined, "INTEGRATION");
    noteDealEventForOutcome("d5", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, undefined, "AUTOMATION");
    noteDealEventForOutcome("d6", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, undefined, "AI");
    noteDealEventForOutcome("d7", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, undefined, "HUMAN");
    noteDealEventForOutcome("d8", "STATUS_CHANGED", { from: "OPEN", to: "WON" }, "bulk", "INTEGRATION");
    await new Promise((r) => setTimeout(r, 60));
    expect(createMany.mock.calls.map((c) => c[0].data[0].source)).toEqual([
      "bulk", "automation", "status_changed", "integration", "automation", "ai", "status_changed", "bulk",
    ]);
  });

  it("lote grande roda com concorrência limitada", async () => {
    let live = 0;
    let peak = 0;
    mocks.deal.findUnique.mockImplementation(async () => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 2));
      live--;
      return null;
    });
    for (let i = 0; i < 20; i++) enqueueDealOutcome({ dealId: `d${i}`, outcome: "WON" });
    await new Promise((r) => setTimeout(r, 120));
    expect(mocks.deal.findUnique).toHaveBeenCalledTimes(20);
    expect(peak).toBe(1);
  });
});

describe("noteDealStatusForOutcome", () => {
  beforeEach(() => {
    resetDealOutcomeQueueForTest();
    mocks.deal.findUnique.mockReset();
    mocks.deal.findUnique.mockResolvedValue(null);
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
    expect(mocks.deal.findUnique).toHaveBeenCalledTimes(2);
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
