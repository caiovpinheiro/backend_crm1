import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  convFindMany: vi.fn(),
  csatCreateMany: vi.fn(),
  csatFindFirst: vi.fn(),
  csatUpdateMany: vi.fn(),
  settingFindMany: vi.fn(),
  msgCreate: vi.fn(),
  msgUpdate: vi.fn(),
  convUpdate: vi.fn(),
  chanFind: vi.fn(),
  sendText: vi.fn(),
  scopeSeen: [] as Array<string | undefined>,
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { contactProactiveOptOut: { findFirst: async () => null },
    conversation: { findMany: m.convFindMany },
    conversationCsat: { createMany: m.csatCreateMany, findFirst: m.csatFindFirst, updateMany: m.csatUpdateMany },
    organizationSetting: { findMany: m.settingFindMany },
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: { create: m.msgCreate, update: m.msgUpdate },
    conversation: { update: m.convUpdate },
    channel: { findUnique: m.chanFind },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => ({ ...(d as object), organizationId: "org-a" }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: (_org: string, fn: () => unknown) => fn() }));
vi.mock("@/lib/cache/message-versions", () => ({ noteMessageChange: vi.fn(async () => undefined) }));
vi.mock("@/lib/send-whatsapp", async () => {
  const { currentProactiveSendScope } = await import("@/lib/proactive-send-guard");
  return {
    sendWhatsAppText: async (opts: unknown) => {
      m.scopeSeen.push(currentProactiveSendScope()?.origin);
      return m.sendText(opts);
    },
  };
});
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));

import { parseCsatConfigOrDisabled } from "@/lib/csat/config";
import { ProactiveSendHeldError } from "@/lib/proactive-send-guard";

import { prismaCsatStore } from "./store";
import { defaultCsatDeps } from "./worker";

const NOW = new Date("2026-12-11T12:00:00Z");
const facts = {
  id: "conv-1",
  organizationId: "org-a",
  contactId: "contact-1",
  channel: "whatsapp",
  channelId: "ch-1",
  departmentId: null,
  tabulationId: null,
  waJid: null,
  status: "RESOLVED",
  closedAt: NOW,
  lastInboundAt: NOW,
  hasInbound: true,
  lastInboundText: "oi",
  attendedBy: "ia" as const,
  aiAgentId: null,
  themeId: null,
  humanUserId: null,
  closedBySource: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  m.scopeSeen.length = 0;
  m.msgCreate.mockResolvedValue({ id: "msg-1", organizationId: "org-a", conversationId: "conv-1", externalId: null });
  m.msgUpdate.mockResolvedValue({});
  m.chanFind.mockResolvedValue({ id: "ch-1", provider: "META_CLOUD" });
  m.sendText.mockResolvedValue({ externalId: "wamid", failed: false, error: null });
});

describe("envio", () => {
  it("sai como bot da pesquisa, na conversa encerrada, sem reabrir e sem marcar resposta; dentro do escopo proativo csat", async () => {
    const r = await defaultCsatDeps().send(facts, "De 1 a 5?");
    expect(r).toEqual({ ok: true, messageId: "msg-1" });
    const data = m.msgCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({ conversationId: "conv-1", direction: "out", authorType: "bot", aiAgentUserId: null, triggeredByName: "Pesquisa de satisfação", content: "De 1 a 5?" });
    expect(data.senderName).toBeUndefined();
    // Não toca na conversa: não reabre, não marca hasAgentReply/hasHumanReply.
    expect(m.convUpdate).not.toHaveBeenCalled();
    expect(m.scopeSeen).toEqual(["csat"]);
    expect(m.sendText.mock.calls[0][0]).toMatchObject({ conversationId: "conv-1", contactId: "contact-1", content: "De 1 a 5?", messageId: "msg-1" });
  });

  it("falha do provedor: a bolha fica failed e o resultado é falha", async () => {
    m.sendText.mockResolvedValue({ externalId: null, failed: true, error: "meta 400" });
    const r = await defaultCsatDeps().send(facts, "x");
    expect(r).toEqual({ ok: false, held: false, error: "meta 400" });
    expect(m.msgUpdate.mock.calls[0][0]).toMatchObject({ where: { id: "msg-1" }, data: { sendStatus: "failed" } });
  });

  it("retido no ponto de estrangulamento: held=true", async () => {
    m.sendText.mockRejectedValue(new ProactiveSendHeldError("csat", "stopped"));
    const r = await defaultCsatDeps().send(facts, "x");
    expect(r).toMatchObject({ ok: false, held: true });
  });
});

