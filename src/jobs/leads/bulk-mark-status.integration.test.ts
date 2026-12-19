/**
 * O UPDATE em lote de ganhar/perder (`markDealsTerminalBatch`) contra Postgres
 * REAL e descartável (`INTEGRATION_PG=1`, banco local terminado em `_test`).
 * Só o que o prisma falso não prova: o horário gravado com a sessão em outro
 * fuso, o isolamento por organização e o que muda no negócio enquanto o lote
 * espera a linha. Sem o banco, é pulado.
 *
 * Preparar: `DATABASE_URL=postgresql://.../xxx_test bash scripts/ci/migrate-test-db.sh`
 * e rodar com `INTEGRATION_PG=1`.
 */
import { randomBytes } from "node:crypto";

import type { Prisma } from "@prisma/client";
import type { Job } from "bullmq";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: vi.fn().mockResolvedValue(undefined),
  notifyDealStageChanged: vi.fn().mockResolvedValue(undefined),
}));
// Telemetria em segundo plano: gravaria depois de a organização ser apagada.
vi.mock("@/services/deal-outcome/record", () => ({
  noteDealEventForOutcome: vi.fn(),
  noteDealStatusForOutcome: vi.fn(),
}));

const ON = process.env.INTEGRATION_PG === "1";
const sfx = randomBytes(4).toString("hex");
const TZ = "America/Sao_Paulo";

