/**
 * Catraca de SQL cru (E2.2a). Roda no `npm test` do CI (`checks.yml`).
 *
 * Falha quando:
 *  - surge `$queryRaw*`/`$executeRaw*` novo, ou uso indireto (desestruturação,
 *    `client["$queryRaw"]`, `.bind`), sem a anotação
 *    `// raw-sql-revisado: <motivo>` e fora de `raw-sql-exceptions.json`;
 *  - o invólucro (`queryRawForOrg`/`executeRawForOrg`) é usado em tabela de
 *    dado pessoal ou com SQL não visível, sem anotação revisada: o invólucro
 *    só prova que a organização é parâmetro, não que filtra;
 *  - o SQL de uma exceção muda sem a exceção ser atualizada
 *    (`npx tsx scripts/raw-sql-inventory.ts --accept-edits`, revisado no diff);
 *  - uma exceção não existe mais (`--prune`): a lista só diminui;
 *  - `docs/inventario-sql-cru.md` está desatualizado (`--write`);
 *  - prazo vencido, SÓ se `prazoBloqueante: true` (decisão do dono).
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
import { INVENTORY_DOC, renderInventoryMarkdown } from "@/lib/raw-sql/report";

const ROOT = path.resolve(__dirname, "../../..");
const exceptions = JSON.parse(
  readFileSync(path.join(__dirname, "raw-sql-exceptions.json"), "utf8"),
) as RawSqlExceptionsFile;
const today = new Date().toISOString().slice(0, 10);
const calls = scanRepo(ROOT);
const result = evaluateGate(calls, exceptions.entries, today);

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

  it("invólucro em dado pessoal ou SQL dinâmico tem anotação revisada", () => {
    expect(
      result.wrapperUnreviewed.map(where),
      "O invólucro não prova isolamento: anote com `// raw-sql-revisado: <motivo>` até a E2.2b.",
    ).toEqual([]);
  });

  it("anotação revisada traz motivo", () => {
    expect(result.weakAnnotations.map(where)).toEqual([]);
  });

  it("SQL de exceção editado foi reconhecido na lista", () => {
    expect(
      result.edited.map((x) => where(x.call)),
      "SQL de consulta listada mudou: rode `npx tsx scripts/raw-sql-inventory.ts --accept-edits` e deixe a mudança no diff para revisão.",
    ).toEqual([]);
  });

  it("a lista de exceções só diminui (sem entrada obsoleta)", () => {
    expect(
      result.stale.map(where),
      "Consulta saiu do código: rode `npx tsx scripts/raw-sql-inventory.ts --prune`.",
    ).toEqual([]);
  });

  it(`${INVENTORY_DOC} está em dia com o código`, () => {
    const current = readFileSync(path.join(ROOT, INVENTORY_DOC), "utf8");
    expect(
      current === renderInventoryMarkdown(calls, exceptions, result),
      "Rode `npx tsx scripts/raw-sql-inventory.ts --write`.",
    ).toBe(true);
  });

  it.runIf(exceptions.prazoBloqueante)("nenhuma exceção com prazo vencido (prazoBloqueante)", () => {
    expect(
      result.expired.map((e) => `${where(e)} prazo ${e.prazo} (${e.grupo})`),
      "Prazo da E2.2c vencido: mova a consulta para o invólucro ou anote-a com revisão.",
    ).toEqual([]);
  });

  it("prazo vencido sem prazoBloqueante é só listado", () => {
    if (!exceptions.prazoBloqueante && result.expired.length > 0) {
      process.stderr.write(
        `[raw-sql] ${result.expired.length} exceções com prazo vencido (não bloqueante até decisão do dono)\n`,
      );
    }
    expect(typeof exceptions.prazoBloqueante).toBe("boolean");
  });

  it("o total declarado bate com as entradas", () => {
    expect(exceptions.total).toBe(exceptions.entries.length);
  });
});
