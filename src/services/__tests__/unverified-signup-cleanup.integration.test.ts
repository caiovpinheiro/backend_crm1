/**
 * Etapa 2.1 — limpeza de cadastros públicos nunca confirmados, contra
 * Postgres REAL (portões iguais aos do teste de isolamento da Etapa 1).
 *
 * Só a empresa "lixo" (velha, admin sem e-mail confirmado, sem dado nenhum,
 * nascida do cadastro público) pode ser apagada. Todas as outras ficam.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
const OLD = new Date(Date.now() - 30 * 86_400_000);
const ids: Record<string, string> = {};

type Kind = "junk" | "verified" | "withData" | "recent" | "byAdmin" | "onboarded";

describe.skipIf(!enabled())("Etapa 2.1 — limpeza de cadastros não confirmados (Postgres descartável)", () => {
  beforeAll(async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const superAdmin = await db.user.create({
      data: {
        name: "SA",
        email: `cleanup-sa-${sfx}@t.local`,
        role: "ADMIN",
        type: "HUMAN",
        isSuperAdmin: true,
        hashedPassword: "x",
      },
      select: { id: true },
    });
    ids.superAdmin = superAdmin.id;
    const kinds: Kind[] = ["junk", "verified", "withData", "recent", "byAdmin", "onboarded"];
    for (const k of kinds) {
      const org = await db.organization.create({
        data: { name: `Cleanup ${k} ${sfx}`, slug: `cleanup-${k.toLowerCase()}-${sfx}` },
        select: { id: true },
      });
      ids[k] = org.id;
      const admin = await db.user.create({
        data: {
          name: `A ${k}`,
          email: `cleanup-${k.toLowerCase()}-${sfx}@t.local`,
          role: "ADMIN",
          type: "HUMAN",
          organizationId: org.id,
          hashedPassword: "x",
          emailVerifiedAt: k === "verified" ? new Date() : null,
        },
        select: { id: true },
      });
      await db.organization.update({
        where: { id: org.id },
        data: {
          createdById: k === "byAdmin" ? superAdmin.id : admin.id,
          createdAt: k === "recent" ? new Date() : OLD,
          onboardingCompletedAt: k === "onboarded" ? OLD : null,
        },
      });
      if (k === "withData") {
        await db.contact.create({
          data: { organizationId: org.id, number: 1, name: "C", phone: "5511900000001" },
        });
      }
    }
  });

  afterAll(async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const orgIds = (["junk", "verified", "withData", "recent", "byAdmin", "onboarded"] as const).map((k) => ids[k]);
    await db.organization.deleteMany({ where: { id: { in: orgIds } } });
    await db.user.deleteMany({ where: { id: ids.superAdmin } });
  });

  it("relatório (padrão) lista só a empresa lixo e não apaga nada", async () => {
    const { runUnverifiedSignupCleanup } = await import("@/services/platform/unverified-signup-cleanup");
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const res = await runUnverifiedSignupCleanup({ apply: false, limit: 1000 });
    const mine = new Set(Object.values(ids));
    const found = res.candidates.map((c) => c.organizationId).filter((id) => mine.has(id));
    expect(found).toEqual([ids.junk]);
    expect(res.deleted).toEqual([]);
    expect(await db.organization.count({ where: { id: ids.junk } })).toBe(1);
    // nunca o e-mail em claro
    expect(JSON.stringify(res)).not.toContain("@t.local");
  });

  it("apply apaga só a empresa lixo (com o usuário) e audita", async () => {
    const { runUnverifiedSignupCleanup } = await import("@/services/platform/unverified-signup-cleanup");
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const res = await runUnverifiedSignupCleanup({ apply: true, limit: 1000 });
    expect(res.deleted).toContain(ids.junk);
    for (const k of ["verified", "withData", "recent", "byAdmin", "onboarded"] as const) {
      expect(res.deleted).not.toContain(ids[k]);
      expect(await db.organization.count({ where: { id: ids[k] } })).toBe(1);
    }
    expect(await db.organization.count({ where: { id: ids.junk } })).toBe(0);
    expect(await db.user.count({ where: { email: `cleanup-junk-${sfx}@t.local` } })).toBe(0);
    const audit = await db.auditLog.findFirst({
      where: { entityId: ids.junk, action: "delete", entity: "organization" },
    });
    expect(audit).not.toBeNull();
  });
});
