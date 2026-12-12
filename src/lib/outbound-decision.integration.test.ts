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
  async function agent(org: string, simpleConfig: unknown, draftConfig: unknown = null) {
    seq += 1;
    const u = await db.user.create({ data: { name: `ag-${seq}-${sfx}`, email: `ag-${seq}-${sfx}@example.test`, organizationId: org, type: "AI" as never }, select: { id: true } });
    await db.aIAgentConfig.create({ data: { organizationId: org, userId: u.id, systemPromptTemplate: "", active: true, engine: "v2", simpleConfig: simpleConfig as never, draftConfig: draftConfig as never } as never });
  }
  /** Os agentes são só da organização do teste que os criou: limpa para não vazar termos (nem config ilegível) para os outros. */
  const clearAgents = () => db.aIAgentConfig.deleteMany({ where: { organizationId: { in: [ids.orgA, ids.orgB] } } });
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

    it("B1 L3: só vale mensagem do cliente ESTRITAMENTE posterior ao bloqueio (a do pedido e as anteriores não contam)", async () => {
      const c = await contact(ids.orgA);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 60); // antes do bloqueio
      await inbound(ids.orgA, cv, 48); // a própria mensagem do pedido (mesmo instante do bloqueio)
      expect(await link(c)).toBeNull();
      await inbound(ids.orgA, cv, 47.99); // depois do bloqueio
      expect(await link(c)).toBe("L3_atendimento_aberto");
      // Sem a hora do bloqueio não há como provar que é posterior.
      expect(await link(c, { optedOutAt: null })).toBeNull();
    });

    it("N-B L3: segundo pedido de parar depois do bloqueio não abre o vínculo; mensagem comum posterior abre", async () => {
      const c = await contact(ids.orgA);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 48, { content: "Pare de mandar mensagem" }); // o pedido original (mesmo instante do bloqueio)
      await inbound(ids.orgA, cv, 20, { content: "PARE DE MANDAR!!!" });
      await inbound(ids.orgA, cv, 19, { content: "Não me mande mais nada" });
      await inbound(ids.orgA, cv, 18, { content: "nao quero mais" });
      await inbound(ids.orgA, cv, 17, { content: "Oi, tudo bem? Não tenho interesse, obrigado" });
      await inbound(ids.orgA, cv, 16, { content: "me tira da lista, por favor." });
      expect(await link(c)).toBeNull();
      // Sem texto legível (vazio, só marcador de mídia): também não vale.
      await inbound(ids.orgA, cv, 15, { content: "" });
      await inbound(ids.orgA, cv, 14, { content: "[áudio]" });
      expect(await link(c)).toBeNull();
      // Mensagem comum depois do bloqueio: vale.
      await inbound(ids.orgA, cv, 2, { content: "Quanto custa a entrega?" });
      expect(await link(c)).toBe("L3_atendimento_aberto");
    });

    it("N-B L3: só as mais recentes são examinadas (comum antiga soterrada por mais de 20 pedidos de parar não vale)", async () => {
      const c = await contact(ids.orgA);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 47, { content: "Quanto custa a entrega?" });
      for (let i = 0; i < facts.OPERATIONAL_LINK_PARAMS.openServiceMaxCandidates + 1; i++) await inbound(ids.orgA, cv, 30 - i * 0.5, { content: "pare de mandar" });
      expect(await link(c)).toBeNull();
    });

    it("L3: atendimento aberto pelo cliente (conversa ativa do canal, mensagem em 7 dias); encerrado ou velho: não", async () => {
      const c = await contact(ids.orgA);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 24 * 8);
      expect(await link(c)).toBeNull();
      await inbound(ids.orgA, cv, 30);
      expect(await link(c)).toBe("L3_atendimento_aberto");
      expect(await link(c, { channelId: ids.channel2 })).toBeNull();
      await db.conversation.update({ where: { id: cv }, data: { status: "RESOLVED" } });
      expect(await link(c)).toBeNull();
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
      // Canal que não casa o L3 (as conversas acima estão no canal 1), para provar que o L2 sozinho vale.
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

  describe("N-B: decisão completa com a leitura real (UTILITY proativo depois de um segundo pedido de parar)", () => {
    const util = (scope: { origin: string; organizationId: string }, contactId: string) =>
      decision.decideOutbound(
        { point: "meta", destination: { contactId, phones: [] }, content: { kind: "modelo", category: async () => "UTILITY" }, organizationId: ids.orgA, channelId: ids.channel, now: NOW, scope } as never,
        { reader },
      );

    it("automação, mensagem agendada e API: barra com só pedidos de parar; passa com mensagem comum depois", async () => {
      const c = await contact(ids.orgA, { phone: "+5571955550000" });
      await optOut(ids.orgA, c);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 47, { content: "Pare de mandar mensagem" });
      await inbound(ids.orgA, cv, 3, { content: "Pare de mandar mensagem, já pedi" });
      for (const origin of ["automation", "scheduled_message", "api_external"]) {
        expect(await util({ origin, organizationId: ids.orgA }, c), origin).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
      }
      await inbound(ids.orgA, cv, 1, { content: "Quando chega o meu pedido?" });
      for (const origin of ["automation", "scheduled_message", "api_external"]) {
        expect(await util({ origin, organizationId: ids.orgA }, c), origin).toMatchObject({ verdict: "pass", klass: "OPERACIONAL", link: "L3_atendimento_aberto" });
      }
    });

    it("N-B2: bloqueio gravado com termo PRÓPRIO do agente e segundo pedido com o mesmo termo: barra em automação, agendada, API e inatividade; termo de OUTRO agente da organização também; de outra organização, não", async () => {
      // "sair" sozinho não é termo padrão: só vale como pedido de parar para quem o configurou no agente.
      const origens = ["automation", "scheduled_message", "api_external", "inactivity"];
      const mk = async (phone: string, content: string) => {
        const c = await contact(ids.orgA, { phone });
        await optOut(ids.orgA, c);
        const cv = await conversation(ids.orgA, c);
        await inbound(ids.orgA, cv, 47, { content });
        await inbound(ids.orgA, cv, 3, { content });
        return c;
      };
      try {
        const sem = await mk("+5571955552000", "sair");
        // Sem agente nenhum que configure "sair": é mensagem comum e abre o vínculo (sonda do achado).
        expect(await util({ origin: "automation", organizationId: ids.orgA }, sem)).toMatchObject({ verdict: "pass", link: "L3_atendimento_aberto" });
        // Agente de OUTRA organização: não conta.
        await agent(ids.orgB, { autoSend: { optOutTerms: ["sair"] } });
        expect(await util({ origin: "automation", organizationId: ids.orgA }, sem)).toMatchObject({ verdict: "pass" });
        // Agente da MESMA organização (qualquer um, não só o que gravou): barra em todas as origens.
        await agent(ids.orgA, { autoSend: { optOutTerms: ["encerrar"] } });
        await agent(ids.orgA, { autoSend: { optOutTerms: ["sair"] } });
        for (const origin of origens) {
          expect(await util({ origin, organizationId: ids.orgA }, sem), origin).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
        }
        // Os termos padrão continuam valendo ao lado da lista própria.
        const padrao = await mk("+5571955552001", "Pare de mandar mensagem");
        expect(await util({ origin: "automation", organizationId: ids.orgA }, padrao)).toMatchObject({ verdict: "block" });
      } finally {
        await clearAgents();
      }
    });

    it("N-B2: vale a manifestação mais recente (comum e parar: barra; parar e comum: vale; comum, parar, comum: vale; só mídia depois de parar: barra)", async () => {
      const casos: Array<[string, Array<[number, string]>, "block" | "pass"]> = [
        ["comum e parar", [[20, "Quanto custa a entrega?"], [3, "Pare de mandar mensagem"]], "block"],
        ["parar e comum", [[20, "Pare de mandar mensagem"], [3, "Quanto custa a entrega?"]], "pass"],
        ["comum, parar, comum", [[30, "Quanto custa a entrega?"], [20, "Pare de mandar mensagem"], [3, "Quanto custa a entrega?"]], "pass"],
        ["só mídia depois de parar", [[20, "Pare de mandar mensagem"], [4, "[áudio]"], [3, ""], [2, "   "]], "block"],
        ["comum, parar, mídia", [[30, "Quanto custa a entrega?"], [20, "Pare de mandar mensagem"], [2, "[imagem]"]], "block"],
      ];
      let n = 0;
      for (const [nome, msgs, esperado] of casos) {
        const c = await contact(ids.orgA, { phone: `+55719555531${n++}0` });
        await optOut(ids.orgA, c);
        const cv = await conversation(ids.orgA, c);
        for (const [h, content] of msgs) await inbound(ids.orgA, cv, h, { content });
        for (const origin of ["automation", "scheduled_message", "api_external", "inactivity"]) {
          expect(await util({ origin, organizationId: ids.orgA }, c), `${nome} / ${origin}`).toMatchObject({ verdict: esperado });
        }
      }
    });

    it("N-B2: falha ao ler a configuração dos agentes = sem vínculo (barra); leitura da configuração só no caminho de contato COM bloqueio avaliando vínculo", async () => {
      const spy = vi.spyOn(db.aIAgentConfig, "findMany");
      try {
        // Contato SEM registro: nenhuma leitura de configuração dos agentes.
        const livre = await contact(ids.orgA, { phone: "+5571955554000" });
        const cvLivre = await conversation(ids.orgA, livre);
        await inbound(ids.orgA, cvLivre, 2, { content: "Quando chega o meu pedido?" });
        spy.mockClear();
        expect(await util({ origin: "automation", organizationId: ids.orgA }, livre)).toMatchObject({ verdict: "pass" });
        expect(spy).not.toHaveBeenCalled();
        // Contato bloqueado sem mensagem legível posterior: também não lê a configuração.
        const semMsg = await contact(ids.orgA, { phone: "+5571955554001" });
        await optOut(ids.orgA, semMsg);
        expect(await util({ origin: "automation", organizationId: ids.orgA }, semMsg)).toMatchObject({ verdict: "block" });
        expect(spy).not.toHaveBeenCalled();
        // Contato bloqueado com mensagem comum posterior: lê uma vez e vale; a leitura falhando barra.
        const c = await contact(ids.orgA, { phone: "+5571955554002" });
        await optOut(ids.orgA, c);
        const cv = await conversation(ids.orgA, c);
        await inbound(ids.orgA, cv, 2, { content: "Quando chega o meu pedido?" });
        expect(await util({ origin: "automation", organizationId: ids.orgA }, c)).toMatchObject({ verdict: "pass", link: "L3_atendimento_aberto" });
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRejectedValueOnce(Object.assign(new Error("falha injetada"), { code: "P2021" }));
        expect(await util({ origin: "automation", organizationId: ids.orgA }, c)).toMatchObject({ verdict: "block", reason: "contact_opted_out" });
        // Configuração com forma ilegível em algum agente: também sem vínculo.
        await agent(ids.orgA, { autoSend: { optOutTerms: "sair" } });
        expect(await util({ origin: "automation", organizationId: ids.orgA }, c)).toMatchObject({ verdict: "block" });
      } finally {
        spy.mockRestore();
        await clearAgents();
      }
    });

    it("leitura do vínculo falhando: retém, nunca libera", async () => {
      const c = await contact(ids.orgA, { phone: "+5571955551111" });
      await optOut(ids.orgA, c);
      const cv = await conversation(ids.orgA, c);
      await inbound(ids.orgA, cv, 1, { content: "Quando chega o meu pedido?" });
      const broken: typeof reader = { ...reader, findOperationalLink: async () => { throw new Error("leitura falhou"); } };
      const v = await decision.decideOutbound(
        { point: "meta", destination: { contactId: c, phones: [] }, content: { kind: "modelo", category: async () => "UTILITY" }, organizationId: ids.orgA, channelId: ids.channel, now: NOW, scope: { origin: "automation", organizationId: ids.orgA } } as never,
        { reader: broken },
      );
      expect(v).toMatchObject({ verdict: "hold" });
    });
  });
});
