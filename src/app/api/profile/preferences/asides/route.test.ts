/**
 * PATCH /api/profile/preferences/asides — ordem/visibilidade pessoais das
 * secoes das laterais. Grava em `user_preferences.asides` do usuario da
 * sessao; `reset` zera a coluna; sem teto por papel.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(),
  findUnique: vi.fn(),
  bumpMeBootstrap: vi.fn(),
}));

const SESSION = {
  user: { id: "u1", organizationId: "org1", isSuperAdmin: false },
};

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: async (cb: (s: unknown) => unknown) => cb(SESSION),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    userPreference: { upsert: mocks.upsert, findUnique: mocks.findUnique },
  },
}));
vi.mock("@/lib/cache/response-families", () => ({
  bumpMeBootstrap: mocks.bumpMeBootstrap,
}));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { Prisma } from "@prisma/client";

import { PATCH } from "@/app/api/profile/preferences/asides/route";
import { getAsidesPreferences } from "@/services/user-preferences";

function patch(body: unknown): Request {
  return new Request("https://api.test/api/profile/preferences/asides", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const ITEMS = [
  { key: "contact", enabled: true, order: 0 },
  { key: "deal-fields", enabled: false, order: 1 },
  { key: "tasks", enabled: true, order: 2 },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.upsert.mockResolvedValue({});
  mocks.bumpMeBootstrap.mockResolvedValue(undefined);
});

describe("PATCH /api/profile/preferences/asides", () => {
  it("salva os itens do usuario da sessao e invalida o bootstrap", async () => {
    const res = (await PATCH(patch({ items: ITEMS }))) as Response;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ asides: { items: ITEMS } });
    expect(mocks.upsert).toHaveBeenCalledWith({
      where: { userId: "u1" },
      update: { asides: { items: ITEMS } },
      create: { userId: "u1", asides: { items: ITEMS } },
    });
    expect(mocks.bumpMeBootstrap).toHaveBeenCalledWith("org1", "u1");
  });

  it("aceita chave qualquer do frontend (sem teto por papel) e descarta campos extras", async () => {
    const res = (await PATCH(
      patch({
        items: [{ key: "secao-nova-do-front", enabled: true, order: 0, extra: 1 }],
      }),
    )) as Response;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      asides: { items: [{ key: "secao-nova-do-front", enabled: true, order: 0 }] },
    });
  });

  it("reset zera a coluna e devolve asides null", async () => {
    const res = (await PATCH(patch({ reset: true }))) as Response;

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ asides: null });
    expect(mocks.upsert).toHaveBeenCalledWith({
      where: { userId: "u1" },
      update: { asides: Prisma.DbNull },
      create: { userId: "u1" },
    });
    expect(mocks.bumpMeBootstrap).toHaveBeenCalledWith("org1", "u1");
  });

  it.each([
    ["sem items nem reset", {}],
    ["chave repetida", { items: [ITEMS[0], { ...ITEMS[1], key: "contact" }] }],
    ["chave vazia", { items: [{ key: "", enabled: true, order: 0 }] }],
    ["chave longa", { items: [{ key: "x".repeat(101), enabled: true, order: 0 }] }],
    ["order fracionado", { items: [{ key: "a", enabled: true, order: 1.5 }] }],
    ["order acima do teto", { items: [{ key: "a", enabled: true, order: 1001 }] }],
    ["enabled nao booleano", { items: [{ key: "a", enabled: "sim", order: 0 }] }],
    [
      "itens demais",
      { items: Array.from({ length: 51 }, (_, i) => ({ key: `s${i}`, enabled: true, order: i })) },
    ],
  ])("recusa %s com 400 { message }", async (_label, body) => {
    const res = (await PATCH(patch(body))) as Response;

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ message: "Dados inválidos." });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.bumpMeBootstrap).not.toHaveBeenCalled();
  });

  it("recusa JSON invalido com 400", async () => {
    const res = (await PATCH(patch("{nao-e-json"))) as Response;

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: "JSON inválido." });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("falha do banco vira 500 { message }", async () => {
    mocks.upsert.mockRejectedValueOnce(new Error("db down"));

    const res = (await PATCH(patch({ items: ITEMS }))) as Response;

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ message: "Erro ao salvar as seções." });
    expect(mocks.bumpMeBootstrap).not.toHaveBeenCalled();
  });
});

describe("getAsidesPreferences", () => {
  it("devolve null quando nunca salvou ou depois do reset", async () => {
    mocks.findUnique.mockResolvedValueOnce(null);
    expect(await getAsidesPreferences("u1")).toBeNull();
    mocks.findUnique.mockResolvedValueOnce({ asides: null });
    expect(await getAsidesPreferences("u1")).toBeNull();
    expect(mocks.findUnique).toHaveBeenCalledWith({
      where: { userId: "u1" },
      select: { asides: true },
    });
  });

  it("devolve os itens salvos e ignora entradas malformadas", async () => {
    mocks.findUnique.mockResolvedValueOnce({
      asides: { items: [...ITEMS, { key: 1 }, null] },
    });
    expect(await getAsidesPreferences("u1")).toEqual({ items: ITEMS });
  });
});
