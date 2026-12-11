/**
 * Integração Postgres da soltura de automação silenciosa (#415): roda o SQL de
 * verdade (listCandidates, reserva atômica, reconferência) com `prismaBase`
 * real. Só IA, fila, eventos e configurações são mockados.
 *
 * Só corre com INTEGRATION_PG=1 e DATABASE_URL em localhost com banco `_test`
 * (mesmas travas de `src/test-setup/integration-pg-env.ts`). Sem isso → skip.
 * Imports do Prisma são dinâmicos para o arquivo carregar sem banco. Usa uma
 * organização própria (`sr-415`) e só apaga linhas dela.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { isIntegrationPgSafeUrl } from "@/test-setup/integration-pg-env";

const RUN = process.env.INTEGRATION_PG === "1" && isIntegrationPgSafeUrl(process.env.DATABASE_URL);
const ORG = "sr-415";

const h = vi.hoisted(() => ({
  agent: false,
  queued: [] as string[],
  aiCalls: [] as string[],
  engineOk: true,
  /** A IA do mock abre um turno (assume de fato) quando true. */
  aiWorks: true,
  settings: new Map<string, string>(),
}));

vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: async (_org: string, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingOrDefault: async (k: string, d: string) => h.settings.get(k) ?? d,
}));
vi.mock("@/services/ai-v2/agent-resolver", () => ({
  resolveV2AgentForConversation: async () => (h.agent ? { userId: "ai", queueOnly: false } : null),
}));
vi.mock("@/services/ai/turn-manager", () => ({
  onInboundMessageForAi: async (a: { conversationId: string }) => {
    h.aiCalls.push(a.conversationId);
    if (!h.aiWorks) return;
    const { prismaBase } = await import("@/lib/prisma-base");
    await prismaBase.$executeRawUnsafe(
      `INSERT INTO conversation_turns (id,"organizationId","conversationId","createdAt","lastMessageAt","updatedAt") VALUES ($1,$2,$3,$4,$4,$4)`,
      `t-${a.conversationId}`,
      ORG,
      a.conversationId,
      new Date(),
    );
  },
  turnChannelOf: () => "meta",
}));
vi.mock("@/services/conversation-events", () => ({ createConversationEvent: async () => ({ id: "e" }) }));
vi.mock("@/services/ai/stuck-inbound-distribution", () => ({ canEngineAct: async () => h.engineOk }));
vi.mock("@/services/distribution/engine", () => ({ executeDistribution: async () => ({ success: false }) }));
vi.mock("@/services/distribution/mode", () => ({ getOrgDistributionModeFresh: async () => "smart" }));
vi.mock("@/services/distribution/pending-shared", () => ({
  ensureConversationInWaitingQueue: async (a: { conversationId: string; contactId: string }) => {
    h.queued.push(a.conversationId);
    const { prismaBase } = await import("@/lib/prisma-base");
    await prismaBase.$executeRawUnsafe(
      `INSERT INTO distribution_pending (id,"organizationId","conversationId","contactId","triggerSource","updatedAt") VALUES ($1,$2,$3,$4,'AUTOMATION',now())`,
      `p-${a.conversationId}-${h.queued.length}`,
      ORG,
      a.conversationId,
      a.contactId,
    );
  },
}));

type Db = typeof import("@/lib/prisma-base")["prismaBase"];
let db: Db;
let release: typeof import("../automation-silent-release")["releaseSilentAutomationConversations"];

let seq = 0;
const NOW = new Date();
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const q = (sql: string, ...v: unknown[]) => db.$executeRawUnsafe(sql, ...v);

async function reset() {
  for (const t of [
    "conversation_turns",
    "ai_inbound_skips",
    "distribution_pending",
    "automation_contexts",
    "automations",
    "messages",
    "conversations",
    "contacts",
  ]) {
    await q(`DELETE FROM ${t} WHERE "organizationId" = $1`, ORG);
  }
  await q(`DELETE FROM organizations WHERE id = $1`, ORG);
  await q(`INSERT INTO organizations (id,name,slug,"updatedAt") VALUES ($1,'sr','sr-415',now())`, ORG);
  await q(
    `INSERT INTO automations (id,"organizationId",name,"triggerType","triggerConfig","updatedAt",number) VALUES ('sr-auA',$1,'A','x','{}',now(),1),('sr-auB',$1,'B','x','{}',now(),2)`,
    ORG,
  );
}

