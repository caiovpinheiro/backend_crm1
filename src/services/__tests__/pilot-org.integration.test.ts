/**
 * Piloto externo — Postgres REAL (mesmos portões do teste de isolamento da
 * Etapa 1): criação sem cadastro público, política "só credenciais
 * próprias", verificação de credenciais/acessos e isolamento contra uma
 * empresa já existente.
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
const SHARED_EMAIL = `pilot-shared-${sfx}@cliente.test`;
const PN_LEGACY = `pn-legacy-${sfx}`;
const PN_PILOT = `pn-pilot-${sfx}`;

describe.skipIf(!enabled())("Piloto externo — criação, credenciais e acessos (Postgres descartável)", () => {
  const savedGuardEnv = process.env.OUTBOUND_GUARD_DISABLED;
  beforeAll(async () => {
    // A suíte desliga a trava por env (vitest.config); aqui ela vale.
    delete process.env.OUTBOUND_GUARD_DISABLED;
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const legacy = await db.organization.create({
      data: { name: `Legado ${sfx}`, slug: `pilot-legacy-${sfx}`, createdAt: new Date("2025-01-01T00:00:00Z") },
      select: { id: true },
    });
    ids.legacy = legacy.id;
    await db.channel.create({
      data: {
        organizationId: legacy.id,
        name: "WA legado",
        type: "WHATSAPP",
        provider: "META_CLOUD_API",
        config: { phoneNumberId: PN_LEGACY, accessToken: "tok-legacy" },
      },
    });
    await db.contact.create({ data: { organizationId: legacy.id, number: 1, name: "C legado", phone: "5511900001111" } });
    await db.user.create({
      data: { name: "U legado", email: SHARED_EMAIL, role: "MEMBER", type: "HUMAN", organizationId: legacy.id, hashedPassword: "x" },
    });
  });

  afterAll(async () => {
    if (savedGuardEnv !== undefined) process.env.OUTBOUND_GUARD_DISABLED = savedGuardEnv;
    const { prismaBase: db } = await import("@/lib/prisma-base");
    await db.organization.deleteMany({ where: { id: { in: [ids.legacy, ids.pilot].filter(Boolean) } } });
    const { OWN_CREDENTIALS_ONLY_KEY } = await import("@/lib/platform/platform-resources");
    const row = await db.systemSetting.findUnique({ where: { key: OWN_CREDENTIALS_ONLY_KEY } });
    if (row) {
      const rest = row.value.split(",").filter((x) => x && x !== ids.pilot).join(",");
      await db.systemSetting.update({ where: { key: OWN_CREDENTIALS_ONLY_KEY }, data: { value: rest } });
    }
  });

  it("cria a empresa sem usuário, com papéis padrão e marcada como só credenciais próprias", async () => {
    const { createPilotOrganization } = await import("@/services/platform/pilot-org");
    const { isOwnCredentialsOnly, invalidatePlatformResources } = await import("@/lib/platform/platform-resources");
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const res = await createPilotOrganization({ name: `Piloto ${sfx}`, slug: `pilot-${sfx}`, operator: "op@bwipo.test" });
    ids.pilot = res.organizationId;
    expect(await db.user.count({ where: { organizationId: res.organizationId } })).toBe(0);
    expect(await db.role.count({ where: { organizationId: res.organizationId, isSystem: true } })).toBe(3);
    invalidatePlatformResources();
    // Criada hoje (antes do corte padrão): só a lista explícita a marca.
    expect(await isOwnCredentialsOnly(res.organizationId)).toBe(true);
    expect(await isOwnCredentialsOnly(ids.legacy)).toBe(false);
    await expect(
      createPilotOrganization({ name: "Outra", slug: `pilot-${sfx}`, operator: "op@bwipo.test" }),
    ).rejects.toThrow(/Slug já em uso/);
    await expect(createPilotOrganization({ name: "Outra", slug: "admin", operator: "op" })).rejects.toThrow(/reservado/);
  });

  it("verificação: credenciais da plataforma negadas, número exclusivo, sem Baileys", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { verifyPilotOrganization } = await import("@/services/platform/pilot-org");
    await db.channel.create({
      data: {
        organizationId: ids.pilot,
        name: "WA piloto",
        type: "WHATSAPP",
        provider: "META_CLOUD_API",
        status: "CONNECTED",
        config: { phoneNumberId: PN_PILOT, accessToken: "tok-pilot" },
      },
    });
    const rep = await verifyPilotOrganization(ids.pilot, { phase: "setup", teamDomains: ["bwipo.test"] });
    const byId = Object.fromEntries(rep!.checks.map((c) => [c.id, c.status]));
    expect(byId["credentials.ownOnly"]).toBe("ok");
    expect(byId["credentials.smtpGlobalRelay"]).toBe("ok");
    expect(byId["channels.noBaileys"]).toBe("ok");
    expect(rep!.checks.find((c) => c.id.endsWith(".token"))?.status).toBe("ok");
    expect(rep!.checks.find((c) => c.id.endsWith(".phoneNumberId"))?.status).toBe("ok");
    expect(byId.outboundGuard).toBe("ok");
    // Trava desligada (env de emergência ou config da empresa) = falha.
    process.env.OUTBOUND_GUARD_DISABLED = "1";
    let g = await verifyPilotOrganization(ids.pilot, { phase: "setup" });
    expect(g!.checks.find((c) => c.id === "outboundGuard")?.status).toBe("fail");
    delete process.env.OUTBOUND_GUARD_DISABLED;
    const setting = await db.organizationSetting.create({
      data: { organizationId: ids.pilot, key: "outbound.guard", value: '{"enabled":false}' },
    });
    g = await verifyPilotOrganization(ids.pilot, { phase: "setup" });
    expect(g!.checks.find((c) => c.id === "outboundGuard")?.status).toBe("fail");
    await db.organizationSetting.delete({ where: { id: setting.id } });

    // Número de outra empresa = falha.
    const ch = await db.channel.findFirst({ where: { organizationId: ids.pilot } });
    await db.channel.update({ where: { id: ch!.id }, data: { config: { phoneNumberId: PN_LEGACY, accessToken: "tok-pilot" } } });
    const rep2 = await verifyPilotOrganization(ids.pilot, { phase: "setup", teamDomains: ["bwipo.test"] });
    expect(rep2!.checks.find((c) => c.id.endsWith(".phoneNumberId"))?.status).toBe("fail");
    await db.channel.update({ where: { id: ch!.id }, data: { config: { phoneNumberId: PN_PILOT, accessToken: "tok-pilot" } } });
  });

  it("entrega: acesso da equipe e e-mail em outra empresa falham; revogados, passa", async () => {
    const { prismaBase: db } = await import("@/lib/prisma-base");
    const { verifyPilotOrganization } = await import("@/services/platform/pilot-org");
    const team = await db.user.create({
      data: { name: "Equipe", email: `impl-${sfx}@bwipo.test`, role: "ADMIN", type: "HUMAN", organizationId: ids.pilot, hashedPassword: "x" },
      select: { id: true },
    });
    const client = await db.user.create({
      data: { name: "Cliente", email: SHARED_EMAIL, role: "ADMIN", type: "HUMAN", organizationId: ids.pilot, hashedPassword: "x" },
      select: { id: true },
    });
    const opts = { phase: "delivery" as const, teamDomains: ["bwipo.test"] };
    let rep = await verifyPilotOrganization(ids.pilot, opts);
    let byId = Object.fromEntries(rep!.checks.map((c) => [c.id, c.status]));
    expect(byId["users.team"]).toBe("fail");
    expect(byId["users.crossOrgEmail"]).toBe("fail");
    expect(rep!.status).toBe("fail");

    // Revogação: usuário da equipe anonimizado; e-mail do cliente exclusivo.
    await db.user.update({ where: { id: team.id }, data: { isErased: true } });
    await db.user.update({ where: { id: client.id }, data: { email: `cliente-${sfx}@cliente.test` } });
    rep = await verifyPilotOrganization(ids.pilot, opts);
    byId = Object.fromEntries(rep!.checks.map((c) => [c.id, c.status]));
    expect(byId["users.team"]).toBe("ok");
    expect(byId["users.crossOrgEmail"]).toBe("ok");
    expect(byId["users.clientAdmin"]).toBe("ok");
    expect(rep!.checks.filter((c) => c.status === "fail")).toEqual([]);
  });

  it("isolamento: no contexto do piloto não aparece nada da empresa existente", async () => {
    const { prisma } = await import("@/lib/prisma");
    const ctx = { organizationId: ids.pilot, userId: "x", isSuperAdmin: false };
    const [channels, contacts] = await Promise.resolve(
      runWithContext(ctx, async () => [await prisma.channel.findMany({}), await prisma.contact.findMany({})] as const),
    );
    expect(channels.every((c) => c.organizationId === ids.pilot)).toBe(true);
    expect(contacts).toEqual([]);
  });
});
