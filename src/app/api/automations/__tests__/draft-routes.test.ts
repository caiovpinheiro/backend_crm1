/** Rotas de rascunho, publicação e volta de versão: permissão, entrada e recusas. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  permissions: new Set<string>(),
  get: vi.fn(),
  save: vi.fn(),
  discard: vi.fn(),
  publish: vi.fn(),
  restore: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: (fn: (s: unknown) => unknown) => fn({ user: { id: "u1", organizationId: "org1" } }),
}));
vi.mock("@/lib/authz", () => ({
  requirePermission: async (_u: unknown, key: string) =>
    h.permissions.has(key) ? null : Response.json({ message: "Sem permissão", required: key }, { status: 403 }),
}));
vi.mock("@/services/automation-drafts", () => {
  class AutomationDraftError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
      readonly details = {},
    ) {
      super(message);
    }
  }
  return {
    AutomationDraftError,
    getAutomationDraft: h.get,
    saveAutomationDraft: h.save,
    discardAutomationDraft: h.discard,
    publishAutomationDraft: h.publish,
    restoreAutomationVersion: h.restore,
  };
});

import { DELETE, GET, PUT } from "@/app/api/automations/[id]/draft/route";
import { POST as PUBLISH } from "@/app/api/automations/[id]/publish/route";
import { POST as RESTORE } from "@/app/api/automations/[id]/versions/[version]/restore/route";
import { AutomationDraftError } from "@/services/automation-drafts";

const ctx = { params: Promise.resolve({ id: "a1" }) };
const vctx = (version: string) => ({ params: Promise.resolve({ id: "a1", version }) });
const req = (method: string, body?: unknown, qs = "") =>
  new Request(`http://x/api${qs}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeEach(() => {
  vi.clearAllMocks();
  h.permissions = new Set(["automation:view", "automation:edit", "automation:publish"]);
  for (const fn of [h.get, h.save, h.discard, h.publish, h.restore]) fn.mockResolvedValue({ revision: 1 });
});

describe("permissão", () => {
  it("quem só edita salva e descarta o rascunho, mas não publica nem volta versão", async () => {
    h.permissions = new Set(["automation:view", "automation:edit"]);
    expect((await PUT(req("PUT", { expectedRevision: 0, name: "X" }), ctx)).status).toBe(200);
    expect((await DELETE(req("DELETE", undefined, "?expectedRevision=1"), ctx)).status).toBe(200);
    const denied = [await PUBLISH(req("POST", { expectedRevision: 1 }), ctx), await RESTORE(req("POST"), vctx("1"))];
    for (const res of denied) {
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ required: "automation:publish" });
    }
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.restore).not.toHaveBeenCalled();
  });

  it("quem só vê lê o rascunho e não salva", async () => {
    h.permissions = new Set(["automation:view"]);
    expect((await GET(req("GET"), ctx)).status).toBe(200);
    expect((await PUT(req("PUT", { expectedRevision: 0, name: "X" }), ctx)).status).toBe(403);
    expect((await DELETE(req("DELETE", undefined, "?expectedRevision=1"), ctx)).status).toBe(403);
  });
});

describe("entrada", () => {
  it.each([
    ["sem revisão", { name: "X" }],
    ["revisão negativa", { expectedRevision: -1, name: "X" }],
    ["nada para salvar", { expectedRevision: 0 }],
    ["nome vazio", { expectedRevision: 0, name: " " }],
    ["passo sem config", { expectedRevision: 0, steps: [{ type: "finish" }] }],
    ["passos que não são lista", { expectedRevision: 0, steps: {} }],
    ["opção que não é booleana", { expectedRevision: 0, allowManualRun: "sim" }],
    ["corpo que não é objeto", [1]],
  ])("%s → 400", async (_n, body) => {
    expect((await PUT(req("PUT", body), ctx)).status).toBe(400);
    expect(h.save).not.toHaveBeenCalled();
  });

  it("`active` no corpo não chega ao rascunho", async () => {
    await PUT(req("PUT", { expectedRevision: 2, name: " X ", active: true }), ctx);
    expect(h.save).toHaveBeenCalledWith("org1", "a1", { name: "X" }, 2);
  });

  it("publicar, descartar e voltar exigem número válido", async () => {
    expect((await PUBLISH(req("POST"), ctx)).status).toBe(400);
    expect((await DELETE(req("DELETE"), ctx)).status).toBe(400);
    expect((await DELETE(req("DELETE", undefined, "?expectedRevision=abc"), ctx)).status).toBe(400);
    for (const v of ["0", "abc", "9999999999"]) expect((await RESTORE(req("POST"), vctx(v))).status).toBe(404);
    expect(h.restore).not.toHaveBeenCalled();
  });
});

describe("respostas", () => {
  it("recusa prevista devolve status, código e detalhes", async () => {
    h.publish.mockRejectedValue(new AutomationDraftError(409, "LIVE_CHANGED", "mudou", { live: { versionNumber: 4, token: "t" } }));
    const res = await PUBLISH(req("POST", { expectedRevision: 1 }), ctx);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ message: "mudou", code: "LIVE_CHANGED", live: { versionNumber: 4, token: "t" } });
  });

  it("erro inesperado vira 500 sem vazar o detalhe", async () => {
    h.save.mockRejectedValue(new Error('relation "automation_drafts" does not exist'));
    const res = await PUT(req("PUT", { expectedRevision: 0, name: "X" }), ctx);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: "Erro ao salvar o rascunho." });
  });

  it("automação de outra organização → 404", async () => {
    for (const fn of [h.get, h.save, h.discard, h.publish, h.restore]) fn.mockResolvedValue(null);
    const all = [
      await GET(req("GET"), ctx),
      await PUT(req("PUT", { expectedRevision: 0, name: "X" }), ctx),
      await DELETE(req("DELETE", undefined, "?expectedRevision=1"), ctx),
      await PUBLISH(req("POST", { expectedRevision: 1 }), ctx),
      await RESTORE(req("POST"), vctx("1")),
    ];
    expect(all.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
  });
});
