/**
 * PATCH /api/profile/preferences/appearance — aceita `theme` e/ou `ui`
 * (chave da interface D4). Cliente atual, que manda só `{ theme }`, segue
 * funcionando.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  saveAppearancePreferences: vi.fn(),
  bumpMeBootstrap: vi.fn(),
}));

vi.mock("@/lib/auth-helpers", () => ({
  withOrgContext: async (handler: (s: unknown) => unknown) =>
    handler({ user: { id: "u1", organizationId: "org1", isSuperAdmin: false } }),
}));
vi.mock("@/services/user-preferences", () => ({
  saveAppearancePreferences: h.saveAppearancePreferences,
}));
vi.mock("@/lib/cache/response-families", () => ({
  bumpMeBootstrap: h.bumpMeBootstrap,
}));

import { PATCH } from "@/app/api/profile/preferences/appearance/route";

function patch(body: unknown): Promise<Response> {
  return PATCH(
    new Request("https://api.test/api/profile/preferences/appearance", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  h.saveAppearancePreferences.mockImplementation(async (_u, p) => ({
    theme: null,
    ui: null,
    ...p,
  }));
});

describe("PATCH /api/profile/preferences/appearance", () => {
  it("só theme (cliente atual) continua aceito", async () => {
    const res = await patch({ theme: "dark" });
    expect(res.status).toBe(200);
    expect(h.saveAppearancePreferences).toHaveBeenCalledWith("u1", { theme: "dark" });
    expect(h.bumpMeBootstrap).toHaveBeenCalledWith("org1", "u1");
  });

  it("só ui salva a chave da interface", async () => {
    const res = await patch({ ui: "d4" });
    expect(res.status).toBe(200);
    expect(h.saveAppearancePreferences).toHaveBeenCalledWith("u1", { ui: "d4" });
    await expect(res.json()).resolves.toEqual({
      appearance: { theme: null, ui: "d4" },
    });
  });

  it("corpo sem theme nem ui é 400", async () => {
    const res = await patch({});
    expect(res.status).toBe(400);
    expect(h.saveAppearancePreferences).not.toHaveBeenCalled();
  });

  it("valor fora da lista é 400", async () => {
    expect((await patch({ ui: "v9" })).status).toBe(400);
    expect((await patch({ theme: "azul" })).status).toBe(400);
    expect(h.saveAppearancePreferences).not.toHaveBeenCalled();
  });
});
