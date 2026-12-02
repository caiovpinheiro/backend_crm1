import { beforeEach, describe, expect, it, vi } from "vitest";

const { fireTrigger, hasActiveAutomations, prismaMock } = vi.hoisted(() => ({
  fireTrigger: vi.fn(),
  hasActiveAutomations: vi.fn(),
  prismaMock: {
    customField: { findMany: vi.fn() },
    deal: { findUnique: vi.fn(), findMany: vi.fn() },
  },
}));

vi.mock("@/services/automation-triggers", () => ({ fireTrigger, hasActiveAutomations }));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

import {
  computeFilledChanges,
  notifyCustomFieldsFilled,
  watchesFilledFields,
} from "../custom-field-filled-trigger";

describe("computeFilledChanges", () => {
  it("primeira vez", () => {
    expect(computeFilledChanges([], [{ fieldId: "f", value: "05/12" }])).toEqual([
      { fieldId: "f", previousValue: "", value: "05/12", firstTime: true },
    ]);
  });
  it("alteração", () => {
    const r = computeFilledChanges(
      [{ fieldId: "f", value: "05/12" }],
      [{ fieldId: "f", value: "06/12" }],
    );
    expect(r).toEqual([
      { fieldId: "f", previousValue: "05/12", value: "06/12", firstTime: false },
    ]);
  });
  it("mesmo valor com espaços não conta", () => {
    expect(
      computeFilledChanges([{ fieldId: "f", value: "05/12" }], [{ fieldId: "f", value: " 05/12 " }]),
    ).toEqual([]);
  });
  it("apagar não conta", () => {
    expect(
      computeFilledChanges([{ fieldId: "f", value: "05/12" }], [{ fieldId: "f", value: "" }]),
    ).toEqual([]);
  });
});

describe("notifyCustomFieldsFilled", () => {
  const next = [{ fieldId: "f1", value: "05/12" }];
  beforeEach(() => {
    vi.clearAllMocks();
    hasActiveAutomations.mockResolvedValue(true);
    prismaMock.customField.findMany.mockResolvedValue([{ id: "f1", name: "data_prova" }]);
    fireTrigger.mockResolvedValue(undefined);
  });

  it("sem automações ativas sai antes do prisma", async () => {
    hasActiveAutomations.mockResolvedValue(false);
    await notifyCustomFieldsFilled({ entity: "deal", entityId: "d1", previous: [], next });
    expect(hasActiveAutomations).toHaveBeenCalledWith("custom_field_filled");
    expect(prismaMock.customField.findMany).not.toHaveBeenCalled();
    expect(fireTrigger).not.toHaveBeenCalled();
  });

  it("deal dispara uma vez", async () => {
    prismaMock.deal.findUnique.mockResolvedValue({ contactId: "c1" });
    await notifyCustomFieldsFilled({
      entity: "deal", entityId: "d1", previous: [], next, depth: 2,
    });
    expect(fireTrigger).toHaveBeenCalledTimes(1);
    expect(fireTrigger).toHaveBeenCalledWith("custom_field_filled", {
      dealId: "d1",
      contactId: "c1",
      data: {
        entity: "deal", field: "data_prova", customFieldId: "f1",
        previousValue: "", value: "05/12", firstTime: true,
      },
      depth: 2,
    });
  });

  it("contato com 2 negócios abertos", async () => {
    prismaMock.deal.findMany.mockResolvedValue([{ id: "d1" }, { id: "d2" }]);
    await notifyCustomFieldsFilled({ entity: "contact", entityId: "c1", previous: [], next });
    expect(fireTrigger).toHaveBeenCalledTimes(2);
    expect(fireTrigger.mock.calls.map((c) => c[1].dealId)).toEqual(["d1", "d2"]);
    expect(prismaMock.deal.findMany).toHaveBeenCalledWith({
      where: { contactId: "c1", status: "OPEN" },
      select: { id: true },
    });
  });

  it("contato sem negócio aberto dispara sem dealId", async () => {
    prismaMock.deal.findMany.mockResolvedValue([]);
    await notifyCustomFieldsFilled({ entity: "contact", entityId: "c1", previous: [], next });
    expect(fireTrigger).toHaveBeenCalledTimes(1);
    expect(fireTrigger.mock.calls[0][1].dealId).toBeUndefined();
    expect(fireTrigger.mock.calls[0][1].contactId).toBe("c1");
  });

  it("repassa sourceAutomationId", async () => {
    prismaMock.deal.findUnique.mockResolvedValue({ contactId: "c1" });
    await notifyCustomFieldsFilled({
      entity: "deal", entityId: "d1", previous: [], next, sourceAutomationId: "a1",
    });
    expect(fireTrigger.mock.calls[0][1].data.sourceAutomationId).toBe("a1");
  });

  it("nunca lança", async () => {
    prismaMock.customField.findMany.mockRejectedValue(new Error("boom"));
    await expect(
      notifyCustomFieldsFilled({ entity: "deal", entityId: "d1", previous: [], next }),
    ).resolves.toBeUndefined();
  });
});

describe("watchesFilledFields", () => {
  it("segue hasActiveAutomations('custom_field_filled')", async () => {
    hasActiveAutomations.mockResolvedValueOnce(true);
    expect(await watchesFilledFields()).toBe(true);
    expect(hasActiveAutomations).toHaveBeenLastCalledWith("custom_field_filled");
    hasActiveAutomations.mockResolvedValueOnce(false);
    expect(await watchesFilledFields()).toBe(false);
  });

  it("falha na consulta vira false (nunca lança)", async () => {
    hasActiveAutomations.mockRejectedValueOnce(new Error("db"));
    expect(await watchesFilledFields()).toBe(false);
  });
});
