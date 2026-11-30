/**
 * Inventário de SQL cru (E2.2a).
 *
 *   npx tsx scripts/raw-sql-inventory.ts            # imprime o resumo
 *   npx tsx scripts/raw-sql-inventory.ts --write    # regrava docs/inventario-sql-cru.md
 *   npx tsx scripts/raw-sql-inventory.ts --prune    # tira da lista de exceções o que sumiu
 *                                                   # e atualiza fingerprint de SQL editado
 *   npx tsx scripts/raw-sql-inventory.ts --bootstrap  # (uma vez) gera a lista inicial
 *
 * A lista de exceções só diminui: `--prune` nunca acrescenta consulta nova.
 * Consulta nova usa `queryRawForOrg` / `executeRawForOrg`
 * (`src/lib/raw-sql/org-scoped.ts`) ou a anotação `// raw-sql-revisado: <motivo>`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  evaluateGate,
  PRAZOS,
  scanRepo,
  toException,
  type RawSqlCall,
  type RawSqlExceptionsFile,
} from "../src/lib/raw-sql/inventory";

const ROOT = path.resolve(__dirname, "..");
const EXC = path.join(ROOT, "src/lib/raw-sql/raw-sql-exceptions.json");
const DOC = path.join(ROOT, "docs/inventario-sql-cru.md");
const args = new Set(process.argv.slice(2));

const calls = scanRepo(ROOT);
const today = new Date().toISOString().slice(0, 10);

function countBy<T>(xs: T[], key: (x: T) => string): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return new Map([...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

function loadExceptions(): RawSqlExceptionsFile | null {
  try {
    return JSON.parse(readFileSync(EXC, "utf8")) as RawSqlExceptionsFile;
  } catch {
    return null;
  }
}

function saveExceptions(entries: RawSqlExceptionsFile["entries"]) {
  const sorted = [...entries].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const out: RawSqlExceptionsFile = {
    descricao:
      "Consultas cruas existentes, toleradas até o prazo (E2.2a). A lista só diminui. Consulta nova: queryRawForOrg/executeRawForOrg ou anotação `raw-sql-revisado:`. Prazos provisórios, a decidir pelo dono.",
    geradoEm: today,
    total: sorted.length,
    entries: sorted,
  };
  // Uma exceção por linha: diff legível quando a lista diminui.
  const body = out.entries.map((e) => `    ${JSON.stringify(e)}`).join(",\n");
  writeFileSync(
    EXC,
    `{\n  "descricao": ${JSON.stringify(out.descricao)},\n  "geradoEm": "${out.geradoEm}",\n  "total": ${out.total},\n  "entries": [\n${body}\n  ]\n}\n`,
  );
}

if (args.has("--bootstrap")) {
  saveExceptions(calls.filter((c) => !c.viaWrapper && c.annotation === null).map(toException));
} else if (args.has("--prune")) {
  const file = loadExceptions();
  if (!file) throw new Error("lista de exceções ausente");
  const r = evaluateGate(calls, file.entries, today);
  const stale = new Set(r.stale.map((e) => e.fingerprint));
  const editedPrev = new Map(r.edited.map((x) => [x.previous.fingerprint, x.call]));
  const lineOf = new Map(calls.map((c) => [c.fingerprint, c.line]));
  const next = file.entries
    .filter((e) => !stale.has(e.fingerprint))
    .map((e) => {
      const ed = editedPrev.get(e.fingerprint);
      // Edição mantém grupo e prazo da consulta original.
      if (ed) return { ...toException(ed), grupo: e.grupo, prazo: e.prazo };
      return { ...e, line: lineOf.get(e.fingerprint) ?? e.line };
    });
  saveExceptions(next);
  process.stdout.write(`removidas ${stale.size}, editadas ${editedPrev.size}, total ${next.length}\n`);
}

const motor = calls.filter((c) => c.motor);
const motorFiles = new Set(motor.map((c) => c.file));
const files = new Set(calls.map((c) => c.file));

function table(headers: string[], rows: (string | number)[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `|${headers.map(() => "---").join("|")}|`,
    ...rows.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

function summary(scope: RawSqlCall[]): (string | number)[][] {
  const by = countBy(scope, (c) => c.classe);
  return ["org_no_texto", "sem_org_no_texto", "catalogo_ou_ddl"].map((k) => [k, by.get(k) ?? 0]);
}

const exc = loadExceptions();
const gate = exc ? evaluateGate(calls, exc.entries, today) : null;

const lines: string[] = [];
lines.push("# Inventário de SQL cru (E2.2a)");
lines.push("");
lines.push(
  `Gerado por \`npx tsx scripts/raw-sql-inventory.ts --write\` em ${today}. Fonte: AST do TypeScript sobre \`src/\` (sem testes, \`src/test-setup\` e \`src/generated\`). Lista de exceções: \`src/lib/raw-sql/raw-sql-exceptions.json\`.`,
);
lines.push("");
lines.push(
  "**Limite.** A classificação é textual. `org_no_texto` quer dizer que a organização aparece no SQL ou numa interpolação, não que a consulta esteja isolada. O isolamento só se prova com o teste cruzado entre duas organizações (E2.2b). A fonte do identificador é heurística (declaração e parâmetros da função que contém a chamada).",
);
lines.push("");
lines.push("## Totais");
lines.push("");
lines.push(
  table(
    ["Recorte", "Chamadas", "Arquivos"],
    [
      ["`src/` inteiro", calls.length, files.size],
      ["Motor de IA (`src/services/ai-v2`, `src/services/ai`)", motor.length, motorFiles.size],
    ],
  ),
);
lines.push("");
lines.push("### Por classe");
lines.push("");
const all = summary(calls);
const mot = summary(motor);
lines.push(table(["Classe", "`src/`", "Motor"], all.map((r, i) => [r[0], r[1], mot[i][1]])));
lines.push("");
lines.push("### Por método");
lines.push("");
lines.push(table(["Método", "Chamadas"], [...countBy(calls, (c) => c.method)]));
lines.push("");
lines.push("### Fonte dos identificadores (consultas sem org no texto)");
lines.push("");
lines.push("Uma consulta pode ter mais de uma fonte, então a soma passa do total. `outro` = a heurística não decidiu; revisão manual na E2.2b.");
lines.push("");
const semOrg = calls.filter((c) => c.classe === "sem_org_no_texto");
lines.push(
  table(
    ["Fonte (heurística)", "`src/`", "Motor"],
    [...countBy(semOrg.flatMap((c) => (c.idSources.length ? c.idSources : ["nenhum"])), (s) => s)].map(([k, v]) => [
      k,
      v,
      semOrg.filter((c) => c.motor).flatMap((c) => (c.idSources.length ? c.idSources : ["nenhum"])).filter((s) => s === k).length,
    ]),
  ),
);
lines.push("");
lines.push("### Grupos de prazo (lista de exceções)");
lines.push("");
if (exc) {
  const g = countBy(exc.entries, (e) => e.grupo);
  lines.push(
    table(
      ["Grupo", "Critério", "Prazo provisório", "Consultas"],
      [
        ["G1", "motor, sem org no texto, lê dado pessoal ou conversa", PRAZOS.G1, g.get("G1") ?? 0],
        ["G2", "motor, sem org no texto, outras tabelas", PRAZOS.G2, g.get("G2") ?? 0],
        ["G3", "fora do motor, sem org no texto, lê dado pessoal", PRAZOS.G3, g.get("G3") ?? 0],
        ["G4", "org no texto, catálogo/DDL e demais", PRAZOS.G4, g.get("G4") ?? 0],
      ],
    ),
  );
}
lines.push("");
lines.push("## Por arquivo");
lines.push("");
const perFile = [...files].sort().map((f) => {
  const cs = calls.filter((c) => c.file === f);
  const n = (k: string) => cs.filter((c) => c.classe === k).length;
  return [`\`${f}\``, cs.length, n("org_no_texto"), n("sem_org_no_texto"), n("catalogo_ou_ddl"), cs[0].motor ? "sim" : ""];
});
lines.push(table(["Arquivo", "Total", "Org no texto", "Sem org", "Catálogo/DDL", "Motor"], perFile));
lines.push("");
lines.push("## Consultas sem organização no texto");
lines.push("");
lines.push("Motor primeiro (grupos G1 e G2), depois o resto (G3 e G4). `?` = valor interpolado.");
lines.push("");
const ordered = [...semOrg].sort(
  (a, b) => Number(b.motor) - Number(a.motor) || Number(b.personalData) - Number(a.personalData) || a.file.localeCompare(b.file) || a.line - b.line,
);
lines.push(
  table(
    ["Local", "Função", "Tipo", "Tabelas", "Dado pessoal", "Fonte do id"],
    ordered.map((c) => [
      `\`${c.file}:${c.line}\``,
      `\`${c.enclosing}\``,
      c.statement,
      c.tables.map((t) => `\`${t}\``).join(", ") || (c.dynamicSql ? "(SQL dinâmico)" : "—"),
      c.personalData ? "sim" : "",
      c.idSources.join(", ") || "—",
    ]),
  ),
);
lines.push("");

if (args.has("--write")) writeFileSync(DOC, `${lines.join("\n")}\n`);

process.stdout.write(
  [
    `src/: ${calls.length} chamadas em ${files.size} arquivos`,
    `motor: ${motor.length} chamadas em ${motorFiles.size} arquivos`,
    ...all.map((r, i) => `  ${r[0]}: ${r[1]} (motor ${mot[i][1]})`),
    gate
      ? `catraca: ${gate.violations.length} novas, ${gate.weakAnnotations.length} anotações fracas, ${gate.stale.length} exceções obsoletas, ${gate.edited.length} editadas, ${gate.expired.length} vencidas`
      : "catraca: sem lista de exceções",
  ].join("\n") + "\n",
);
