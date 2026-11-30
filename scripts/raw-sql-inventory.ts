/**
 * Inventário de SQL cru (E2.2a).
 *
 *   npx tsx scripts/raw-sql-inventory.ts                 # resumo da catraca
 *   npx tsx scripts/raw-sql-inventory.ts --write         # regrava docs/inventario-sql-cru.md
 *   npx tsx scripts/raw-sql-inventory.ts --check         # sai com 1 se o documento estiver desatualizado
 *   npx tsx scripts/raw-sql-inventory.ts --prune         # tira da lista as exceções cuja consulta sumiu
 *   npx tsx scripts/raw-sql-inventory.ts --accept-edits  # atualiza a exceção de SQL editado (revisão no diff)
 *   npx tsx scripts/raw-sql-inventory.ts --bootstrap     # só cria a lista se ela não existir
 *
 * A lista de exceções só diminui: nenhum modo acrescenta consulta nova.
 * Consulta nova usa `queryRawForOrg` / `executeRawForOrg`
 * (`src/lib/raw-sql/org-scoped.ts`) ou a anotação `// raw-sql-revisado: <motivo>`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  acceptEdit,
  evaluateGate,
  scanRepo,
  toException,
  type RawSqlExceptionsFile,
} from "../src/lib/raw-sql/inventory";
import { INVENTORY_DOC, renderInventoryMarkdown } from "../src/lib/raw-sql/report";

const ROOT = path.resolve(__dirname, "..");
const EXC = path.join(ROOT, "src/lib/raw-sql/raw-sql-exceptions.json");
const DOC = path.join(ROOT, INVENTORY_DOC);
const args = new Set(process.argv.slice(2));
const today = new Date().toISOString().slice(0, 10);
const out = (s: string) => process.stdout.write(`${s}\n`);

const calls = scanRepo(ROOT);

function load(): RawSqlExceptionsFile {
  return JSON.parse(readFileSync(EXC, "utf8")) as RawSqlExceptionsFile;
}

function save(base: Pick<RawSqlExceptionsFile, "prazoBloqueante">, entries: RawSqlExceptionsFile["entries"]) {
  const sorted = [...entries].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const descricao =
    "Consultas cruas existentes, toleradas até o prazo (E2.2a). A lista só diminui. Consulta nova: queryRawForOrg/executeRawForOrg ou anotação `raw-sql-revisado:`. Prazos provisórios, a decidir pelo dono.";
  // Uma exceção por linha: diff legível quando a lista muda.
  const body = sorted.map((e) => `    ${JSON.stringify(e)}`).join(",\n");
  writeFileSync(
    EXC,
    `{\n  "descricao": ${JSON.stringify(descricao)},\n  "geradoEm": "${today}",\n  "prazoBloqueante": ${base.prazoBloqueante === true},\n  "total": ${sorted.length},\n  "entries": [\n${body}\n  ]\n}\n`,
  );
}

if (args.has("--bootstrap")) {
  if (existsSync(EXC)) {
    out("lista já existe: --bootstrap não regrava (a lista só diminui)");
    process.exit(1);
  }
  save(
    { prazoBloqueante: false },
    calls.filter((c) => !c.viaWrapper && c.annotation === null && c.via !== "involucro").map(toException),
  );
}

if (args.has("--prune") || args.has("--accept-edits")) {
  const file = load();
  const r = evaluateGate(calls, file.entries, today);
  const stale = new Set(args.has("--prune") ? r.stale.map((e) => e.fingerprint) : []);
  const edits = new Map(args.has("--accept-edits") ? r.edited.map((x) => [x.previous.fingerprint, x.call]) : []);
  const lineOf = new Map(calls.map((c) => [c.fingerprint, c.line]));
  const next = file.entries
    .filter((e) => !stale.has(e.fingerprint))
    .map((e) => {
      const ed = edits.get(e.fingerprint);
      return ed ? acceptEdit(e, ed) : { ...e, line: lineOf.get(e.fingerprint) ?? e.line };
    });
  save(file, next);
  out(`removidas ${stale.size}, edições aceitas ${edits.size}, total ${next.length}`);
}

const exc = load();
const gate = evaluateGate(calls, exc.entries, today);
const doc = renderInventoryMarkdown(calls, exc, gate);

if (args.has("--write")) writeFileSync(DOC, doc);
if (args.has("--check")) {
  const current = existsSync(DOC) ? readFileSync(DOC, "utf8") : "";
  if (current !== doc) {
    out(`${INVENTORY_DOC} desatualizado: rode --write`);
    process.exitCode = 1;
  }
}

out(
  [
    `src/: ${calls.filter((c) => !c.viaWrapper).length} chamadas`,
    `catraca: ${gate.violations.length} novas, ${gate.wrapperUnreviewed.length} invólucro sem revisão, ${gate.weakAnnotations.length} anotações fracas, ${gate.edited.length} editadas, ${gate.stale.length} obsoletas, ${gate.expired.length} vencidas (bloqueante: ${exc.prazoBloqueante})`,
  ].join("\n"),
);
