/**
 * Rota administrativa do kill switch de envio proativo (E0.1): permissão,
 * leitura direta, trilha de auditoria de acionar/retirar. A rota genérica de
 * settings não escreve a chave.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  value: null as string | null,
  denied: null as Response | null,
  upsert: vi.fn(async (_a: unknown) => ({})),
  logAudit: vi.fn(async (_a: unknown) => undefined),
  setOrgSetting: vi.fn(async () => undefined),
  deleteOrgSetting: vi.fn(async () => undefined),
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { organizationSetting: { findFirst: vi.fn(async () => (h.value === null ? null : { value: h.value })) } },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    organizationSetting: {
      findFirst: vi.fn(async () => (h.value === null ? null : { value: h.value, updatedAt: new Date("2026-11-30T12:00:00Z") })),
      upsert: h.upsert,
    },
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: vi.fn(async () => ({ ok: true, session: { user: { id: "u-admin", email: "a@x", organizationId: "org-1", role: "ADMIN" } } })),
  requirePermission: vi.fn(async (_u: unknown, key: string) => (key === "settings:proactive_sends" ? h.denied : null)),
  withOrgContext: vi.fn(async (fn: (s: unknown) => unknown) => fn({ user: { id: "u-admin", role: "ADMIN", organizationId: "org-1" } })),
}));
vi.mock("@/lib/audit/log", () => ({ logAudit: h.logAudit }));
vi.mock("@/lib/cache/versions", () => ({ bumpCacheVersion: vi.fn(async () => undefined), cacheVersionName: (a: string, b: string) => `${a}:${b}` }));
vi.mock("@/lib/org-settings", () => ({
  setOrgSetting: h.setOrgSetting,
  deleteOrgSetting: h.deleteOrgSetting,
  getOrgSetting: vi.fn(),
  getOrgSettingsByPrefix: vi.fn(),
}));
vi.mock("@/services/startup-cache", () => ({ orgSettingSpec: vi.fn() }));

import { GET, PUT } from "./route";
import { PUT as ORG_PUT, DELETE as ORG_DELETE } from "../org/route";

const put = (body: unknown) =>
  PUT(new Request("http://x/api/settings/proactive-sends", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

beforeEach(() => {
  vi.clearAllMocks();
  h.value = null;
  h.denied = null;
});

describe("/api/settings/proactive-sends", () => {
  it("GET: estado lido direto no banco", async () => {
    expect(await (await GET()).json()).toMatchObject({ stopped: false, readable: true });
    h.value = "true";
    expect(await (await GET()).json()).toMatchObject({ stopped: true, readable: true });
  });

  it("sem a permissão settings:proactive_sends: 403, nada muda", async () => {
    h.denied = new Response(JSON.stringify({ message: "negado", required: "settings:proactive_sends" }), { status: 403 });
    expect((await put({ stopped: true })).status).toBe(403);
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.logAudit).not.toHaveBeenCalled();
  });

  it("acionar: grava \"true\" e a trilha (quem, antes/depois, motivo)", async () => {
    const res = await put({ stopped: true, reason: "campanha errada saindo" });
    expect(await res.json()).toEqual({ stopped: true, previous: false, holdMaxHours: 24 });
    expect(h.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { value: "true" } }));
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({
      entity: "settings",
      entityId: "proactive.sendsStopped",
      action: "proactive_sends_stop",
      organizationId: "org-1",
      actorId: "u-admin",
      before: { stopped: false, holdMaxHours: 24 },
      after: { stopped: true, holdMaxHours: 24 },
      metadata: { reason: "campanha errada saindo" },
    }));
  });

  it("retirar: grava \"false\" e a trilha de retirada", async () => {
    h.value = "true";
    await put({ stopped: false });
    expect(h.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { value: "false" } }));
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "proactive_sends_release", before: { stopped: true, holdMaxHours: 24 }, after: { stopped: false, holdMaxHours: 24 } }));
  });

  it("corpo inválido: 400", async () => {
    expect((await put({ stopped: "sim" })).status).toBe(400);
    expect(h.upsert).not.toHaveBeenCalled();
  });
});

describe("/api/settings/org não escreve a chave do kill switch", () => {
  it("PUT e DELETE da chave: 409, sem gravar", async () => {
    const r1 = await ORG_PUT(new Request("http://x/api/settings/org", { method: "PUT", body: JSON.stringify({ key: "proactive.sendsStopped", value: "false" }) }));
    expect(r1.status).toBe(409);
    const r2 = await ORG_DELETE(new Request("http://x/api/settings/org?key=proactive.sendsStopped", { method: "DELETE" }));
    expect(r2.status).toBe(409);
    expect(h.setOrgSetting).not.toHaveBeenCalled();
    expect(h.deleteOrgSetting).not.toHaveBeenCalled();
  });

  it("outras chaves continuam gravando", async () => {
    const r = await ORG_PUT(new Request("http://x/api/settings/org", { method: "PUT", body: JSON.stringify({ key: "deals.x", value: "1" }) }));
    expect(r.status).toBe(200);
    expect(h.setOrgSetting).toHaveBeenCalledWith("deals.x", "1");
  });
});

describe("/api/settings/proactive-sends — validade e relógio do acionamento", () => {
  it("acionar de novo com a chave já acionada não regrava (não reinicia a validade dos retidos)", async () => {
    h.value = "true";
    await put({ stopped: true });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.logAudit).toHaveBeenCalledTimes(1);
  });

  it("holdMaxHours dentro do teto grava a chave de validade, com trilha", async () => {
    await put({ stopped: true, holdMaxHours: 6 });
    expect(h.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { organizationId_key: { organizationId: "org-1", key: "proactive.holdMaxHours" } },
      update: { value: "6" },
    }));
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({ after: { stopped: true, holdMaxHours: 6 } }));
  });

  it("holdMaxHours fora do teto (0 ou 73): 400", async () => {
    expect((await put({ stopped: true, holdMaxHours: 73 })).status).toBe(400);
    expect((await put({ stopped: true, holdMaxHours: 0 })).status).toBe(400);
  });

  it("ritmo de soltura, teto de atraso e backoff: gravam as chaves, com trilha; fora da faixa: 400", async () => {
    await put({ stopped: false, releaseRatePerMinute: 30, maxDelayMinutes: 120, backoffMaxMinutes: 60 });
    for (const [key, value] of [
      ["proactive.release.ratePerMinute", "30"],
      ["proactive.hold.maxDelayMinutes", "120"],
      ["proactive.hold.backoffMaxMinutes", "60"],
    ]) {
      expect(h.upsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { organizationId_key: { organizationId: "org-1", key } },
        update: { value },
      }));
    }
    expect(h.logAudit).toHaveBeenCalledWith(expect.objectContaining({
      after: { stopped: false, holdMaxHours: 24, releaseRatePerMinute: 30, maxDelayMinutes: 120, backoffMaxMinutes: 60 },
    }));
    expect((await put({ stopped: false, releaseRatePerMinute: 0 })).status).toBe(400);
    expect((await put({ stopped: false, maxDelayMinutes: 5000 })).status).toBe(400);
    expect((await put({ stopped: false, backoffMaxMinutes: 4 })).status).toBe(400);
  });

  it("a rota genérica também recusa as chaves de soltura", async () => {
    for (const key of ["proactive.release.ratePerMinute", "proactive.hold.maxDelayMinutes", "proactive.hold.backoffMaxMinutes"]) {
      const r = await ORG_PUT(new Request("http://x/api/settings/org", { method: "PUT", body: JSON.stringify({ key, value: "5" }) }));
      expect(r.status).toBe(409);
    }
  });

  it("a rota genérica também recusa a chave de validade", async () => {
    const r = await ORG_PUT(new Request("http://x/api/settings/org", { method: "PUT", body: JSON.stringify({ key: "proactive.holdMaxHours", value: "72" }) }));
    expect(r.status).toBe(409);
  });
});
