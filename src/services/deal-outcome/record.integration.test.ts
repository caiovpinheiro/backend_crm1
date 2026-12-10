/**
 * Desfecho do negócio ligado à conversa contra Postgres local de teste.
 *
 * Mesmas três travas do teste da cobertura (cria e apaga linhas): DATABASE_URL
 * em localhost, banco terminado em `_test` e COVERAGE_SYNTHETIC_DB=1 (ligado por
 * INTEGRATION_PG=1). Sem isso, skip. Dados 100% sintéticos; nenhum texto real.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hostnameFromConnectionUrl, isDigitalOceanManagedHost } from "@/lib/warn-public-do-managed-hosts";

function safeLocalTestDb(url: string | undefined): boolean {
  if (!url?.trim() || process.env.COVERAGE_SYNTHETIC_DB !== "1") return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) return false;
  try {
    return new URL(url).pathname.slice(1).endsWith("_test");
  } catch {
    return false;
  }
}
const LOCAL = safeLocalTestDb(process.env.DATABASE_URL);
const sfx = randomBytes(4).toString("hex");
const DAY = 86_400_000;

describe.skipIf(!LOCAL)("desfecho ligado à conversa (Postgres local de teste)", () => {
  let db: typeof import("@/lib/prisma-base").prismaBase;
  let rec: typeof import("./record");
  const orgs: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    db = (await import("@/lib/prisma-base")).prismaBase;
    rec = await import("./record");
  });
  afterAll(async () => {
    if (orgs.length) await db.organization.deleteMany({ where: { id: { in: orgs } } });
  });

  async function world() {
    const k = randomBytes(3).toString("hex");
    const org = await db.organization.create({ data: { name: `Des ${k}`, slug: `des-${sfx}-${k}` }, select: { id: true } });
    orgs.push(org.id);
    const mkUser = (n: string, type: "HUMAN" | "AI") =>
      db.user.create({ data: { name: n, email: `${n}-${k}@t.local`, role: "MEMBER", type, organizationId: org.id }, select: { id: true } });
    const human = await mkUser("h1", "HUMAN");
    const ai = await mkUser("ai", "AI");
    const pipe = await db.pipeline.create({ data: { organizationId: org.id, name: "P", slug: "p", number: 1 }, select: { id: true } });
    const stage = await db.stage.create({
      data: { organizationId: org.id, pipelineId: pipe.id, name: "Ganho", slug: "ganho", number: 1, position: 1, isWon: true },
      select: { id: true },
    });
    const contact = await db.contact.create({
      data: { organizationId: org.id, number: 1, name: "Contato sintetico", phone: `5511${Math.floor(900000000 + Math.random() * 99999999)}`, source: "site" },
      select: { id: true },
    });
    const deal = await db.deal.create({
      data: { organizationId: org.id, number: ++seq, title: "Negocio sintetico", stageId: stage.id, contactId: contact.id, status: "WON", closedAt: new Date() },
      select: { id: true },
    });
    return { orgId: org.id, humanId: human.id, aiId: ai.id, contactId: contact.id, dealId: deal.id };
  }

  async function conv(w: Awaited<ReturnType<typeof world>>, status: "OPEN" | "RESOLVED", closedDaysAgo: number | null) {
    const closedAt = closedDaysAgo === null ? null : new Date(Date.now() - closedDaysAgo * DAY);
    return db.conversation.create({
      data: {
        organizationId: w.orgId,
        number: ++seq,
        channel: "whatsapp",
        contactId: w.contactId,
        status,
        createdAt: new Date(Date.now() - 12 * DAY),
        closedAt,
        updatedAt: closedAt ?? new Date(),
        firstInboundAt: new Date(Date.now() - 10 * DAY),
      },
      select: { id: true },
    });
  }

  const msg = (w: Awaited<ReturnType<typeof world>>, conversationId: string, o: Record<string, unknown>) =>
    db.message.create({
      data: { organizationId: w.orgId, conversationId, content: "x", direction: "out", ...o } as never,
    });

  it("grava IA primeiro, pessoa por último, e é idempotente", async () => {
    const w = await world();
    const c = await conv(w, "RESOLVED", 2);
    await msg(w, c.id, { authorType: "bot", aiAgentUserId: w.aiId, createdAt: new Date(Date.now() - 9 * DAY) });
    await msg(w, c.id, { authorType: "bot", createdAt: new Date(Date.now() - 8 * DAY), messageType: "event:transfer" });
    await msg(w, c.id, { authorType: "human", isPrivate: true, messageType: "note", createdAt: new Date(Date.now() - 7 * DAY) });
    const last = await msg(w, c.id, { authorType: "human", createdAt: new Date(Date.now() - 3 * DAY) });
    await db.activityEvent.create({
      data: { organizationId: w.orgId, type: "MESSAGE_SENT", entityType: "MESSAGE", entityId: last.id, conversationId: c.id, actorType: "HUMAN", actorUserId: w.humanId, occurredAt: new Date(Date.now() - 3 * DAY) },
    });
    // Evento humano MAIS NOVO de outra mensagem (nota/mensagem fora da atribuição): não pode ser escolhido.
    await db.activityEvent.create({
      data: { organizationId: w.orgId, type: "MESSAGE_SENT", entityType: "MESSAGE", entityId: "outra-mensagem", conversationId: c.id, actorType: "HUMAN", actorUserId: w.aiId, occurredAt: new Date(Date.now() - 1 * DAY) },
    });
    // Depois do fechamento (automação pós-venda, atraso da fila): não entra na atribuição.
    await msg(w, c.id, { authorType: "bot", createdAt: new Date(Date.now() + 5 * 60_000) });
    await db.activityEvent.create({
      data: { organizationId: w.orgId, type: "MESSAGE_SENT", entityType: "MESSAGE", entityId: "m2", conversationId: c.id, actorType: "HUMAN", actorUserId: w.aiId, occurredAt: new Date(Date.now() + 5 * 60_000) },
    });

    const r = await rec.recordDealOutcome({ dealId: w.dealId, outcome: "WON" });
    expect(r).toEqual({ recorded: true, conversationId: c.id });
    const again = await rec.recordDealOutcome({ dealId: w.dealId, outcome: "WON" });
    expect(again).toEqual({ recorded: false, reason: "duplicate" });

    const rows = await db.dealConversationOutcome.findMany({ where: { dealId: w.dealId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId: w.orgId,
      contactId: w.contactId,
      conversationId: c.id,
      contactSource: null, // "site" tem só 1 contato na org: abaixo do mínimo de repetição
      linkReason: "closed_in_window",
      firstAttendantKind: "ai",
      firstAttendantId: w.aiId,
      lastAttendantKind: "human",
      lastAttendantId: w.humanId,
      lastAttendantIdSource: "event",
      aiOutCount: 1,
      humanOutCount: 1,
      botOutCount: 0,
      attendanceKind: "ai_then_human",
    });
  });

  it("conversa encerrada fora da janela não liga; aberta sempre liga", async () => {
    const w = await world();
    await conv(w, "RESOLVED", 60);
    const none = await rec.recordDealOutcome({ dealId: w.dealId, outcome: "WON" });
    expect(none).toEqual({ recorded: true, conversationId: null });
    const row = await db.dealConversationOutcome.findFirstOrThrow({ where: { dealId: w.dealId } });
    expect(row.linkReason).toBe("none");

    const w2 = await world();
    await conv(w2, "RESOLVED", 60);
    const open = await conv(w2, "OPEN", null);
    const r = await rec.recordDealOutcome({ dealId: w2.dealId, outcome: "WON" });
    expect(r).toEqual({ recorded: true, conversationId: open.id });
  });

  it("apagar o negócio apaga a atribuição (cascata)", async () => {
    const w = await world();
    await rec.recordDealOutcome({ dealId: w.dealId, outcome: "WON" });
    await db.deal.delete({ where: { id: w.dealId } });
    expect(await db.dealConversationOutcome.count({ where: { organizationId: w.orgId } })).toBe(0);
  });
});