async function conv(id: string, minAgo: number, detail: Record<string, unknown> | null) {
  await q(`INSERT INTO contacts (id,name,"organizationId","updatedAt",number) VALUES ($1,'n',$2,now(),$3)`, `ct-${id}`, ORG, ++seq);
  await q(
    `INSERT INTO conversations (id,"organizationId","contactId",channel,"updatedAt",number) VALUES ($1,$2,$3,'whatsapp',now(),$4)`,
    id,
    ORG,
    `ct-${id}`,
    ++seq,
  );
  await q(
    `INSERT INTO messages (id,"organizationId","conversationId",content,direction,"createdAt") VALUES ($1,$2,$3,'x','in',$4)`,
    `m-${id}`,
    ORG,
    id,
    ago(minAgo),
  );
  await q(
    `INSERT INTO ai_inbound_skips (id,"organizationId","conversationId","contactId","messageId",reason,detail,"createdAt") VALUES ($1,$2,$3,$4,$5,'automation_consumed_silent',$6::jsonb,$7)`,
    `s-${id}`,
    ORG,
    id,
    `ct-${id}`,
    `m-${id}`,
    detail ? JSON.stringify(detail) : null,
    ago(minAgo),
  );
}

/** Contexto PAUSED do contato da conversa, com prazo em `timeoutInMin` e criado há `createdMinAgo`. */
async function ctx(id: string, conversation: string, automationId: string, timeoutInMin: number, createdMinAgo = 600) {
  await q(
    `INSERT INTO automation_contexts (id,"organizationId","contactId","automationId",status,"timeoutAt","createdAt","updatedAt") VALUES ($1,$2,$3,$4,'PAUSED',$5,$6,now())`,
    id,
    ORG,
    `ct-${conversation}`,
    automationId,
    new Date(NOW.getTime() + timeoutInMin * 60_000),
    ago(createdMinAgo),
  );
}

const skip = async (id: string) =>
  (await db.$queryRawUnsafe<{ reason: string; detail: any }[]>(`SELECT reason, detail FROM ai_inbound_skips WHERE id=$1`, id))[0];
const released = () =>
  db.$queryRawUnsafe<{ detail: any }[]>(
    `SELECT detail FROM ai_inbound_skips WHERE "organizationId"=$1 AND reason='automation_silent_released'`,
    ORG,
  );
const run = () => release({ now: NOW, organizationId: ORG });

