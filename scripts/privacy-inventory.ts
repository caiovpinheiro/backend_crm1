/**
 * Inventário de dado de contato no banco (E0.5a). Só lê catálogo e conta.
 *
 * O script não conecta em banco: o operador roda o SQL com o papel de
 * leitura e entrega a saída ao script. Nenhuma linha de dado é lida.
 *
 *   # 1. Catálogo → classificação contra o registro
 *   npx tsx scripts/privacy-inventory.ts --catalog-sql > /tmp/cat.sql
 *   psql "service=crm_leitura" -X -A -F $'\t' -P footer=off -f /tmp/cat.sql > /tmp/cat.tsv
 *   npx tsx scripts/privacy-inventory.ts --report /tmp/cat.tsv
 *
 *   # 2. Linhas além do prazo (declarado ou provisório), por tabela
 *   npx tsx scripts/privacy-inventory.ts --backlog-sql > /tmp/backlog.sql
 *   psql "service=crm_leitura" -X -A -F $'\t' -P footer=off -f /tmp/backlog.sql
 */
import { readFileSync } from "node:fs";

import {
  CATALOG_SQL,
  checkCatalog,
  parseCatalogRow,
  type CatalogSqlRow,
} from "../src/services/privacy/catalog-check";
import { CONTACT_DATA_REGISTRY } from "../src/services/privacy/contact-data-registry";
import { backlogReportSql } from "../src/services/privacy/retention-backlog";

const [flag, file] = process.argv.slice(2);
const out = (s: string) => process.stdout.write(`${s}\n`);

if (flag === "--catalog-sql") {
  out(`${CATALOG_SQL};`);
} else if (flag === "--backlog-sql") {
  out(backlogReportSql());
} else if (flag === "--report" && file) {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const header = lines.shift()!.split("\t");
  const rows = lines.map((l) => {
    const cells = l.split("\t");
    const o = Object.fromEntries(header.map((h, i) => [h, cells[i] === "" ? null : cells[i]]));
    return parseCatalogRow(o as unknown as CatalogSqlRow);
  });
  const report = checkCatalog(rows);

  const byCat = new Map<string, string[]>();
  for (const p of report.present) {
    const k = p.entry.category;
    byCat.set(k, [...(byCat.get(k) ?? []), p.entry.table]);
  }
  out(`Tabelas no catálogo: ${rows.length}. Registro: ${CONTACT_DATA_REGISTRY.length} (presentes ${report.present.length}, ausentes ${report.absent.length}).`);
  for (const [k, v] of [...byCat].sort()) out(`  ${k}: ${v.length}`);
  out("");
  out("Tabela\tcategoria\texclusão\tclasse\tlinhas (estimativa)\tprazo");
  for (const p of [...report.present].sort((a, b) => a.entry.category.localeCompare(b.entry.category) || a.entry.table.localeCompare(b.entry.table))) {
    const r = p.entry.retention;
    out(
      [
        p.entry.table,
        p.entry.category,
        p.entry.deletion,
        p.entry.dataClass,
        p.catalog.estRows !== undefined && p.catalog.estRows >= 0 ? p.catalog.estRows : "?",
        r ? `${r.days}d ${r.status} (${r.column})` : "—",
      ].join("\t"),
    );
  }
  out("");
  out(`Ausentes do catálogo: ${report.absent.map((e) => e.table).join(", ") || "nenhuma"}`);
  out(`Divergências: ${report.findings.length}`);
  for (const f of report.findings) out(`  ${f.kind}\t${f.table}\t${f.detail}`);
  process.exitCode = report.findings.length > 0 ? 1 : 0;
} else {
  out("uso: --catalog-sql | --backlog-sql | --report <arquivo.tsv>");
  process.exitCode = 2;
}