describe("consultas (isolamento e o que fica de fora)", () => {
  const config = parseCsatConfigOrDisabled(JSON.stringify({ enabled: true, departmentIds: ["dep-1"], channelIds: ["ch-1"] }))!;

  it("candidatas: org explícita, RESOLVED, faixa de closedAt, canal, escopo, fora do modo de teste e sem linha de CSAT", async () => {
    m.convFindMany.mockResolvedValue([{ id: "c1", closedAt: NOW }, { id: "c2", closedAt: null }]);
    const out = await prismaCsatStore.listCandidates({ organizationId: "org-a", config, from: new Date(NOW.getTime() - 900_000), to: NOW, now: NOW, limit: 50 });
    expect(out).toEqual([{ id: "c1", closedAt: NOW }]);
    const where = m.convFindMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      organizationId: "org-a",
      status: "RESOLVED",
      channel: { in: ["whatsapp"] },
      channelId: { in: ["ch-1"] },
      departmentId: { in: ["dep-1"] },
      csats: { none: {} },
      lastInboundAt: { not: null },
    });
    expect(where.OR).toEqual([{ aiTestModeUntil: null }, { aiTestModeUntil: { lte: NOW } }]);
  });

  it("candidatas: o sorteio roda antes do corte (1000 encerradas juntas não travam a fila)", async () => {
    const { isSampled, sampleBucketOf } = await import("./eligibility");
    const cfg = parseCsatConfigOrDisabled(JSON.stringify({ enabled: true, sampleRate: 0.2 }))!;
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `conv-${i}`, closedAt: NOW }));
    m.convFindMany.mockResolvedValue(rows);
    const out = await prismaCsatStore.listCandidates({ organizationId: "org-a", config: cfg, from: new Date(NOW.getTime() - 900_000), to: NOW, now: NOW, limit: 300 });
    const sampled = rows.filter((r) => isSampled(sampleBucketOf(r.id), 0.2));
    expect(out.length).toBe(Math.min(300, sampled.length));
    expect(out.every((c) => isSampled(sampleBucketOf(c.id), 0.2))).toBe(true);
    // A leitura não corta em `limit` antes do sorteio.
    expect(m.convFindMany.mock.calls[0][0].take).toBeGreaterThan(300);
  });

  it("classe do atendente: a última saída considerada é de IA ou de pessoa (automação não conta)", async () => {
    m.convFindMany.mockReset();
    const { prismaBase } = await import("@/lib/prisma-base");
    const mb = prismaBase as unknown as Record<string, Record<string, unknown>>;
    const msgFindFirst = vi.fn(async (a: { where: { direction?: string; OR?: unknown } }) =>
      a.where.direction === "in" ? { content: "oi", messageType: "text" } : { id: "m9", authorType: "human", aiAgentUserId: null },
    );
    mb.conversation.findFirst = vi.fn(async () => ({ id: "c1", organizationId: "org-a", contactId: "k", channel: "whatsapp", channelId: null, departmentId: null, tabulationId: null, waJid: null, status: "RESOLVED", closedAt: NOW, createdAt: NOW, lastInboundAt: NOW }));
    mb.message = {
      findFirst: msgFindFirst,
      groupBy: vi.fn(async () => [
        { authorType: "bot", aiAgentUserId: "ai-1", _count: { _all: 2 } },
        { authorType: "human", aiAgentUserId: null, _count: { _all: 1 } },
        { authorType: "bot", aiAgentUserId: null, _count: { _all: 1 } },
      ]),
    };
    mb.aISimpleConversationState = { findFirst: vi.fn(async () => null) };
    mb.activityEvent = { findFirst: vi.fn(async () => null) };
    const f = await prismaCsatStore.loadFacts("org-a", "c1");
    // IA, depois pessoa, depois automação: ia_pessoa (e não pessoa_ia).
    expect(f?.attendedBy).toBe("ia_pessoa");
    const lastCall = msgFindFirst.mock.calls.map((c) => c[0].where).find((w) => w.OR);
    expect(lastCall?.OR).toEqual([{ authorType: "human" }, { aiAgentUserId: { not: null } }]);
  });

  it("frequência e opt-out são sempre por org + contato", async () => {
    m.csatFindFirst.mockResolvedValue(null);
    await prismaCsatStore.lastSentAt("org-a", "contact-1");
    await prismaCsatStore.contactOptedOut("org-a", "contact-1");
    for (const call of m.csatFindFirst.mock.calls) expect(call[0].where).toMatchObject({ organizationId: "org-a", contactId: "contact-1" });
  });

  it("reserva é INSERT ... ON CONFLICT DO NOTHING (skipDuplicates); true só para quem inseriu", async () => {
    m.csatCreateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const row = {
      organizationId: "org-a", conversationId: "conv-1", contactId: "contact-1", channelId: null, departmentId: null, tabulationId: null, themeId: null,
      closedAt: NOW, closedBySource: null, attendedBy: "ia", aiAgentId: null, humanUserId: null, hadHandoff: false, sampleBucket: 3, sampleRate: 0.2,
      questionVersion: 1, status: "reserved" as const,
    };
    expect(await prismaCsatStore.reserve(row)).toBe(true);
    expect(await prismaCsatStore.reserve(row)).toBe(false);
    expect(m.csatCreateMany.mock.calls[0][0].skipDuplicates).toBe(true);
    // Só ids, códigos, números e horários: nenhuma coluna de texto livre.
    for (const k of Object.keys(m.csatCreateMany.mock.calls[0][0].data[0])) {
      expect(k).not.toMatch(/content|text|name|phone|email|reason|comment|message(?!Id)/i);
    }
  });

  it("varredura: sent vencido vira expired e reserved abandonado vira failed, sempre na org", async () => {
    m.csatUpdateMany.mockResolvedValue({ count: 2 });
    const r = await prismaCsatStore.sweep("org-a", NOW, 24);
    expect(r).toEqual({ expired: 2, failed: 2 });
    for (const call of m.csatUpdateMany.mock.calls) expect(call[0].where.organizationId).toBe("org-a");
    expect(m.csatUpdateMany.mock.calls[0][0].where.sentAt.lt.getTime()).toBe(NOW.getTime() - 24 * 3_600_000);
  });
});
