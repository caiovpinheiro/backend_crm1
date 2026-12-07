/**
 * Edição em massa não dispara `custom_field_filled`. O caminho feliz usa os
 * `set*CustomFieldValuesBulk` (sem gatilho); quando o lote falha, o job cai
 * no deal-a-deal (`applyDealUpdates`), que usa os upserts do service — e
 * esses precisam ir com `skipFilledTrigger: true`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  setDealBulk: vi.fn(),
  setContactBulk: vi.fn(),
  upsertDeal: vi.fn(async () => []),
  upsertContact: vi.fn(async () => []),
  customFieldFindMany: vi.fn(),
  dealFindMany: vi.fn(),
  dealFindUnique: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    customField: { findMany: h.customFieldFindMany },
    deal: { findMany: h.dealFindMany, findUnique: h.dealFindUnique },
    tag: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/cache/keys", () => ({ invalidateOrgBoards: vi.fn() }));
vi.mock("@/lib/logger", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const child = () => l;
  return { getLogger: () => ({ ...l, child }) };
});
vi.mock("@/services/custom-fields", () => ({
  setDealCustomFieldValuesBulk: h.setDealBulk,
  setContactCustomFieldValuesBulk: h.setContactBulk,
  upsertDealCustomFieldValues: h.upsertDeal,
  upsertContactCustomFieldValues: h.upsertContact,
}));
vi.mock("@/jobs/leads/_update-progress", () => ({
  incrementOperationProgress: vi.fn(),
  isOperationCancelled: vi.fn(async () => false),
  markOperationFailed: vi.fn(),
  markOperationFinished: vi.fn(),
  markOperationStarted: vi.fn(),
  truncateErrorMessage: (e: unknown) => String(e),
}));

import type { Job } from "bullmq";
import type { BulkUpdateFieldsPayload } from "@/lib/queue";
import { processBulkUpdateFields } from "@/jobs/leads/bulk-update-fields.job";

beforeEach(() => {
  vi.clearAllMocks();
  h.customFieldFindMany.mockImplementation(async (args: { where: { id: { in: string[] } } }) =>
    args.where.id.in.map((id) => ({ id })),
  );
  h.dealFindMany.mockResolvedValue([{ id: "d1" }]);
  h.dealFindUnique.mockResolvedValue({ contactId: "c1" });
  h.setDealBulk.mockRejectedValue(new Error("lote falhou"));
});

describe("edição em massa não dispara custom_field_filled", () => {
  it("fallback deal-a-deal grava com skipFilledTrigger (negócio e contato)", async () => {
    const payload = {
      operationId: "op-1",
      organizationId: "org-1",
      dealIds: ["d1"],
      updates: [{ fieldId: "fd", value: "x" }],
      contactCustom: [{ fieldId: "fc", value: "y" }],
    } as unknown as BulkUpdateFieldsPayload;

    await processBulkUpdateFields(payload, {
      id: "job-1",
      attemptsMade: 0,
    } as unknown as Job<BulkUpdateFieldsPayload>);

    expect(h.setDealBulk).toHaveBeenCalled();
    expect(h.upsertDeal).toHaveBeenCalledWith("d1", [{ fieldId: "fd", value: "x" }], {
      skipFilledTrigger: true,
    });
    expect(h.upsertContact).toHaveBeenCalledWith("c1", [{ fieldId: "fc", value: "y" }], {
      skipFilledTrigger: true,
    });
  });
});
