import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import type { ValidationFinding } from "../config-validators";
import {
  BREAK_GLASS_FLEXIBLE_CODES,
  BREAK_GLASS_MAX_MINUTES,
  BreakGlassInputError,
  CRITICAL_CODES,
  CROSS_ORG_TABLES,
  classifyBlockingFindings,
  collectIdCandidates,
  crossOrgReferenceFindings,
  findActiveBreakGlass,
  looksLikePersonalData,
  openPublishBreakGlass,
  parseBreakGlassInput,
  schemaFindings,
  writeConfigAuditSafe,
} from "../publish-guard";

const f = (code: string, severity: "bloqueia" | "avisa" = "bloqueia"): ValidationFinding => ({ code, severity, agentId: "ag", path: "p", message: "m" });
const CUID_A = "cm0000000000000000000000a";
const CUID_B = "cm0000000000000000000000b";

describe("classificação dos achados", () => {
  it("flexibilizável só se o código está na lista; desconhecido é crítico; aviso fica de fora", () => {
    const r = classifyBlockingFindings([f("destino_desligado"), f("codigo_novo_qualquer"), f("gatilho_repetido", "avisa"), f(CRITICAL_CODES.crossOrg)]);
    expect(r.flexible.map((x) => x.code)).toEqual(["destino_desligado"]);
    expect(r.critical.map((x) => x.code)).toEqual(["codigo_novo_qualquer", CRITICAL_CODES.crossOrg]);
  });

  it("os críticos desta guarda nunca entram na lista de flexibilizáveis", () => {
    for (const code of Object.values(CRITICAL_CODES)) expect(BREAK_GLASS_FLEXIBLE_CODES.has(code)).toBe(false);
  });
});

describe("integridade da versão (schema)", () => {
  it("sem configuração é crítico", () => {
    expect(schemaFindings("ag", null).map((x) => x.code)).toEqual([CRITICAL_CODES.invalidSchema]);
  });
  it("configuração fora do formato é crítica", () => {
    expect(schemaFindings("ag", { name: 123, themes: "x" })[0]).toMatchObject({ code: CRITICAL_CODES.invalidSchema, severity: "bloqueia" });
  });
  it("configuração válida não gera achado", () => {
    expect(schemaFindings("ag", { name: "A", tone: "t" })).toEqual([]);
  });
});

