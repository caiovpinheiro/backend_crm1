/**
 * GET /api/profile/preferences — devolve `asides` (secoes das laterais)
 * junto das demais preferencias; `null` quando o usuario nunca salvou.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSidebarPreferenceBundle: vi.fn(),
  getDashboardPreferences: vi.fn(),
  getAppearancePreferences: vi.fn(),
  getAsidesPreferences: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: async (cb: (s: unknown) => unknown) =>
    cb({ user: { id: "u1", organizationId: "org1", isSuperAdmin: false } }),
}));
vi.mock("@/lib/authz", () => ({
  loadAuthzContext: vi.fn(async () => ({})),
  can: vi.fn(() => true),
}));
vi.mock("@/services/organization-widgets", () => ({
  getActiveWidgetSlugs: vi.fn(async () => new Set<string>()),
}));
vi.mock("@/services/user-preferences", () => ({
  computeAvailableKeys: () => new Set(["nav:inbox"]),
  getSidebarPreferenceBundle: mocks.getSidebarPreferenceBundle,
  getDashboardPreferences: mocks.getDashboardPreferences,
  getAppearancePreferences: mocks.getAppearancePreferences,
  getAsidesPreferences: mocks.getAsidesPreferences,
}));
vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { GET } from "@/app/api/profile/preferences/route";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSidebarPreferenceBundle.mockResolvedValue({
    sidebar: { items: [] },
    roleSidebar: null,
  });
  mocks.getDashboardPreferences.mockResolvedValue({ blocks: [] });
  mocks.getAppearancePreferences.mockResolvedValue({ theme: "dark" });
});

describe("GET /api/profile/preferences — asides", () => {
  it("devolve as secoes salvas do usuario da sessao", async () => {
    const asides = { items: [{ key: "contact", enabled: false, order: 0 }] };
    mocks.getAsidesPreferences.mockResolvedValue(asides);

    const res = (await GET()) as Response;
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.asides).toEqual(asides);
    expect(body.appearance).toEqual({ theme: "dark" });
    expect(mocks.getAsidesPreferences).toHaveBeenCalledWith("u1");
  });

  it("devolve asides null quando o usuario nunca salvou", async () => {
    mocks.getAsidesPreferences.mockResolvedValue(null);

    const body = await ((await GET()) as Response).json();

    expect(body).toHaveProperty("asides", null);
  });
});
