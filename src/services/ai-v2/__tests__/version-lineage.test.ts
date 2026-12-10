import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { isLoadedVersion, resolveLoadedVersion, turnSourceOf } from "../version-lineage";
import { completeLineageFacts } from "../log";

vi.mock("../model-catalog", () => ({ estimateCostForOrg: vi.fn(async () => 0) }));
vi.mock("../ensure-schema", () => ({ ensureV2AgentSchema: vi.fn(async () => undefined) }));

type Version = { id: string; versionNumber: number; config: unknown; organizationId?: string };

/** Banco falso: igualdade de configuração como o jsonb faria (aqui, pelo JSON). */
function fakeDb(versions: Record<string, Version[]>, agents: Record<string, { organizationId: string; simpleConfig: unknown }> = {}) {
  const findFirst = vi.fn(async (args: { where: Record<string, unknown>; select: Record<string, unknown> }) => {
    const rows = (versions[String(args.where.agentId)] ?? [])
      .filter((v) => (v.organizationId ?? "org-1") === args.where.organizationId)
      .sort((a, b) => b.versionNumber - a.versionNumber);
    if (!args.select.id) return rows[0] ? { versionNumber: rows[0].versionNumber } : null;
    const gte = (args.where.versionNumber as { gte: number }).gte;
    const want = JSON.stringify((args.where.config as { equals: unknown }).equals);
    const hit = rows.find((v) => v.versionNumber >= gte && JSON.stringify(v.config) === want);
    return hit ? { id: hit.id, versionNumber: hit.versionNumber } : null;
  });
  const agentFindFirst = vi.fn(async (args: { where: { id: string; organizationId: string } }) => {
    const a = agents[args.where.id];
    return a && a.organizationId === args.where.organizationId ? { simpleConfig: a.simpleConfig } : null;
  });
  return { aIAgentConfigVersion: { findFirst }, aIAgentConfig: { findFirst: agentFindFirst } };
}

const cfg = (tone: string, extra: Record<string, unknown> = {}) => ({ name: "Agente", tone, ...extra });

describe("resolveLoadedVersion", () => {
  it("casa com a versão publicada idêntica à configuração lida", async () => {
    const db = fakeDb({ a1: [{ id: "v1", versionNumber: 1, config: cfg("um") }, { id: "v2", versionNumber: 2, config: cfg("dois") }] });
    const r = await resolveLoadedVersion({ agentId: "a1", organizationId: "org-1", rawConfig: cfg("dois"), basis: "loaded_in_turn", db });
    expect(r).toEqual({ schemaVersion: 1, agentId: "a1", versionId: "v2", versionNumber: 2, match: "exact", latestVersionNumber: 2, basis: "loaded_in_turn" });
  });

  it("publicação no meio do turno: a última mudou, a versão usada (anterior) continua casando", async () => {
    const db = fakeDb({ a1: [{ id: "v5", versionNumber: 5, config: cfg("cinco") }, { id: "v6", versionNumber: 6, config: cfg("seis") }] });
    const r = await resolveLoadedVersion({ agentId: "a1", organizationId: "org-1", rawConfig: cfg("cinco"), basis: "loaded_in_turn", db });
    expect(r).toMatchObject({ versionId: "v5", versionNumber: 5, match: "exact", latestVersionNumber: 6 });
  });

  it("republicação sem mudança: fica com a versão mais recente idêntica", async () => {
    const db = fakeDb({ a1: [{ id: "v3", versionNumber: 3, config: cfg("igual") }, { id: "v4", versionNumber: 4, config: cfg("igual") }] });
    const r = await resolveLoadedVersion({ agentId: "a1", organizationId: "org-1", rawConfig: cfg("igual"), basis: "loaded_in_turn", db });
    expect(r.versionId).toBe("v4");
  });

  it("configuração diferente de todas as versões recentes não casa (escrita fora da publicação)", async () => {
    const versions = Array.from({ length: 8 }, (_, i) => ({ id: `v${i + 1}`, versionNumber: i + 1, config: cfg(`t${i + 1}`) }));
    const db = fakeDb({ a1: versions });
    // Igual à versão 2, mas a versão 2 já não está entre as cinco mais recentes (4 a 8).
    const r = await resolveLoadedVersion({ agentId: "a1", organizationId: "org-1", rawConfig: cfg("t2"), basis: "loaded_in_turn", db });
    expect(r).toMatchObject({ versionId: null, versionNumber: null, match: "mismatch", latestVersionNumber: 8 });
  });

  it("agente que nunca publicou", async () => {
    const r = await resolveLoadedVersion({ agentId: "a1", organizationId: "org-1", rawConfig: cfg("x"), basis: "loaded_in_turn", db: fakeDb({}) });
    expect(r).toMatchObject({ match: "no_published_version", versionId: null, latestVersionNumber: null });
  });

  it("versão de outra organização nunca casa", async () => {
    const db = fakeDb({ a1: [{ id: "v1", versionNumber: 1, config: cfg("x"), organizationId: "org-2" }] });
    const r = await resolveLoadedVersion({ agentId: "a1", organizationId: "org-1", rawConfig: cfg("x"), basis: "loaded_in_turn", db });
    expect(r.match).toBe("no_published_version");
  });

  it("sem organização ou com o banco falhando vira lookup_failed, sem lançar", async () => {
    const db = fakeDb({ a1: [{ id: "v1", versionNumber: 1, config: cfg("x") }] });
    expect((await resolveLoadedVersion({ agentId: "a1", organizationId: undefined, rawConfig: cfg("x"), basis: "loaded_in_turn", db })).match).toBe("lookup_failed");
    const broken = { aIAgentConfigVersion: { findFirst: vi.fn(async () => { throw new Error("fora"); }) } };
    expect((await resolveLoadedVersion({ agentId: "a1", organizationId: "org-1", rawConfig: cfg("x"), basis: "loaded_in_turn", db: broken })).match).toBe("lookup_failed");
  });

  it("isLoadedVersion reconhece só o formato gravado", () => {
    expect(isLoadedVersion({ schemaVersion: 1, agentId: "a", versionId: null, versionNumber: null, match: "mismatch", latestVersionNumber: 1, basis: "resolved_at_log" })).toBe(true);
    expect(isLoadedVersion({ agentId: "a", match: "exact" })).toBe(false);
    expect(isLoadedVersion("a1")).toBe(false);
  });
});

