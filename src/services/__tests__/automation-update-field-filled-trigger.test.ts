/**
 * `update_field` de campo adicional: repassa origem e profundidade ao gatilho
 * `custom_field_filled` (anti-loop) e não grava/dispara quando o valor novo é
 * vazio e já há valor guardado.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    notify: vi.fn(async () => {}),
    hasActive: vi.fn(async () => true),
    customFieldFindFirst: vi.fn(),
    dealValueFindUnique: vi.fn(),
    dealValueUpsert: vi.fn(async () => ({})),
    contactValueFindUnique: vi.fn(),
    contactValueUpsert: vi.fn(async () => ({})),
  };
});

vi.mock("@/lib/prisma", () => ({
  prisma: {
    customField: { findFirst: h.customFieldFindFirst },
    dealCustomFieldValue: { findUnique: h.dealValueFindUnique, upsert: h.dealValueUpsert },
    contactCustomFieldValue: { findUnique: h.contactValueFindUnique, upsert: h.contactValueUpsert },
    deal: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/services/custom-field-filled-trigger", () => ({
  notifyCustomFieldsFilled: h.notify,
}));
vi.mock("@/services/automation-triggers", () => ({
  fireTrigger: vi.fn(async () => undefined),
  notifyDealStageChanged: vi.fn(),
  hasActiveAutomations: h.hasActive,
}));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));

import { executeStep } from "@/services/automation-executor";

const rt = {
  automationId: "auto-1",
  automationName: "Fluxo",
  contactId: "c1",
  dealId: "deal-1",
  event: "manual",
  data: {},
  contact: null,
  deal: null,
  conversation: null,
  contactTagIds: [],
  contactTagNames: [],
  dealTagIds: [],
  dealTagNames: [],
  contactCustomFields: {},
  dealCustomFields: {},
  depth: 2,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.hasActive.mockResolvedValue(true);
  h.customFieldFindFirst.mockResolvedValue({ id: "cf-1", type: "TEXT" });
  h.dealValueFindUnique.mockResolvedValue({ value: "antigo" });
  h.contactValueFindUnique.mockResolvedValue({ value: "antigo" });
});

describe("update_field -> custom_field_filled", () => {
  it("deal: repassa depth+1, origem, anterior e novo", async () => {
    await executeStep("update_field", { entity: "deal", field: "polo", value: "novo" }, rt);
    expect(h.dealValueUpsert).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith({
      entity: "deal",
      entityId: "deal-1",
      previous: [{ fieldId: "cf-1", value: "antigo" }],
      next: [{ fieldId: "cf-1", value: "novo" }],
      depth: 3,
      sourceAutomationId: "auto-1",
    });
  });

  it("contato: repassa depth+1, origem, anterior e novo", async () => {
    await executeStep("update_field", { entity: "contact", field: "polo", value: "novo" }, rt);
    expect(h.contactValueUpsert).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith({
      entity: "contact",
      entityId: "c1",
      previous: [{ fieldId: "cf-1", value: "antigo" }],
      next: [{ fieldId: "cf-1", value: "novo" }],
      depth: 3,
      sourceAutomationId: "auto-1",
    });
  });

  it("valor vazio com valor guardado: não grava nem dispara (deal e contato)", async () => {
    await executeStep("update_field", { entity: "deal", field: "polo", value: "" }, rt);
    await executeStep("update_field", { entity: "contact", field: "polo", value: "  " }, rt);
    expect(h.dealValueUpsert).not.toHaveBeenCalled();
    expect(h.contactValueUpsert).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("sem automação de campo preenchido: não lê o valor anterior nem dispara", async () => {
    h.hasActive.mockResolvedValue(false);
    await executeStep("update_field", { entity: "deal", field: "polo", value: "novo" }, rt);
    await executeStep("update_field", { entity: "contact", field: "polo", value: "novo" }, rt);
    expect(h.hasActive).toHaveBeenCalledWith("custom_field_filled");
    expect(h.dealValueFindUnique).not.toHaveBeenCalled();
    expect(h.contactValueFindUnique).not.toHaveBeenCalled();
    expect(h.dealValueUpsert).toHaveBeenCalledTimes(1);
    expect(h.contactValueUpsert).toHaveBeenCalledTimes(1);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("sem automação de campo preenchido: vazio ainda não apaga valor guardado", async () => {
    h.hasActive.mockResolvedValue(false);
    await executeStep("update_field", { entity: "deal", field: "polo", value: "" }, rt);
    await executeStep("update_field", { entity: "contact", field: "polo", value: "" }, rt);
    expect(h.dealValueFindUnique).toHaveBeenCalledTimes(1);
    expect(h.contactValueFindUnique).toHaveBeenCalledTimes(1);
    expect(h.dealValueUpsert).not.toHaveBeenCalled();
    expect(h.contactValueUpsert).not.toHaveBeenCalled();
  });
});
