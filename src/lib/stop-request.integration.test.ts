/**
 * Detector único de pedido de bloqueio contra Postgres REAL (índices do schema): os cinco sinais de
 * comunicação proativa (modelo, agenda/régua, mensagem agendada, pesquisa, campanha em texto), o contexto
 * da palavra solta e o registro pela IA. Dados sintéticos; nenhum texto de cliente gravado.
 *
 * Só roda com INTEGRATION_PG=1 e DATABASE_URL em localhost com nome `_test` (CI: integration-postgres.yml).
 * Sem isso, skip (skip não é validação). Local: createdb crm_optout_421_test; DATABASE_URL=postgresql://<user>@localhost:5432/crm_optout_421_test \
 *   npx prisma db push --skip-generate; INTEGRATION_PG=1 DATABASE_URL=... npx vitest run src/lib/stop-request.integration.test.ts
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isIntegrationPgSafeUrl } from "@/test-setup/integration-pg-env";

const ENABLED = process.env.INTEGRATION_PG === "1" && isIntegrationPgSafeUrl(process.env.DATABASE_URL);

vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async () => undefined) }));

const sfx = randomBytes(4).toString("hex");
/** Hora da mensagem do cliente (a palavra). */
const F = new Date("2026-12-12T12:00:00Z");
const hoursBefore = (n: number) => new Date(F.getTime() - n * 3_600_000);

