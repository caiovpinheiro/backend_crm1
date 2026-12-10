/**
 * Cupons do produto (`ProductCoupon`).
 *
 * - `parseProductCoupons`: valida o array `coupons` do `PUT /api/products/:id`.
 * - `syncProductCoupons`: grava o array (cria novos, atualiza os enviados com
 *   campos, apaga os que saíram da lista). Cupom existente enviado só com `id`
 *   fica como está — o saldo consumido enquanto o modal estava aberto não volta.
 * - `consumeCoupon`: consome 1 unidade de um cupom; recusa quando esgotado.
 * - `consumeProductCouponsOnSend`: consome 1 unidade de cada cupom `LIMITED`
 *   com saldo do produto enviado (chamado por `markMessageProductSent`).
 *
 * Decremento atômico: um único `UPDATE ... SET quantity = quantity - 1 WHERE
 * quantity > 0` (updateMany). Duas chamadas simultâneas nunca levam o saldo
 * abaixo de 0; a tabela ainda tem CHECK `quantity >= 0`.
 */
import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { withOrgFromCtx } from "@/lib/prisma-helpers";

export type ProductCouponMode = "UNLIMITED" | "LIMITED";

export const MAX_COUPON_CODE_LENGTH = 64;

export type CouponDraft = {
  id?: string;
  /** Campos presentes = gravar. Cupom existente só com `id` não muda. */
  code?: string;
  mode?: ProductCouponMode;
  quantity?: number | null;
  discountPct?: number | null;
};

export class CouponInputError extends Error {}

export class CouponNotFoundError extends Error {
  constructor() {
    super("Cupom não encontrado.");
  }
}

