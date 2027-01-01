/** Segmento em uso por campanha que ainda vai montar o público não pode sumir. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  findUnique: vi.fn(),
  deleteMany: vi.fn(),
  campaigns: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    segment: { findUnique: h.findUnique, deleteMany: h.deleteMany },
    campaign: { findMany: h.campaigns },
  },
}));

import { deleteSegment, SegmentInUseError } from "@/services/segments";

describe("deleteSegment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findUnique.mockResolvedValue({ id: "seg-1" });
    h.campaigns.mockResolvedValue([]);
  });

  it("apaga quando nenhuma campanha depende dele, com a condição no próprio delete", async () => {
    h.deleteMany.mockResolvedValue({ count: 1 });
    await expect(deleteSegment("8")).resolves.toBe(true);
    expect(h.deleteMany).toHaveBeenCalledWith({
      where: {
        id: "seg-1",
        campaigns: { none: { status: { in: ["DRAFT", "SCHEDULED", "PROCESSING"] } } },
      },
    });
  });

  it("recusa e diz qual campanha usa o segmento", async () => {
    h.deleteMany.mockResolvedValue({ count: 0 });
    h.campaigns.mockResolvedValue([{ name: "Black Friday" }]);
    const err = await deleteSegment("seg-1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SegmentInUseError);
    expect((err as Error).message).toContain("Black Friday");
  });

  it("segmento inexistente não apaga nada", async () => {
    h.findUnique.mockResolvedValue(null);
    await expect(deleteSegment("x")).resolves.toBe(false);
    expect(h.deleteMany).not.toHaveBeenCalled();
  });
});
