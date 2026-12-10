/**
 * Cobertura de espera humana, PR 2: varredura em SOMBRA contra Postgres local.
 *
 * Só roda com as TRÊS travas (o teste cria e apaga linhas):
 *   - DATABASE_URL em localhost/127.0.0.1/::1 (nunca host gerenciado);
 *   - nome do banco terminado em `_test`;
 *   - COVERAGE_SYNTHETIC_DB=1.
 * Sem isso, skip (e skip não é validação). No CI roda (com INTEGRATION_PG=1, que liga COVERAGE_SYNTHETIC_DB) em
 * `.github/workflows/integration-postgres.yml`, com Postgres efêmero.
 *
 * Preparação local (uma vez):
 *   createdb -h localhost crm_cobertura_test
 *   DATABASE_URL=postgresql://<user>@localhost:5432/crm_cobertura_test \
 *     MIGRATE_TEST_EXTRA_SKIP=20260424000000_add_ai_agents scripts/ci/migrate-test-db.sh
 *   DATABASE_URL=... COVERAGE_SYNTHETIC_DB=1 npx vitest run src/services/coverage/shadow/shadow-scan.integration.test.ts
 *
 * Dados 100% sintéticos; nenhum texto real.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { hostnameFromConnectionUrl, isDigitalOceanManagedHost } from "@/lib/warn-public-do-managed-hosts";

import { holdoutBucket } from "../rules";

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

const MIN = 60_000;
const NOW = new Date("2026-12-10T15:00:00.000Z");
const ago = (min: number) => new Date(NOW.getTime() - min * MIN);
const sfx = randomBytes(4).toString("hex");

type Ctx = {
  orgId: string;
  channelId: string;
  humanId: string;
  human2Id: string;
  aiUserId: string;
  agentId: string;
  contactSeq: number;
  convSeq: number;
};

describe.skipIf(!LOCAL)("cobertura em sombra (Postgres local de teste)", () => {
  let db: typeof import("@/lib/prisma-base").prismaBase;
  let scan: typeof import("./shadow-scan");
  const orgs: string[] = [];

  beforeAll(async () => {
    db = (await import("@/lib/prisma-base")).prismaBase;
    scan = await import("./shadow-scan");
  });

  afterEach(async () => {
    // Nenhuma org de teste fica habilitada para o próximo teste.
    await db.organizationSetting.deleteMany({ where: { organizationId: { in: orgs } } });
    scan.resetShadowScanCachesForTest();
  });

  afterAll(async () => {
    if (orgs.length) await db.organization.deleteMany({ where: { id: { in: orgs } } });
  });

  const baseRule = (over: Record<string, unknown> = {}) => ({
    id: "r1",
    when: "always",
    owners: ["person", "queueAfterTransfer"],
    notifyCustomer: { enabled: true },
    alert: { owner: true, supervisor: true, supervisorAfterMinutes: 60 },
    ...over,
  });

  async function mkOrg(cfg: Record<string, unknown> | null): Promise<Ctx> {
    const k = randomBytes(3).toString("hex");
    const org = await db.organization.create({ data: { name: `Cob ${k}`, slug: `cob-${sfx}-${k}` }, select: { id: true } });
    orgs.push(org.id);
    const ch = await db.channel.create({
      data: { organizationId: org.id, name: "Canal teste", type: "WHATSAPP", provider: "META_CLOUD_API" } as never,
      select: { id: true },
    });
    const mkUser = (n: string, type: "HUMAN" | "AI") =>
      db.user.create({ data: { name: n, email: `${n}-${k}@t.local`, role: "MEMBER", type, organizationId: org.id }, select: { id: true } });
    const human = await mkUser("h1", "HUMAN");
    const human2 = await mkUser("h2", "HUMAN");
    const ai = await mkUser("ai", "AI");
    const agent = await db.aIAgentConfig.create({ data: { organizationId: org.id, userId: ai.id, systemPromptTemplate: "teste" } as never, select: { id: true } });
    if (cfg) {
      await db.organizationSetting.create({
        data: {
          organizationId: org.id,
          key: "conversation.humanWaitCoverage",
          value: JSON.stringify({ version: 1, revision: 7, enabled: true, mode: "shadow", holdoutPercent: 0, rules: [baseRule()], ...cfg }),
        },
      });
    }
    return { orgId: org.id, channelId: ch.id, humanId: human.id, human2Id: human2.id, aiUserId: ai.id, agentId: agent.id, contactSeq: 0, convSeq: 0 };
  }

  async function mkConv(
    c: Ctx,
    o: {
      assignedToId?: string | null;
      inboundAgo: number;
      id?: string;
      departmentId?: string | null;
      status?: "OPEN" | "RESOLVED";
      inboundText?: string;
      stateOwner?: "pessoa";
      channelId?: string | null;
    },
  ): Promise<{ id: string; anchorId: string }> {
    const n = ++c.contactSeq;
    const contact = await db.contact.create({
      data: { organizationId: c.orgId, number: n, name: `Contato sintetico ${n}`, phone: `55119${String(sfx.charCodeAt(0)).padStart(3, "0")}${String(1000000 + n + Math.floor(Math.random() * 8000000))}` },
      select: { id: true },
    });
    const conv = await db.conversation.create({
      data: {
        ...(o.id ? { id: o.id } : {}),
        organizationId: c.orgId,
        number: ++c.convSeq,
        channel: "whatsapp",
        channelId: o.channelId === undefined ? c.channelId : o.channelId,
        contactId: contact.id,
        status: o.status ?? "OPEN",
        assignedToId: o.assignedToId === undefined ? c.humanId : o.assignedToId,
        departmentId: o.departmentId ?? null,
        lastInboundAt: ago(o.inboundAgo),
        lastMessageAt: ago(o.inboundAgo),
        lastMessageDirection: "in",
      } as never,
      select: { id: true },
    });
    const m = await db.message.create({
      data: {
        organizationId: c.orgId, conversationId: conv.id, direction: "in", content: o.inboundText ?? "mensagem sintetica de teste",
        messageType: "text", createdAt: ago(o.inboundAgo), sendStatus: "sent",
      } as never,
      select: { id: true },
    });
    if (o.stateOwner) {
      await db.aISimpleConversationState.create({ data: { organizationId: c.orgId, conversationId: conv.id, agentId: c.agentId, owner: o.stateOwner } as never });
    }
    return { id: conv.id, anchorId: m.id };
  }

  const humanOut = (c: Ctx, conversationId: string, minAgo: number) =>
    db.message.create({
      data: { organizationId: c.orgId, conversationId, direction: "out", content: "resposta sintetica", messageType: "text", authorType: "human", createdAt: ago(minAgo), sendStatus: "sent" } as never,
      select: { id: true },
    });

  const episodes = (conversationId: string) =>
    db.conversationCoverageEpisode.findMany({ where: { conversationId }, orderBy: { createdAt: "asc" } });

  const tick = (at: Date = NOW, limits?: Partial<import("./shadow-scan").ShadowLimits>) =>
    scan.processHumanWaitCoverage(at, { businessOpen: () => true, limits });

  it("grava o episódio com a ação que teria sido tomada, sem tocar em mensagem nem conversa", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 40 });
    const before = {
      msgs: await db.message.count({ where: { organizationId: c.orgId } }),
      conv: await db.conversation.findUnique({ where: { id: conv.id } }),
    };

    const stats = await tick();
    expect(stats.recorded).toBe(1);
    const [e] = await episodes(conv.id);
    expect(e).toMatchObject({
      organizationId: c.orgId,
      anchorMessageId: conv.anchorId,
      outcome: "would_act",
      arm: "treatment",
      mode: "shadow",
      configRevision: 7,
      ruleId: "r1",
      ownerKind: "person",
      plannedActions: ["notify_customer", "alert_owner"],
      waitMinutes: 30,
      endedAt: null,
    });
    expect(e!.dueAt?.toISOString()).toBe(ago(10).toISOString());
    expect(e!.firstActAt).not.toBeNull();

    // Nada mudou no produto.
    expect(await db.message.count({ where: { organizationId: c.orgId } })).toBe(before.msgs);
    const after = await db.conversation.findUnique({ where: { id: conv.id } });
    expect(after).toEqual(before.conv);
  });

  it("idempotente: segunda passada não duplica e só revisa", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 40 });
    await tick();
    const again = await tick(new Date(NOW.getTime() + 2 * MIN));
    expect(again.recorded).toBe(0);
    expect(again.reviewed).toBe(1);
    const rows = await episodes(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.evaluations).toBe(2);
  });

  it("duas passadas simultâneas (réplicas) gravam uma linha só", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 45 });
    await Promise.all([tick(), tick(), tick()]);
    expect(await episodes(conv.id)).toHaveLength(1);
  });

  it("fora do escopo não grava: espera curta, dono IA, resposta humana, fechada, canal não permitido", async () => {
    const c = await mkOrg({});
    const waiting = await mkConv(c, { inboundAgo: 10 });
    const ai = await mkConv(c, { inboundAgo: 50, assignedToId: c.aiUserId });
    const replied = await mkConv(c, { inboundAgo: 50 });
    await humanOut(c, replied.id, 20);
    const closed = await mkConv(c, { inboundAgo: 50, status: "RESOLVED" });
    const noChannel = await mkConv(c, { inboundAgo: 50, channelId: null });
    const unassigned = await mkConv(c, { inboundAgo: 50, assignedToId: null }); // sem estado "pessoa"

    await tick();
    for (const x of [waiting, ai, replied, closed, unassigned]) expect(await episodes(x.id)).toHaveLength(0);
    // Sem canal vinculado o tipo é desconhecido: fica registrado como bloqueio (medição), sem ação.
    const [nc] = await episodes(noChannel.id);
    expect(nc).toMatchObject({ outcome: "blocked", blockReason: "channel_not_allowed", plannedActions: [] });
  });

  it("fila após transferência: alerta ao dono, sem aviso ao cliente", async () => {
    const c = await mkOrg({});
    const q = await mkConv(c, { inboundAgo: 45, assignedToId: null, stateOwner: "pessoa" });
    await tick();
    const [e] = await episodes(q.id);
    expect(e).toMatchObject({ ownerKind: "queueAfterTransfer", outcome: "would_act", plannedActions: ["alert_owner"] });
    expect(e!.droppedActions).toEqual(["notify_customer:queue_no_customer_notice"]);
  });

  it("cortesia fica registrada como bloqueio e vira ação quando chega pergunta (mesma âncora)", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 45, inboundText: "ok" });
    await tick();
    let [e] = await episodes(conv.id);
    expect(e).toMatchObject({ outcome: "blocked", blockReason: "courtesy_only", plannedActions: [], firstActAt: null });

    await db.message.create({
      data: { organizationId: c.orgId, conversationId: conv.id, direction: "in", content: "Voces atendem aos sabados?", messageType: "text", createdAt: ago(40), sendStatus: "sent" } as never,
    });
    await db.conversation.update({ where: { id: conv.id }, data: { lastInboundAt: ago(40) } });
    await tick(new Date(NOW.getTime() + 6 * MIN));
    const rows = await episodes(conv.id);
    expect(rows).toHaveLength(1);
    e = rows[0];
    expect(e).toMatchObject({ outcome: "would_act", blockReason: null, plannedActions: ["notify_customer", "alert_owner"], anchorMessageId: expect.any(String) });
    expect(e!.firstActAt).not.toBeNull();
  });

  it("opt-out do cliente bloqueia e é registrado", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 45, inboundText: "pare de mandar mensagem" });
    await tick();
    const [e] = await episodes(conv.id);
    expect(e).toMatchObject({ outcome: "blocked", blockReason: "opt_out" });
  });

  it("mensagem humana encerra o episódio, com o horário real e sem criar ação nova", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 40 });
    await tick();
    await humanOut(c, conv.id, -2); // 2 min depois do gatilho (dueAt = now - 10)
    const t2 = new Date(NOW.getTime() + 5 * MIN);
    const s = await tick(t2);
    expect(s.ended).toBe(1);
    const [e] = await episodes(conv.id);
    expect(e).toMatchObject({ outcome: "would_act", endReason: "human_replied" });
    expect(e!.endedAt).not.toBeNull();
    expect(e!.humanRepliedAt!.toISOString()).toBe(new Date(NOW.getTime() + 2 * MIN).toISOString());
    expect(e!.nextReviewAt).toBeNull();
    // Encerrado não é reaberto nem revisado de novo.
    const s2 = await tick(new Date(t2.getTime() + 3 * MIN));
    expect(s2.reviewed + s2.discovered).toBe(0);
  });

  it("conversa encerrada, troca de dono e janela vencida encerram", async () => {
    const c = await mkOrg({});
    const a = await mkConv(c, { inboundAgo: 40 });
    const b = await mkConv(c, { inboundAgo: 40 });
    const d = await mkConv(c, { inboundAgo: 40 });
    await tick();
    await db.conversation.update({ where: { id: a.id }, data: { status: "RESOLVED" } });
    await db.conversation.update({ where: { id: b.id }, data: { assignedToId: c.aiUserId } });
    const later = new Date(NOW.getTime() + 25 * 60 * MIN); // além das 24 h
    await tick(later);
    const end = async (id: string) => (await episodes(id))[0]!.endReason;
    expect(await end(a.id)).toBe("conversation_closed");
    // b e d passaram de 24 h: expirou (a troca de dono só é vista antes disso).
    expect(await end(d.id)).toBe("expired");
    expect(["expired", "owner_changed"]).toContain(await end(b.id));
  });

  it("troca de dono para IA dentro da janela encerra como owner_changed", async () => {
    const c = await mkOrg({});
    const b = await mkConv(c, { inboundAgo: 40 });
    await tick();
    await db.conversation.update({ where: { id: b.id }, data: { assignedToId: c.aiUserId } });
    await tick(new Date(NOW.getTime() + 2 * MIN));
    const [e] = await episodes(b.id);
    expect(e).toMatchObject({ endReason: "owner_changed", outcome: "would_act" });
  });

  it("alerta ao supervisor entra no mesmo episódio quando X2 vence (uma linha, ações acumuladas)", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 40 });
    await tick();
    await tick(new Date(NOW.getTime() + 21 * MIN)); // anchor + 61 min
    const rows = await episodes(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.plannedActions).toEqual(["notify_customer", "alert_owner", "alert_supervisor"]);
  });

  it("grupo de controle: só mede, e é estável por conversa", async () => {
    const c = await mkOrg({ holdoutPercent: 50 });
    const ids: string[] = [];
    let ctl: string | null = null;
    let trt: string | null = null;
    for (let i = 0; i < 400 && !(ctl && trt); i++) {
      const id = `cobtest-${sfx}-${i}`;
      if (holdoutBucket(id) < 50 && !ctl) ctl = id;
      if (holdoutBucket(id) >= 50 && !trt) trt = id;
    }
    ids.push(ctl!, trt!);
    await mkConv(c, { inboundAgo: 40, id: ctl! });
    await mkConv(c, { inboundAgo: 40, id: trt! });
    await tick();
    expect((await episodes(ctl!))[0]).toMatchObject({ outcome: "control", arm: "control", holdoutBucket: holdoutBucket(ctl!) });
    expect((await episodes(trt!))[0]).toMatchObject({ outcome: "would_act", arm: "treatment" });
  });

  it("org sem configuração, desligada, em modo off ou com configuração inválida: nada é gravado", async () => {
    const none = await mkOrg(null);
    const disabled = await mkOrg({ enabled: false });
    const off = await mkOrg({ mode: "off" });
    const active = await mkOrg({ mode: "active" }); // rejeitado pela validação do PR 1
    const garbage = await mkOrg(null);
    await db.organizationSetting.create({ data: { organizationId: garbage.orgId, key: "conversation.humanWaitCoverage", value: "{nao e json" } });
    const convs = [];
    for (const c of [none, disabled, off, active, garbage]) convs.push(await mkConv(c, { inboundAgo: 45 }));
    const s = await tick();
    expect(s.orgsEnabled).toBe(0);
    for (const cv of convs) expect(await episodes(cv.id)).toHaveLength(0);
  });

  it("multi-org: cada org só enxerga a si mesma e o teto por org vale", async () => {
    const a = await mkOrg({ limits: { dailyCapPerOrg: 2 } });
    const b = await mkOrg({});
    const off = await mkOrg(null);
    const ca = [await mkConv(a, { inboundAgo: 50 }), await mkConv(a, { inboundAgo: 49 }), await mkConv(a, { inboundAgo: 48 })];
    const cb = await mkConv(b, { inboundAgo: 50 });
    const co = await mkConv(off, { inboundAgo: 50 });
    await tick();
    const outcomesA = await Promise.all(ca.map(async (x) => (await episodes(x.id))[0]));
    expect(outcomesA.filter((e) => e?.outcome === "would_act")).toHaveLength(2);
    expect(outcomesA.filter((e) => e?.blockReason === "org_daily_cap")).toHaveLength(1);
    expect((await episodes(cb.id))[0]).toMatchObject({ organizationId: b.orgId, outcome: "would_act" });
    expect(await episodes(co.id)).toHaveLength(0);
  });

  it("lote limitado por passada e progresso garantido (sem fome)", async () => {
    const c = await mkOrg({});
    const all = [];
    for (let i = 0; i < 5; i++) all.push(await mkConv(c, { inboundAgo: 60 - i }));
    const lim = { discoveryBatch: 2 };
    expect((await tick(NOW, lim)).recorded).toBe(2);
    expect((await tick(NOW, lim)).recorded).toBe(2);
    expect((await tick(NOW, lim)).recorded).toBe(1);
    expect((await tick(NOW, lim)).recorded).toBe(0);
    let n = 0;
    for (const x of all) n += (await episodes(x.id)).length;
    expect(n).toBe(5);
  });

  it("teto por conversa por dia: segundo episódio da mesma conversa é bloqueado", async () => {
    const c = await mkOrg({ limits: { maxEpisodesPerConversationPerDay: 1 } });
    const conv = await mkConv(c, { inboundAgo: 100 });
    await tick();
    await humanOut(c, conv.id, 90);
    await tick(new Date(NOW.getTime() + MIN)); // encerra o 1º (human_replied)
    // Cliente volta a escrever: novo episódio (nova âncora) cai no teto.
    await db.message.create({
      data: { organizationId: c.orgId, conversationId: conv.id, direction: "in", content: "outra pergunta sintetica", messageType: "text", createdAt: ago(60), sendStatus: "sent" } as never,
    });
    await db.conversation.update({ where: { id: conv.id }, data: { lastInboundAt: ago(60) } });
    await tick(new Date(NOW.getTime() + 2 * MIN));
    const rows = await episodes(conv.id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ endReason: "human_replied", outcome: "would_act" });
    expect(rows[1]).toMatchObject({ outcome: "blocked", blockReason: "conversation_daily_cap" });
  });

  it("responde e fecha entre duas revisões: fica human_replied com humanRepliedAt (não conversation_closed)", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 40 });
    await tick();
    await humanOut(c, conv.id, -3);
    await db.conversation.update({ where: { id: conv.id }, data: { status: "RESOLVED" } });
    await tick(new Date(NOW.getTime() + 6 * MIN));
    const [e] = await episodes(conv.id);
    expect(e).toMatchObject({ endReason: "human_replied", outcome: "would_act" });
    expect(e!.humanRepliedAt!.toISOString()).toBe(new Date(NOW.getTime() + 3 * MIN).toISOString());
  });

  it("fecha sem resposta humana: conversation_closed, sem humanRepliedAt", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 40 });
    await tick();
    await db.conversation.update({ where: { id: conv.id }, data: { status: "RESOLVED" } });
    await tick(new Date(NOW.getTime() + 6 * MIN));
    const [e] = await episodes(conv.id);
    expect(e).toMatchObject({ endReason: "conversation_closed", humanRepliedAt: null });
  });

  it("when=business: o relógio corre da abertura do expediente (dueAt = abertura + X), não da âncora", async () => {
    const c = await mkOrg({ rules: [baseRule({ when: "business" })] });
    const conv = await mkConv(c, { inboundAgo: 600 }); // mensagem de madrugada
    const openedAt = ago(5); // expediente abriu há 5 min
    const isOpen = (d: Date) => d.getTime() >= openedAt.getTime();
    const run = (at: Date) => scan.processHumanWaitCoverage(at, { businessOpen: isOpen });
    await run(NOW);
    let [e] = await episodes(conv.id);
    expect(e).toMatchObject({ outcome: "blocked", blockReason: "wait_not_elapsed" });
    expect(e!.dueAt!.toISOString()).toBe(new Date(openedAt.getTime() + 30 * MIN).toISOString());
    await run(new Date(NOW.getTime() + 24 * MIN)); // 29 min depois da abertura
    [e] = await episodes(conv.id);
    expect(e!.outcome).toBe("blocked");
    await run(new Date(NOW.getTime() + 26 * MIN)); // 31 min depois da abertura
    [e] = await episodes(conv.id);
    expect(e).toMatchObject({ outcome: "would_act" });
    expect(e!.dueAt!.toISOString()).toBe(new Date(openedAt.getTime() + 30 * MIN).toISOString());
  });

  it("espera de mais de 24 h com o cliente insistindo: a sombra avalia pela regra pura (não vira anchor_expired)", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 30 * 60 }); // âncora há 30 h
    await db.message.create({
      data: { organizationId: c.orgId, conversationId: conv.id, direction: "in", content: "insistencia sintetica", messageType: "text", createdAt: ago(45), sendStatus: "sent" } as never,
    });
    await db.conversation.update({ where: { id: conv.id }, data: { lastInboundAt: ago(45) } });
    await tick();
    const [e] = await episodes(conv.id);
    expect(e).toMatchObject({ outcome: "would_act", cycle: 0, endReason: null, anchorMessageId: conv.anchorId });
    expect(e!.firstActAt!.getTime() - e!.anchorAt.getTime()).toBeGreaterThan(24 * 60 * MIN);
  });

  it("cliente volta depois de um episódio vencido: novo episódio da mesma âncora (cycle 1), sem duplicar em passadas repetidas", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 40 });
    await tick();
    const later = new Date(NOW.getTime() + 26 * 60 * MIN);
    await tick(later); // cliente calado por mais de 24 h: expira
    let rows = await episodes(conv.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ endReason: "expired", cycle: 0 });
    // Cliente escreve de novo (ainda sem humano): nova mensagem 40 min antes do 'later'.
    const again = new Date(later.getTime() - 40 * MIN);
    await db.message.create({
      data: { organizationId: c.orgId, conversationId: conv.id, direction: "in", content: "volta sintetica", messageType: "text", createdAt: again, sendStatus: "sent" } as never,
    });
    await db.conversation.update({ where: { id: conv.id }, data: { lastInboundAt: again } });
    await tick(later);
    await tick(later);
    await Promise.all([tick(later), tick(later), tick(later)]);
    rows = await episodes(conv.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ cycle: 1, outcome: "would_act", endedAt: null, anchorMessageId: conv.anchorId });
  });

  it("mudar holdoutPercent no meio do episódio não troca o grupo já registrado", async () => {
    const c = await mkOrg({ holdoutPercent: 0 });
    const conv = await mkConv(c, { inboundAgo: 40 });
    await tick();
    const setting = await db.organizationSetting.findFirst({ where: { organizationId: c.orgId, key: "conversation.humanWaitCoverage" } });
    await db.organizationSetting.update({
      where: { id: setting!.id },
      data: { value: JSON.stringify({ ...JSON.parse(setting!.value), holdoutPercent: 100, revision: 8 }) },
    });
    await tick(new Date(NOW.getTime() + 2 * MIN));
    const [e] = await episodes(conv.id);
    expect(e).toMatchObject({ arm: "treatment", outcome: "would_act", endedAt: null });
  });

  it("excluir a conversa apaga os episódios (cascata)", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 45 });
    await tick();
    expect(await episodes(conv.id)).toHaveLength(1);
    await db.conversation.delete({ where: { id: conv.id } });
    expect(await db.conversationCoverageEpisode.count({ where: { conversationId: conv.id } })).toBe(0);
  });

  it("retenção: apaga só episódios mais velhos que o prazo", async () => {
    const c = await mkOrg({});
    const old = await mkConv(c, { inboundAgo: 45 });
    const fresh = await mkConv(c, { inboundAgo: 46 });
    await tick();
    await db.conversationCoverageEpisode.updateMany({ where: { conversationId: old.id }, data: { createdAt: new Date(Date.now() - 200 * 86_400_000) } });
    const { runDbRetention } = await import("@/services/db-retention");
    const run = await runDbRetention({ apply: true, only: ["conversation_coverage_episodes"] });
    expect(run.targets[0]!.key).toBe("conversation_coverage_episodes");
    expect(run.targets[0]!.skipped).toBeUndefined();
    expect(await episodes(old.id)).toHaveLength(0);
    expect(await episodes(fresh.id)).toHaveLength(1);
  });

  const inboundAt = (c: Ctx, conversationId: string, minAgo: number) =>
    db.message.create({
      data: { organizationId: c.orgId, conversationId, direction: "in", content: "insistencia sintetica", messageType: "text", createdAt: ago(minAgo), sendStatus: "sent" } as never,
      select: { id: true },
    });

  it("cliente que insiste a cada 10 min com X=30 entra aos 30 min da 1ª mensagem (âncora, não a última)", async () => {
    const c = await mkOrg({});
    // 1ª mensagem há 35 min; depois 25, 15 e 5 min atrás: a última é sempre "nova".
    const conv = await mkConv(c, { inboundAgo: 35 });
    for (const m of [25, 15, 5]) await inboundAt(c, conv.id, m);
    await db.conversation.update({ where: { id: conv.id }, data: { lastInboundAt: ago(5), lastMessageAt: ago(5) } });
    // Controle: 1ª mensagem há só 20 min (insistindo): ainda não vence.
    const early = await mkConv(c, { inboundAgo: 20 });
    for (const m of [10, 1]) await inboundAt(c, early.id, m);
    await db.conversation.update({ where: { id: early.id }, data: { lastInboundAt: ago(1), lastMessageAt: ago(1) } });

    const stats = await tick();
    expect(stats.discovered).toBe(1);
    const [e] = await episodes(conv.id);
    expect(e).toMatchObject({ anchorMessageId: conv.anchorId, outcome: "would_act", waitMinutes: 30, endedAt: null });
    expect(e!.dueAt?.toISOString()).toBe(ago(5).toISOString());
    expect(await episodes(early.id)).toHaveLength(0);

    // Na marca de 30 min da 1ª mensagem da outra, ela também entra.
    const later = await tick(new Date(NOW.getTime() + 10 * MIN));
    expect(later.discovered).toBe(1);
    expect(await episodes(early.id)).toHaveLength(1);
  });

  it("descoberta pela âncora respeita a resposta humana: só conta o que veio depois dela", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 60 });
    await humanOut(c, conv.id, 50);
    // Depois da resposta o cliente volta: âncora nova há 12 min (X=30 não venceu), última há 2.
    await inboundAt(c, conv.id, 12);
    await inboundAt(c, conv.id, 2);
    await db.conversation.update({ where: { id: conv.id }, data: { lastInboundAt: ago(2), lastMessageAt: ago(2) } });
    const stats = await tick();
    expect(stats.discovered).toBe(0);
    expect(await episodes(conv.id)).toHaveLength(0);
  });

  it("EXPLAIN da descoberta: sem varredura sequencial em mensagens, usa índices", async () => {
    const c = await mkOrg({});
    const conv = await mkConv(c, { inboundAgo: 35 });
    await humanOut(c, conv.id, 90);
    const { DISCOVERY_SQL, discoveryParams } = await import("./shadow-sql");
    const params = discoveryParams(NOW, {
      organizationId: c.orgId, minWaitMinutes: 30, lookbackHours: 48, person: true, queueAfterTransfer: true,
      departmentIds: null, channelIds: null, limit: 200,
    });
    // Força o planejador a preferir índice mesmo com tabelas minúsculas (o plano em produção usa estatísticas reais).
    const plan = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
      const rows = (await tx.$queryRawUnsafe(`EXPLAIN (FORMAT JSON) ${DISCOVERY_SQL}`, ...params)) as Array<Record<string, unknown>>;
      return JSON.stringify(rows);
    });
    expect(plan).not.toMatch(/"Seq Scan"[^}]*"Relation Name":\s*"messages"/);
    expect(plan).toMatch(/messages_conversationId_(authorType_)?createdAt_idx/);
    // Mesma consulta executa e acha a conversa (âncora = 1ª entrada depois da saída humana de 90 min atrás).
    const rows = (await db.$queryRawUnsafe(DISCOVERY_SQL, ...params)) as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toContain(conv.id);
  });

  it("relatório SQL: resume por org/departamento/ação/controle e a colisão em 3 e 30 min", async () => {
    const c = await mkOrg({ holdoutPercent: 0 });
    const dep = await db.department.create({ data: { organizationId: c.orgId, name: "Dep teste", number: 1 } as never, select: { id: true } });
    const quick = await mkConv(c, { inboundAgo: 40, departmentId: dep.id });
    const slow = await mkConv(c, { inboundAgo: 40, departmentId: dep.id });
    const never = await mkConv(c, { inboundAgo: 40, departmentId: dep.id });
    await tick();
    // Colisão mede a partir de firstActAt (o tick em NOW). quick: humano 2 min depois; slow: 20 min depois.
    await humanOut(c, quick.id, -2);
    await humanOut(c, slow.id, -20);
    await tick(new Date(NOW.getTime() + 25 * MIN));
    void never;

    const raw = readFileSync(path.resolve(__dirname, "../../../../scripts/reports/cobertura-sombra.sql"), "utf8");
    const code = raw.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(code).not.toMatch(/\b(insert|update|delete|drop|alter|truncate|create|grant)\b/i);
    const sql = raw.replace("NULL::text AS org_id", `'${c.orgId}'::text AS org_id`).replace(/;\s*$/, "");
    const rows = (await db.$queryRawUnsafe(sql)) as Array<Record<string, unknown>>;
    const row = rows.find((r) => r.department_id === dep.id && r.outcome === "would_act");
    expect(row).toBeTruthy();
    expect(Number(row!.episodes)).toBe(3);
    expect(Number(row!.human_replied)).toBe(2);
    expect(Number(row!.human_within_3min)).toBe(1);
    expect(Number(row!.human_within_30min)).toBe(2);
    expect(Number(row!.would_notify_customer)).toBe(3);
  });
});