describe("referência a outra organização", () => {
  it("coleta ids em qualquer profundidade, inclusive chave de mapa, e ignora texto comum", () => {
    const ids = collectIdCandidates({
      handoff: { defaultDestination: { type: "department", id: CUID_A } },
      tabulation: { byTheme: { [CUID_B]: "texto qualquer" } },
      tone: "Seja cordial com a pessoa",
      channelIds: ["123e4567-e89b-12d3-a456-426614174000"],
    });
    expect(ids).toEqual([
      { id: CUID_A, path: "handoff.defaultDestination.id" },
      { id: CUID_B, path: `tabulation.byTheme.${CUID_B}` },
      { id: "123e4567-e89b-12d3-a456-426614174000", path: "channelIds[0]" },
    ]);
  });

  it("id que existe em outra org vira achado crítico no campo de origem; consulta todas as tabelas com a org da sessão", async () => {
    const db = { $queryRawUnsafe: vi.fn().mockResolvedValue([{ id: CUID_A, tbl: "departments" }]) };
    const out = await crossOrgReferenceFindings("org-1", "ag", { handoff: { defaultDestination: { type: "department", id: CUID_A } }, rules: [{ x: CUID_B }] }, db);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ code: CRITICAL_CODES.crossOrg, severity: "bloqueia", path: "handoff.defaultDestination.id", evidence: "departamento" });
    const [sql, ids, org] = db.$queryRawUnsafe.mock.calls[0];
    expect(org).toBe("org-1");
    expect(ids).toEqual([CUID_A, CUID_B]);
    for (const t of CROSS_ORG_TABLES) expect(sql).toContain(`FROM "${t.table}"`);
    expect(sql).toContain(`IS DISTINCT FROM $2`);
  });

  it("sem id na configuração não consulta o banco", async () => {
    const db = { $queryRawUnsafe: vi.fn() };
    expect(await crossOrgReferenceFindings("org-1", "ag", { tone: "oi" }, db)).toEqual([]);
    expect(db.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it("erro de banco propaga (a rota transforma em 503, falha fechada)", async () => {
    const db = { $queryRawUnsafe: vi.fn().mockRejectedValue(new Error("db down")) };
    await expect(crossOrgReferenceFindings("org-1", "ag", { id: CUID_A }, db)).rejects.toThrow("db down");
  });
});

describe("pedido de quebra de vidro", () => {
  it("categoria é obrigatória e fechada", () => {
    expect(() => parseBreakGlassInput({})).toThrow(BreakGlassInputError);
    expect(() => parseBreakGlassInput({ category: "qualquer" })).toThrow(BreakGlassInputError);
    expect(parseBreakGlassInput({ category: "destino_removido" })).toEqual({ category: "destino_removido", note: "", minutes: 30 });
  });
  it("\"outro\" exige complemento; complemento tem teto", () => {
    expect(() => parseBreakGlassInput({ category: "outro" })).toThrow(BreakGlassInputError);
    expect(() => parseBreakGlassInput({ category: "outro", note: "urgente" })).toThrow(BreakGlassInputError);
    expect(parseBreakGlassInput({ category: "outro", note: "  fila parada,   corrijo amanhã  " }).note).toBe("fila parada, corrijo amanhã");
    expect(() => parseBreakGlassInput({ category: "falso_positivo", note: "x".repeat(201) })).toThrow(BreakGlassInputError);
  });
  it("complemento com dado pessoal é recusado", () => {
    for (const note of ["cliente fulano@exemplo.com reclamou", "ligar 11 98765-4321", "CPF 123.456.789-09", "(11)3333-4444 parado"]) {
      expect(() => parseBreakGlassInput({ category: "correcao_urgente", note }), note).toThrow(/dado pessoal/);
    }
  });
  it("detector de dado pessoal não pega texto comum nem números curtos", () => {
    expect(looksLikePersonalData("versão 12 do agente, destino 3 apagado")).toBe(false);
    expect(looksLikePersonalData("vence às 14:30 de 30/11")).toBe(false);
  });
  it("validade padrão de 30 min e teto de 60", () => {
    const base = { category: "destino_removido" };
    expect(parseBreakGlassInput({ ...base, minutes: 60 }).minutes).toBe(60);
    expect(() => parseBreakGlassInput({ ...base, minutes: 61 })).toThrow(BreakGlassInputError);
    expect(() => parseBreakGlassInput({ ...base, minutes: 0 })).toThrow(BreakGlassInputError);
    expect(() => parseBreakGlassInput({ ...base, minutes: "10" })).toThrow(BreakGlassInputError);
  });
});

describe("autorização vigente", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  const open = (id: string, userId: string, minutesAgo: number, expiresInMin: number) => ({
    id,
    userId,
    source: "break_glass_open",
    changedAt: new Date(now.getTime() - minutesAgo * 60_000),
    diff: [{ field: "expiresAt", after: new Date(now.getTime() + expiresInMin * 60_000).toISOString() }, { field: "category", after: "destino_removido" }],
  });
  const dbWith = (rows: unknown[]) => ({ aIAgentConfigAudit: { findMany: vi.fn().mockResolvedValue(rows) } });

  it("devolve a autorização do usuário, não usada e não vencida", async () => {
    const db = dbWith([open("g1", "u", 5, 10)]);
    const g = await findActiveBreakGlass(db, { organizationId: "org", agentId: "ag", userId: "u", now });
    expect(g).toMatchObject({ id: "g1", userId: "u", category: "destino_removido" });
    expect(db.aIAgentConfigAudit.findMany.mock.calls[0][0].where).toMatchObject({ organizationId: "org", agentId: "ag" });
  });

  it("vencida não vale (expiração automática)", async () => {
    expect(await findActiveBreakGlass(dbWith([open("g1", "u", 31, -1)]), { organizationId: "org", agentId: "ag", userId: "u", now })).toBeNull();
  });

  it("de outro usuário não vale", async () => {
    expect(await findActiveBreakGlass(dbWith([open("g1", "outro", 5, 10)]), { organizationId: "org", agentId: "ag", userId: "u", now })).toBeNull();
  });

  it("já usada não vale (uso único)", async () => {
    const used = { id: "x", userId: "u", source: "break_glass_used", changedAt: now, diff: [{ field: "grantId", after: "g1" }] };
    expect(await findActiveBreakGlass(dbWith([used, open("g1", "u", 5, 10)]), { organizationId: "org", agentId: "ag", userId: "u", now })).toBeNull();
  });

  it("validade acima do teto é ignorada mesmo que a linha diga outra coisa", async () => {
    expect(await findActiveBreakGlass(dbWith([open("g1", "u", 1, BREAK_GLASS_MAX_MINUTES + 10)]), { organizationId: "org", agentId: "ag", userId: "u", now })).toBeNull();
  });
});

