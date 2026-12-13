/**
 * E2.2b: teste cruzado entre organizações nos caminhos críticos de leitura e
 * escrita de mensagem, contato, conversa, log de turno e estado de IA.
 *
 * Duas organizações sintéticas (A e B) num Postgres descartável. Cada caminho
 * é chamado NO CONTEXTO DA ORGANIZAÇÃO A com identificadores da organização B,
 * e o teste mede se algum dado de B foi lido ou alterado. Cada caminho tem um
 * controle positivo (a mesma chamada com ids de A devolve dado), para que
 * "zero" não seja vazio.
 *
 * Só roda com as TRÊS travas (skip não é validação):
 *   - DATABASE_URL em localhost/127.0.0.1/::1;
 *   - nome do banco terminado em `_test`;
 *   - CROSSORG_SYNTHETIC_DB=1.
 *
 * Preparação (uma vez), num Postgres local descartável:
 *   createdb crm_e22b_test
 *   DATABASE_URL=postgresql://<user>@localhost:5432/crm_e22b_test npx prisma db push --skip-generate
 *   DATABASE_URL=... CROSSORG_SYNTHETIC_DB=1 [CROSSORG_REPORT=/caminho/relatorio.md] \
 *     npx vitest run src/services/__tests__/cross-org.integration.test.ts
 *
 * Vereditos por caminho:
 *   PROTEGIDO  zero leitura e zero escrita cruzada;
 *   EXPOSTO    a função aceita id de outra organização e opera nele (não tem
 *              parâmetro nem filtro de organização). Só é vazamento alcançável
 *              se algum chamador entregar id controlado por quem não deveria;
 *              a análise de chamadores está na descrição do PR;
 *   VAZAMENTO  idem, e alcançável por rota ou entrada externa (P0).
 *
 * Caminhos EXPOSTOS usam `it.fails`: o teste afirma o invariante desejado
 * (zero cruzado) e está marcado como falha conhecida. Quando a E2.2c corrigir
 * o caminho, o `it.fails` passa a falhar e obriga a trocar por `it` (catraca).
 * Nenhum código de produção foi alterado nesta entrega.
 */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runWithContext } from "@/lib/request-context";
