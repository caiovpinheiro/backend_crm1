/**
 * Decisão central de envio (PR 421) contra Postgres REAL: a leitura de verdade
 * (`createPrismaFactsReader`) com os mesmos casos do mundo em memória, mais as
 * falhas que só um banco de verdade dá (tabela ausente, coluna ausente, timeout).
 * Dados sintéticos; nenhum texto de cliente.
 *
 * Só roda com INTEGRATION_PG=1 e DATABASE_URL em localhost com nome `_test`
 * (CI: integration-postgres.yml). Sem isso, skip (skip não é validação).
 * Local: createdb crm_optout_421_test; DATABASE_URL=postgresql://<user>@localhost:5432/crm_optout_421_test \
 *   npx prisma db push --skip-generate; INTEGRATION_PG=1 DATABASE_URL=... npx vitest run src/lib/outbound-decision.integration.test.ts
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isIntegrationPgSafeUrl } from "@/test-setup/integration-pg-env";

const ENABLED = process.env.INTEGRATION_PG === "1" && isIntegrationPgSafeUrl(process.env.DATABASE_URL);

vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async () => undefined) }));

const sfx = randomBytes(4).toString("hex");
const NOW = new Date("2026-12-11T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

describe.skipIf(!ENABLED)("decisão central de envio — Postgres real", () => {
  let db: typeof import("@/lib/prisma-base").prismaBase;
  let facts: typeof import("@/lib/outbound-facts");
  let decision: typeof import("@/lib/outbound-decision");
  let reader: import("@/lib/outbound-facts").OutboundFactsReader;
  const ids: Record<string, string> = {};
  let seq = 1000;

  async function contact(org: string, data: Record<string, unknown> = {}) {
    seq += 1;
    return (await db.contact.create({ data: { organizationId: org, number: seq, name: `c-${seq}-${sfx}`, ...data } as never, select: { id: true } })).id;
  }
  async function optOut(org: string, contactId: string, at = hoursAgo(48)) {
    await db.contactProactiveOptOut.create({ data: { organizationId: org, contactId, active: true, optedOutAt: at, source: "human" } });
  }
  async function conversation(org: string, contactId: string, over: Record<string, unknown> = {}) {
    seq += 1;
    return (await db.conversation.create({ data: { organizationId: org, number: seq, channel: "whatsapp", contactId, channelId: ids.channel, status: "OPEN", ...over } as never, select: { id: true } })).id;
  }
  async function inbound(org: string, conversationId: string, h: number, over: Record<string, unknown> = {}) {
    await db.message.create({ data: { organizationId: org, conversationId, content: "x", direction: "in", channelId: ids.channel, createdAt: hoursAgo(h), ...over } as never });
  }
  const lookup = (destination: Parameters<typeof reader.lookupOptOuts>[0]["destination"], org = ids.orgA, r = reader) => r.lookupOptOuts({ organizationId: org, destination });

  beforeAll(async () => {
    ({ prismaBase: db } = await import("@/lib/prisma-base"));
    facts = await import("@/lib/outbound-facts");
    decision = await import("@/lib/outbound-decision");
    reader = facts.createPrismaFactsReader(db);
    ids.orgA = (await db.organization.create({ data: { name: `OD-A ${sfx}`, slug: `od-a-${sfx}` }, select: { id: true } })).id;
    ids.orgB = (await db.organization.create({ data: { name: `OD-B ${sfx}`, slug: `od-b-${sfx}` }, select: { id: true } })).id;
    ids.channel = (await db.channel.create({ data: { organizationId: ids.orgA, number: 1, name: `wa-${sfx}`, type: "WHATSAPP", provider: "META_CLOUD_API", config: {} } as never, select: { id: true } })).id;
    ids.channel2 = (await db.channel.create({ data: { organizationId: ids.orgA, number: 2, name: `wa2-${sfx}`, type: "WHATSAPP", provider: "META_CLOUD_API", config: {} } as never, select: { id: true } })).id;
  });

  afterAll(async () => {
    if (!db) return;
    // raw-sql-revisado: limpeza de teste em Postgres descartável; remove só o schema criado por este teste.
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "s421_${sfx}" CASCADE`).catch(() => undefined);
    await db.organization.deleteMany({ where: { id: { in: [ids.orgA, ids.orgB].filter(Boolean) } } });
  });

  describe("consulta do bloqueio por destino", () => {
    it("sem registro: NENHUM; sem nenhum identificador: INDISPONIVEL (não é ausência comprovada)", async () => {
      const c = await contact(ids.orgA, { phone: "+5511911112222" });
      expect((await lookup({ phones: ["+5511911112222"] })).state).toBe("NENHUM");
      expect(c).toBeTruthy();
      expect(await lookup({})).toMatchObject({ state: "INDISPONIVEL", cause: "sem_identificador" });
      expect(await lookup({ phones: ["123"] })).toMatchObject({ state: "INDISPONIVEL" });
    });

    it("formatos do telefone: o mesmo contato bloqueado casa com todos; o mesmo sufixo com outro DDD não", async () => {
      const c = await contact(ids.orgA, { phone: "+55 (11) 9 8765-4321" });
      await optOut(ids.orgA, c);
      for (const to of ["+5511987654321", "5511987654321", "+55 (11) 9 8765-4321", "551187654321"]) {
        expect(await lookup({ phones: [to] }), to).toMatchObject({ state: "ATIVO" });
      }
      expect((await lookup({ phones: ["+5521987654321"] })).state).toBe("NENHUM");
    });

    it("dois contatos com o mesmo telefone, um bloqueado: ATIVO", async () => {
      const a = await contact(ids.orgA, { phone: "5531977776666" });
      await contact(ids.orgA, { phone: "+55 31 97777-6666" });
      await optOut(ids.orgA, a);
      expect(await lookup({ phones: ["5531977776666"] })).toMatchObject({ state: "ATIVO" });
    });

    it("BSUID, PSID, IGSID, JID, visitante do webchat e e-mail (caixa alta) casam", async () => {
      const c = await contact(ids.orgA, {
        whatsappBsuid: `US.${sfx}`, messengerPsid: `psid-${sfx}`, instagramIgsid: `ig-${sfx}`,
        whatsappJid: `${sfx}@lid`, webchatVisitorId: `vis-${sfx}`, email: `Ana.${sfx}@Cliente.test`,
      });
      await optOut(ids.orgA, c);
      for (const d of [
        { bsuid: `US.${sfx}` }, { psid: `psid-${sfx}` }, { psid: `ig-${sfx}` }, { jid: `${sfx}@lid` },
        { visitorId: `vis-${sfx}` }, { emails: [`ANA.${sfx}@CLIENTE.TEST`] },
      ]) {
        expect(await lookup(d), JSON.stringify(d)).toMatchObject({ state: "ATIVO" });
      }
    });

    it("B2/N-A: LID resolve pela conversa da organização (qualquer canal) ou pela conversa do envio; sem correspondência é INDISPONIVEL, nunca NENHUM", async () => {
      const lid = `${sfx}1@lid`;
      const c = await contact(ids.orgA);
      await optOut(ids.orgA, c);
      const dest = { jid: lid, phones: [] };
      // Sem nenhuma conversa com o JID: INDISPONIVEL, nunca NENHUM.
      expect(await reader.lookupOptOuts({ organizationId: ids.orgA, destination: dest })).toMatchObject({ state: "INDISPONIVEL", cause: "jid_nao_resolvido" });
      // Conversa do JID em QUALQUER canal da organização identifica o contato (a resposta pode sair por outro número).
      await conversation(ids.orgA, c, { waJid: lid, channelId: ids.channel2 });
      expect(await reader.lookupOptOuts({ organizationId: ids.orgA, destination: dest })).toMatchObject({ state: "ATIVO" });
      expect(await reader.resolveContactIds({ organizationId: ids.orgA, destination: dest, seed: [] })).toContain(c);
      // Outra organização com o mesmo JID não casa.
      expect((await reader.lookupOptOuts({ organizationId: ids.orgB, destination: dest })).state).toBe("INDISPONIVEL");
      // Contato SEM bloqueio resolvido pelo LID: ausência comprovada.
      const livre = await contact(ids.orgA);
      const lid2 = `${sfx}2@lid`;
      await conversation(ids.orgA, livre, { waJid: lid2, channelId: ids.channel });
      expect((await reader.lookupOptOuts({ organizationId: ids.orgA, destination: { jid: lid2, phones: [] } })).state).toBe("NENHUM");
      // Domínio de JID desconhecido sem correspondência: INDISPONIVEL; telefone do JID resolve normalmente.
      expect((await reader.lookupOptOuts({ organizationId: ids.orgA, destination: { jid: `${sfx}@newsletter`, phones: [] } })).state).toBe("INDISPONIVEL");
    });

    it("N-A: conversationId do envio identifica o contato (mesma organização), mesmo sem o LID gravado; de outra organização não", async () => {
      const c = await contact(ids.orgA);
      await optOut(ids.orgA, c);
      const cv = await conversation(ids.orgA, c);
      const lid = `${sfx}3@lid`;
      expect(await reader.lookupOptOuts({ organizationId: ids.orgA, destination: { jid: lid, phones: [], conversationId: cv } })).toMatchObject({ state: "ATIVO" });
      expect(await reader.resolveContactIds({ organizationId: ids.orgA, destination: { jid: lid, phones: [], conversationId: cv }, seed: [] })).toContain(c);
      expect(await reader.lookupOptOuts({ organizationId: ids.orgB, destination: { jid: lid, phones: [], conversationId: cv } })).toMatchObject({ state: "INDISPONIVEL", cause: "jid_nao_resolvido" });
      expect(await reader.lookupOptOuts({ organizationId: ids.orgA, destination: { jid: lid, phones: [], conversationId: "nao-existe" } })).toMatchObject({ state: "INDISPONIVEL" });
    });

    it("N-A: LID que casa com dois contatos, um bloqueado: ATIVO com o bloqueado nos hits", async () => {
      const lid = `${sfx}4@lid`;
      const livre = await contact(ids.orgA);
      const bloq = await contact(ids.orgA);
      await optOut(ids.orgA, bloq);
      await conversation(ids.orgA, livre, { waJid: lid });
      await conversation(ids.orgA, bloq, { waJid: lid, channelId: ids.channel2 });
      const r = await reader.lookupOptOuts({ organizationId: ids.orgA, destination: { jid: lid, phones: [] } });
      expect(r).toMatchObject({ state: "ATIVO" });
      expect(r.state === "ATIVO" && r.hits.map((h) => h.contactId)).toEqual([bloq]);
      expect([...(await reader.resolveContactIds({ organizationId: ids.orgA, destination: { jid: lid, phones: [] }, seed: [] }))].sort()).toEqual([livre, bloq].sort());
    });

    it("só o contactId conhecido: caminho indexado, sem juntar contatos", async () => {
      const c = await contact(ids.orgA);
      expect((await lookup({ contactId: c })).state).toBe("NENHUM");
      await optOut(ids.orgA, c);
      expect((await lookup({ contactId: c })).state).toBe("ATIVO");
    });

    it("outra organização com o mesmo telefone não casa; registro revogado não conta", async () => {
      const b = await contact(ids.orgB, { phone: "5541966665555" });
      await optOut(ids.orgB, b);
      expect((await lookup({ phones: ["5541966665555"] }, ids.orgA)).state).toBe("NENHUM");
      expect((await lookup({ phones: ["5541966665555"] }, ids.orgB)).state).toBe("ATIVO");
      await db.contactProactiveOptOut.updateMany({ where: { contactId: b }, data: { active: false } });
      expect((await lookup({ phones: ["5541966665555"] }, ids.orgB)).state).toBe("NENHUM");
    });
  });

  describe("falhas do banco viram INDISPONIVEL (nunca ausência)", () => {
    const schema = () => `s421_${sfx}`;
    const urlFor = (extra = "") => {
      const u = new URL(process.env.DATABASE_URL!);
      u.searchParams.set("schema", schema());
      u.searchParams.set("connection_limit", "1");
      return `${u.toString()}${extra}`;
    };
    async function brokenDb(prep: string[]) {
      for (const sql of prep) await db.$executeRawUnsafe(sql); // raw-sql-revisado: DDL de teste em schema próprio de Postgres descartável.
      const { PrismaClient } = await import("@prisma/client");
      return new PrismaClient({ datasources: { db: { url: urlFor() } } }) as unknown as typeof db;
    }

    it("tabela ausente (schema sem a tabela do registro)", async () => {
      await db.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema()}"`); // raw-sql-revisado: DDL de teste em schema próprio de Postgres descartável.
      const { PrismaClient } = await import("@prisma/client");
      const empty = new PrismaClient({ datasources: { db: { url: urlFor() } } }) as unknown as typeof db;
      try {
        const r = await lookup({ phones: ["+5511987654321"] }, ids.orgA, facts.createPrismaFactsReader(empty));
        expect(r.state).toBe("INDISPONIVEL");
        const only = await lookup({ contactId: "qualquer" }, ids.orgA, facts.createPrismaFactsReader(empty));
        expect(only.state).toBe("INDISPONIVEL");
      } finally {
        await (empty as unknown as { $disconnect(): Promise<void> }).$disconnect();
      }
    });

    it("coluna ausente (contatos sem a coluna do visitante) e timeout com a tabela travada", async () => {
      const broken = await brokenDb([
        `CREATE SCHEMA IF NOT EXISTS "${schema()}"`,
        `CREATE TABLE IF NOT EXISTS "${schema()}".contacts (LIKE public.contacts INCLUDING ALL)`,
        `ALTER TABLE "${schema()}".contacts DROP COLUMN IF EXISTS webchat_visitor_id`,
        `CREATE TABLE IF NOT EXISTS "${schema()}".contact_proactive_optouts (LIKE public.contact_proactive_optouts INCLUDING ALL)`,
      ]);
      try {
        const r = facts.createPrismaFactsReader(broken);
        expect((await lookup({ phones: ["+5511987654321"] }, ids.orgA, r)).state).toBe("INDISPONIVEL");
        // Timeout: outra conexão segura a tabela; a leitura estoura o tempo e NÃO vira "sem bloqueio".
        // raw-sql-revisado: DDL/lock de teste em schema próprio de Postgres descartável.
        await db.$executeRawUnsafe(`ALTER TABLE "${schema()}".contacts ADD COLUMN IF NOT EXISTS webchat_visitor_id text`);
        await (broken as unknown as { $executeRawUnsafe(s: string): Promise<unknown> }).$executeRawUnsafe("SET statement_timeout = 300"); // raw-sql-revisado: ajuste de sessão do teste.
        let timedOut = "";
        await db.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(`LOCK TABLE "${schema()}".contact_proactive_optouts IN ACCESS EXCLUSIVE MODE`); // raw-sql-revisado: lock de teste.
            const res = await lookup({ phones: ["+5511987654321"] }, ids.orgA, r);
            timedOut = res.state;
          },
          { timeout: 10_000 },
        );
        expect(timedOut).toBe("INDISPONIVEL");
      } finally {
        await (broken as unknown as { $disconnect(): Promise<void> }).$disconnect();
      }
    });
  });

  describe("contexto de resposta", () => {
    it("mensagem recente em conversa ativa do mesmo canal: sim; 25 h, encerrada, outro contato ou outro canal: não", async () => {
      const c = await contact(ids.orgA);
      const ok = (cid: string, ch: string | null = ids.channel) => reader.hasReplyContext({ organizationId: ids.orgA, contactIds: [cid], channelId: ch, mailbox: null, now: NOW });
      expect(await ok(c)).toBe(false);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 25);
      expect(await ok(c)).toBe(false);
      await inbound(ids.orgA, cv, 1);
      expect(await ok(c)).toBe(true);
      expect(await ok(c, ids.channel2)).toBe(false);
      const other = await contact(ids.orgA);
      expect(await ok(other)).toBe(false);
      const closed = await contact(ids.orgA);
      await inbound(ids.orgA, await conversation(ids.orgA, closed, { status: "RESOLVED" }), 1);
      expect(await ok(closed)).toBe(false);
    });

    it("nota privada não é contexto; ligação recebida na janela é", async () => {
      const c = await contact(ids.orgA);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 1, { isPrivate: true });
      const ok = () => reader.hasReplyContext({ organizationId: ids.orgA, contactIds: [c], channelId: ids.channel, mailbox: null, now: NOW });
      expect(await ok()).toBe(false);
      // Ligação recebida (cliente iniciou) em conversa ativa, dentro da janela: é contexto de resposta.
      await db.whatsappCallEvent.create({
        data: { organizationId: ids.orgA, contactId: c, conversationId: cv, metaCallId: `call-${sfx}`, phoneNumberId: "pn", direction: "USER_INITIATED", eventKind: "connect", createdAt: hoursAgo(1) },
      });
      expect(await ok()).toBe(true);
    });

    it("falha de leitura do contexto lança (quem decide retém)", async () => {
      const { PrismaClient } = await import("@prisma/client");
      const u = new URL(process.env.DATABASE_URL!);
      u.searchParams.set("schema", `s421_${sfx}_vazio`);
      const empty = new PrismaClient({ datasources: { db: { url: u.toString() } } }) as unknown as typeof db;
      try {
        const r = facts.createPrismaFactsReader(empty);
        await expect(r.hasReplyContext({ organizationId: ids.orgA, contactIds: ["x"], channelId: ids.channel, mailbox: null, now: NOW })).rejects.toBeTruthy();
      } finally {
        await (empty as unknown as { $disconnect(): Promise<void> }).$disconnect();
      }
    });
  });

  describe("vínculos operacionais", () => {
    async function stage() {
      if (ids.stage) return ids.stage;
      const p = await db.pipeline.create({ data: { organizationId: ids.orgA, name: `p-${sfx}`, slug: `p-${sfx}`, number: 1 } as never, select: { id: true } });
      ids.stage = (await db.stage.create({ data: { organizationId: ids.orgA, name: "s", slug: "s", number: 1, position: 1, pipelineId: p.id } as never, select: { id: true } })).id;
      return ids.stage;
    }
    async function deal(org: string, contactId: string, status: "OPEN" | "WON" | "LOST", closedAt: Date | null = hoursAgo(24 * 30)) {
      seq += 1;
      await db.deal.create({ data: { organizationId: org, number: seq, title: `d-${seq}`, contactId, stageId: await stage(), status, closedAt } as never });
    }
    const link = (cid: string, extra: Partial<Parameters<typeof reader.findOperationalLink>[0]> = {}) =>
      reader.findOperationalLink({ organizationId: ids.orgA, contactIds: [cid], channelId: ids.channel, optedOutAt: hoursAgo(48), now: NOW, ...extra });

    it("B1b: negócio ganho (ontem, há 6 meses, há 2 anos, sem data, aberto, perdido) NÃO é vínculo", async () => {
      const c = await contact(ids.orgA);
      await deal(ids.orgA, c, "WON", hoursAgo(24));
      await deal(ids.orgA, c, "WON", hoursAgo(24 * 30 * 6));
      await deal(ids.orgA, c, "WON", hoursAgo(24 * 365 * 2));
      await deal(ids.orgA, c, "WON", null);
      await deal(ids.orgA, c, "OPEN", null);
      await deal(ids.orgA, c, "LOST");
      expect(await link(c)).toBeNull();
    });

    it("D2: mensagem comum do cliente depois do bloqueio NÃO é vínculo (qualquer idade, conversa, canal ou mídia)", async () => {
      const c = await contact(ids.orgA);
      const cv = await conversation(ids.orgA, c);
      const outro = await conversation(ids.orgA, c, { channelId: ids.channel2 });
      const enc = await conversation(ids.orgA, c, { status: "RESOLVED" });
      await inbound(ids.orgA, cv, 60); // antes do bloqueio
      await inbound(ids.orgA, cv, 48); // a própria mensagem do pedido (mesmo instante do bloqueio)
      await inbound(ids.orgA, cv, 1, { content: "ok" });
      await inbound(ids.orgA, cv, 24 * 3 - 1, { content: "qual o horário?" });
      await inbound(ids.orgA, cv, 24 * 6, { content: "ok" });
      await inbound(ids.orgA, cv, 5, { content: "[áudio]" });
      await inbound(ids.orgA, cv, 4, { content: "" });
      await inbound(ids.orgA, outro, 2, { content: "ok", channelId: ids.channel2 });
      await inbound(ids.orgA, enc, 2, { content: "ok" });
      // Mensagem posterior ao bloqueio, no canal de saída ou em outro, antiga ou recente: nada além do L2.
      expect(await link(c)).toBeNull();
      expect(await link(c, { channelId: ids.channel2 })).toBeNull();
      expect(await link(c, { optedOutAt: hoursAgo(24 * 10) })).toBeNull();
      expect(await link(c, { optedOutAt: null })).toBeNull();
    });


    it("L2: pedido do cliente em execução, criado depois do bloqueio, com mensagem do cliente nas 24 h anteriores", async () => {
      // O banco tem índice único por conversa e tipo, e por contato e canal: cada pedido fica num contato próprio
      // (o vínculo é consultado com todos eles como "o contato" do destino). Mensagem do cliente 12 h atrás em todos.
      const all: string[] = [];
      const mk = async (kind: string, status: string, createdAt: Date) => {
        seq += 1;
        const c = await contact(ids.orgA);
        all.push(c);
        const cv = await conversation(ids.orgA, c);
        await inbound(ids.orgA, cv, 12);
        return (await db.aIV2ScheduledSend.create({
          data: { organizationId: ids.orgA, conversationId: cv, contactId: c, agentId: "ag", agentUserId: "au", kind, dueAt: hoursAgo(1), status, idempotencyKey: `k-${sfx}-${seq}`, createdAt } as never,
          select: { id: true },
        })).id;
      };
      const ok = await mk("scheduled", "SENDING", hoursAgo(10));
      const before = await mk("scheduled", "SENDING", hoursAgo(50));
      const regua = await mk("followup", "SENDING", hoursAgo(10));
      const pend = await mk("scheduled", "PENDING", hoursAgo(10));
      // Canal de saída diferente do das conversas (canal 1), para provar que o L2 vale sem depender de mensagem no canal.
      const via = (requestId: string, contactIds = all) =>
        reader.findOperationalLink({ organizationId: ids.orgA, contactIds, channelId: ids.channel2, optedOutAt: hoursAgo(48), now: NOW, requestId });
      expect(await via(ok)).toBe("L2_pedido_do_cliente");
      expect(await via(before)).toBeNull();
      expect(await via(regua)).toBeNull();
      expect(await via(pend)).toBeNull();
      expect(await via("nao-existe")).toBeNull();
      // Pedido de outro contato não vale para este.
      expect(await via(ok, [await contact(ids.orgA)])).toBeNull();
    });
  });

  describe("decisão completa com a leitura real", () => {
    it("bloqueado sem contexto: barra; com cliente na janela: passa; consulta quebrada: retém", async () => {
      const c = await contact(ids.orgA, { phone: "+5561955554444" });
      await optOut(ids.orgA, c);
      const { runWithContext } = await import("@/lib/request-context");
      const run = <T,>(fn: () => Promise<T>) => runWithContext({ organizationId: ids.orgA, userId: "u", isSuperAdmin: false }, fn) as Promise<T>;
      const send = () => run(() => decision.assertOutboundAllowed({ point: "meta", destination: { phones: ["+5561955554444"] }, content: { kind: "livre" }, channelId: ids.channel }));
      await expect(send()).rejects.toMatchObject({ reason: "contact_opted_out" });
      await inbound(ids.orgA, await conversation(ids.orgA, c), 0.5, { createdAt: new Date() });
      await expect(send()).resolves.toBeUndefined();
    });
  });

  describe("N-A: resposta pelo Baileys por outro número (canal de saída trocado), LID da conversa de origem", () => {
    const send = (destination: { jid: string; phones: string[]; conversationId?: string | null }, over: Record<string, unknown> = {}) =>
      decision.decideOutbound({ point: "baileys", destination, content: { kind: "livre" }, organizationId: ids.orgA, channelId: ids.channel2, now: NOW, ...over } as never, { reader });

    it("contato SEM registro: passa sem bloqueio (como em main)", async () => {
      const lid = `${sfx}5@lid`;
      const livre = await contact(ids.orgA);
      const cv = await conversation(ids.orgA, livre, { waJid: lid, channelId: ids.channel });
      expect(await send({ jid: lid, phones: [] })).toMatchObject({ verdict: "pass", reason: "sem_bloqueio" });
      expect(await send({ jid: lid, phones: [], conversationId: cv })).toMatchObject({ verdict: "pass", reason: "sem_bloqueio" });
      expect(await send({ jid: lid, phones: [] }, { scope: { origin: "campaign", organizationId: ids.orgA } })).toMatchObject({ verdict: "pass", reason: "sem_bloqueio" });
    });

    it("contato bloqueado: sem contexto no canal de saída barra; com mensagem do cliente no canal de saída, passa como resposta; proativo continua barrado", async () => {
      const lid = `${sfx}6@lid`;
      const bloq = await contact(ids.orgA);
      await optOut(ids.orgA, bloq);
      const origem = await conversation(ids.orgA, bloq, { waJid: lid, channelId: ids.channel });
      await inbound(ids.orgA, origem, 1, { channelId: ids.channel });
      expect(await send({ jid: lid, phones: [], conversationId: origem })).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
      expect(await send({ jid: lid, phones: [] })).toMatchObject({ verdict: "block" });
      const viaSaida = await conversation(ids.orgA, bloq, { channelId: ids.channel2 });
      await inbound(ids.orgA, viaSaida, 1, { channelId: ids.channel2 });
      expect(await send({ jid: lid, phones: [], conversationId: origem })).toMatchObject({ verdict: "pass", klass: "RESPOSTA" });
      expect(await send({ jid: lid, phones: [] }, { scope: { origin: "campaign", organizationId: ids.orgA } })).toMatchObject({ verdict: "block" });
    });

    it("LID de outra organização: não resolve, retém (inclusive com o conversationId dela)", async () => {
      const lid = `${sfx}7@lid`;
      const o2 = await contact(ids.orgB);
      const cvB = await conversation(ids.orgB, o2, { waJid: lid, channelId: null });
      expect(await send({ jid: lid, phones: [] })).toMatchObject({ verdict: "hold", reason: "read_failed" });
      expect(await send({ jid: lid, phones: [], conversationId: cvB })).toMatchObject({ verdict: "hold", reason: "read_failed" });
    });

    it("LID que casa com dois contatos, um bloqueado: barra o proativo e a resposta sem contexto", async () => {
      const lid = `${sfx}8@lid`;
      const livre = await contact(ids.orgA);
      const bloq = await contact(ids.orgA);
      await optOut(ids.orgA, bloq);
      await conversation(ids.orgA, livre, { waJid: lid });
      await conversation(ids.orgA, bloq, { waJid: lid });
      expect(await send({ jid: lid, phones: [] }, { scope: { origin: "campaign", organizationId: ids.orgA } })).toMatchObject({ verdict: "block" });
      expect(await send({ jid: lid, phones: [] }, { scope: { origin: "automation", organizationId: ids.orgA } })).toMatchObject({ verdict: "block" });
      expect(await send({ jid: lid, phones: [] })).toMatchObject({ verdict: "block" });
    });
  });

  describe("D2: decisão completa com a leitura real (UTILITY proativo depois do bloqueio)", () => {
    const util = (scope: Record<string, unknown> | undefined, contactId: string, over: Record<string, unknown> = {}) =>
      decision.decideOutbound(
        { point: "meta", destination: { contactId, phones: [] }, content: { kind: "modelo", category: async () => "UTILITY" }, organizationId: ids.orgA, channelId: ids.channel, now: NOW, scope, ...over } as never,
        { reader },
      );
    const proativas = ["automation", "scheduled_message", "api_external", "inactivity"];
    const origem = (origin: string) => ({ origin, organizationId: ids.orgA });

    it("mensagem comum depois do bloqueio (\"ok\", pergunta, mídia, 1 h, 3 dias, 6 dias, seguida de novo pedido de parar): barra em automação, agendada, API, inatividade e campanha", async () => {
      const c = await contact(ids.orgA, { phone: "+5571955550000" });
      await optOut(ids.orgA, c, hoursAgo(24 * 10));
      const cv = await conversation(ids.orgA, c);
      const enc = await conversation(ids.orgA, c, { status: "RESOLVED" });
      await inbound(ids.orgA, cv, 24 * 9, { content: "Pare de mandar mensagem" });
      for (const [h, content] of [[1, "ok"], [2, "Quando chega o meu pedido?"], [3, "[áudio]"], [24 * 3, "ok"], [24 * 6, "ok"]] as Array<[number, string]>) {
        await inbound(ids.orgA, cv, h, { content });
      }
      await inbound(ids.orgA, enc, 1, { content: "ok" });
      const barra = async (nome: string) => {
        for (const origin of proativas) expect(await util(origem(origin), c), `${nome} / ${origin}`).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
        expect(await util({ ...origem("automation"), massa: true }, c), `${nome} / campanha`).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
      };
      await barra("comuns");
      await inbound(ids.orgA, cv, 0.5, { content: "Pare de mandar mensagem, já pedi" });
      await barra("comuns e novo pedido de parar");
    });

    it("dentro do contexto de resposta (mesma conversa ativa, canal e janela): resposta livre e UTILITY por pessoa, IA e API (declarada à conversa) saem; fora (3 e 6 dias, outra conversa): barra", async () => {
      const c = await contact(ids.orgA, { phone: "+5571955550001" });
      await optOut(ids.orgA, c);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 1, { content: "ok" });
      const outro = await contact(ids.orgA, { phone: "+5571955550002" });
      const cvOutro = await conversation(ids.orgA, outro);
      await inbound(ids.orgA, cvOutro, 1, { content: "ok" });
      const replyScope = (conversationId: string) => ({ origin: "api_external", organizationId: ids.orgA, apiReply: { conversationId } });
      expect(await util(undefined, c)).toMatchObject({ verdict: "pass", klass: "RESPOSTA" });
      expect(await util(origem("agent_template"), c)).toMatchObject({ verdict: "pass", klass: "RESPOSTA" });
      expect(await util(replyScope(cv), c)).toMatchObject({ verdict: "pass", klass: "RESPOSTA" });
      // Resposta declarada a OUTRA conversa (de outro contato): não vale para este destino.
      expect(await util(replyScope(cvOutro), c)).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
      // Janela vencida (3 e 6 dias): a mesma resposta é barrada.
      const velho = await contact(ids.orgA, { phone: "+5571955550003" });
      await optOut(ids.orgA, velho, hoursAgo(24 * 10));
      const cvVelho = await conversation(ids.orgA, velho);
      await inbound(ids.orgA, cvVelho, 24 * 3, { content: "ok" });
      await inbound(ids.orgA, cvVelho, 24 * 6, { content: "ok" });
      expect(await util(undefined, velho)).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
      expect(await util(origem("agent_template"), velho)).toMatchObject({ verdict: "block" });
      expect(await util(replyScope(cvVelho), velho)).toMatchObject({ verdict: "block" });
    });

    it("L2 pela decisão real: pedido criado depois do bloqueio com inbound nas 24 h anteriores sai como OPERACIONAL; antes do bloqueio ou sem inbound, barra", async () => {
      let n = 0;
      const mk = async (createdAtH: number, comInbound: boolean) => {
        seq += 1;
        n += 1;
        const c = await contact(ids.orgA, { phone: `+55719555600${n}0` });
        await optOut(ids.orgA, c);
        const cv = await conversation(ids.orgA, c);
        if (comInbound) await inbound(ids.orgA, cv, createdAtH + 20, { content: "pode agendar para amanhã?" }); // fora da janela de resposta agora: só o L2 libera
        const req = await db.aIV2ScheduledSend.create({
          data: { organizationId: ids.orgA, conversationId: cv, contactId: c, agentId: "ag", agentUserId: "au", kind: "scheduled", dueAt: hoursAgo(1), status: "SENDING", idempotencyKey: `k-${sfx}-${seq}`, createdAt: hoursAgo(createdAtH) } as never,
          select: { id: true },
        });
        return { c, requestRef: { kind: "agenda_scheduled", id: req.id } };
      };
      const ok = await mk(10, true);
      expect(await util({ origin: "agenda", organizationId: ids.orgA, requestRef: ok.requestRef }, ok.c)).toMatchObject({ verdict: "pass", klass: "OPERACIONAL", link: "L2_pedido_do_cliente" });
      const antes = await mk(50, true);
      expect(await util({ origin: "agenda", organizationId: ids.orgA, requestRef: antes.requestRef }, antes.c)).toMatchObject({ verdict: "block" });
      const sem = await mk(10, false);
      expect(await util({ origin: "agenda", organizationId: ids.orgA, requestRef: sem.requestRef }, sem.c)).toMatchObject({ verdict: "block" });
    });

    it("leitura do vínculo falhando: retém, nunca libera; a decisão não lê a configuração dos agentes nem as mensagens do cliente", async () => {
      const c = await contact(ids.orgA, { phone: "+5571955551111" });
      await optOut(ids.orgA, c);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 1, { content: "Quando chega o meu pedido?" });
      const agentes = vi.spyOn(db.aIAgentConfig, "findMany");
      const mensagens = vi.spyOn(db.message, "findMany");
      try {
        expect(await util(origem("automation"), c)).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
        expect(agentes).not.toHaveBeenCalled();
        expect(mensagens).not.toHaveBeenCalled();
      } finally {
        agentes.mockRestore();
        mensagens.mockRestore();
      }
      const broken: typeof reader = { ...reader, findOperationalLink: async () => { throw new Error("leitura falhou"); } };
      const v = await decision.decideOutbound(
        { point: "meta", destination: { contactId: c, phones: [] }, content: { kind: "modelo", category: async () => "UTILITY" }, organizationId: ids.orgA, channelId: ids.channel, now: NOW, scope: origem("automation") } as never,
        { reader: broken },
      );
      expect(v).toMatchObject({ verdict: "hold", reason: "read_failed" });
    });
  });
});