describe.skipIf(!RUN)("soltura de automação silenciosa (Postgres local)", () => {
  beforeAll(async () => {
    db = (await import("@/lib/prisma-base")).prismaBase;
    release = (await import("../automation-silent-release")).releaseSilentAutomationConversations;
  });

  beforeEach(async () => {
    h.agent = false;
    h.queued = [];
    h.aiCalls = [];
    h.engineOk = true;
    h.aiWorks = true;
    h.settings.clear();
    // Mecanismo testado com a soltura ligada (valor explícito); a chave ausente tem teste próprio.
    h.settings.set("automation.silentReleaseMinutes", "10");
    await reset();
  });

  describe("(0) chave ausente (padrão desligada)", () => {
    it("nenhum candidato é solto; nenhuma linha de fila, evento ou skip novo; skip original intacto", async () => {
      h.agent = true;
      h.settings.clear();
      await conv("c1", 600, { messageType: "text" });
      await conv("c2", 15, { messageType: "text" });
      const snap = async () =>
        JSON.stringify({
          skips: await db.$queryRawUnsafe(`SELECT id, reason, detail FROM ai_inbound_skips WHERE "organizationId"=$1 ORDER BY id`, ORG),
          pending: await db.$queryRawUnsafe(`SELECT id FROM distribution_pending WHERE "organizationId"=$1`, ORG),
          turns: await db.$queryRawUnsafe(`SELECT id FROM conversation_turns WHERE "organizationId"=$1`, ORG),
          events: await db.$queryRawUnsafe(`SELECT id FROM conversation_events WHERE "organizationId"=$1`, ORG).catch(() => []),
        });
      const before = await snap();
      expect(await run()).toEqual({ orgs: 0, released: 0, skipped: 0, failed: 0 });
      expect(h.queued).toHaveLength(0);
      expect(h.aiCalls).toHaveLength(0);
      expect(await released()).toHaveLength(0);
      expect(await snap()).toBe(before);
    });
  });

  describe("(a) espera de contexto", () => {
    it("espera alheia antiga (TTL 24 h) não bloqueia; a do contexto do skip bloqueia", async () => {
      await conv("c1", 15, { messageType: "text", automationId: "sr-auA", contextId: "cxA" });
      await ctx("cxB", "c1", "sr-auB", 24 * 60); // criada antes do skip
      expect((await run()).released).toBe(1);
      await reset();
      await conv("c2", 15, { messageType: "text", automationId: "sr-auA", contextId: "cxA" });
      await ctx("cxA", "c2", "sr-auA", 60);
      expect((await run()).released).toBe(0);
    });

    it("skip antigo sem contextId: qualquer espera do contato bloqueia", async () => {
      await conv("c1", 15, { messageType: "text" });
      await ctx("cxB", "c1", "sr-auB", 24 * 60);
      expect((await run()).released).toBe(0);
    });

    it("contexto criado depois do skip (transfer_automation) com prazo bloqueia a soltura", async () => {
      await conv("c1", 15, { messageType: "text", automationId: "sr-auA", contextId: "cxA" });
      await ctx("cxB", "c1", "sr-auB", 30, 14); // criado 1 min depois do skip
      const r = await run();
      expect(r.released).toBe(0);
      expect(h.queued).toHaveLength(0);
      expect((await skip("s-c1")).detail.handledAtMs).toBeUndefined();
    });

    it("contexto transferido criado ANTES do skip (skip é gravado depois do salesbot) mas depois do inbound bloqueia", async () => {
      await conv("c1", 15, { messageType: "text", automationId: "sr-auA", contextId: "cxA" });
      // skip gravado 200 ms depois do inbound; contexto alheio nasce 100 ms depois do inbound
      await q(`UPDATE ai_inbound_skips SET "createdAt"=$1 WHERE id='s-c1'`, new Date(ago(15).getTime() + 200));
      await ctx("cxB", "c1", "sr-auB", 60, 15 - 0.1 / 60);
      const r = await run();
      expect(r.released).toBe(0);
      expect(h.queued).toHaveLength(0);
    });
  });

  describe("(b) reserva atômica", () => {
    it("duas réplicas concorrentes: uma soltura, um evento", async () => {
      await conv("c1", 15, { messageType: "text" });
      const [r1, r2] = await Promise.all([run(), run()]);
      expect(r1.released + r2.released).toBe(1);
      expect(h.queued).toHaveLength(1);
      expect(await released()).toHaveLength(1);
      const s = await skip("s-c1");
      expect(s.reason).toBe("automation_consumed_silent");
      expect(typeof s.detail.handledAtMs).toBe("number");
      expect(s.detail.claimedAtMs).toBeUndefined();
    });

    it("linha já liquidada não é reservada de novo", async () => {
      await conv("c1", 15, { messageType: "text", handledAtMs: 1, handled: "released" });
      const r = await run();
      expect(r.released + r.skipped + r.failed).toBe(0);
      expect((await skip("s-c1")).detail.handledAtMs).toBe(1);
    });

    for (let i = 0; i < 5; i++) {
      it(`4 réplicas, 2 conversas, rodada ${i}`, async () => {
        await conv("c1", 15, { messageType: "text" });
        await conv("c2", 15, { messageType: "text" });
        const rs = await Promise.all([0, 1, 2, 3].map(() => run()));
        expect(rs.reduce((a, r) => a + r.released, 0)).toBe(2);
        expect([...h.queued].sort()).toEqual(["c1", "c2"]);
        expect(await released()).toHaveLength(2);
        for (const id of ["s-c1", "s-c2"]) {
          const s = await skip(id);
          expect(s.reason).toBe("automation_consumed_silent");
          expect(s.detail.handled).toBe("released");
          expect(s.detail.claimedAtMs).toBeUndefined();
        }
      });
    }
  });

  describe("(c) mensagem velha para a IA", () => {
    it("120 min em org com IA e fila: vai para a fila, sem IA", async () => {
      h.agent = true;
      await conv("c1", 120, { messageType: "text" });
      expect((await run()).released).toBe(1);
      expect(h.aiCalls).toHaveLength(0);
      expect((await released())[0].detail).toMatchObject({ via: "queue", aiSkipped: "message_too_old", maxAiAgeMinutes: 60 });
    });

    it("120 min, org com IA e SEM fila (motor desligado): a IA responde, nada fica órfão", async () => {
      h.agent = true;
      h.engineOk = false;
      await conv("c1", 120, { messageType: "text" });
      const r = await run();
      expect(r.released).toBe(1);
      expect(h.aiCalls).toEqual(["c1"]);
      expect(h.queued).toHaveLength(0);
      expect((await released())[0].detail).toMatchObject({ via: "ai" });
      expect((await skip("s-c1")).detail.handled).toBe("released");
    });

    it("120 min, motor desligado e a IA não assume: sem soltura falsa, marcada unreleasable", async () => {
      h.agent = true;
      h.engineOk = false;
      h.aiWorks = false;
      await conv("c1", 120, { messageType: "text" });
      expect((await run()).released).toBe(0);
      expect((await skip("s-c1")).detail.handled).toBe("unreleasable_engine_off");
      expect(await released()).toHaveLength(0);
    });

    it("silentReleaseMinutes=90 com o limite padrão: soltura de 95 min ainda usa a IA", async () => {
      h.agent = true;
      h.settings.set("automation.silentReleaseMinutes", "90");
      await conv("c1", 95, { messageType: "text" });
      await run();
      expect(h.aiCalls).toEqual(["c1"]);
      expect(h.queued).toHaveLength(0);
    });
  });
});
