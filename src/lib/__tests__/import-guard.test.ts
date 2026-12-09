/**
 * `assertNoActiveImport` (M6) bloqueia novo import enquanto houver outro
 * PENDING/PROCESSING na org. Um import cujo job morreu (worker reiniciado,
 * job perdido no Redis, falha definitiva) ficava PROCESSING para sempre e
 * travava a org inteira. Agora import sem progresso há mais que o teto de
 * inatividade é marcado FAILED e deixa de bloquear.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  findMany: vi.fn(),
  updateMany: vi.fn(async () => ({ count: 0 })),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { bulkOperation: { findMany: h.findMany, updateMany: h.updateMany } },
}));

import { assertNoActiveImport } from "@/lib/import-guard";

const MIN = 60_000;

function op(id: string, minutesSinceUpdate: number) {
  return {
    id,
    type: "DEAL_IMPORT",
    status: "PROCESSING",
    createdAt: new Date(Date.now() - minutesSinceUpdate * MIN),
    updatedAt: new Date(Date.now() - minutesSinceUpdate * MIN),
  };
}

describe("assertNoActiveImport", () => {
  beforeEach(() => {
    h.findMany.mockReset();
    h.updateMany.mockClear();
    delete process.env.IMPORT_STALE_AFTER_MINUTES;
  });

  it("libera quando não há import ativo", async () => {
    h.findMany.mockResolvedValue([]);
    expect(await assertNoActiveImport()).toBeNull();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it("bloqueia (409) quando há import ativo com progresso recente", async () => {
    h.findMany.mockResolvedValue([op("op-live", 2)]);
    const res = await assertNoActiveImport();
    expect(res?.status).toBe(409);
    expect(await res!.json()).toMatchObject({ operationId: "op-live" });
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it("marca como FAILED e libera o import parado além do teto", async () => {
    h.findMany.mockResolvedValue([op("op-stuck", 6 * 60)]);
    expect(await assertNoActiveImport()).toBeNull();
    expect(h.updateMany).toHaveBeenCalledTimes(1);
    const arg = (h.updateMany.mock.calls[0] as unknown as [
      { where: { id: { in: string[] }; status: unknown; updatedAt: { lt: Date } }; data: { status: string } },
    ])[0];
    expect(arg.where.id.in).toEqual(["op-stuck"]);
    // Guarda contra corrida: só falha se continuar ativo e sem progresso.
    expect(arg.where.status).toEqual({ in: ["PENDING", "PROCESSING"] });
    expect(arg.where.updatedAt.lt).toBeInstanceOf(Date);
    expect(arg.data.status).toBe("FAILED");
  });

  it("continua bloqueando se, além do parado, houver um ativo vivo", async () => {
    h.findMany.mockResolvedValue([op("op-stuck", 6 * 60), op("op-live", 1)]);
    const res = await assertNoActiveImport();
    expect(res?.status).toBe(409);
    expect(await res!.json()).toMatchObject({ operationId: "op-live" });
    expect(h.updateMany).toHaveBeenCalledTimes(1);
  });

  it("respeita IMPORT_STALE_AFTER_MINUTES", async () => {
    process.env.IMPORT_STALE_AFTER_MINUTES = "10";
    h.findMany.mockResolvedValue([op("op-a", 15)]);
    expect(await assertNoActiveImport()).toBeNull();
  });
});