export class CouponExhaustedError extends Error {
  readonly code = "COUPON_EXHAUSTED";
  constructor(couponCode: string) {
    super(`Cupom ${couponCode} esgotado.`);
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseOne(raw: unknown, index: number): CouponDraft {
  const r = asRecord(raw);
  if (!r) throw new CouponInputError(`Cupom ${index + 1}: formato inválido.`);
  const draft: CouponDraft = {};
  if (typeof r.id === "string" && r.id.trim()) draft.id = r.id.trim();

  const hasFields =
    r.code !== undefined || r.mode !== undefined || r.quantity !== undefined ||
    r.discountPct !== undefined;
  if (draft.id && !hasFields) return draft;

  const code = typeof r.code === "string" ? r.code.trim() : "";
  if (!code) throw new CouponInputError(`Cupom ${index + 1}: informe o código.`);
  if (code.length > MAX_COUPON_CODE_LENGTH) {
    throw new CouponInputError(
      `Cupom ${code.slice(0, 20)}…: código com mais de ${MAX_COUPON_CODE_LENGTH} caracteres.`,
    );
  }
  draft.code = code;

  const modeRaw = typeof r.mode === "string" ? r.mode.toUpperCase() : "UNLIMITED";
  if (modeRaw !== "UNLIMITED" && modeRaw !== "LIMITED") {
    throw new CouponInputError(`Cupom ${code}: modo inválido.`);
  }
  draft.mode = modeRaw;

  if (modeRaw === "LIMITED") {
    const q = Number(r.quantity);
    if (r.quantity === null || r.quantity === "" || !Number.isInteger(q) || q < 0) {
      throw new CouponInputError(`Cupom ${code}: informe a quantidade (número inteiro ≥ 0).`);
    }
    if (q > 2147483647) throw new CouponInputError(`Cupom ${code}: quantidade muito alta.`);
    draft.quantity = q;
  } else {
    draft.quantity = null;
  }

  // Desconto opcional: vazio = sem desconto (o cupom existe do mesmo jeito).
  if (r.discountPct === undefined || r.discountPct === null || r.discountPct === "") {
    draft.discountPct = null;
  } else {
    const d = Number(r.discountPct);
    if (!Number.isFinite(d) || d < 0 || d > 100) {
      throw new CouponInputError(`Cupom ${code}: desconto deve ficar entre 0 e 100%.`);
    }
    draft.discountPct = Math.round(d * 100) / 100;
  }
  return draft;
}

/** Valida o array `coupons`. Lança `CouponInputError` com mensagem amigável. */
export function parseProductCoupons(raw: unknown): CouponDraft[] {
  if (!Array.isArray(raw)) throw new CouponInputError("coupons deve ser uma lista.");
  const drafts = raw.map(parseOne);
  const seen = new Set<string>();
  for (const d of drafts) {
    if (!d.code) continue;
    const key = d.code.toLowerCase();
    if (seen.has(key)) throw new CouponInputError(`Cupom ${d.code} repetido neste produto.`);
    seen.add(key);
  }
  return drafts;
}

/**
 * Grava os cupons do produto. Lista enviada = estado final: o que não veio é
 * apagado. Código repetido com um cupom que ficou só com `id` → `CouponInputError`.
 */
export async function syncProductCoupons(productId: string, drafts: CouponDraft[]) {
  const existing = await prisma.productCoupon.findMany({
    where: { productId },
    select: { id: true, code: true },
  });
  const existingById = new Map(existing.map((c) => [c.id, c]));
  const keepIds = new Set(drafts.filter((d) => d.id && existingById.has(d.id)).map((d) => d.id!));

  // Código final de cada cupom (os mantidos sem campos usam o código atual).
  const finalCodes = new Set<string>();
  for (const d of drafts) {
    const code = d.code ?? (d.id ? existingById.get(d.id)?.code : undefined);
    if (!code) continue;
    const key = code.toLowerCase();
    if (finalCodes.has(key)) throw new CouponInputError(`Cupom ${code} repetido neste produto.`);
    finalCodes.add(key);
  }

  await prisma.$transaction(async (tx) => {
    await tx.productCoupon.deleteMany({
      where: { productId, id: { notIn: [...keepIds] } },
    });
    for (const d of drafts) {
      const known = d.id ? existingById.has(d.id) : false;
      if (known && d.code === undefined) continue;
      const fields = {
        code: d.code!,
        mode: d.mode!,
        quantity: d.quantity ?? null,
        discountPct: d.discountPct ?? null,
      };
      if (known) {
        await tx.productCoupon.update({ where: { id: d.id! }, data: fields });
      } else if (d.code !== undefined) {
        await tx.productCoupon.create({ data: withOrgFromCtx({ productId, ...fields }) });
      }
      // `id` desconhecido sem campos (apagado em outra aba): ignora.
    }
  });
}

/**
 * Consome 1 unidade do cupom. `UNLIMITED` sempre passa (`remaining: null`).
 * `LIMITED` sem saldo → `CouponExhaustedError`; o saldo nunca fica negativo.
 */
export async function consumeCoupon(couponId: string): Promise<{ remaining: number | null }> {
  const res = await prisma.productCoupon.updateMany({
    where: { id: couponId, mode: "LIMITED", quantity: { gt: 0 } },
    data: { quantity: { decrement: 1 } },
  });
  const coupon = await prisma.productCoupon.findFirst({
    where: { id: couponId },
    select: { code: true, mode: true, quantity: true },
  });
  if (!coupon) throw new CouponNotFoundError();
  if (coupon.mode === "UNLIMITED") return { remaining: null };
  if (res.count === 0) throw new CouponExhaustedError(coupon.code);
  return { remaining: coupon.quantity ?? 0 };
}

/**
 * Produto enviado ao cliente: consome 1 unidade de cada cupom `LIMITED` do
 * produto que ainda tem saldo. Cupom esgotado fica em 0 (não é consumido) e
 * `UNLIMITED` não muda. Devolve quantos cupons foram decrementados.
 */
export async function consumeProductCouponsOnSend(productId: string): Promise<number> {
  const res = await prisma.productCoupon.updateMany({
    where: { productId, mode: "LIMITED", quantity: { gt: 0 } },
    data: { quantity: { decrement: 1 } },
  });
  return res.count;
}

/** Serialização para a API (Decimal → number). */
export function serializeCoupon(c: {
  id: string;
  code: string;
  mode: string;
  quantity: number | null;
  discountPct: Prisma.Decimal | number | null;
}) {
  return {
    id: c.id,
    code: c.code,
    mode: c.mode as ProductCouponMode,
    quantity: c.quantity,
    discountPct: c.discountPct == null ? null : Number(c.discountPct),
  };
}
