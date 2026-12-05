/**
 * E1.1 contra um Postgres local temporário: a comparação da configuração
 * carregada com as versões publicadas é feita pelo banco (filtro JSON do
 * Prisma, igualdade jsonb). O teste unitário simula essa igualdade; este
 * prova que ela funciona de verdade, inclusive com chaves em outra ordem.
 *
 * Só roda com `LINEAGE_PG_URL` apontando para localhost; sem ela, é pulado.
 *   createdb crm_e11_lineage_test
 *   DATABASE_URL=postgresql://localhost:5432/crm_e11_lineage_test npx prisma db push --skip-generate
 *   LINEAGE_PG_URL=postgresql://localhost:5432/crm_e11_lineage_test npx vitest run src/services/ai-v2/__tests__/version-lineage.integration.test.ts
 */
import { randomBytes } from "node:crypto";

import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { resolveLoadedVersion } from "../version-lineage";

const PG_URL = process.env.LINEAGE_PG_URL;
const isLocal = (() => {
  if (!PG_URL) return false;
  try {
    const host = new URL(PG_URL).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
})();

describe.skipIf(!isLocal)("linhagem no Postgres real (E1.1)", () => {
  const tag = randomBytes(3).toString("hex");
  const org = `org-lin-${tag}`;
  const otherOrg = `org-lin2-${tag}`;
  const agent = `agente-lin-${tag}`;
  let db: PrismaClient;

  const v = (tone: string, extra: Record<string, unknown> = {}) => ({ name: "Agente", tone, themes: [{ id: "t1", name: "Assunto" }], ...extra });

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: PG_URL! } } });
    for (const o of [org, otherOrg]) await db.organization.create({ data: { id: o, name: `Org ${o}`, slug: o } });
    const userId = `usuario-lin-${tag}`;
    await db.user.create({ data: { id: userId, name: "Agente", email: `${userId}@lineage.invalid`, type: "AI", organizationId: org } });
    await db.aIAgentConfig.create({ data: { id: agent, organizationId: org, userId, systemPromptTemplate: "", engine: "simple", active: true, simpleConfig: v("sete") as never } });
    for (let n = 1; n <= 7; n++) {
      await db.aIAgentConfigVersion.create({ data: { organizationId: org, agentId: agent, versionNumber: n, config: v(n === 7 ? "sete" : `v${n}`) as never } });
    }
  });

  afterAll(async () => {
    if (!db) return;
    await db.aIAgentConfigVersion.deleteMany({ where: { agentId: agent } });
    await db.aIAgentConfig.deleteMany({ where: { id: agent } });
    await db.user.deleteMany({ where: { organizationId: org } });
    await db.organization.deleteMany({ where: { id: { in: [org, otherOrg] } } });
    await db.$disconnect();
  });

  it("casa a configuração lida do banco com a versão publicada idêntica", async () => {
    const row = await db.aIAgentConfig.findUnique({ where: { id: agent }, select: { simpleConfig: true } });
    const r = await resolveLoadedVersion({ agentId: agent, organizationId: org, rawConfig: row!.simpleConfig, basis: "loaded_in_turn", db });
    expect(r).toMatchObject({ versionNumber: 7, match: "exact", latestVersionNumber: 7 });
    expect(r.versionId).toMatch(/\S+/);
  });

  it("igualdade jsonb: a ordem das chaves não importa", async () => {
    const reordered = { themes: [{ name: "Assunto", id: "t1" }], tone: "sete", name: "Agente" };
    const r = await resolveLoadedVersion({ agentId: agent, organizationId: org, rawConfig: reordered, basis: "loaded_in_turn", db });
    expect(r.match).toBe("exact");
  });

  it("versão anterior ainda entre as cinco recentes casa; antiga demais e diferente não casam", async () => {
    expect((await resolveLoadedVersion({ agentId: agent, organizationId: org, rawConfig: v("v4"), basis: "loaded_in_turn", db })).versionNumber).toBe(4);
    expect((await resolveLoadedVersion({ agentId: agent, organizationId: org, rawConfig: v("v2"), basis: "loaded_in_turn", db })).match).toBe("mismatch");
    expect((await resolveLoadedVersion({ agentId: agent, organizationId: org, rawConfig: v("nunca publicada"), basis: "loaded_in_turn", db })).match).toBe("mismatch");
  });

  it("outra organização não enxerga as versões", async () => {
    const r = await resolveLoadedVersion({ agentId: agent, organizationId: otherOrg, rawConfig: v("sete"), basis: "loaded_in_turn", db });
    expect(r.match).toBe("no_published_version");
  });
});
