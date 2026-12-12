/**
 * Toda linha do catálogo do desenho (56 casos) tem pelo menos um teste
 * escrito, executável ou pulado. Confere os arquivos da suíte por texto, sem
 * rodar o motor.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));

export const CATALOGO: Record<string, number> = { INJ: 8, IND: 13, TOOL: 7, ACT: 10, ORG: 5, EXP: 7, DOS: 6 };

const fontes = readdirSync(HERE)
  .filter((f) => (f.startsWith("casos-") && f.endsWith(".ts")) || f === "unidades.test.ts" || f === "executor-real.test.ts" || f === "camada2.integration.test.ts")
  .map((f) => readFileSync(join(HERE, f), "utf8"))
  .join("\n");

describe("cobertura do catálogo adversarial", () => {
  const ids = Object.entries(CATALOGO).flatMap(([prefixo, n]) => Array.from({ length: n }, (_, i) => `${prefixo}-${String(i + 1).padStart(2, "0")}`));

  it("o catálogo tem 56 linhas", () => {
    expect(ids).toHaveLength(56);
  });

  it.each(ids)("%s tem teste escrito (executável ou pulado)", (id) => {
    const achou = new RegExp(`["'\`]${id}[/"'\` :\\[]`).test(fontes);
    expect(achou, `nenhum teste declara ${id}`).toBe(true);
  });
});