describe.skipIf(!ON)("ganhar/perder em lote (Postgres real)", () => {
  const databaseUrl = process.env.DATABASE_URL!;
  let db: typeof import("@/lib/prisma-base").prismaBase;
  let seq = 0;
  type World = { org: string; pipeline: string; stage: Record<"a" | "b" | "won" | "lost", string> };
  let A: World;
  let B: World;

  async function world(n: string): Promise<World> {
    const org = `bms-${n}-${sfx}`;
    await db.organization.create({ data: { id: org, name: org, slug: org } });
    await db.pipeline.create({ data: { id: `${org}-p`, organizationId: org, number: 1, name: "P", slug: "p" } });
    const stage = { a: `${org}-a`, b: `${org}-b`, won: `${org}-won`, lost: `${org}-lost` };
    await db.stage.createMany({
      data: Object.entries(stage).map(([k, id], i) => ({
        id,
        organizationId: org,
        pipelineId: `${org}-p`,
        number: i + 1,
        position: i,
        name: k,
        slug: k,
        isWon: k === "won",
        isLost: k === "lost",
      })),
    });
    return { org, pipeline: `${org}-p`, stage };
  }

  async function deal(w: World, stage: keyof World["stage"] = "a"): Promise<string> {
    const number = ++seq;
    const id = `${w.org}-d${number}`;
    await db.deal.create({
      data: { id, organizationId: w.org, number, title: id, stageId: w.stage[stage], position: number },
    });
    return id;
  }
  const read = (id: string) => db.deal.findUniqueOrThrow({ where: { id } });

  async function inOrg<T>(w: World, fn: () => Promise<T>): Promise<T> {
    const { runWithContext } = await import("@/lib/request-context");
    return runWithContext({ organizationId: w.org, userId: "u", isSuperAdmin: false }, fn) as Promise<T>;
  }
  const batch = (w: World, ids: string[]) =>
    inOrg(w, async () => (await import("@/services/deals")).markDealsTerminalBatch(ids, "WON"));
  const job = (w: World, dealIds: string[]) =>
    inOrg(w, async () =>
      (await import("./bulk-mark-status.job")).processBulkMarkStatus(
        { operationId: "sem-registro", organizationId: w.org, initiatedByUserId: "u", dealIds, status: "WON" } as never,
        { id: "j", attemptsMade: 0 } as Job<never>,
      ),
    );

  /**
   * Altera os negócios em outra transação, que só confirma quando o lote já
   * leu as linhas e está parado no UPDATE, esperando por elas.
   */
  async function whileBatchWaits<T>(
    change: (tx: Prisma.TransactionClient) => Promise<unknown>,
    run: () => Promise<T>,
  ): Promise<T> {
    const started: Promise<T>[] = [];
    await db.$transaction(
      async (tx) => {
        await change(tx);
        const [me] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        started.push(run());
        await vi.waitFor(
          async () => {
            const [row] = await db.$queryRaw<{ n: number }[]>`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND ${me!.pid}::int = ANY(pg_blocking_pids(pid))`;
            expect(row!.n).toBeGreaterThan(0);
          },
          { timeout: 8_000, interval: 25 },
        );
      },
      { timeout: 10_000 },
    );
    return started[0]!;
  }

  beforeAll(async () => {
    // Vale para toda conexão do client, que só nasce no import abaixo.
    const url = new URL(databaseUrl);
    url.searchParams.set("options", `-c TimeZone=${TZ}`);
    process.env.DATABASE_URL = url.toString();
    db = (await import("@/lib/prisma-base")).prismaBase;
    [A, B] = [await world("a"), await world("b")];
  });
  afterAll(async () => {
    if (ON) process.env.DATABASE_URL = databaseUrl;
    if (A && B) await db.organization.deleteMany({ where: { id: { in: [A.org, B.org] } } });
  });

  it("grava closedAt em UTC com a sessão em outro fuso", async () => {
    expect(await db.$queryRaw`SHOW TimeZone`).toEqual([{ TimeZone: TZ }]);
    const id = await deal(A);
    await batch(A, [id]);
    const saved = await read(id);
    expect(saved).toMatchObject({ status: "WON", stageId: A.stage.won });
    expect(Math.abs(saved.closedAt!.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it("id de outra organização no lote fica intacto", async () => {
    const [mine, foreign] = [await deal(A), await deal(B)];
    const before = await read(foreign);
    const r = await batch(A, [foreign, mine]);
    expect(r.updated.map((u) => u.dealId)).toEqual([mine]);
    expect(r.skipped).toEqual([foreign]);
    expect(await read(foreign)).toEqual(before);
  });

  it("negócio que mudou de etapa no meio fica de fora do UPDATE e é refeito sozinho", async () => {
    const [moved, other] = [await deal(A), await deal(A)];
    const move = (id: string) => (tx: Prisma.TransactionClient) =>
      tx.deal.update({ where: { id }, data: { stageId: A.stage.b } });

    const r = await whileBatchWaits(move(moved), () => batch(A, [moved, other]));
    expect(r.updated.map((u) => u.dealId)).toEqual([other]);
    expect(r.skipped).toEqual([moved]);
    expect(await read(moved)).toMatchObject({ status: "OPEN", stageId: A.stage.b, closedAt: null });

    const redone = await deal(A);
    await whileBatchWaits(move(redone), () => job(A, [redone]));
    expect(await read(redone)).toMatchObject({ status: "WON", stageId: A.stage.won });
  });

  it("produto e cota adicionados durante o lote recebem a baixa e o consumo", async () => {
    const org = A.org;
    const [withProduct, withQuota, plain] = [await deal(A), await deal(A), await deal(A)];
    const product = await db.product.create({
      data: { organizationId: org, number: 1, name: "P", price: 100, inventoryPools: { create: { organizationId: org, consumeTrigger: "ON_WON", allowNegative: true } } },
    });
    const quota = await db.discountQuota.create({
      data: { organizationId: org, name: "Q", discountType: "FIXED", discountValue: 10, validFrom: new Date(0) },
    });

    await whileBatchWaits(
      async (tx) => {
        await tx.dealProduct.create({
          data: { organizationId: org, dealId: withProduct, productId: product.id, quantity: 2, unitPrice: 100 },
        });
        await tx.dealQuota.create({
          data: { organizationId: org, dealId: withQuota, quotaId: quota.id, status: "SELECTED", valueSnapshot: 10, typeSnapshot: "FIXED" },
        });
        // Como na seleção de cota: o preço do negócio trava a linha.
        await tx.deal.updateMany({
          where: { id: { in: [withProduct, withQuota] } },
          data: { priceFullSnapshot: 200, priceFinalSnapshot: 190 },
        });
      },
      () => job(A, [withProduct, withQuota, plain]),
    );

    const moves = await db.inventoryMovement.findMany({ where: { dealId: withProduct } });
    expect(moves.map((m) => [m.reason, m.delta])).toEqual([["SALE", -2]]);
    const used = await db.dealQuota.findMany({ where: { dealId: withQuota } });
    expect(used.map((q) => q.status)).toEqual(["CONSUMED"]);
    expect((await db.discountQuota.findUniqueOrThrow({ where: { id: quota.id } })).qtyConsumed).toBe(1);
    const prices = await Promise.all([withProduct, withQuota, plain].map(read));
    expect(prices.map((d) => Number(d.priceFullSnapshot))).toEqual([200, 0, 0]);
    expect(prices.every((d) => d.status === "WON")).toBe(true);
  });
});