describe.skipIf(!ENABLED)("detector de pedido de bloqueio — Postgres real", () => {
  let db: typeof import("@/lib/prisma-base").prismaBase;
  let sr: typeof import("@/lib/stop-request");
  let optout: typeof import("@/lib/contact-optout");
  let capture: typeof import("@/services/ai-v2/optout-capture");
  const ids: Record<string, string> = {};
  let seq = 5000;

  async function contact(org: string) {
    seq += 1;
    return (await db.contact.create({ data: { organizationId: org, number: seq, name: `c-${seq}-${sfx}` } as never, select: { id: true } })).id;
  }
  async function conversation(org: string, contactId: string) {
    seq += 1;
    return (await db.conversation.create({ data: { organizationId: org, number: seq, channel: "whatsapp", contactId, channelId: ids.channel, status: "OPEN" } as never, select: { id: true } })).id;
  }
  async function message(org: string, conversationId: string, over: Record<string, unknown> = {}) {
    seq += 1;
    return db.message.create({
      data: { organizationId: org, conversationId, content: "x", direction: "out", authorType: "bot", channelId: ids.channel, createdAt: hoursBefore(1), externalId: `ext-${seq}-${sfx}`, ...over } as never,
      select: { id: true, externalId: true },
    });
  }
  /** Contato + conversa novos, para cada caso (as consultas são por conversa). */
  async function fresh(org = ids.orgA) {
    const c = await contact(org);
    return { c, cv: await conversation(org, c) };
  }
  const ask = (cv: string, text: string, over: Partial<import("@/lib/stop-request").IsStopRequestArgs> = {}) =>
    sr.isStopRequest({ organizationId: ids.orgA, conversationId: cv, text, firstMessageAt: F, ...over });

  beforeAll(async () => {
    ({ prismaBase: db } = await import("@/lib/prisma-base"));
    sr = await import("@/lib/stop-request");
    optout = await import("@/lib/contact-optout");
    capture = await import("@/services/ai-v2/optout-capture");
    ids.orgA = (await db.organization.create({ data: { name: `SR-A ${sfx}`, slug: `sr-a-${sfx}` }, select: { id: true } })).id;
    ids.orgB = (await db.organization.create({ data: { name: `SR-B ${sfx}`, slug: `sr-b-${sfx}` }, select: { id: true } })).id;
    ids.channel = (await db.channel.create({ data: { organizationId: ids.orgA, number: 1, name: `wa-${sfx}`, type: "WHATSAPP", provider: "META_CLOUD_API", config: {} } as never, select: { id: true } })).id;
    ids.user = (await db.user.create({ data: { name: `u-${sfx}`, email: `u-${sfx}@example.test`, organizationId: ids.orgA } as never, select: { id: true } })).id;
  });

  afterAll(async () => {
    if (!db) return;
    await db.organization.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB].filter(Boolean) } } });
  });

  it("os índices que as consultas usam existem no schema (conversa+data da mensagem, sentMessageId por conversa, metaMessageId)", async () => {
    // raw-sql-revisado: leitura do catálogo do Postgres de teste; só lê.
    const rows = await db.$queryRaw<Array<{ indexdef: string }>>`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN ('messages','campaign_recipients','ai_v2_scheduled_sends','scheduled_messages','conversation_csat')`;
    const defs = rows.map((r) => r.indexdef).join("\n");
    expect(defs).toMatch(/ON .*messages.*\("conversationId", "createdAt"\)/);
    expect(defs).toMatch(/ON .*campaign_recipients.*\("metaMessageId"\)/);
    expect(defs).toMatch(/\("conversationId", status\)/);
    expect(defs).toMatch(/conversation_csat_conversation_uq/);
  });

  it("modelo (messageType template): a palavra solta registra; texto comum e frase com leitura de contexto indisponível não dependem dele", async () => {
    const { cv } = await fresh();
    await message(ids.orgA, cv, { messageType: "template" });
    for (const t of ["pare", "PARE!!", "Pare.", "stop 🛑", "Sair", "sáir", "pare por favor"]) expect(await ask(cv, t), t).toBe(true);
    for (const t of ["quero sair do curso", "pare um pouco que vou pegar o documento", "stop loss", "sair hoje?", "pare pare de novo"]) expect(await ask(cv, t), t).toBe(false);
    expect(await ask(cv, "não quero mais")).toBe(true);
  });

  it("campanha em texto (CampaignRecipient.metaMessageId), mesma organização: registra; de outra organização: não", async () => {
    const { c, cv } = await fresh();
    const m = await message(ids.orgA, cv);
    expect(await ask(cv, "pare")).toBe(false);
    const campaign = await db.campaign.create({ data: { organizationId: ids.orgA, number: ++seq, name: `camp-${sfx}`, type: "TEXT", textContent: "oi", createdById: ids.user } as never, select: { id: true } });
    await db.campaignRecipient.create({ data: { organizationId: ids.orgA, campaignId: campaign.id, contactId: c, status: "SENT", metaMessageId: m.externalId } as never });
    expect(await ask(cv, "pare")).toBe(true);
    // Mesmo wamid reivindicado por destinatário de outra organização não conta para a conversa da org A.
    const { c: cb, cv: cvb } = await fresh(ids.orgA);
    const mb = await message(ids.orgA, cvb);
    const campB = await db.campaign.create({ data: { organizationId: ids.orgB, number: ++seq, name: `campb-${sfx}`, type: "TEXT", textContent: "oi", createdById: ids.user } as never, select: { id: true } }).catch(() => null);
    const cOrgB = await contact(ids.orgB);
    if (campB) await db.campaignRecipient.create({ data: { organizationId: ids.orgB, campaignId: campB.id, contactId: cOrgB, status: "SENT", metaMessageId: mb.externalId } as never });
    expect(cb).toBeTruthy();
    expect(await ask(cvb, "pare")).toBe(false);
  });

  it("follow-up/agenda (AIV2ScheduledSend.sentMessageId), mensagem agendada (ScheduledMessage.sentMessageId) e pesquisa (ConversationCsat.messageId)", async () => {
    // agenda e régua
    const a = await fresh();
    const ma = await message(ids.orgA, a.cv);
    expect(await ask(a.cv, "pare")).toBe(false);
    seq += 1;
    await db.aIV2ScheduledSend.create({ data: { organizationId: ids.orgA, conversationId: a.cv, contactId: a.c, agentId: "ag", agentUserId: "au", kind: "followup", dueAt: hoursBefore(2), status: "SENT", sentMessageId: ma.id, idempotencyKey: `k-${sfx}-${seq}` } as never });
    expect(await ask(a.cv, "stop")).toBe(true);
    // mensagem agendada
    const b = await fresh();
    const mb = await message(ids.orgA, b.cv, { authorType: "human" });
    await db.scheduledMessage.create({ data: { organizationId: ids.orgA, conversationId: b.cv, createdById: ids.user, content: "oi", scheduledAt: hoursBefore(2), status: "SENT", sentMessageId: mb.id } as never });
    expect(await ask(b.cv, "sair")).toBe(true);
    // pesquisa
    const d = await fresh();
    const md = await message(ids.orgA, d.cv);
    expect(await ask(d.cv, "pare")).toBe(false);
    await db.conversationCsat.create({
      data: { organizationId: ids.orgA, conversationId: d.cv, contactId: d.c, closedAt: hoursBefore(3), attendedBy: "ia", sampleBucket: 1, sampleRate: 1, questionVersion: 1, status: "sent", messageId: md.id, sentAt: hoursBefore(1) } as never,
    });
    expect(await ask(d.cv, "pare")).toBe(true);
  });

  it("depois de resposta livre, de mensagem do cliente, de falha de envio ou de 72 h e 1 min: não registra; com 71 h, registra; nota/privada/rascunho/reação são ignoradas", async () => {
    const livre = await fresh();
    await message(ids.orgA, livre.cv, { messageType: "template", createdAt: hoursBefore(5) });
    await message(ids.orgA, livre.cv, { authorType: "human", createdAt: hoursBefore(4) });
    expect(await ask(livre.cv, "pare")).toBe(false);

    const cliente = await fresh();
    await message(ids.orgA, cliente.cv, { messageType: "template", createdAt: hoursBefore(5) });
    await message(ids.orgA, cliente.cv, { direction: "in", authorType: "human", createdAt: hoursBefore(4) });
    expect(await ask(cliente.cv, "pare")).toBe(false);

    const falha = await fresh();
    await message(ids.orgA, falha.cv, { messageType: "template", sendStatus: "failed" });
    expect(await ask(falha.cv, "pare")).toBe(false);

    const velha = await fresh();
    await message(ids.orgA, velha.cv, { messageType: "template", createdAt: new Date(F.getTime() - sr.STOP_WORD_CONTEXT_MS - 60_000) });
    expect(await ask(velha.cv, "pare")).toBe(false);
    const dentro = await fresh();
    await message(ids.orgA, dentro.cv, { messageType: "template", createdAt: hoursBefore(71) });
    expect(await ask(dentro.cv, "pare")).toBe(true);

    const ruido = await fresh();
    await message(ids.orgA, ruido.cv, { messageType: "template", createdAt: hoursBefore(5) });
    await message(ids.orgA, ruido.cv, { messageType: "note", authorType: "human", createdAt: hoursBefore(4) });
    await message(ids.orgA, ruido.cv, { isPrivate: true, authorType: "human", createdAt: hoursBefore(3.9) });
    await message(ids.orgA, ruido.cv, { messageType: "ai_draft", createdAt: hoursBefore(3.8) });
    await message(ids.orgA, ruido.cv, { messageType: "reaction", direction: "in", authorType: "human", createdAt: hoursBefore(3.7) });
    await message(ids.orgA, ruido.cv, { messageType: "event", authorType: "system", createdAt: hoursBefore(3.6) });
    expect(await ask(ruido.cv, "pare")).toBe(true);
  });

  it("termos de agente: da MESMA organização unem com os padrão (publicado e rascunho); de OUTRA organização não valem; configuração ilegível não derruba as frases padrão", async () => {
    const mkAgent = async (org: string, simple: unknown, draft: unknown = null) => {
      seq += 1;
      const u = await db.user.create({ data: { name: `ag-${seq}-${sfx}`, email: `ag-${seq}-${sfx}@example.test`, organizationId: org, type: "AI" as never }, select: { id: true } });
      await db.aIAgentConfig.create({ data: { organizationId: org, userId: u.id, systemPromptTemplate: "", active: true, engine: "v2", simpleConfig: simple as never, draftConfig: draft as never } as never });
    };
    const { cv } = await fresh();
    await message(ids.orgA, cv, { messageType: "template" });
    try {
      await mkAgent(ids.orgB, { autoSend: { optOutTerms: ["encerrar atendimento", "basta"] } });
      sr.__resetStopRequestCache();
      expect(await ask(cv, "pode encerrar atendimento")).toBe(false);
      expect(await ask(cv, "basta")).toBe(false);
      await mkAgent(ids.orgA, { autoSend: { optOutTerms: ["encerrar atendimento"] } }, { autoSend: { optOutTerms: ["basta"] } });
      sr.__resetStopRequestCache();
      expect(await ask(cv, "pode encerrar atendimento")).toBe(true);
      expect(await ask(cv, "basta")).toBe(true); // palavra solta de agente: com contexto
      expect(await ask(cv, "pare de mandar")).toBe(true); // a lista do agente não substitui a padrão
      await mkAgent(ids.orgA, { autoSend: { optOutTerms: "ilegivel" } });
      sr.__resetStopRequestCache();
      expect(await ask(cv, "não quero mais")).toBe(true);
      expect(await ask(cv, "pare")).toBe(true);
      expect(await ask(cv, "basta")).toBe(false);
    } finally {
      await db.aIAgentConfig.deleteMany({ where: { organizationId: { in: [ids.orgA, ids.orgB] } } });
      sr.__resetStopRequestCache();
    }
  });

  it("falha de leitura do contexto (tabela do sinal ausente): não registra; frase continua valendo", async () => {
    const { cv } = await fresh();
    await message(ids.orgA, cv); // texto livre: exige os sinais, que falham
    const spy = vi.spyOn(db.aIV2ScheduledSend, "findFirst").mockRejectedValue(Object.assign(new Error("relação ausente"), { code: "P2021" }));
    try {
      expect(await ask(cv, "pare")).toBe(false);
      expect(await ask(cv, "não quero mais")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("registro pela IA ponta a ponta: usa a hora da PRIMEIRA mensagem do turno (a resposta da IA depois dela não quebra), grava source=ai com a hora da mensagem mais nova", async () => {
    const { c, cv } = await fresh();
    await db.organizationSetting.create({ data: { organizationId: ids.orgA, key: "contact.optOut", value: JSON.stringify({ captureFromAi: true }) } as never }).catch(async () => {
      await db.organizationSetting.updateMany({ where: { organizationId: ids.orgA, key: "contact.optOut" }, data: { value: JSON.stringify({ captureFromAi: true }) } });
    });
    await message(ids.orgA, cv, { messageType: "template", createdAt: hoursBefore(2) });
    const first = await message(ids.orgA, cv, { direction: "in", authorType: "human", createdAt: F });
    await message(ids.orgA, cv, { authorType: "bot", createdAt: new Date(F.getTime() + 20_000) }); // resposta que a IA acabou de enviar
    const done = await capture.captureOptOutFromTurn({ organizationId: ids.orgA, contactId: c, conversationId: cv, agentConfigId: "ag-1", channel: "meta", text: "pare", optOutTerms: undefined, messageIds: [first.id] });
    expect(done).toBe(true);
    const row = await db.contactProactiveOptOut.findFirst({ where: { organizationId: ids.orgA, contactId: c } });
    expect(row).toMatchObject({ active: true, source: "ai", originConversationId: cv });
    expect(row!.optedOutAt.getTime()).toBe(F.getTime());
    expect((await optout.readContactOptOut(ids.orgA, c)).optedOut).toBe(true);
    // "quero sair do curso" no mesmo cenário não registra.
    const outro = await fresh();
    await message(ids.orgA, outro.cv, { messageType: "template", createdAt: hoursBefore(2) });
    const f2 = await message(ids.orgA, outro.cv, { direction: "in", authorType: "human", createdAt: F });
    expect(await capture.captureOptOutFromTurn({ organizationId: ids.orgA, contactId: outro.c, conversationId: outro.cv, agentConfigId: "ag-1", channel: "meta", text: "quero sair do curso", optOutTerms: undefined, messageIds: [f2.id] })).toBe(false);
  });
});