describe("turnSourceOf", () => {
  it("lista de números de teste = teste; sem lista = produção", () => {
    expect(turnSourceOf({ allowedPhoneNumbers: ["5500000000001"] })).toBe("test");
    expect(turnSourceOf({ allowedPhoneNumbers: [] })).toBe("production");
    expect(turnSourceOf({})).toBe("production");
  });
});

describe("completeLineageFacts (gravação do log)", () => {
  it("o que o motor anotou no turno vale e não é consultado de novo", async () => {
    const db = fakeDb({});
    const loadedVersion = { schemaVersion: 1, agentId: "a1", versionId: "v2", versionNumber: 2, match: "exact", latestVersionNumber: 2, basis: "loaded_in_turn" };
    const decisionOperation = { key: "support", basis: "missing_profile_defaulted" };
    const facts: Record<string, unknown> = { source: "production", loadedVersion, decisionOperation };
    await completeLineageFacts(facts, "a1", "org-1", db);
    expect(facts).toEqual({ source: "production", sourceBasis: "turn", loadedVersion, decisionOperation });
    expect(db.aIAgentConfig.findFirst).not.toHaveBeenCalled();
  });

  it("registro fora do motor (inatividade): rótulo e versão resolvidos pela configuração vigente do agente do registro", async () => {
    const live = cfg("vigente", { allowedPhoneNumbers: ["5500000000001"] });
    const db = fakeDb({ a1: [{ id: "v9", versionNumber: 9, config: live }] }, { a1: { organizationId: "org-1", simpleConfig: live } });
    const facts: Record<string, unknown> = {};
    await completeLineageFacts(facts, "a1", "org-1", db);
    expect(facts.source).toBe("test");
    expect(facts.sourceBasis).toBe("agent_config_at_log");
    expect(facts.loadedVersion).toMatchObject({ agentId: "a1", versionId: "v9", match: "exact", basis: "resolved_at_log" });
    expect(facts.decisionOperation).toEqual({ key: "support", basis: "missing_profile_defaulted" });
  });

  it("sem conseguir ler a configuração: rótulo teste (nunca entra como produção) e versão lookup_failed", async () => {
    const db = fakeDb({}, {});
    const facts: Record<string, unknown> = {};
    await completeLineageFacts(facts, "a1", "org-1", db);
    expect(facts.source).toBe("test");
    expect(facts.sourceBasis).toBe("fallback_unresolved");
    expect(facts.loadedVersion).toMatchObject({ match: "lookup_failed", basis: "resolved_at_log", versionId: null });
    expect(facts.decisionOperation).toEqual({ key: "unresolved", basis: "unresolved" });
  });

  it("agente de outra organização não é lido", async () => {
    const db = fakeDb({}, { a1: { organizationId: "org-2", simpleConfig: cfg("x") } });
    const facts: Record<string, unknown> = {};
    await completeLineageFacts(facts, "a1", "org-1", db);
    expect(facts.sourceBasis).toBe("fallback_unresolved");
  });
});
