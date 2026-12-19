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

  it("em lote grava as mesmas linhas do um a um, por organização", async () => {
    const at = (days: number) => new Date(Date.now() - days * DAY);
    const event = (w: Awaited<ReturnType<typeof world>>, conversationId: string, entityId: string, actorUserId: string, days: number) =>
      db.activityEvent.create({
        data: { organizationId: w.orgId, type: "MESSAGE_SENT", entityType: "MESSAGE", entityId, conversationId, actorType: "HUMAN", actorUserId, occurredAt: at(days) },
      });
    // IA primeiro, pessoa por último com evento; nota, falha e mensagem depois do fechamento fora da conta.
    const a = await world();
    const ca = await conv(a, "RESOLVED", 2);
    await msg(a, ca.id, { authorType: "bot", aiAgentUserId: a.aiId, createdAt: at(9) });
    await msg(a, ca.id, { authorType: "bot", createdAt: at(8), messageType: "event:transfer" });
    await msg(a, ca.id, { authorType: "human", isPrivate: true, messageType: "note", createdAt: at(1) });
    await msg(a, ca.id, { authorType: "human", sendStatus: "failed", createdAt: at(1.5) });
    const la = await msg(a, ca.id, { authorType: "human", createdAt: at(3) });
    await event(a, ca.id, la.id, a.humanId, 3);
    await msg(a, ca.id, { authorType: "bot", createdAt: new Date(Date.now() + 5 * 60_000) });
    // Pessoa sem evento: cai no responsável. Outra encerrada mais velha não é escolhida.
    const b = await world();
    await conv(b, "RESOLVED", 20);
    const cb = await conv(b, "OPEN", null);
    await db.conversation.update({ where: { id: cb.id }, data: { assignedToId: b.humanId } });
    await msg(b, cb.id, { authorType: "human", createdAt: at(4) });
    await msg(b, cb.id, { authorType: "bot", createdAt: at(5) });
    // Só conversa fora da janela; sem conversa; reaberto; sem closedAt.
    const c = await world();
    await conv(c, "RESOLVED", 60);
    const d = await world();
    const reopened = await world();
    await db.deal.update({ where: { id: reopened.dealId }, data: { status: "OPEN" } });
    const noDate = await world();
    await db.deal.update({ where: { id: noDate.dealId }, data: { closedAt: null } });

    const inputs = [a, b, c, d, reopened, noDate].map((w) => ({ dealId: w.dealId, outcome: "WON" as const, source: "bulk" }));
    inputs.push({ dealId: a.dealId, outcome: "WON", source: "repetido" }, { dealId: "inexistente", outcome: "WON", source: "bulk" });
    const where = { dealId: { in: inputs.map((i) => i.dealId) } };
    const rows = async () =>
      (await db.dealConversationOutcome.findMany({ where, orderBy: { dealId: "asc" } })).map((r) => ({ ...r, id: null, createdAt: null }));

    for (const i of inputs) await rec.recordDealOutcome(i);
    const oneByOne = await rows();
    await db.dealConversationOutcome.deleteMany({ where });
    // Sem `findUnique`, refazer um a um não gravaria nada: as linhas só podem vir do lote.
    const batchOnly = new Proxy(db, {
      get: (target, key) => (key === "deal" ? { findMany: db.deal.findMany } : Reflect.get(target, key)),
    });
    await rec.recordDealOutcomesBatch(inputs, batchOnly);
    const batch = await rows();

    expect(oneByOne).toHaveLength(4);
    expect(batch).toEqual(oneByOne);
    expect(batch.find((r) => r.dealId === a.dealId)).toMatchObject({ source: "bulk", attendanceKind: "ai_then_human", lastAttendantIdSource: "event", humanOutCount: 1 });
    expect(batch.find((r) => r.dealId === b.dealId)).toMatchObject({ conversationId: cb.id, lastAttendantIdSource: "assignee", lastAttendantId: b.humanId });

    // De novo: idempotente.
    await rec.recordDealOutcomesBatch(inputs);
    expect(await rows()).toEqual(batch);
  });

  it("apagar o negócio apaga a atribuição (cascata)", async () => {
    const w = await world();
    await rec.recordDealOutcome({ dealId: w.dealId, outcome: "WON" });
    await db.deal.delete({ where: { id: w.dealId } });
    expect(await db.dealConversationOutcome.count({ where: { organizationId: w.orgId } })).toBe(0);
  });
});
