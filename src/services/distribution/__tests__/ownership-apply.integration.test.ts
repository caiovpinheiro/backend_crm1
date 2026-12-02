/**
 * Compare-and-set do modo de propriedade num Postgres REAL e descartável, com
 * duas transações concorrentes. Prova que o UPDATE condicional com filtro de
 * relação (`assignedTo: { type: "AI" }` / `owner: { type: "AI" }`) não
 * sobrescreve uma pessoa que assumiu no meio do caminho: o Postgres bloqueia o
 * UPDATE na linha alterada pela outra transação e, no commit dela, reavalia a
 * condição (inclusive o EXISTS na tabela de usuários) com a linha nova.
 *
 * SQL observado (Prisma 6.19.3) para
 * `conversation.updateMany({ where: { id, OR: [{ assignedToId: null }, { assignedTo: { type: "AI" } }, { assignedToId: X }] } })`:
 *   UPDATE "conversations" SET "assignedToId" = $1, ... WHERE ("conversations"."id" = $3
 *     AND ("conversations"."assignedToId" IS NULL
 *       OR EXISTS(SELECT "t0"."id" FROM "users" AS "t0" WHERE ("t0"."type" = CAST($4::text AS "UserType")
 *            AND ("conversations"."assignedToId") = ("t0"."id") AND "t0"."id" IS NOT NULL))
 *       OR "conversations"."assignedToId" = $5))
 * Um comando só, sem seleção anterior.
 *
 * Só roda com as TRÊS travas (skip não é validação):
 *   - DATABASE_URL em localhost/127.0.0.1/::1;
 *   - nome do banco terminado em `_test`;
 *   - OWNERSHIP_SYNTHETIC_DB=1.
 * Preparação, num Postgres local descartável:
 *   createdb crm_own_test
 *   DATABASE_URL=postgresql://<user>@localhost:5432/crm_own_test npx prisma db push --skip-generate
 *   DATABASE_URL=... OWNERSHIP_SYNTHETIC_DB=1 npx vitest run src/services/distribution/__tests__/ownership-apply.integration.test.ts
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runWithContext } from "@/lib/request-context";
import { hostnameFromConnectionUrl, isDigitalOceanManagedHost } from "@/lib/warn-public-do-managed-hosts";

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
const ENABLED = isSafeLocalPostgres(process.env.DATABASE_URL) && isTestDatabaseName(process.env.DATABASE_URL) && process.env.OWNERSHIP_SYNTHETIC_DB === "1";

vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(async () => undefined) }));
vi.mock("@/lib/realtime-events", async (orig) => ({ ...(await orig<object>()), publishConversationTimelineUpdated: vi.fn() }));

const sfx = randomBytes(4).toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ids: Record<string, string> = {};
const asOrg = <T,>(fn: () => Promise<T>) => Promise.resolve(runWithContext({ organizationId: ids.org, userId: ids.h1, isSuperAdmin: false }, fn)) as Promise<T>;

describe.skipIf(!ENABLED)("compare-and-set do modo de propriedade (Postgres descartável)", () => {
  let db: typeof import("@/lib/prisma-base").prismaBase;

  let seq = 0;
  async function fresh(owner: { conv?: string | null; contact?: string | null; deal?: string | null }) {
    const n = randomBytes(3).toString("hex");
    seq += 1;
    const contact = await db.contact.create({ data: { organizationId: ids.org, number: seq, name: `c-${n}`, assignedToId: owner.contact ?? null } as never, select: { id: true } });
    const conv = await db.conversation.create({ data: { organizationId: ids.org, channel: "whatsapp", number: seq, contactId: contact.id, assignedToId: owner.conv ?? null, assignedVia: "leads" } as never, select: { id: true } });
    const deal = await db.deal.create({ data: { organizationId: ids.org, number: seq, title: `d-${n}`, stageId: ids.stage, contactId: contact.id, ownerId: owner.deal ?? null, assignedVia: "leads" } as never, select: { id: true } });
    return { contactId: contact.id, convId: conv.id, dealId: deal.id };
  }
  const read = async (f: { contactId: string; convId: string; dealId: string }) => ({
    conv: await db.conversation.findUnique({ where: { id: f.convId }, select: { assignedToId: true, assignedVia: true } }),
    contact: await db.contact.findUnique({ where: { id: f.contactId }, select: { assignedToId: true } }),
    deal: await db.deal.findUnique({ where: { id: f.dealId }, select: { ownerId: true, assignedVia: true } }),
  });

  /** Uma pessoa assume (transação aberta e segurada), enquanto `during` roda. */
  async function humanTakesOver<T>(f: { contactId: string; convId: string; dealId: string }, what: Array<"conv" | "contact" | "deal">, during: () => Promise<T>): Promise<T> {
    const t1 = db.$transaction(async (tx) => {
      if (what.includes("conv")) await tx.conversation.update({ where: { id: f.convId }, data: { assignedToId: ids.h1 } });
      if (what.includes("contact")) await tx.contact.update({ where: { id: f.contactId }, data: { assignedToId: ids.h1 } });
      if (what.includes("deal")) await tx.deal.update({ where: { id: f.dealId }, data: { ownerId: ids.h1 } });
      await sleep(1500);
    });
    await sleep(400);
    const out = await during();
    await t1;
    return out;
  }

  beforeAll(async () => {
    ({ prismaBase: db } = await import("@/lib/prisma-base"));
    const org = await db.organization.create({ data: { name: `OWN ${sfx}`, slug: `own-${sfx}` }, select: { id: true } });
    ids.org = org.id;
    const mk = async (k: string, type: "HUMAN" | "AI") => (await db.user.create({ data: { name: k, email: `${k}-${sfx}@t.local`, role: "MEMBER", type, organizationId: org.id }, select: { id: true } })).id;
    ids.h1 = await mk("h1", "HUMAN");
    ids.h2 = await mk("h2", "HUMAN");
    ids.ai = await mk("ai", "AI");
    const pipe = await db.pipeline.create({ data: { organizationId: org.id, name: "Funil", slug: `f-${sfx}`, isDefault: true }, select: { id: true } });
    ids.stage = (await db.stage.create({ data: { organizationId: org.id, pipelineId: pipe.id, name: "Novo", slug: `n-${sfx}`, number: 1, position: 0 }, select: { id: true } })).id;
    ids.pipe = pipe.id;
  }, 60_000);

  afterAll(async () => {
    if (!ids.org) return;
    for (const m of ["deal", "conversation", "contact", "stage", "pipeline"] as const) {
      await (db[m] as unknown as { deleteMany: (a: unknown) => Promise<unknown> }).deleteMany({ where: { organizationId: ids.org } }).catch(() => undefined);
    }
    await db.activityEvent.deleteMany({ where: { organizationId: ids.org } }).catch(() => undefined);
    await db.dealEvent.deleteMany({ where: { organizationId: ids.org } }).catch(() => undefined);
    await db.user.deleteMany({ where: { organizationId: ids.org } });
    await db.organization.deleteMany({ where: { id: ids.org } });
  }, 60_000);

  const apply = async (f: { contactId: string; convId: string; dealId: string }, plan: "conversation_only" | "take_over" | "unless_human", userId = ids.h2) => {
    const { assignWithOwnership } = await import("../ownership-apply");
    const mode = plan === "unless_human" ? "take_over_unless_human" : plan;
    return asOrg(() => assignWithOwnership({ plan, mode, conversationId: f.convId, userId, contactId: f.contactId, dealId: f.dealId, origin: "ai_handoff" }));
  };

  it("controle negativo: um UPDATE incondicional na mesma corrida SOBRESCREVE a pessoa (a corrida do teste é real)", async () => {
    const f = await fresh({ conv: ids.ai });
    await humanTakesOver(f, ["conv"], () => db.conversation.update({ where: { id: f.convId }, data: { assignedToId: ids.h2 } }));
    expect((await read(f)).conv?.assignedToId).toBe(ids.h2);
  });

  it("controle positivo, sem corrida: conversa e negócio com dono IA são trocados e a origem antiga (assignedVia) é zerada", async () => {
    const f = await fresh({ conv: ids.ai, contact: ids.ai, deal: ids.ai });
    const r = await apply(f, "unless_human");
    expect(r.status).toBe("assigned");
    const s = await read(f);
    expect(s.conv).toEqual({ assignedToId: ids.h2, assignedVia: null });
    expect(s.contact?.assignedToId).toBe(ids.h2);
    expect(s.deal).toEqual({ ownerId: ids.h2, assignedVia: null });
  });

  it.each(["conversation_only", "take_over", "unless_human"] as const)("%s: pessoa assume a CONVERSA no meio (transação aberta) → o UPDATE condicional perde; nada mais muda", async (plan) => {
    const f = await fresh({ conv: ids.ai, contact: null, deal: null });
    const r = await humanTakesOver(f, ["conv"], () => apply(f, plan));
    expect(r.status).toBe("kept_human");
    const s = await read(f);
    expect(s.conv?.assignedToId).toBe(ids.h1);
    expect(s.contact?.assignedToId).toBeNull();
    expect(s.deal?.ownerId).toBeNull();
  });

  it("unless_human: pessoa assume o CONTATO e o NEGÓCIO no meio → a conversa muda, contato e negócio ficam com a pessoa", async () => {
    const f = await fresh({ conv: null, contact: ids.ai, deal: ids.ai });
    const r = await humanTakesOver(f, ["contact", "deal"], () => apply(f, "unless_human"));
    expect(r.status).toBe("assigned");
    const s = await read(f);
    expect(s.conv?.assignedToId).toBe(ids.h2);
    expect(s.contact?.assignedToId).toBe(ids.h1);
    expect(s.deal?.ownerId).toBe(ids.h1);
  });

  it("limpeza da espera (clearAiOwnersInScope): pessoa assume o contato e o negócio no meio → não são limpos", async () => {
    const { clearAiOwnersInScope } = await import("../engine");
    const f = await fresh({ conv: null, contact: ids.ai, deal: ids.ai });
    await humanTakesOver(f, ["contact", "deal"], () => asOrg(() => clearAiOwnersInScope({ contactId: f.contactId, dealId: f.dealId })));
    const s = await read(f);
    expect(s.contact?.assignedToId).toBe(ids.h1);
    expect(s.deal?.ownerId).toBe(ids.h1);
    // Controle positivo: sem corrida, dono IA é limpo.
    const g = await fresh({ conv: null, contact: ids.ai, deal: ids.ai });
    await asOrg(() => clearAiOwnersInScope({ contactId: g.contactId, dealId: g.dealId }));
    const t = await read(g);
    expect(t.contact?.assignedToId).toBeNull();
    expect(t.deal?.ownerId).toBeNull();
  });

  it("claim da conversa do modo por leads com modo explícito (sem overwrite): pessoa assume no meio → perde", async () => {
    const { claimConversationAssignmentTx } = await import("../claim");
    const f = await fresh({ conv: ids.ai });
    const won = await humanTakesOver(f, ["conv"], () =>
      asOrg(async () => {
        const { prisma } = await import("@/lib/prisma");
        return prisma.$transaction((tx) => claimConversationAssignmentTx(tx, { conversationId: f.convId, userId: ids.h2, via: "leads" }));
      }),
    );
    expect(won).toBe(false);
    expect((await read(f)).conv?.assignedToId).toBe(ids.h1);
  });
});
