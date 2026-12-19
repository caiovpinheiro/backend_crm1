import { beforeEach, describe, expect, it, vi } from "vitest";

/** Dublê de `organization_settings`: UNIQUE (organizationId, key), `updateMany` com igualdade de `value`. */
const db = vi.hoisted(() => {
  const rows = new Map<string, { organizationId: string; key: string; value: string; updatedAt: Date }>();
  const flags = { failDoneWrite: 0 };
  class Uniq extends Error { code = "P2002"; }
  const id = (o: string, k: string) => `${o}|${k}`;
  const tick = () => new Promise((r) => setImmediate(r));
  const organizationSetting = {
    create: async ({ data }: any) => { await tick(); const k = id(data.organizationId, data.key); if (rows.has(k)) throw new Uniq("dup"); rows.set(k, { ...data, updatedAt: new Date() }); return data; },
    findUnique: async ({ where }: any) => { await tick(); const r = rows.get(id(where.organizationId_key.organizationId, where.organizationId_key.key)); return r ? { ...r } : null; },
    findMany: async ({ where }: any) => [...rows.values()].filter((r) => r.organizationId === where.organizationId && r.key.startsWith(where.key.startsWith)).map((r) => ({ ...r })),
    updateMany: async ({ where, data }: any) => {
      await tick();
      if (flags.failDoneWrite > 0 && String(data.value).includes('"state":"done"')) { flags.failDoneWrite -= 1; throw new Error("db down"); }
      const r = rows.get(id(where.organizationId, where.key));
      if (!r || r.value !== where.value) return { count: 0 };
      r.value = data.value; return { count: 1 };
    },
    deleteMany: async () => ({ count: 0 }),
  };
  return { rows, flags, organizationSetting };
});
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { organizationSetting: db.organizationSetting } }));
vi.mock("@/services/ai/turn-manager", () => ({ turnStaleMs: () => 1000 }));

import { actionKey, loadActionLedger, normalizeActionArgs, runOnce } from "../once";

const P = { organizationId: "org-1", groupId: "turn-1", type: "send_product", args: { productId: "p1" } };
let now = 1_000_000;
const clock = () => now;
beforeEach(() => { db.rows.clear(); db.flags.failDoneWrite = 0; now = 1_000_000; });

describe("chave da ação", () => {
  it("ordem das chaves e espaços não mudam a chave; argumento diferente muda", () => {
    expect(actionKey("t", "x", { a: " um  dois ", b: 1 })).toBe(actionKey("t", "x", { b: 1, a: "um dois", c: undefined }));
    expect(actionKey("t", "x", { a: "um" })).not.toBe(actionKey("t", "x", { a: "dois" }));
    expect(actionKey("t", "x", {})).not.toBe(actionKey("t2", "x", {}));
    expect(actionKey("t", "x", {})).not.toBe(actionKey("t", "y", {}));
    expect(normalizeActionArgs({ z: [1, { b: 2, a: 1 }] })).toBe('{"z":[1,{"a":1,"b":2}]}');
  });
});

