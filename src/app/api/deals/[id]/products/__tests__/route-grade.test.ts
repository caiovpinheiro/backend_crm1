import { beforeEach, describe, expect, it, vi } from "vitest";

const deals = vi.hoisted(() => ({ getDealById: vi.fn(), createDealEvent: vi.fn() }));
const db = vi.hoisted(() => ({ findMany: vi.fn() }));

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: async (h: (s: unknown) => unknown) => h({ user: { id: "u1" } }),
}));
vi.mock("@/services/deals", () => deals);
vi.mock("@/lib/prisma", () => ({ prisma: { dealProduct: { findMany: db.findMany } } }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/authz/resource-policy", () => ({ requirePermissionForUser: vi.fn() }));
vi.mock("@/services/deal-product-price-sync", () => ({
  isRegisteredPrice: vi.fn(),
  readPriceOptions: vi.fn(),
}));
vi.mock("@/services/product-messages", () => ({
  formatCourseDuration: () => "",
  formatCourseMode: () => "",
}));

import { GET } from "../route";

const ctx = { params: Promise.resolve({ id: "d1" }) };

function item(id: string, courseConfig: Record<string, unknown> | null) {
  return {
    id,
    productId: `p-${id}`,
    quantity: 1,
    unitPrice: 100,
    discount: 0,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    product: {
      id: `p-${id}`,
      name: `Curso ${id}`,
      sku: null,
      unit: "un",
      type: "SERVICE",
      kind: "COURSE",
      price: 100,
      imageUrl: null,
      imageMime: null,
      imageName: null,
      courseConfig,
      customValues: [],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  deals.getDealById.mockResolvedValue({ id: "d1" });
});

describe("GET /api/deals/:id/products — grade", () => {
  it("expõe grade do curso com gradeUrl e null quando não há", async () => {
    db.findMany.mockResolvedValue([
      item("a", {
        level: "GRADUATION",
        mode: null,
        semester: null,
        pricingOptions: null,
        gradeUrl: "https://x/grade.pdf",
        gradeFileName: "grade.pdf",
        gradeMime: "application/pdf",
      }),
      item("b", {
        level: "GRADUATION",
        mode: null,
        semester: null,
        pricingOptions: null,
        gradeUrl: null,
        gradeFileName: null,
        gradeMime: null,
      }),
    ]);
    const body = await (await GET(new Request("http://x"), ctx)).json();
    expect(body.items[0].grade).toEqual({
      url: "https://x/grade.pdf",
      fileName: "grade.pdf",
      mimeType: "application/pdf",
    });
    expect(body.items[1].grade).toBeNull();
  });
});