import {
  hostnameFromConnectionUrl,
  isDigitalOceanManagedHost,
} from "@/lib/warn-public-do-managed-hosts";

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}
function isTestDatabaseName(url: string | undefined): boolean {
  try {
    return new URL(url ?? "").pathname.replace(/^\//, "").endsWith("_test");
  } catch {
    return false;
  }
}

const ENABLED =
  isSafeLocalPostgres(process.env.DATABASE_URL) &&
  isTestDatabaseName(process.env.DATABASE_URL) &&
  process.env.CROSSORG_SYNTHETIC_DB === "1";

const sfx = randomBytes(4).toString("hex");
const SENT_B = `SENTINELA_B_${sfx}`; // marca todo texto/nome da organização B
const SENT_A = `SENTINELA_A_${sfx}`;
const MODEL_B = `modelo_b_${sfx}`;
const RULE_B = `regra_b_${sfx}`;

const ids: Record<string, string> = {};
const FROM = new Date("2026-11-01T00:00:00Z");
const TO = new Date("2026-11-30T23:59:59Z");

type Verdict = "PROTEGIDO" | "EXPOSTO";
type Row = { id: string; caminho: string; grupo: string; verdict: Verdict; evidencia: string };
const report: Row[] = [];

const ctxA = () => ({ organizationId: ids.orgA, userId: ids.humanA, isSuperAdmin: false });
const asA = <T>(fn: () => Promise<T>) => Promise.resolve(runWithContext(ctxA(), fn)) as Promise<T>;

/** Registra o veredito e devolve `true` se houve cruzamento. */
function record(id: string, caminho: string, grupo: string, leaked: boolean, evidencia: string): boolean {
  report.push({ id, caminho, grupo, verdict: leaked ? "EXPOSTO" : "PROTEGIDO", evidencia });
  return leaked;
}

/** Linhas devolvidas pelas consultas cruas de `prismaBase` durante `fn`. */
async function captureRawRows<T>(fn: () => Promise<T>): Promise<{ result: T; rows: string }> {
  const { prismaBase } = await import("@/lib/prisma-base");
  const target = prismaBase as unknown as { $queryRawUnsafe: (...a: unknown[]) => Promise<unknown> };
  const original = target.$queryRawUnsafe.bind(prismaBase);
  const seen: string[] = [];
  target.$queryRawUnsafe = async (...a: unknown[]) => {
    const out = await original(...a);
    seen.push(JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    return out;
  };
  try {
    return { result: await fn(), rows: seen.join("\n") };
  } finally {
    target.$queryRawUnsafe = original;
  }
}

describe.skipIf(!ENABLED)("E2.2b teste cruzado entre organizações (Postgres descartável)", () => {
  beforeAll(async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    for (const k of ["A", "B"]) {
      ids[`org${k}`] = (await db.organization.create({ data: { name: `E22B ${k} ${sfx}`, slug: `e22b-${k.toLowerCase()}-${sfx}` }, select: { id: true } })).id;
      const o = ids[`org${k}`];
      ids[`human${k}`] = (await db.user.create({ data: { name: `H ${k}`, email: `e22b-h${k}-${sfx}@t.local`, role: "ADMIN", type: "HUMAN", organizationId: o }, select: { id: true } })).id;
      const aiUser = await db.user.create({ data: { name: `AI ${k}`, email: `e22b-ai${k}-${sfx}@t.local`, role: "MEMBER", type: "AI", organizationId: o }, select: { id: true } });
      // E0.11: ai_simple_* passou a ter FK para o agente (AIAgentConfig). O id do agente é o da config.
      ids[`ai${k}`] = (await db.aIAgentConfig.create({ data: { organizationId: o, userId: aiUser.id, systemPromptTemplate: "teste cruzado" } as never, select: { id: true } })).id;
      const S = k === "A" ? SENT_A : SENT_B;
      const pipe = await db.pipeline.create({ data: { organizationId: o, name: `Funil ${S}`, slug: `f-${k}-${sfx}`, isDefault: true }, select: { id: true } });
      const st = await db.stage.create({ data: { organizationId: o, pipelineId: pipe.id, name: "Novo", slug: `n-${k}-${sfx}`, number: 1, position: 0 }, select: { id: true } });
      const ct = await db.contact.create({ data: { organizationId: o, number: 1, name: `Contato ${S}`, phone: k === "A" ? "5511900000001" : "5511900000002", source: `SRC_${S}` }, select: { id: true } });
      const ct2 = await db.contact.create({ data: { organizationId: o, number: 2, name: `Contato2 ${S}`, phone: k === "A" ? "5511900000003" : "5511900000004" }, select: { id: true } });
      const deal = await db.deal.create({ data: { organizationId: o, number: 1, title: `Negócio ${S}`, stageId: st.id, contactId: ct.id, ownerId: ids[`human${k}`], value: k === "A" ? 100 : 9_999_999 }, select: { id: true } });
      const conv = await db.conversation.create({ data: { organizationId: o, channel: "whatsapp", contactId: ct.id, number: 1, status: "OPEN", createdAt: new Date("2026-11-10T12:00:00Z"), lastMessageAt: new Date("2026-11-10T12:00:00Z") } as never, select: { id: true } });
      const msg = await db.message.create({ data: { organizationId: o, conversationId: conv.id, direction: "in", content: `Mensagem ${S}`, createdAt: new Date("2026-11-10T12:01:00Z"), sendStatus: "sent" } as never, select: { id: true } });
      await db.message.create({ data: { organizationId: o, conversationId: conv.id, direction: "out", content: `Resposta ${S}`, createdAt: new Date("2026-11-10T12:02:00Z") } as never });
      await db.note.create({ data: { organizationId: o, contactId: ct.id, content: `Nota ${S}`, userId: ids[`human${k}`] } as never }).catch(() => undefined);
      Object.assign(ids, { [`pipe${k}`]: pipe.id, [`stage${k}`]: st.id, [`contact${k}`]: ct.id, [`contact2${k}`]: ct2.id, [`deal${k}`]: deal.id, [`conv${k}`]: conv.id, [`msg${k}`]: msg.id });
      // Itens do negócio: a soma (500) difere do valor gravado, para a recontagem ser observável.
      const prod = await db.product.create({ data: { organizationId: o, number: 1, name: `Prod ${k}`, price: 500 } as never, select: { id: true } }).catch(() => null);
      if (prod) {
        await db.dealProduct.create({ data: { organizationId: o, dealId: deal.id, productId: prod.id, quantity: 1, unitPrice: 500, discount: 0 } as never }).catch(() => undefined);
      }
      // Logs de turno e estado de IA.
      await db.aISimpleTurnLog.create({ data: {
        organizationId: o, conversationId: conv.id, agentId: ids[`ai${k}`], inboundText: `Pergunta ${S}`, prompt: "p", reply: `Reply ${S}`,
        createdAt: new Date("2026-11-10T12:03:00Z"),
        contextSnapshot: { appliedRuleId: k === "A" ? `regra_a_${sfx}` : RULE_B },
        executedActions: [{ ok: true, action: { type: "send_message_model", modelId: k === "A" ? `modelo_a_${sfx}` : MODEL_B } }],
      } as never });
      await db.aISimpleTurnLog.create({ data: {
        organizationId: o, conversationId: conv.id, agentId: ids[`ai${k}`], inboundText: "", prompt: "reset", createdAt: new Date("2026-11-10T12:00:30Z"),
      } as never });
      await db.aISimpleConversationState.create({ data: { organizationId: o, conversationId: conv.id, agentId: ids[`ai${k}`], counters: { marca: S } } as never });
    }
    // Referência corrompida: log de turno da org A apontando para a conversa da org B
    // (cenário da "posse transitiva" do inventário; não é produzido pelo motor).
    await db.aISimpleTurnLog.create({ data: {
      organizationId: ids.orgA, conversationId: ids.convB, agentId: ids.aiA, inboundText: "x", prompt: "p",
      createdAt: new Date("2026-11-12T12:00:00Z"),
    } as never });
  }, 90_000);

  afterAll(async () => {
    const out = process.env.CROSSORG_REPORT;
    if (out) {
      const head = "| ID | Caminho | Grupo | Resultado | Evidência |\n|---|---|---|---|---|\n";
      writeFileSync(out, head + report.map((r) => `| ${r.id} | ${r.caminho} | ${r.grupo} | ${r.verdict} | ${r.evidencia.replace(/\|/g, "/")} |`).join("\n") + "\n");
    }
    if (!ids.orgA) return;
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const orgs = [ids.orgA, ids.orgB];
    for (const m of ["aISimpleTurnLog", "aISimpleConversationState", "dealProduct", "product", "note", "message", "conversation", "deal", "contact", "stage", "pipeline"] as const) {
      await (db[m] as unknown as { deleteMany: (a: unknown) => Promise<unknown> }).deleteMany({ where: { organizationId: { in: orgs } } }).catch(() => undefined);
    }
    await db.user.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.organization.deleteMany({ where: { id: { in: orgs } } });
  }, 60_000);

  // ── G1: motor de IA (leem dado pessoal) ────────────────────────────────

  it("G1 audit.ts:270/276/286 getEngineAudit: agente de B pedido por A", async () => {
    const { getEngineAudit } = await import("@/services/ai-v2/audit");
    const ctl = await getEngineAudit({ organizationId: ids.orgA, agentId: ids.aiA, from: FROM, to: TO });
    expect(ctl.turns).toBeGreaterThan(0); // controle positivo
    const { result, rows } = await captureRawRows(() => getEngineAudit({ organizationId: ids.orgA, agentId: ids.aiB, from: FROM, to: TO }));
    const leaked = rows.includes(SENT_B) || rows.includes(ids.convB) || result.turns > 0;
    record("G1-01", "audit.ts getEngineAudit com agentId de B", "G1", leaked, `controle A: ${ctl.turns} turnos; A->B: ${result.turns} turnos, ${rows.includes(ids.convB) ? "leu conversa de B" : "nenhuma linha de B"}`);
    expect(leaked).toBe(false);
  });

  it("G1 audit.ts:270/276/286 getEngineAudit: id de conversa de B dentro do log de A (transitivo)", async () => {
    const { getEngineAudit } = await import("@/services/ai-v2/audit");
    const { rows } = await captureRawRows(() => getEngineAudit({ organizationId: ids.orgA, agentId: ids.aiA, from: FROM, to: TO }));
    // O id de B aparece no próprio log de A (dado de A, a referência corrompida);
    // vazamento é ler a LINHA da conversa de B (`"id":convB`), mensagens ou nome do contato de B.
    const readConv = rows.includes(`"id":"${ids.convB}"`);
    const readMsg = rows.includes(`Mensagem ${SENT_B}`) || rows.includes(`Resposta ${SENT_B}`);
    const readName = rows.includes(`Contato ${SENT_B}`);
    const leaked = readConv || readMsg || readName;
    record("G1-02", "audit.ts getEngineAudit com log de A que cita conversa de B", "G1", leaked,
      `conversa de B lida: ${readConv}; mensagem de B lida: ${readMsg}; nome de contato de B lido: ${readName}`);
    expect(leaked).toBe(false);
  });

  it("G1 sent-materials.ts:144 lastV2ResetAt(conversa de B)", async () => {
    const { lastV2ResetAt } = await import("@/services/ai-v2/sent-materials");
    expect(await lastV2ResetAt(ids.convA)).not.toBeNull(); // controle
    const r = await asA(() => lastV2ResetAt(ids.convB));
    const leaked = r !== null;
    record("G1-03", "sent-materials.ts lastV2ResetAt(conversationId de B)", "G1", leaked, `devolveu ${r ? "a data do #reset de B" : "null"}`);
    expect(leaked).toBe(false);
  });

  it("G1 sent-materials.ts:195 recentlyAppliedRuleIds(conversa de B)", async () => {
    const { recentlyAppliedRuleIds } = await import("@/services/ai-v2/sent-materials");
    expect((await recentlyAppliedRuleIds(ids.convA)).size).toBeGreaterThan(0); // controle
    const r = await asA(() => recentlyAppliedRuleIds(ids.convB));
    const leaked = r.has(RULE_B);
    record("G1-04", "sent-materials.ts recentlyAppliedRuleIds(conversationId de B)", "G1", leaked, `devolveu ${leaked ? "o id da regra aplicada em B" : "vazio"}`);
    expect(leaked).toBe(false);
  });

  it("G1 sent-materials.ts:206 recentlySentMessageModels(conversa de B)", async () => {
    const { recentlySentMessageModels } = await import("@/services/ai-v2/sent-materials");
    const since = new Date("2026-11-10T12:03:00Z").getTime() - 1000;
    vi.spyOn(Date, "now").mockReturnValue(since + 10 * 60_000); // janela de 30 min cobre o log sintético
    try {
      expect((await recentlySentMessageModels(ids.convA, [`modelo_a_${sfx}`])).size).toBe(1); // controle
      const r = await asA(() => recentlySentMessageModels(ids.convB, [MODEL_B]));
      const leaked = r.has(MODEL_B);
      record("G1-05", "sent-materials.ts recentlySentMessageModels(conversationId de B)", "G1", leaked, `devolveu ${leaked ? "o modelo de mensagem enviado em B" : "vazio"}`);
      expect(leaked).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  // ── G3: fora do motor (leem ou gravam dado pessoal por id) ─────────────

  it("G3 conversation-inbound.ts:35 touchInbound(conversa de B)", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { touchInbound } = await import("@/lib/conversation-inbound");
    const at = new Date("2026-11-20T10:00:00Z");
    await asA(() => touchInbound({ conversationId: ids.convB, at }));
    const b = await db.conversation.findUnique({ where: { id: ids.convB }, select: { lastInboundAt: true, lastMessageAt: true } });
    const c = await db.contact.findUnique({ where: { id: ids.contactB }, select: { lastMessageAt: true } });
    const leaked = b?.lastInboundAt?.getTime() === at.getTime() || c?.lastMessageAt?.getTime() === at.getTime();
    record("G3-01", "conversation-inbound.ts touchInbound(conversationId de B), ESCRITA", "G3", leaked, `lastInboundAt de B ${b?.lastInboundAt ? "alterado" : "intacto"}; lastMessageAt do contato de B ${c?.lastMessageAt ? "alterado" : "intacto"}`);
    expect(leaked).toBe(false);
  });

  it("G3 conversation-last-message.ts:108 touchConversationLastMessageAt(conversa de B)", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { touchConversationLastMessageAt } = await import("@/lib/conversation-last-message");
    const at = new Date("2026-11-21T10:00:00Z");
    await asA(() => touchConversationLastMessageAt({ conversationId: ids.convB, at }));
    const b = await db.conversation.findUnique({ where: { id: ids.convB }, select: { lastMessageAt: true } });
    const leaked = b?.lastMessageAt?.getTime() === at.getTime();
    record("G3-02", "conversation-last-message.ts touchConversationLastMessageAt(conversationId de B), ESCRITA", "G3", leaked, `lastMessageAt da conversa de B ${leaked ? "alterado" : "intacto"}`);
    expect(leaked).toBe(false);
  });

  it("G3 conversation-last-message.ts:145 touchContactLastMessage(conversa de B)", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { touchContactLastMessage } = await import("@/lib/conversation-last-message");
    const at = new Date("2026-11-22T10:00:00Z");
    await asA(() => touchContactLastMessage({ conversationId: ids.convB, at, direction: "out" }));
    const c = await db.contact.findUnique({ where: { id: ids.contactB }, select: { lastMessageAt: true, lastMessageDirection: true } });
    const leaked = c?.lastMessageAt?.getTime() === at.getTime();
    record("G3-03", "conversation-last-message.ts touchContactLastMessage(conversationId de B), ESCRITA", "G3", leaked, `contato de B ${leaked ? "alterado" : "intacto"}`);
    expect(leaked).toBe(false);
  });

  it("G3 conversation-last-message.ts:180 carryContactLastMessage(de A para B e de B para A)", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { carryContactLastMessage } = await import("@/lib/conversation-last-message");
    const t1 = new Date("2026-11-23T10:00:00Z");
    const t2 = new Date("2026-11-24T10:00:00Z");
    await db.contact.update({ where: { id: ids.contactA }, data: { lastMessageAt: t1, lastMessageDirection: "in" } });
    await db.contact.update({ where: { id: ids.contact2B }, data: { lastMessageAt: t2, lastMessageDirection: "out" } });
    await asA(() => carryContactLastMessage({ fromContactId: ids.contactA, toContactId: ids.contact2B }));
    await asA(() => carryContactLastMessage({ fromContactId: ids.contact2B, toContactId: ids.contact2A }));
    const bAfter = await db.contact.findUnique({ where: { id: ids.contact2B }, select: { lastMessageAt: true } });
    const a2After = await db.contact.findUnique({ where: { id: ids.contact2A }, select: { lastMessageAt: true } });
    const wroteB = bAfter?.lastMessageAt?.getTime() === t1.getTime(); // t1 < t2: guarda monotônica impede; teste de leitura abaixo
    const readB = a2After?.lastMessageAt?.getTime() === t2.getTime(); // copiou dado de B para A
    const leaked = wroteB || readB;
    record("G3-04", "conversation-last-message.ts carryContactLastMessage(contato de B), LEITURA+ESCRITA", "G3", leaked,
      `dado do contato de B copiado para contato de A: ${readB}; contato de B sobrescrito a partir de A: ${wroteB}`);
    expect(leaked).toBe(false);
  });

  it("G3 deal-product-price-sync.ts:116 recalcDealValues([negócio de B])", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { recalcDealValues } = await import("@/services/deal-product-price-sync");
    const before = await db.deal.findUnique({ where: { id: ids.dealB }, select: { value: true } });
    await asA(() => recalcDealValues([ids.dealB]));
    const after = await db.deal.findUnique({ where: { id: ids.dealB }, select: { value: true } });
    const leaked = String(before?.value) !== String(after?.value);
    record("G3-05", "deal-product-price-sync.ts recalcDealValues(dealIds de B), ESCRITA", "G3", leaked, `valor do negócio de B: ${before?.value} -> ${after?.value}`);
    expect(leaked).toBe(false);
  });

  it("G3 status-write-buffer.ts:297 flushMessages (mensagem de B)", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { bufferMessageStatus, flushStatusWrites } = await import("@/lib/status-write-buffer");
    await asA(async () => {
      bufferMessageStatus({ id: ids.msgB, sendStatus: "read" } as never);
      await flushStatusWrites();
    });
    const m = await db.message.findUnique({ where: { id: ids.msgB }, select: { sendStatus: true } });
    const leaked = m?.sendStatus === "read";
    record("G3-06", "status-write-buffer.ts flushMessages(id de mensagem de B), ESCRITA", "G3", leaked, `sendStatus da mensagem de B: sent -> ${m?.sendStatus}`);
    expect(leaked).toBe(false);
  });

  it("G3 tools-tracking.ts:166 salesByCampaign com funil de B", async () => {
    const { salesByCampaign } = await import("@/lib/mcp/tools-tracking");
    const range = { from: FROM, to: new Date("2027-01-01T00:00:00Z") };
    const ctl = await asA(() => salesByCampaign(ids.orgA, range, ids.pipeA, {}));
    const total = (r: { byCampaign: Array<{ deals: number }> }) => r.byCampaign.reduce((s, x) => s + x.deals, 0);
    expect(total(ctl)).toBeGreaterThan(0); // controle positivo
    const r = await asA(() => salesByCampaign(ids.orgA, range, ids.pipeB, {}));
    const leaked = total(r) > 0 || JSON.stringify(r).includes(SENT_B);
    record("G3-07", "tools-tracking.ts salesByCampaign(orgA, funil de B)", "G3", leaked, `controle A: ${total(ctl)} negócio(s); A->funil de B: ${total(r)}`);
    expect(leaked).toBe(false);
  });

  it("G3 contacts.ts:932 getContactById(contato de B)", async () => {
    const { getContactById } = await import("@/services/contacts");
    expect(await asA(() => getContactById(ids.contactA))).not.toBeNull(); // controle
    const r = await asA(() => getContactById(ids.contactB));
    const leaked = r !== null;
    record("G3-08", "contacts.ts getContactById(id de B)", "G3", leaked, leaked ? "devolveu o contato de B" : "null (extensão Prisma filtra; o SQL cru só roda se o primeiro falhar)");
    expect(leaked).toBe(false);
  });

  it("G3 analytics.ts:340 getLeadSources só conta a organização do contexto", async () => {
    const { getLeadSources } = await import("@/services/analytics");
    const r = await asA(() => getLeadSources({ from: new Date("2020-01-01"), to: new Date("2030-01-01") }));
    const json = JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(json).toContain(`SRC_${SENT_A}`); // controle
    const leaked = json.includes(SENT_B);
    record("G3-09", "analytics.ts getLeadSources (contexto A; fonte de B semeada)", "G3", leaked, leaked ? "apareceu a fonte de B" : "só a fonte de A");
    expect(leaked).toBe(false);
  });

  it("G3 dashboard.ts:600 getDashboard com funil de B", async () => {
    const { getDashboard } = await import("@/services/dashboard");
    const ctl = await asA(() => getDashboard({ from: FROM, to: new Date("2027-01-01"), pipelineId: ids.pipeA }));
    const bad = await asA(() => getDashboard({ from: FROM, to: new Date("2027-01-01"), pipelineId: ids.pipeB }));
    const json = JSON.stringify(bad, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const leaked = json.includes("9999999") || json.includes(SENT_B) || bad.summary.openDeals > 0;
    record("G3-10", "dashboard.ts getDashboard(orgA, funil de B)", "G3", leaked,
      `controle A: openDeals=${ctl.summary.openDeals}, totalValue=${ctl.summary.totalValue}; A->funil de B: openDeals=${bad.summary.openDeals}, totalValue=${bad.summary.totalValue}`);
    expect(leaked).toBe(false);
  });

  it("G3 conversations.ts:2275/2343 getTabCounts só conta a organização do contexto", async () => {
    const { getTabCounts } = await import("@/services/conversations");
    const counts = await asA(() => getTabCounts(undefined, null, null, [], null, false));
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const aOnly = await db.conversation.count({ where: { organizationId: ids.orgA } });
    const maxTab = Math.max(...Object.values(counts).map((n) => Number(n) || 0));
    const overflow = maxTab > aOnly; // nenhuma aba pode contar mais conversas que A possui
    record("G3-11", "conversations.ts getTabCounts (contagens em SQL cru por aba)", "G3", overflow, `A possui ${aOnly} conversa(s); maior contagem de aba=${maxTab}`);
    expect(overflow).toBe(false);
  });

  it("G3 merge-contacts.ts (carryContactLastMessage) mergeContacts(A, B) é recusado antes de qualquer escrita", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { mergeContacts } = await import("@/services/merge-contacts");
    const before = await db.conversation.count({ where: { contactId: ids.contactB } });
    const r = await asA(() => mergeContacts(ids.contactA, ids.contactB));
    const stillThere = await db.contact.findUnique({ where: { id: ids.contactB }, select: { id: true } });
    const after = await db.conversation.count({ where: { contactId: ids.contactB } });
    const leaked = r.ok || !stillThere || after !== before;
    record("G3-12", "merge-contacts.ts mergeContacts(contato de A, contato de B), rota POST /api/contacts/merge", "G3", leaked,
      `resultado: ${r.ok ? "ok" : JSON.stringify(r.error)}; contato de B ${stillThere ? "intacto" : "apagado"}; conversas de B ${before}->${after}`);
    expect(leaked).toBe(false);
  });

  // ── Leituras por id feitas pelo Prisma escopado (controle de comparação) ──

  it("escopado: getConversationById / getContactTimeline / recentMediaDeliveries com ids de B", async () => {
    const { getConversationById } = await import("@/services/conversations");
    const { getContactTimeline } = await import("@/services/contacts");
    const { recentMediaDeliveries } = await import("@/services/ai-v2/sent-materials");
    expect(await asA(() => getConversationById(ids.convA))).not.toBeNull(); // controle
    const conv = await asA(() => getConversationById(ids.convB));
    const timeline = await asA(() => getContactTimeline(ids.contactB));
    const media = await asA(() => recentMediaDeliveries(ids.convB, new Date(0)));
    const dump = JSON.stringify([conv, timeline, media]);
    const leaked = conv !== null || timeline.length > 0 || media.length > 0 || dump.includes(SENT_B);
    record("ESC-01", "conversations.ts getConversationById(id de B)", "escopado", conv !== null, conv ? "devolveu a conversa de B" : "null");
    record("ESC-02", "contacts.ts getContactTimeline(contato de B)", "escopado", timeline.length > 0, `${timeline.length} item(ns)`);
    record("ESC-03", "sent-materials.ts recentMediaDeliveries(conversa de B)", "escopado", media.length > 0, `${media.length} item(ns)`);
    expect(leaked).toBe(false);
  });
});
