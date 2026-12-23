/** Rota genérica de configurações: o registro durável do gateway (`ai.gw.once:`) fica fora; as outras chaves seguem iguais. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  role: "ADMIN" as string,
}));
vi.mock("@/lib/auth-helpers", () => ({ withOrgContext: vi.fn(async (fn: (s: unknown) => unknown) => fn({ user: { id: "u", role: h.role, organizationId: "org-1" } })) }));
vi.mock("@/lib/org-settings", () => ({
  getOrgSetting: vi.fn(async (k: string) => h.store.get(k) ?? null),
  getOrgSettingsByPrefix: vi.fn(async (p: string) => new Map([...h.store].filter(([k]) => k.startsWith(p)))),
  setOrgSetting: vi.fn(async (k: string, v: string) => { h.store.set(k, v); }),
  deleteOrgSetting: vi.fn(async (k: string) => { h.store.delete(k); }),
}));
vi.mock("@/lib/cache/response-cache", () => ({ respondWithCachedJson: vi.fn(async (_r: unknown, spec: { load: () => Promise<unknown> }) => Response.json(await spec.load())) }));
vi.mock("@/services/startup-cache", () => ({
  orgSettingSpec: (_u: unknown, q: { key: string } | { prefix: string }) => "key" in q
    ? { load: async () => ({ key: q.key, value: h.store.get(q.key) ?? null }) }
    : { load: async () => Object.fromEntries([...h.store].filter(([k]) => k.startsWith(q.prefix))) },
}));
vi.mock("@/lib/proactive-release", () => ({ PROACTIVE_RELEASE_GUARDED_KEYS: ["guarded.release"] }));
vi.mock("@/lib/proactive-send-guard", () => ({ PROACTIVE_HOLD_MAX_HOURS_KEY: "guarded.hold", PROACTIVE_SENDS_STOPPED_KEY: "guarded.stopped" }));

import { DELETE, GET, PUT } from "./route";

const LEDGER = "ai.gw.once:turn-1:act_x:abc";
const get = (qs: string) => GET(new Request(`http://x/api/settings/org?${qs}`));
const put = (body: unknown) => PUT(new Request("http://x/api/settings/org", { method: "PUT", body: JSON.stringify(body) }));

beforeEach(() => {
  h.role = "ADMIN";
  h.store.clear();
  h.store.set(LEDGER, '{"v":1}');
  h.store.set("ai.gateway", "cfg");
  h.store.set("ai.outra", "x");
  h.store.set("conversation.sign", "on");
});

describe("/api/settings/org e o registro do gateway", () => {
  it("não lê por chave nem por prefixo do registro", async () => {
    expect((await get(`key=${encodeURIComponent(LEDGER)}`)).status).toBe(403);
    expect((await get("prefix=ai.gw.once:")).status).toBe(403);
    expect((await get("prefix=ai.gw.once:turn-1")).status).toBe(403);
  });
  it("prefixo mais amplo devolve o mesmo de antes, sem as linhas do registro", async () => {
    const body = await (await get("prefix=ai.")).json();
    expect(body).toEqual({ "ai.gateway": "cfg", "ai.outra": "x" });
    expect(await (await get("prefix=a")).json()).toEqual({ "ai.gateway": "cfg", "ai.outra": "x", });
  });
  it("não aceita escrita nem remoção do registro; a linha não muda", async () => {
    expect((await put({ key: LEDGER, value: "x" })).status).toBe(403);
    expect((await DELETE(new Request(`http://x/api/settings/org?key=${encodeURIComponent(LEDGER)}`, { method: "DELETE" }))).status).toBe(403);
    expect(h.store.get(LEDGER)).toBe('{"v":1}');
  });
  it("outras chaves: leitura, escrita e remoção seguem iguais", async () => {
    expect(await (await get("key=ai.gateway")).json()).toEqual({ key: "ai.gateway", value: "cfg" });
    expect(await (await get("prefix=conversation.")).json()).toEqual({ "conversation.sign": "on" });
    expect((await put({ key: "ai.nova", value: "1" })).status).toBe(200);
    expect(h.store.get("ai.nova")).toBe("1");
    expect((await DELETE(new Request("http://x/api/settings/org?key=ai.nova", { method: "DELETE" }))).status).toBe(200);
    expect(h.store.has("ai.nova")).toBe(false);
    expect((await put({ key: "guarded.stopped", value: "1" })).status).toBe(409);
  });
  it("membro continua só com o que já podia", async () => {
    h.role = "MEMBER";
    expect((await get("prefix=ai.")).status).toBe(403);
    expect(await (await get("prefix=conversation.")).json()).toEqual({ "conversation.sign": "on" });
  });
});
