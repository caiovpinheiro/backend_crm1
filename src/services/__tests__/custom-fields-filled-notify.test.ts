import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  notify: vi.fn(async () => {}),
  dealFindMany: vi.fn(),
  contactFindMany: vi.fn(),
  tx: vi.fn(async (ops: unknown[]) => ops),
  dealUpsert: vi.fn((a: unknown) => a),
  contactUpsert: vi.fn((a: unknown) => a),
  dealCreateMany: vi.fn(async () => ({})),
  dealUpdateMany: vi.fn(async () => ({})),
}));

vi.mock("@/services/custom-field-filled-trigger", () => ({
  notifyCustomFieldsFilled: m.notify,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    dealCustomFieldValue: {
      findMany: m.dealFindMany,
      upsert: m.dealUpsert,
      createMany: m.dealCreateMany,
      updateMany: m.dealUpdateMany,
    },
    contactCustomFieldValue: { findMany: m.contactFindMany, upsert: m.contactUpsert },
    $transaction: m.tx,
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/request-context", () => ({ getRequestContext: () => null }));
vi.mock("@/lib/cache/response-families", () => ({
  bumpResponseFamilies: vi.fn(),
  RESPONSE_FAMILIES: {},
}));

import {
  setDealCustomFieldValuesBulk,
  upsertContactCustomFieldValues,
  upsertDealCustomFieldValues,
} from "@/services/custom-fields";

beforeEach(() => vi.clearAllMocks());

describe("notifyCustomFieldsFilled nas gravações individuais", () => {
  it("deal: passa valor anterior e novo", async () => {
    m.dealFindMany.mockResolvedValue([{ customFieldId: "f", value: "" }]);
    await upsertDealCustomFieldValues("d1", [{ fieldId: "f", value: "x" }]);
    expect(m.notify).toHaveBeenCalledWith({
      entity: "deal",
      entityId: "d1",
      previous: [{ fieldId: "f", value: "" }],
      next: [{ fieldId: "f", value: "x" }],
    });
  });

  it("contato: passa valor anterior e novo", async () => {
    m.contactFindMany.mockResolvedValue([{ customFieldId: "f", value: "" }]);
    await upsertContactCustomFieldValues("c1", [{ fieldId: "f", value: "x" }]);
    expect(m.notify).toHaveBeenCalledWith({
      entity: "contact",
      entityId: "c1",
      previous: [{ fieldId: "f", value: "" }],
      next: [{ fieldId: "f", value: "x" }],
    });
  });

  it("bulk não dispara", async () => {
    await setDealCustomFieldValuesBulk(["d1"], [{ fieldId: "f", value: "x" }]);
    expect(m.notify).not.toHaveBeenCalled();
  });
});
