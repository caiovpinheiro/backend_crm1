/**
 * Etapa 1 (lançamento SaaS) — isolamento entre organizações contra Postgres
 * REAL. Os testes unitários de cada bloqueador mockam o Prisma; aqui o
 * filtro de organização é o do banco/extensão de verdade.
 *
 *   B1  phoneNumberId da Meta já usado por OUTRA org é recusado.
 *   B3  conta sem posse comprovada do e-mail não entra no seletor de org.
 *   B4  contato/tag de outra org não resolvem no contexto da org A.
 *   B5  TeamChatWorkItem passou a ser escopado (leitura e escrita).
 *   B6  e-mail/id de usuário de outra org não resolvem (import, ownerId).
 *
 * Só roda com as mesmas travas do teste cruzado E2.2b (skip não é
 * validação): DATABASE_URL local, banco `*_test` e CROSSORG_SYNTHETIC_DB=1
 * (ou INTEGRATION_PG=1, que liga todos os portões).
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runWithContext } from "@/lib/request-context";

function enabled(): boolean {
  const url = process.env.DATABASE_URL;
  if (process.env.CROSSORG_SYNTHETIC_DB !== "1" || !url) return false;
  try {
    const u = new URL(url);
    const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname);
    return local && u.pathname.replace(/^\//, "").endsWith("_test");
  } catch {
    return false;
  }
}

const sfx = randomBytes(4).toString("hex");
const ids: Record<string, string> = {};
const PN_B = `pn-b-${sfx}`;
const SHARED_EMAIL = `etapa1-shared-${sfx}@t.local`;

// O `await` fica DENTRO do contexto: query do Prisma é preguiçosa e só roda
// quando aguardada; aguardada fora, perderia a org.
const as = <T>(org: "A" | "B", fn: () => PromiseLike<T>) =>
  Promise.resolve(
    runWithContext(
      { organizationId: ids[`org${org}`], userId: ids[`human${org}`], isSuperAdmin: false },
      async () => await fn(),
    ),
  ) as Promise<T>;

describe.skipIf(!enabled())("Etapa 1 — isolamento entre organizações (Postgres descartável)", () => {
  beforeAll(async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    for (const k of ["A", "B"] as const) {
      const o = (
        await db.organization.create({
          data: { name: `Etapa1 ${k} ${sfx}`, slug: `etapa1-${k.toLowerCase()}-${sfx}` },
          select: { id: true },
        })
      ).id;
      ids[`org${k}`] = o;
      ids[`human${k}`] = (
        await db.user.create({
          data: {
            name: `H ${k}`,
            email: `etapa1-h${k.toLowerCase()}-${sfx}@t.local`,
            role: "ADMIN",
            type: "HUMAN",
            organizationId: o,
            hashedPassword: "x",
            emailVerifiedAt: new Date(),
            emailOwnershipVerifiedAt: new Date(),
          },
          select: { id: true },
        })
      ).id;
      ids[`contact${k}`] = (
        await db.contact.create({
          data: { organizationId: o, number: 1, name: `C ${k}`, phone: k === "A" ? "5511911110001" : "5511911110002" },
          select: { id: true },
        })
      ).id;
      ids[`tag${k}`] = (
        await db.tag.create({ data: { organizationId: o, name: `T ${k} ${sfx}` }, select: { id: true } })
      ).id;
      ids[`work${k}`] = (
        await db.teamChatWorkItem.create({
          data: {
            organizationId: o,
            type: "task",
            title: `Work ${k} ${sfx}`,
            originType: "test",
            originId: sfx,
            createdById: ids[`human${k}`],
          },
          select: { id: true },
        })
      ).id;
    }
    await db.channel.create({
      data: {
        organizationId: ids.orgB,
        name: "Meta B",
        type: "WHATSAPP",
        provider: "META_CLOUD_API",
        status: "CONNECTED",
        config: { phoneNumberId: PN_B },
      },
    });
    // B3: mesmo e-mail nas duas orgs. Em A o titular comprovou a posse; em B
    // a conta foi criada por um admin de B com o e-mail da vítima (sem posse).
    ids.sharedA = (
      await db.user.create({
        data: {
          name: "Vítima", email: SHARED_EMAIL, role: "ADMIN", type: "HUMAN", organizationId: ids.orgA,
          hashedPassword: "x", emailVerifiedAt: new Date(), emailOwnershipVerifiedAt: new Date(),
        },
        select: { id: true },
      })
    ).id;
    ids.sharedB = (
      await db.user.create({
        data: {
          name: "Criada pelo admin de B", email: SHARED_EMAIL, role: "ADMIN", type: "HUMAN", organizationId: ids.orgB,
          hashedPassword: "x", emailVerifiedAt: new Date(), emailOwnershipVerifiedAt: null,
        },
        select: { id: true },
      })
    ).id;
  }, 60_000);

  afterAll(async () => {
    if (!ids.orgA) return;
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const orgs = [ids.orgA, ids.orgB].filter(Boolean);
    await db.teamChatWorkItem.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.channel.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.tag.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.contact.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.user.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.organization.deleteMany({ where: { id: { in: orgs } } });
  }, 60_000);

  it("B1: phoneNumberId de outra org é recusado; o próprio e um novo passam", async () => {
    const { assertMetaPhoneNumberIdAvailable, ChannelIdentityConflictError } = await import("@/services/channels");
    await expect(as("A", () => assertMetaPhoneNumberIdAvailable(PN_B))).rejects.toBeInstanceOf(
      ChannelIdentityConflictError,
    );
    await expect(as("A", () => assertMetaPhoneNumberIdAvailable(`pn-novo-${sfx}`))).resolves.toBeUndefined();
    await expect(as("B", () => assertMetaPhoneNumberIdAvailable(PN_B))).resolves.toBeUndefined();
  });

  it("B3: conta sem posse do e-mail não descobre nem é descoberta pelo seletor de org", async () => {
    const { loadSourceAccount, listEligibleTargets } = await import("@/lib/auth/org-switch");
    // Conta criada pelo admin de B não vira origem (não vê a org A).
    expect(await loadSourceAccount(ids.sharedB)).toBeNull();
    // A vítima não vê a org B no seletor.
    const source = await loadSourceAccount(ids.sharedA);
    expect(source).not.toBeNull();
    const targets = await listEligibleTargets(source!);
    expect(targets.map((t) => t.organizationId)).not.toContain(ids.orgB);
  });

  it("B4: contato e tag de outra org não resolvem no contexto de A", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { contactBelongsToCurrentOrg, clearTenantRefsMemoForTests } = await import("@/lib/tenant-refs");
    clearTenantRefsMemoForTests();
    expect(await as("A", () => contactBelongsToCurrentOrg(ids.contactA))).toBe(true);
    expect(await as("A", () => contactBelongsToCurrentOrg(ids.contactB))).toBe(false);
    expect(await as("A", () => prisma.tag.findFirst({ where: { id: ids.tagB } }))).toBeNull();
    expect(await as("A", () => prisma.tag.findFirst({ where: { id: ids.tagA } }))).not.toBeNull();
  });

  it("B5: TeamChatWorkItem é escopado na leitura e na escrita", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const visible = await as("A", () =>
      prisma.teamChatWorkItem.findMany({ where: { originId: sfx }, select: { id: true } }),
    );
    expect(visible.map((r) => r.id)).toEqual([ids.workA]);
    expect(await as("A", () => prisma.teamChatWorkItem.findFirst({ where: { id: ids.workB } }))).toBeNull();
    const upd = await as("A", () =>
      prisma.teamChatWorkItem.updateMany({ where: { id: ids.workB }, data: { title: "invadido" } }),
    );
    expect(upd.count).toBe(0);
    const del = await as("A", () => prisma.teamChatWorkItem.deleteMany({ where: { id: ids.workB } }));
    expect(del.count).toBe(0);
    const b = await db.teamChatWorkItem.findUnique({ where: { id: ids.workB }, select: { title: true } });
    expect(b?.title).toBe(`Work B ${sfx}`);
  });

  it("B6: e-mail e id de usuário de outra org não resolvem", async () => {
    const { findUserIdByEmailCI, resolveUserIdInOrg } = await import("@/lib/import-helpers");
    const { userBelongsToCurrentOrg, clearTenantRefsMemoForTests } = await import("@/lib/tenant-refs");
    clearTenantRefsMemoForTests();
    expect(await as("A", () => findUserIdByEmailCI(`ETAPA1-HA-${sfx}@t.local`))).toBe(ids.humanA);
    expect(await as("A", () => findUserIdByEmailCI(`etapa1-hb-${sfx}@t.local`))).toBeNull();
    // Mesmo e-mail nas duas orgs: devolve SÓ o usuário de A.
    expect(await as("A", () => findUserIdByEmailCI(SHARED_EMAIL))).toBe(ids.sharedA);
    expect(await as("A", () => resolveUserIdInOrg(ids.humanB))).toBeUndefined();
    expect(await as("A", () => resolveUserIdInOrg(ids.humanA))).toBe(ids.humanA);
    expect(await as("A", () => userBelongsToCurrentOrg(ids.humanB))).toBe(false);
  });

  it("B6: negócio com dono ou contato de outra org é recusado", async () => {
    const { assertDealRefsInOrg, TenantRefError, clearTenantRefsMemoForTests } = await import("@/lib/tenant-refs");
    clearTenantRefsMemoForTests();
    await expect(as("A", () => assertDealRefsInOrg({ ownerId: ids.humanB }))).rejects.toBeInstanceOf(TenantRefError);
    await expect(as("A", () => assertDealRefsInOrg({ contactId: ids.contactB }))).rejects.toBeInstanceOf(TenantRefError);
    await expect(
      as("A", () => assertDealRefsInOrg({ ownerId: ids.humanA, contactId: ids.contactA })),
    ).resolves.toBeUndefined();
  });

  it("1.1: histórico e indicadores da Distribuição por Leads só enxergam a própria org", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { getLeadsHistory, getLeadsStats } = await import("@/services/distribution/leads/participants");
    for (const k of ["A", "B"] as const) {
      const o = ids[`org${k}`];
      const p = await db.distributionLeadsParticipant.create({
        data: { organizationId: o, userId: ids[`human${k}`], weight: 1 },
        select: { id: true },
      });
      await db.distributionLeadsAssignment.create({
        data: {
          organizationId: o, participantId: p.id, userId: ids[`human${k}`], slotIndex: 0,
          targetKey: `contact:${ids[`contact${k}`]}`, contactId: ids[`contact${k}`],
        },
      });
    }
    try {
      const hist = await as("A", () => getLeadsHistory({}));
      expect(hist.total).toBe(1);
      expect(hist.items.map((i) => i.userId)).toEqual([ids.humanA]);
      const stats = await as("A", () => getLeadsStats({}));
      expect(JSON.stringify(stats)).not.toContain(ids.humanB);
      expect(JSON.stringify(stats)).toContain(ids.humanA);
    } finally {
      await db.distributionLeadsParticipant.deleteMany({ where: { organizationId: { in: [ids.orgA, ids.orgB] } } });
    }
  });
});
