/**
 * Cupons do produto: validação do payload, sincronização e decremento.
 * Store em memória que reproduz o UPDATE condicional (`quantity > 0`) do
 * updateMany — o mesmo filtro que o Postgres aplica numa única instrução.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  productId: string;
  code: string;
  mode: "UNLIMITED" | "LIMITED";
  quantity: number | null;
  discountPct: number | null;
};

const { store, prismaMock } = vi.hoisted(() => {
  const store = { rows: [] as Row[], seq: 0 };
  const match = (r: Row, w: Record<string, unknown>) => {
    if (w.id !== undefined) {
      if (typeof w.id === "string" && r.id !== w.id) return false;
      const notIn = (w.id as { notIn?: string[] })?.notIn;
      if (notIn && notIn.includes(r.id)) return false;
    }
    if (w.productId !== undefined && r.productId !== w.productId) return false;
    if (w.mode !== undefined && r.mode !== w.mode) return false;
    const gt = (w.quantity as { gt?: number } | undefined)?.gt;
    if (gt !== undefined && !(r.quantity != null && r.quantity > gt)) return false;
    return true;
  };
  const productCoupon = {
    async findMany({ where }: { where: Record<string, unknown> }) {
      return store.rows.filter((r) => match(r, where)).map((r) => ({ ...r }));
    },
    async findFirst({ where }: { where: Record<string, unknown> }) {
      const r = store.rows.find((x) => match(x, where));
      return r ? { ...r } : null;
    },
    async updateMany({
      where,
      data,
    }: {
      where: Record<string, unknown>;
      data: { quantity: { decrement: number } };
    }) {
      let count = 0;
      for (const r of store.rows) {
        if (!match(r, where)) continue;
        r.quantity = (r.quantity ?? 0) - data.quantity.decrement;
        count += 1;
      }
      return { count };
    },
    async deleteMany({ where }: { where: Record<string, unknown> }) {
      const before = store.rows.length;
      store.rows = store.rows.filter((r) => !match(r, where));
      return { count: before - store.rows.length };
    },
    async update({ where, data }: { where: { id: string }; data: Partial<Row> }) {
      const r = store.rows.find((x) => x.id === where.id)!;
      Object.assign(r, data);
      return { ...r };
    },
    async create({ data }: { data: Omit<Row, "id"> }) {
      const row = { id: `c${++store.seq}`, ...data } as Row;
      store.rows.push(row);
      return { ...row };
    },
  };
  const prismaMock = {
    productCoupon,
    async $transaction<T>(fn: (tx: unknown) => Promise<T>) {
      return fn(prismaMock);
    },
  };
  return { store, prismaMock };
});

vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: <T>(d: T) => d }));

import {
  CouponExhaustedError,
  CouponInputError,
  consumeCoupon,
  consumeProductCouponsOnSend,
  parseProductCoupons,
  syncProductCoupons,
} from "../product-coupons";

const row = (p: Partial<Row> & { id: string }): Row => ({
  productId: "p1",
  code: p.id.toUpperCase(),
  mode: "LIMITED",
  quantity: 1,
  discountPct: null,
  ...p,
});

beforeEach(() => {
  store.rows = [];
  store.seq = 0;
});

describe("parseProductCoupons", () => {
  it("aceita sem limite e quantidade; desconto vazio fica nulo", () => {
    expect(
      parseProductCoupons([
        { code: " POS10 ", mode: "UNLIMITED", quantity: 5, discountPct: "" },
        { code: "GRAD", mode: "LIMITED", quantity: "3", discountPct: 12.5 },
      ]),
    ).toEqual([
      { code: "POS10", mode: "UNLIMITED", quantity: null, discountPct: null },
      { code: "GRAD", mode: "LIMITED", quantity: 3, discountPct: 12.5 },
    ]);
  });

  it("cupom existente só com id passa sem campos", () => {
    expect(parseProductCoupons([{ id: "c1" }])).toEqual([{ id: "c1" }]);
  });

  it.each([
    [[{ code: "" }], /código/],
    [[{ code: "A", mode: "LIMITED" }], /quantidade/],
    [[{ code: "A", mode: "LIMITED", quantity: -1 }], /quantidade/],
    [[{ code: "A", mode: "LIMITED", quantity: 1.5 }], /quantidade/],
    [[{ code: "A", discountPct: 101 }], /desconto/],
    [[{ code: "A", mode: "XYZ" }], /modo/],
    [[{ code: "a" }, { code: "A" }], /repetido/],
    ["x", /lista/],
  ])("recusa %j", (input, msg) => {
    expect(() => parseProductCoupons(input)).toThrow(CouponInputError);
    expect(() => parseProductCoupons(input)).toThrow(msg);
  });
});

describe("syncProductCoupons", () => {
  it("cria novos, mantém os só com id (sem mexer no saldo) e apaga os ausentes", async () => {
    store.rows = [
      row({ id: "keep", code: "KEEP", quantity: 2 }),
      row({ id: "gone", code: "GONE" }),
      row({ id: "other", productId: "p2", code: "KEEP" }),
    ];
    await syncProductCoupons(
      "p1",
      parseProductCoupons([{ id: "keep" }, { code: "NOVO", mode: "LIMITED", quantity: 10 }]),
    );
    const p1 = store.rows.filter((r) => r.productId === "p1");
    expect(p1.map((r) => [r.code, r.quantity])).toEqual([
      ["KEEP", 2],
      ["NOVO", 10],
    ]);
    // Mesmo código em outro produto continua lá, com saldo próprio.
    expect(store.rows.find((r) => r.id === "other")).toBeTruthy();
  });

  it("recusa código novo igual ao de um cupom mantido", async () => {
    store.rows = [row({ id: "keep", code: "KEEP" })];
    await expect(
      syncProductCoupons("p1", parseProductCoupons([{ id: "keep" }, { code: "keep" }])),
    ).rejects.toThrow(/repetido/);
  });
});

describe("consumeCoupon", () => {
  it("decrementa até 0 e depois recusa", async () => {
    store.rows = [row({ id: "c1", code: "BLACK", quantity: 2 })];
    await expect(consumeCoupon("c1")).resolves.toEqual({ remaining: 1 });
    await expect(consumeCoupon("c1")).resolves.toEqual({ remaining: 0 });
    await expect(consumeCoupon("c1")).rejects.toBeInstanceOf(CouponExhaustedError);
    expect(store.rows[0].quantity).toBe(0);
  });

  it("concorrência: 5 consumos de um saldo 3 → 3 passam, 2 recusam, saldo 0", async () => {
    store.rows = [row({ id: "c1", quantity: 3 })];
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => consumeCoupon("c1")));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(2);
    expect(store.rows[0].quantity).toBe(0);
  });

  it("sem limite nunca acaba", async () => {
    store.rows = [row({ id: "c1", mode: "UNLIMITED", quantity: null })];
    for (let i = 0; i < 3; i++) {
      await expect(consumeCoupon("c1")).resolves.toEqual({ remaining: null });
    }
    expect(store.rows[0].quantity).toBeNull();
  });

  it("cupom inexistente → erro", async () => {
    await expect(consumeCoupon("nope")).rejects.toThrow(/não encontrado/);
  });
});

describe("consumeProductCouponsOnSend", () => {
  it("decrementa só os LIMITED com saldo do produto enviado", async () => {
    store.rows = [
      row({ id: "a", quantity: 2 }),
      row({ id: "b", quantity: 0 }),
      row({ id: "c", mode: "UNLIMITED", quantity: null }),
      row({ id: "d", productId: "p2", quantity: 5 }),
    ];
    await expect(consumeProductCouponsOnSend("p1")).resolves.toBe(1);
    await expect(consumeProductCouponsOnSend("p1")).resolves.toBe(1);
    await expect(consumeProductCouponsOnSend("p1")).resolves.toBe(0);
    expect(Object.fromEntries(store.rows.map((r) => [r.id, r.quantity]))).toEqual({
      a: 0,
      b: 0,
      c: null,
      d: 5,
    });
  });
});
