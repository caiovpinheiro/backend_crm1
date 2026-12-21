import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  prisma: {
    campaign: { findUnique: vi.fn() },
    campaignRecipient: { groupBy: vi.fn(), findMany: vi.fn() },
    tag: { findFirst: vi.fn(), findUnique: vi.fn() },
    tagOnContact: { createMany: vi.fn(), deleteMany: vi.fn() },
  },
  createTag: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: h.prisma }));
vi.mock("@/services/tags", () => ({ createTag: h.createTag }));

import {
  createCampaignRetryTag,
  getCampaignRetrySummary,
  isRetryableFailure,
  removeRetryTagOnDelivery,
  retryTagName,
} from "@/services/campaign-retry";

const OPT_OUT = "O destinatário recusou mensagens de marketing neste WhatsApp. (Meta: x) (code 131050)";
const LIMIT = "Meta limitou esta mensagem de marketing. (Meta: y) (code 131049)";
const NO_CHANNEL = "Sem conversa anterior para resolver o canal de envio.";

beforeEach(() => vi.clearAllMocks());

describe("isRetryableFailure", () => {
  it("bloqueia opt-out, experimento, não entregável e conta inexistente", () => {
    expect(isRetryableFailure(OPT_OUT)).toBe(false);
    expect(isRetryableFailure("x (code 130472)")).toBe(false);
    expect(isRetryableFailure("x (code 131026)")).toBe(false);
    expect(isRetryableFailure("x (code 133010)")).toBe(false);
  });
  it("libera limite de marketing, canal sem conversa e erros sem código", () => {
    expect(isRetryableFailure(LIMIT)).toBe(true);
    expect(isRetryableFailure(NO_CHANNEL)).toBe(true);
    expect(isRetryableFailure(null)).toBe(true);
  });
});

describe("retryTagName", () => {
  it("usa o nome da campanha e o dia em São Paulo", () => {
    // 02:00 UTC de 22/12 ainda é 21/12 em São Paulo.
    expect(retryTagName(" perdido2112 ", new Date("2026-12-22T02:00:00Z"))).toBe("ERRO · perdido2112 · 21/12");
  });
});

describe("getCampaignRetrySummary", () => {
  it("agrupa por código e separa o que pode ser reenviado", async () => {
    h.prisma.campaign.findUnique.mockResolvedValue({ id: "c1", name: "perdido2112", status: "COMPLETED" });
    h.prisma.campaignRecipient.groupBy.mockResolvedValue([
      { errorMessage: NO_CHANNEL, _count: { _all: 1110 } },
      { errorMessage: LIMIT, _count: { _all: 100 } },
      { errorMessage: "Meta limitou esta mensagem de marketing. (Meta: z) (code 131049)", _count: { _all: 48 } },
      { errorMessage: OPT_OUT, _count: { _all: 3 } },
    ]);
    const s = await getCampaignRetrySummary("c1");
    expect(s.retryableCount).toBe(1258);
    expect(s.blockedCount).toBe(3);
    expect(s.canRetry).toBe(true);
    expect(s.reasons.map((r) => [r.count, r.retryable])).toEqual([
      [1110, true],
      [148, true],
      [3, false],
    ]);
  });

  it("campanha ainda enviando não pode refazer", async () => {
    h.prisma.campaign.findUnique.mockResolvedValue({ id: "c1", name: "x", status: "SENDING" });
    h.prisma.campaignRecipient.groupBy.mockResolvedValue([{ errorMessage: LIMIT, _count: { _all: 1 } }]);
    expect((await getCampaignRetrySummary("c1")).canRetry).toBe(false);
  });
});

describe("createCampaignRetryTag", () => {
  it("cria a tag e marca só quem pode receber de novo", async () => {
    h.prisma.campaign.findUnique.mockResolvedValue({ id: "c1", name: "perdido2112", status: "COMPLETED" });
    h.prisma.campaignRecipient.findMany.mockResolvedValue([
      { contactId: "a", errorMessage: NO_CHANNEL },
      { contactId: "b", errorMessage: LIMIT },
      { contactId: "c", errorMessage: OPT_OUT },
    ]);
    h.prisma.tag.findFirst.mockResolvedValue(null);
    h.createTag.mockResolvedValue({ id: "t1", name: "ERRO · perdido2112 · 21/12" });

    const out = await createCampaignRetryTag("c1");

    expect(out).toMatchObject({ tagId: "t1", tagged: 2, blocked: 1 });
    expect(h.prisma.tagOnContact.createMany).toHaveBeenCalledWith({
      data: [
        { contactId: "a", tagId: "t1" },
        { contactId: "b", tagId: "t1" },
      ],
      skipDuplicates: true,
    });
  });

  it("reaproveita a tag do mesmo dia", async () => {
    h.prisma.campaign.findUnique.mockResolvedValue({ id: "c1", name: "x", status: "COMPLETED" });
    h.prisma.campaignRecipient.findMany.mockResolvedValue([{ contactId: "a", errorMessage: LIMIT }]);
    h.prisma.tag.findFirst.mockResolvedValue({ id: "t0", name: "ERRO · x · 21/12" });
    await createCampaignRetryTag("c1");
    expect(h.createTag).not.toHaveBeenCalled();
  });

  it("recusa campanha em andamento", async () => {
    h.prisma.campaign.findUnique.mockResolvedValue({ id: "c1", name: "x", status: "SENDING" });
    await expect(createCampaignRetryTag("c1")).rejects.toMatchObject({ status: 409 });
  });
});

describe("removeRetryTagOnDelivery", () => {
  it("tira a tag de erro quando a campanha é de reenvio", async () => {
    h.prisma.campaign.findUnique.mockResolvedValue({ retryTagId: "t1" });
    await removeRetryTagOnDelivery("retry-1", "a");
    expect(h.prisma.tagOnContact.deleteMany).toHaveBeenCalledWith({ where: { contactId: "a", tagId: "t1" } });
  });

  it("campanha comum: não mexe em tag", async () => {
    h.prisma.campaign.findUnique.mockResolvedValue({ retryTagId: null });
    await removeRetryTagOnDelivery("normal-1", "a");
    expect(h.prisma.tagOnContact.deleteMany).not.toHaveBeenCalled();
  });
});