describe("ação durável", () => {
  it("reprocessamento depois de gravado: não repete e devolve o resultado", async () => {
    const fn = vi.fn(async () => ({ ok: true, id: "msg-9" }));
    const a = await runOnce({ ...P, now: clock }, fn);
    expect(a).toMatchObject({ status: "ran", recorded: true });
    // Reinício simulado: nada em memória é reutilizado; só as linhas do banco.
    vi.resetModules();
    const fresh = await import("../once");
    const b = await fresh.runOnce({ ...P, now: clock }, fn);
    expect(b).toEqual({ status: "replayed", result: { ok: true, id: "msg-9" }, via: "ledger" });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await fresh.loadActionLedger("org-1", "turn-1")).toMatchObject([{ type: "send_product", state: "done", result: { ok: true, id: "msg-9" } }]);
  });
  it("dois workers ao mesmo tempo: só um executa", async () => {
    let n = 0;
    const slow = async () => { n += 1; await new Promise((r) => setTimeout(r, 20)); return { done: true, id: "w1" }; };
    const [x, y] = await Promise.all([runOnce({ ...P, now: clock }, slow), runOnce({ ...P, now: clock }, slow)]);
    expect(n).toBe(1);
    expect([x.status, y.status].sort()).toEqual(["in_progress", "ran"]);
    const z = await runOnce({ ...P, now: clock }, slow);
    expect(z).toMatchObject({ status: "replayed", result: { done: true, id: "w1" } });
    expect(n).toBe(1);
  });
  it("ação em grupos ou tipos diferentes é independente", async () => {
    const fn = vi.fn(async () => 1);
    await runOnce({ ...P, now: clock }, fn);
    await runOnce({ ...P, groupId: "turn-2", now: clock }, fn);
    await runOnce({ ...P, type: "move_stage", now: clock }, fn);
    expect(fn).toHaveBeenCalledTimes(3);
  });
  it("queda entre executar e gravar: não repete (no máximo uma vez) e o resultado se perde", async () => {
    const fn = vi.fn(async () => "enviado");
    db.flags.failDoneWrite = 1; // o processo "morre" ao gravar o resultado
    expect(await runOnce({ ...P, now: clock }, fn)).toMatchObject({ status: "ran", recorded: false });
    now += 5_000; // a concessão venceu: o dono é dado como morto
    const retry = await runOnce({ ...P, now: clock }, fn);
    expect(retry).toMatchObject({ status: "in_doubt" });
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it("em dúvida com reconcile: recupera o resultado sem repetir", async () => {
    const fn = vi.fn(async () => "enviado");
    db.flags.failDoneWrite = 1;
    await runOnce({ ...P, now: clock }, fn);
    now += 5_000;
    const r = await runOnce({ ...P, now: clock, reconcile: async () => ({ found: true, result: "enviado" }) }, fn);
    expect(r).toEqual({ status: "replayed", result: "enviado", via: "reconcile" });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await runOnce({ ...P, now: clock }, fn)).toMatchObject({ status: "replayed", via: "ledger" });
  });
  it("em dúvida e idempotente: executa de novo, uma só vez entre concorrentes", async () => {
    const fn = vi.fn(async () => "ok");
    db.flags.failDoneWrite = 1;
    await runOnce({ ...P, now: clock }, fn);
    now += 5_000;
    const [a, b] = await Promise.all([runOnce({ ...P, idempotent: true, now: clock }, fn), runOnce({ ...P, idempotent: true, now: clock }, fn)]);
    expect(fn).toHaveBeenCalledTimes(2); // 1 original + 1 retomada (não 3)
    expect([a, b].filter((x) => x.status === "ran")).toHaveLength(1);
    expect(["in_progress", "replayed"]).toContain([a, b].find((x) => x.status !== "ran")!.status);
    expect([a, b].filter((x) => x.status === "ran")).toHaveLength(1);
  });
  it("dono vivo (dentro da concessão) não é atropelado", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const first = runOnce({ ...P, now: clock }, async () => { await gate; return "a"; });
    await new Promise((r) => setTimeout(r, 10));
    now += 500;
    const second = await runOnce({ ...P, idempotent: true, now: clock }, async () => "b");
    expect(second.status).toBe("in_progress");
    release(); await first;
  });
  it("fn que lança: estado desconhecido, não repete sem reconcile/idempotência", async () => {
    await expect(runOnce({ ...P, now: clock }, async () => { throw new Error("rede"); })).rejects.toThrow("rede");
    const fn = vi.fn(async () => "x");
    expect(await runOnce({ ...P, now: clock }, fn)).toMatchObject({ status: "in_doubt" });
    expect(fn).not.toHaveBeenCalled();
    expect((await loadActionLedger("org-1", "turn-1"))[0].state).toBe("unknown");
  });
  it("falha definitiva (ok=false) libera a linha: a próxima tentativa executa", async () => {
    const ok = (r: { ok: boolean }) => r.ok;
    expect(await runOnce({ ...P, ok, now: clock }, async () => ({ ok: false }))).toMatchObject({ status: "ran", recorded: false });
    expect(await runOnce({ ...P, ok, now: clock }, async () => ({ ok: true }))).toMatchObject({ status: "ran", recorded: true });
    expect(await runOnce({ ...P, ok, now: clock }, async () => ({ ok: true }))).toMatchObject({ status: "replayed" });
  });
});

describe("o registro não guarda texto (privacidade)", () => {
  it("só hash, estado, ids e números; texto do cliente, da resposta e de notas some", async () => {
    const SECRET = "fala-secreta-do-cliente";
    await runOnce({ ...P, type: "act:add_note", args: { content: SECRET }, now: clock }, async () => ({
      ok: true, text: `resposta com ${SECRET}`, whenText: SECRET, messageId: "msg-1", sentMessageIds: ["msg-1", "msg-2"], count: 2,
      action: { type: "add_note", content: SECRET, productId: "p1" }, error: undefined,
    }));
    const raw = [...db.rows.values()].map((r) => r.value).join("|");
    expect(raw).not.toContain(SECRET);
    const [e] = await loadActionLedger("org-1", "turn-1");
    expect(e.sentMessageIds).toEqual(["msg-1", "msg-2"]);
    expect(e.args).toMatch(/^[0-9a-f]{32}$/);
    expect(e.result).toEqual({ ok: true, messageId: "msg-1", sentMessageIds: ["msg-1", "msg-2"], count: 2, action: { type: "add_note", productId: "p1" } });
  });
  it("erro lançado grava só o nome do erro, nunca a mensagem", async () => {
    await expect(runOnce({ ...P, now: clock }, async () => { throw new Error("texto do cliente aqui"); })).rejects.toThrow();
    expect([...db.rows.values()][0].value).not.toContain("texto do cliente");
  });
});
