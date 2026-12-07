/**
 * POST /api/ai-agents-v2/:id/publish — E0.2, publicação sem bypass.
 * Cada caminho: validador indisponível, crítico, flexibilizável sem e com
 * força, permissão de quebra de vidro, autorização vigente, rascunho que mudou.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  checkPermission: vi.fn(),
  logAudit: vi.fn(),
  snapshot: vi.fn(),
  publish: vi.fn(),
  validate: vi.fn(),
  crossOrg: vi.fn(),
  findGrant: vi.fn(),
  auditSafe: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ ok: true, session: { user: { id: "u-1", organizationId: "org-1", isSuperAdmin: false, email: "a@b.c" } } }),
  requirePermission: mocks.requirePermission,
  runInSessionContext: (_s: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/authz", () => ({ checkPermission: mocks.checkPermission }));
vi.mock("@/lib/audit/log", () => ({ logAudit: mocks.logAudit }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/services/ai-v2/ensure-schema", () => ({ ensureV2AgentSchema: async () => undefined }));
vi.mock("@/services/ai-v2/config-validators", () => ({ validateV2AgentConfig: mocks.validate }));
vi.mock("@/services/ai-v2/agents", async () => {
  class DraftChangedSinceValidationError extends Error {
    readonly code = "DRAFT_CHANGED";
    constructor(readonly draftVersion: number) { super("O rascunho mudou."); }
  }
  class BreakGlassRequiredError extends Error {
    readonly code = "BREAK_GLASS_REQUIRED";
    constructor() { super("Sem quebra de vidro vigente."); }
  }
  return { DraftChangedSinceValidationError, BreakGlassRequiredError, loadV2AgentPublishSnapshot: mocks.snapshot, publishV2AgentVersion: mocks.publish };
});
vi.mock("@/services/ai-v2/publish-guard", async (orig) => {
  const real = await orig<typeof import("@/services/ai-v2/publish-guard")>();
  return {
    ...real,
    crossOrgReferenceFindings: mocks.crossOrg,
    findActiveBreakGlass: mocks.findGrant,
    writeConfigAuditSafe: mocks.auditSafe,
    alertBreakGlass: mocks.alert,
  };
});

import { POST } from "./route";
import { BreakGlassRequiredError, DraftChangedSinceValidationError } from "@/services/ai-v2/agents";

const VALID = { name: "A", tone: "t" };
const finding = (code: string) => ({ code, severity: "bloqueia", agentId: "ag", path: "p", message: "m" });
const call = (force = false) =>
  POST(new Request(`http://x/api/ai-agents-v2/ag/publish${force ? "?force=1" : ""}`, { method: "POST", body: JSON.stringify({ comment: "c" }) }), {
    params: Promise.resolve({ id: "ag" }),
  });
const refusedReason = () => mocks.auditSafe.mock.calls.map((c) => (c[1] as { diff: Array<{ field: string; after: unknown }> }).diff.find((d) => d.field === "reason")?.after);

describe("POST /api/ai-agents-v2/:id/publish", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePermission.mockResolvedValue(null);
    mocks.checkPermission.mockResolvedValue(true);
    mocks.snapshot.mockResolvedValue({ raw: VALID, draftVersion: 5 });
    mocks.crossOrg.mockResolvedValue([]);
    mocks.validate.mockResolvedValue([]);
    mocks.findGrant.mockResolvedValue(null);
    mocks.publish.mockResolvedValue({ id: "ag", versionNumber: 3, config: VALID });
  });

  it("sem achado: publica com o rascunho fixado no contador lido antes da validação", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(mocks.publish).toHaveBeenCalledWith("ag", "org-1", "u-1", { comment: "c", expectedDraftVersion: 5, breakGlass: undefined });
  });

  it("sem settings:ai não chega a validar nem publicar", async () => {
    mocks.requirePermission.mockResolvedValue(new Response(JSON.stringify({ message: "Acesso negado." }), { status: 403 }));
    const res = await call();
    expect(res.status).toBe(403);
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("validador que lança: 503, não publica, grava a recusa", async () => {
    mocks.validate.mockRejectedValue(new Error("db down"));
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("30");
    expect((await res.json()).code).toBe("VALIDATION_UNAVAILABLE");
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(refusedReason()).toEqual(["VALIDATION_UNAVAILABLE"]);
  });

  it("validador indisponível com ?force=1 e permissão: continua 503 (nada contorna)", async () => {
    mocks.crossOrg.mockRejectedValue(new Error("db down"));
    const res = await call(true);
    expect(res.status).toBe(503);
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("falha ao ler o rascunho: 503", async () => {
    mocks.snapshot.mockRejectedValue(new Error("db down"));
    expect((await call()).status).toBe(503);
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("agente que não é da organização: 404", async () => {
    mocks.snapshot.mockResolvedValue(null);
    expect((await call()).status).toBe(404);
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("referência a outra organização com ?force=1 e permissão: 409 crítico, não publica", async () => {
    mocks.crossOrg.mockResolvedValue([finding("referencia_outra_organizacao")]);
    mocks.validate.mockResolvedValue([finding("destino_desligado")]);
    const res = await call(true);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("CONFIG_BLOCKED");
    expect(body.breakGlass).toEqual({ allowed: false });
    expect(body.criticalFindings.map((x: { code: string }) => x.code)).toEqual(["referencia_outra_organizacao"]);
    expect(body.findings).toHaveLength(2);
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("configuração fora do formato com ?force=1: 409 crítico, sem consultar o resto", async () => {
    mocks.snapshot.mockResolvedValue({ raw: { name: 1, themes: "x" }, draftVersion: 5 });
    const res = await call(true);
    expect(res.status).toBe(409);
    expect((await res.json()).criticalFindings[0].code).toBe("configuracao_invalida");
    expect(mocks.validate).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("código de achado desconhecido é crítico", async () => {
    mocks.validate.mockResolvedValue([finding("validador_futuro_de_consentimento")]);
    const res = await call(true);
    expect(res.status).toBe(409);
    expect((await res.json()).breakGlass).toEqual({ allowed: false });
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("flexibilizável sem força: 409 no formato que a tela já entende, com o estado da quebra de vidro", async () => {
    mocks.validate.mockResolvedValue([finding("destino_desligado")]);
    const res = await call();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("CONFIG_BLOCKED");
    expect(body.findings.map((x: { code: string }) => x.code)).toEqual(["destino_desligado"]);
    expect(body.breakGlass).toEqual({ allowed: true, active: false });
    expect(refusedReason()).toEqual(["CONFIG_BLOCKED"]);
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("flexibilizável com força, sem a permissão separada: 403", async () => {
    mocks.validate.mockResolvedValue([finding("destino_desligado")]);
    mocks.checkPermission.mockResolvedValue(false);
    const res = await call(true);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({ code: "BREAK_GLASS_FORBIDDEN", required: "ai_agent:publish_break_glass" });
    expect(mocks.checkPermission.mock.calls[0][1]).toBe("ai_agent:publish_break_glass");
    expect(refusedReason()).toEqual(["BREAK_GLASS_FORBIDDEN"]);
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("flexibilizável com força e permissão, sem autorização vigente: 403 BREAK_GLASS_REQUIRED", async () => {
    mocks.validate.mockResolvedValue([finding("destino_desligado")]);
    mocks.publish.mockRejectedValue(new BreakGlassRequiredError());
    const res = await call(true);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("BREAK_GLASS_REQUIRED");
    expect(refusedReason()).toEqual(["BREAK_GLASS_REQUIRED"]);
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });

  it("flexibilizável com força, permissão e autorização vigente: publica, audita e alerta", async () => {
    mocks.validate.mockResolvedValue([finding("destino_desligado"), finding("destino_desligado"), finding("campo_inexistente")]);
    mocks.publish.mockResolvedValue({ id: "ag", versionNumber: 4, config: VALID, breakGlassGrantId: "g1" });
    const res = await call(true);
    expect(res.status).toBe(200);
    expect(mocks.publish).toHaveBeenCalledWith("ag", "org-1", "u-1", {
      comment: "c",
      expectedDraftVersion: 5,
      breakGlass: { flexibleCodes: ["destino_desligado", "campo_inexistente"] },
    });
    expect(mocks.logAudit).toHaveBeenCalledWith(expect.objectContaining({ entity: "ai_agent", entityId: "ag", action: "publish_break_glass_used", organizationId: "org-1", actorId: "u-1" }));
    expect(mocks.alert).toHaveBeenCalledWith("used", expect.objectContaining({ grantId: "g1", versionNumber: 4 }));
  });

  it("?force=1 sem achado que bloqueia publica normal, sem quebra de vidro", async () => {
    mocks.validate.mockResolvedValue([{ ...finding("gatilho_repetido"), severity: "avisa" }]);
    const res = await call(true);
    expect(res.status).toBe(200);
    expect(mocks.publish.mock.calls[0][3].breakGlass).toBeUndefined();
    expect(mocks.checkPermission).not.toHaveBeenCalled();
  });

  it("rascunho mudou entre validar e gravar: 409 DRAFT_CHANGED", async () => {
    mocks.publish.mockRejectedValue(new DraftChangedSinceValidationError(6));
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "DRAFT_CHANGED", draftVersion: 6 });
    expect(refusedReason()).toEqual(["DRAFT_CHANGED"]);
  });
});
