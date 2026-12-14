/**
 * Piloto externo: o ADMIN da empresa não desliga nem afrouxa a trava
 * antispam (`outbound.guard`) pela rota genérica, nem grava `platform.*`.
 * Demais chaves seguem funcionando.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ setOrgSetting: vi.fn(async () => undefined), deleteOrgSetting: vi.fn(async () => undefined) }));

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: vi.fn(async (fn: (s: unknown) => unknown) => fn({ user: { id: "u-admin", role: "ADMIN", organizationId: "org-1" } })),
}));
vi.mock("@/lib/org-settings", () => ({
  setOrgSetting: h.setOrgSetting,
  deleteOrgSetting: h.deleteOrgSetting,
  getOrgSetting: vi.fn(),
  getOrgSettingsByPrefix: vi.fn(),
}));
vi.mock("@/services/startup-cache", () => ({ orgSettingSpec: vi.fn() }));

import { DELETE, PUT } from "./route";

const put = (key: string, value: string) =>
  PUT(new Request("http://x/api/settings/org", { method: "PUT", body: JSON.stringify({ key, value }) }));
const del = (key: string) => DELETE(new Request(`http://x/api/settings/org?key=${encodeURIComponent(key)}`, { method: "DELETE" }));

beforeEach(() => vi.clearAllMocks());

describe("settings/org — chaves de proteção da plataforma", () => {
  it.each([
    ["outbound.guard", '{"enabled":false}'],
    [" outbound.guard ", '{"convMax":1000}'],
    ["platform.qualquer", "x"],
  ])("PUT %s → 403 PLATFORM_SETTING, nada gravado", async (key, value) => {
    const res = (await put(key, value)) as Response;
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "PLATFORM_SETTING" });
    expect(h.setOrgSetting).not.toHaveBeenCalled();
  });

  it("DELETE outbound.guard → 403", async () => {
    const res = (await del("outbound.guard")) as Response;
    expect(res.status).toBe(403);
    expect(h.deleteOrgSetting).not.toHaveBeenCalled();
  });

  it("chave comum continua gravando", async () => {
    const res = (await put("conversation.keepAgentOnEnd", "true")) as Response;
    expect(res.status).toBe(200);
    expect(h.setOrgSetting).toHaveBeenCalledWith("conversation.keepAgentOnEnd", "true");
  });
});
