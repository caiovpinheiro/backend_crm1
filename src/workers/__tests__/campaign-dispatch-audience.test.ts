/** Campanha que ficou sem segmento e sem filtros não pode sair para todos. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://127.0.0.1:6379";
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    campaign: null as unknown,
    update: vi.fn(async (_a: unknown) => ({})),
    findContacts: vi.fn(async (_a: unknown): Promise<unknown[]> => []),
  };
});
vi.mock("ioredis", () => ({ default: class Redis { async eval() { return 0; } duplicate() { return this; } } }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: { campaign: { findUnique: vi.fn(async () => h.campaign) } },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { campaign: { update: h.update }, contact: { findMany: h.findContacts } },
}));

import { handleDispatch } from "@/workers/campaigns-worker";

const base = { id: "c1", organizationId: "o1", status: "SCHEDULED", segment: null, filters: null };

describe("handleDispatch: público da campanha", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(["SCHEDULED", "PROCESSING"])("sem segmento e sem filtros (%s): falha sem buscar contatos", async (status) => {
    h.campaign = { ...base, status };
    await handleDispatch({ campaignId: "c1" });
    expect(h.findContacts).not.toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }),
    );
  });

  it("filtro {} gravado é a escolha de todos os contatos e continua valendo", async () => {
    h.campaign = { ...base, filters: {} };
    await handleDispatch({ campaignId: "c1" });
    expect(h.findContacts).toHaveBeenCalledTimes(1);
  });

  it("segmento presente usa os filtros dele", async () => {
    h.campaign = { ...base, segment: { filters: { companyId: "emp-1" } } };
    await handleDispatch({ campaignId: "c1" });
    expect(h.findContacts).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ companyId: "emp-1" }) }),
    );
  });
});
