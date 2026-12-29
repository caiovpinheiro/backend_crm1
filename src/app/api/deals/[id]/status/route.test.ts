/**
 * PUT /api/deals/:id/status — ganho, perda e reabrir.
 *
 * As permissões são as reais (`requirePermissionForUser`, `requireStageScope`,
 * `can`): só o que vem do banco (`loadAuthzContext`, grants, etapa) é simulado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MANAGER_PERMISSIONS, MEMBER_PERMISSIONS } from "@/lib/authz/presets";

const h = vi.hoisted(() => ({
  session: null as unknown,
  authz: {} as Record<string, unknown>,
  scopeGrants: {} as Record<string, unknown>,
  existing: null as unknown,
  lossReasonRequired: false,
  markDealWon: vi.fn(),
  markDealLost: vi.fn(),
  reopenDeal: vi.fn(),
  createDealEvent: vi.fn(),
  fireTrigger: vi.fn(),
  notifyDealStageChanged: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => h.session) }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { stage: { findFirst: vi.fn(async () => ({ pipelineId: "pipe-1" })) } },
}));
vi.mock("@/lib/feature-flags", () => ({ isFeatureEnabled: vi.fn(async () => false) }));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  loadAuthzContext: vi.fn(async () => h.authz),
}));
vi.mock("@/lib/authz/scope-grants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/scope-grants")>()),
  getScopeGrants: vi.fn(async () => h.scopeGrants),
}));
vi.mock("@/lib/org-settings", () => ({
  getOrgSettingBool: vi.fn(async () => h.lossReasonRequired),
}));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: h.fireTrigger,
  notifyDealStageChanged: h.notifyDealStageChanged,
}));
vi.mock("@/services/deals", () => ({
  getDealById: vi.fn(async () => h.existing),
  createDealEvent: h.createDealEvent,
  markDealWon: h.markDealWon,
  markDealLost: h.markDealLost,
  reopenDeal: h.reopenDeal,
}));

import { PUT } from "./route";

function authz(permissions: readonly string[], extra: Record<string, unknown> = {}) {
  return {
    userId: "user_a",
    organizationId: "org_1",
    isSuperAdmin: false,
    isAdmin: false,
    permissions: new Set(permissions),
    stageView: null,
    stageDeny: new Set(),
    pipelineDeny: new Set(),
    stageEdit: null,
    ...extra,
  };
}

function put(body: unknown) {
  return PUT(
    new Request("https://api.test/api/deals/42/status", {
      method: "PUT",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: "42" }) },
  );
}

function expectNothingWritten() {
  for (const fn of [
    h.markDealWon,
    h.markDealLost,
    h.reopenDeal,
    h.createDealEvent,
    h.fireTrigger,
    h.notifyDealStageChanged,
  ]) {
    expect(fn).not.toHaveBeenCalled();
  }
}

const BODIES = [
  ["ganho", { status: "WON" }],
  ["perda", { status: "LOST", lostReason: "Preço" }],
  ["reabrir", { status: "OPEN" }],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  h.session = {
    user: { id: "user_a", role: "MEMBER", organizationId: "org_1", isSuperAdmin: false },
  };
  h.authz = authz(["deal:view", "deal:edit"]);
  h.scopeGrants = {};
  h.lossReasonRequired = false;
  h.existing = {
    id: "deal-1",
    status: "OPEN",
    stageId: "stage-a",
    contactId: "c1",
    // Dono é outra pessoa: o PUT do negócio não confere dono ao trocar status.
    ownerId: "user_b",
    stage: { id: "stage-a", name: "Novo", pipeline: { id: "pipe-1", name: "Funil" } },
  };
  h.markDealWon.mockResolvedValue({ id: "deal-1", status: "WON", stageId: "stage-won" });
  h.markDealLost.mockResolvedValue({ id: "deal-1", status: "LOST", stageId: "stage-lost" });
  h.reopenDeal.mockResolvedValue({ id: "deal-1", status: "OPEN", stageId: "stage-a" });
  h.createDealEvent.mockResolvedValue(undefined);
  h.fireTrigger.mockResolvedValue(undefined);
  h.notifyDealStageChanged.mockResolvedValue(undefined);
});

describe("PUT /api/deals/:id/status — com permissão, igual a antes", () => {
  it("ganho: grava, registra evento, dispara gatilhos e devolve o negócio", async () => {
    const res = await put({ status: "WON" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "deal-1", status: "WON", stageId: "stage-won" });
    expect(h.markDealWon).toHaveBeenCalledExactlyOnceWith("deal-1");
    expect(h.createDealEvent).toHaveBeenCalledExactlyOnceWith(
      "deal-1", "user_a", "STATUS_CHANGED", { from: "OPEN", to: "WON" },
    );
    expect(h.fireTrigger).toHaveBeenCalledExactlyOnceWith("deal_won", {
      dealId: "deal-1", contactId: "c1", data: { fromStatus: "OPEN" },
    });
    expect(h.notifyDealStageChanged).toHaveBeenCalledExactlyOnceWith(
      "deal-1", "stage-a", "stage-won", { contactId: "c1" },
    );
  });

  it("perda: grava o motivo sem espaços, registra evento e dispara gatilhos", async () => {
    const res = await put({ status: "LOST", lostReason: "  Preço  " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "deal-1", status: "LOST", stageId: "stage-lost" });
    expect(h.markDealLost).toHaveBeenCalledExactlyOnceWith("deal-1", "Preço");
    expect(h.createDealEvent).toHaveBeenCalledExactlyOnceWith(
      "deal-1", "user_a", "STATUS_CHANGED", { from: "OPEN", to: "LOST", lostReason: "Preço" },
    );
    expect(h.fireTrigger).toHaveBeenCalledExactlyOnceWith("deal_lost", {
      dealId: "deal-1", contactId: "c1", data: { fromStatus: "OPEN", lostReason: "Preço" },
    });
    expect(h.notifyDealStageChanged).toHaveBeenCalledExactlyOnceWith(
      "deal-1", "stage-a", "stage-lost", { contactId: "c1" },
    );
  });

  it("reabrir: grava, registra evento e não dispara ganho/perda", async () => {
    h.existing = { ...(h.existing as object), status: "LOST" };
    const res = await put({ status: "OPEN" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "deal-1", status: "OPEN", stageId: "stage-a" });
    expect(h.reopenDeal).toHaveBeenCalledExactlyOnceWith("deal-1");
    expect(h.createDealEvent).toHaveBeenCalledExactlyOnceWith(
      "deal-1", "user_a", "STATUS_CHANGED", { from: "LOST", to: "OPEN" },
    );
    expect(h.fireTrigger).not.toHaveBeenCalled();
    expect(h.notifyDealStageChanged).toHaveBeenCalledExactlyOnceWith(
      "deal-1", "stage-a", "stage-a", { contactId: "c1" },
    );
  });

  it("corpo recusado continua 400; negócio inexistente continua 404", async () => {
    expect((await put("{")).status).toBe(400);
    expect((await put({ status: "GANHO" })).status).toBe(400);
    expect((await put({ status: "LOST" })).status).toBe(400);
    h.existing = null;
    expect((await put({ status: "WON" })).status).toBe(404);
    expectNothingWritten();
  });
});

describe("PUT /api/deals/:id/status — quem passa", () => {
  // Chaves de negócio do papel como a migração 20260601000000_authz_foundation gravou.
  const roles: Array<[string, Record<string, unknown>]> = [
    ["Operador (catálogo)", authz(MEMBER_PERMISSIONS)],
    ["Gestor (catálogo)", authz(MANAGER_PERMISSIONS)],
    ["Operador (migração antiga)", authz(["deal:view", "deal:create", "deal:edit"])],
    [
      "Gestor (migração antiga)",
      authz(["deal:view", "deal:create", "deal:edit", "deal:delete", "deal:transfer_owner"]),
    ],
    ["Administrador", authz([], { isAdmin: true })],
    ["Super-admin", authz([], { isAdmin: true, isSuperAdmin: true })],
    ["curinga deal:*", authz(["deal:*"])],
  ];
  for (const [label, ctx] of roles) {
    it.each(BODIES)(`${label}: %s`, async (_name, body) => {
      h.authz = ctx;
      expect((await put(body)).status).toBe(200);
    });
  }

  it("exceção por usuário editLeads vale como no PUT do negócio", async () => {
    h.authz = authz(["deal:view"]);
    h.scopeGrants = { crm: { editLeads: { users: { user_a: true } } } };
    expect((await put({ status: "WON" })).status).toBe(200);
  });
});

describe("PUT /api/deals/:id/status — quem não passa", () => {
  it.each(BODIES)("sem deal:edit: %s devolve 403 e não grava", async (_name, body) => {
    h.authz = authz(["deal:view"]);
    const res = await put(body);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: "Acesso negado.", required: "deal:edit" });
    expectNothingWritten();
  });

  it("sem deal:view: 403 e não grava", async () => {
    h.authz = authz(["deal:edit"]);
    const res = await put({ status: "WON" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: "Acesso negado.", required: "deal:view" });
    expectNothingWritten();
  });

  it.each(BODIES)("etapa bloqueada para o papel: %s devolve 403 e não grava", async (_name, body) => {
    h.authz = authz(["deal:view", "deal:edit"], { stageDeny: new Set(["stage-a"]) });
    const res = await put(body);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: "Acesso negado à etapa." });
    expectNothingWritten();
  });

  it("funil bloqueado para o papel: 403 e não grava", async () => {
    h.authz = authz(["deal:view", "deal:edit"], { pipelineDeny: new Set(["pipe-1"]) });
    const res = await put({ status: "WON" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: "Acesso negado ao funil." });
    expectNothingWritten();
  });

  it.each([
    ["sem sessão", null],
    ["sessão expirada, sem usuário", { expires: "2026-01-01T00:00:00.000Z" }],
  ])("não logado (%s): 401 e não grava", async (_name, session) => {
    h.session = session;
    const res = await put({ status: "WON" });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ message: "Não autorizado." });
    expectNothingWritten();
  });
});
