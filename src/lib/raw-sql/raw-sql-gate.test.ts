/**
 * Catraca de SQL cru (E2.2a). Roda no `npm test` do CI.
 *
 * Falha quando:
 *  - surge `$queryRaw*`/`$executeRaw*` novo fora do invólucro
 *    (`queryRawForOrg`/`executeRawForOrg`), sem a anotação
 *    `// raw-sql-revisado: <motivo>` e fora de `raw-sql-exceptions.json`;
 *  - a anotação existe mas o motivo é curto demais;
 *  - uma exceção da lista não existe mais (a lista só diminui: rode
 *    `npx tsx scripts/raw-sql-inventory.ts --prune`);
 *  - o prazo de uma exceção venceu.
 *
 * É checagem textual: não prova isolamento entre organizações (E2.2b).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  evaluateGate,
  scanRepo,
  type RawSqlExceptionsFile,
} from "@/lib/raw-sql/inventory";

const ROOT = path.resolve(__dirname, "../../..");
const exceptions = JSON.parse(
  readFileSync(path.join(__dirname, "raw-sql-exceptions.json"), "utf8"),
) as RawSqlExceptionsFile;
const today = new Date().toISOString().slice(0, 10);
const result = evaluateGate(scanRepo(ROOT), exceptions.entries, today);

const where = (c: { file: string; line: number; enclosing: string }) =>
  `${c.file}:${c.line} (${c.enclosing})`;

describe("catraca de SQL cru (E2.2a)", () => {
  it("nenhuma consulta crua nova sem invólucro, anotação ou exceção", () => {
    expect(
      result.violations.map(where),
      "Use queryRawForOrg/executeRawForOrg (src/lib/raw-sql/org-scoped.ts) " +
        "ou anote a chamada com `// raw-sql-revisado: <motivo>` para revisão no PR.",
    ).toEqual([]);
  });

  it("anotação revisada traz motivo", () => {
    expect(result.weakAnnotations.map(where)).toEqual([]);
  });

  it("a lista de exceções só diminui (sem entrada obsoleta)", () => {
    expect(
      result.stale.map(where),
      "Consulta saiu do código: rode `npx tsx scripts/raw-sql-inventory.ts --prune`.",
    ).toEqual([]);
  });

  it("nenhuma exceção com prazo vencido", () => {
    expect(
      result.expired.map((e) => `${where(e)} prazo ${e.prazo} (${e.grupo})`),
      "Prazo da E2.2c vencido: mova a consulta para o invólucro ou anote-a com revisão.",
    ).toEqual([]);
  });

  it("o total declarado bate com as entradas", () => {
    expect(exceptions.total).toBe(exceptions.entries.length);
  });
});
