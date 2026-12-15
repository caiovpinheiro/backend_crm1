/**
 * Aparência do usuário: `theme` e `ui` (chave da interface D4) convivem no
 * mesmo JSON `UserPreference.appearance`; salvar uma chave não apaga a outra.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { findUnique, upsert } = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { userPreference: { findUnique, upsert } },
}));

import {
  getAppearancePreferences,
  parseAppearance,
  saveAppearancePreferences,
} from "./user-preferences";

beforeEach(() => {
  vi.clearAllMocks();
  upsert.mockResolvedValue({});
});

function savedAppearance(): unknown {
  return upsert.mock.calls[0][0].update.appearance;
}

describe("parseAppearance", () => {
  it("devolve nulos sem valor gravado", () => {
    expect(parseAppearance(null)).toEqual({ theme: null, ui: null });
    expect(parseAppearance([])).toEqual({ theme: null, ui: null });
  });

  it("lê theme e ui gravados", () => {
    expect(parseAppearance({ theme: "dark", ui: "d4" })).toEqual({
      theme: "dark",
      ui: "d4",
    });
  });

  it("valor inválido de uma chave não descarta a outra", () => {
    expect(parseAppearance({ theme: "dark", ui: "v9" })).toEqual({
      theme: "dark",
      ui: null,
    });
    expect(parseAppearance({ theme: "azul", ui: "classic" })).toEqual({
      theme: null,
      ui: "classic",
    });
  });

  it("formato antigo (só theme) continua valendo", () => {
    expect(parseAppearance({ theme: "light" })).toEqual({
      theme: "light",
      ui: null,
    });
  });
});

describe("getAppearancePreferences", () => {
  it("devolve ui junto com o tema", async () => {
    findUnique.mockResolvedValue({ appearance: { theme: "dark", ui: "d4" } });
    await expect(getAppearancePreferences("u1")).resolves.toEqual({
      theme: "dark",
      ui: "d4",
    });
  });
});

describe("saveAppearancePreferences", () => {
  it("trocar o tema não apaga a chave da interface", async () => {
    findUnique.mockResolvedValue({ appearance: { theme: "light", ui: "d4" } });
    const result = await saveAppearancePreferences("u1", { theme: "dark" });
    expect(result).toEqual({ theme: "dark", ui: "d4" });
    expect(savedAppearance()).toEqual({ theme: "dark", ui: "d4" });
  });

  it("ligar a interface não apaga o tema", async () => {
    findUnique.mockResolvedValue({ appearance: { theme: "dark" } });
    const result = await saveAppearancePreferences("u1", { ui: "d4" });
    expect(result).toEqual({ theme: "dark", ui: "d4" });
    expect(savedAppearance()).toEqual({ theme: "dark", ui: "d4" });
  });

  it("primeiro salvamento cria a preferência do usuário", async () => {
    findUnique.mockResolvedValue(null);
    await saveAppearancePreferences("u1", { theme: "light" });
    expect(upsert).toHaveBeenCalledWith({
      where: { userId: "u1" },
      update: { appearance: { theme: "light", ui: null } },
      create: { userId: "u1", appearance: { theme: "light", ui: null } },
    });
  });
});
