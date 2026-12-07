/**
 * Importação (contatos e negócios) grava campos personalizados sem disparar
 * `custom_field_filled`: a spec exclui escritas em lote. As importações
 * passam `skipFilledTrigger: true` ao upsert do service.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  upsertContact: vi.fn(async () => []),
  upsertDeal: vi.fn(async () => []),
  createContact: vi.fn(),
  createDeal: vi.fn(),
}));

vi.mock("@/lib/prisma-import", () => ({ prismaImportScoped: {} }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org-1" }));
vi.mock("@/lib/import-helpers", () => ({
  attachTagToContact: vi.fn(),
  attachTagToDeal: vi.fn(),
  findContactIdByEmailCI: vi.fn(async () => null),
  findUserIdByEmailCI: vi.fn(async () => null),
}));
vi.mock("@/services/contacts", () => ({
  createContact: h.createContact,
  updateContact: vi.fn(),
  findContactIdByPhone: vi.fn(async () => null),
  isValidLifecycleStage: () => true,
}));
vi.mock("@/services/custom-fields", () => ({
  upsertContactCustomFieldValues: h.upsertContact,
  upsertDealCustomFieldValues: h.upsertDeal,
}));
vi.mock("@/services/deals", () => ({
  createDeal: h.createDeal,
  updateDeal: vi.fn(),
  isValidDealStatus: (s: string) => ["OPEN", "WON", "LOST"].includes(s),
  wasReusedOpenDeal: () => false,
}));

import { processContactRow } from "@/lib/contact-import-core";
import { newDealImportCache, processDealRow } from "@/lib/deal-import-core";

beforeEach(() => {
  vi.clearAllMocks();
  h.createContact.mockResolvedValue({ id: "contact-1" });
  h.createDeal.mockResolvedValue({ id: "deal-1" });
});

describe("importação não dispara custom_field_filled", () => {
  it("contatos: grava o campo com skipFilledTrigger", async () => {
    const r = await processContactRow(
      ["name", "cpf"],
      { name: "Ana", cpf: "123" },
      {
        updateExisting: false,
        importTagId: null,
        customFieldHeaderMap: new Map([["cpf", "field-cpf"]]),
      },
    );

    expect(r).toEqual({ status: "created" });
    expect(h.upsertContact).toHaveBeenCalledWith(
      "contact-1",
      [{ fieldId: "field-cpf", value: "123" }],
      { skipFilledTrigger: true },
    );
  });

  it("negócios: grava o campo com skipFilledTrigger", async () => {
    const cache = newDealImportCache();
    cache.stageById.add("stage-1");
    cache.nextPositionByStage.set("stage-1", 0);

    const r = await processDealRow(
      ["title", "stage_id", "origem"],
      { title: "Negócio", stage_id: "stage-1", origem: "feira" },
      {
        updateExisting: false,
        importTagId: null,
        dealCustomFieldMap: new Map([["origem", "field-origem"]]),
      },
      cache,
    );

    expect(r).toEqual({ status: "created" });
    expect(h.upsertDeal).toHaveBeenCalledWith(
      "deal-1",
      [{ fieldId: "field-origem", value: "feira" }],
      { skipFilledTrigger: true },
    );
  });
});