describe("abrir a quebra de vidro", () => {
  it("grava motivo, validade e vencimento na trilha do agente da organização", async () => {
    const create = vi.fn().mockResolvedValue({ id: "g1" });
    const db = { aIAgentConfig: { findFirst: vi.fn().mockResolvedValue({ id: "ag" }) }, aIAgentConfigAudit: { create, findMany: vi.fn() } };
    const now = new Date("2026-11-30T12:00:00Z");
    const r = await openPublishBreakGlass({ organizationId: "org", agentId: "ag", userId: "u", category: "outro", note: "fila parada, corrijo amanhã", minutes: 20, now, db });
    expect(r).toEqual({ grantId: "g1", expiresAt: new Date("2026-11-30T12:20:00Z") });
    expect(create.mock.calls[0][0].data).toMatchObject({ organizationId: "org", agentId: "ag", userId: "u", source: "break_glass_open" });
    expect(create.mock.calls[0][0].data.diff).toEqual(expect.arrayContaining([{ field: "category", after: "outro" }, { field: "note", after: "fila parada, corrijo amanhã" }]));
    expect(db.aIAgentConfig.findFirst.mock.calls[0][0].where).toMatchObject({ id: "ag", organizationId: "org" });
  });

  it("agente que não é da organização não abre", async () => {
    const db = { aIAgentConfig: { findFirst: vi.fn().mockResolvedValue(null) }, aIAgentConfigAudit: { create: vi.fn(), findMany: vi.fn() } };
    await expect(openPublishBreakGlass({ organizationId: "org", agentId: "ag", userId: "u", category: "destino_removido", note: "", minutes: 20, db })).rejects.toThrow("Agente não encontrado.");
    expect(db.aIAgentConfigAudit.create).not.toHaveBeenCalled();
  });
});

describe("trilha das recusas", () => {
  it("não grava para agente de outra organização e nunca lança", async () => {
    const db = { aIAgentConfig: { findFirst: vi.fn().mockResolvedValue(null) }, aIAgentConfigAudit: { create: vi.fn() } };
    await writeConfigAuditSafe(db, { organizationId: "org", agentId: "ag", userId: "u", event: "publish_refused", diff: [] });
    expect(db.aIAgentConfigAudit.create).not.toHaveBeenCalled();

    const failing = { aIAgentConfig: { findFirst: vi.fn().mockResolvedValue({ id: "ag" }) }, aIAgentConfigAudit: { create: vi.fn().mockRejectedValue(new Error("x")) } };
    await expect(writeConfigAuditSafe(failing, { organizationId: "org", agentId: "ag", userId: "u", event: "publish_refused", diff: [] })).resolves.toBeUndefined();
  });
});
