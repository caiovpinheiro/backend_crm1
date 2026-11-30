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

  // Reconciliação tabela por tabela (Markdown). Categorias DISJUNTAS; as
  // marcas (sem FK, dado sem chave, backup, só produção) se sobrepõem.
  const fkCode: Record<string, string> = { c: "cascade", n: "set_null", r: "restrict", a: "restrict" };
  out("");
  out("| # | Tabela | Categoria | Origem | Chave: registro | Chave: banco | Sem FK | Dado sem chave | Backup | Só produção | Exclusão atual | Prazo | Linhas (estimativa) |");
  out("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  CONTACT_DATA_REGISTRY.forEach((e, i) => {
    const cat = rows.find((r) => r.table === e.table);
    const keys = Object.entries(e.keys);
    const reg = keys.map(([k, v]) => `${k}:${v}`).join(", ") || "—";
    const db = cat ? keys.map(([k]) => `${k}:${fkCode[cat.fks[k] ?? ""] ?? "sem_fk"}`).join(", ") || "—" : "ausente";
    const r = e.retention;
    out(
      `| ${i + 1} | \`${e.table}\` | ${e.category} | ${e.origin} | ${reg} | ${db} | ${keys.some(([, v]) => v === "sem_fk") ? "x" : ""} | ${e.category === "pii_sem_chave" ? "x" : ""} | ${e.category === "backup" ? "x" : ""} | ${e.origin === "manual_producao" ? "x" : ""} | ${e.deletion} | ${r ? `${r.days}d ${r.status}` : "—"} | ${cat?.estRows !== undefined && cat.estRows >= 0 ? cat.estRows : "?"} |`,
    );
  });
  const flag = (f: (e: (typeof CONTACT_DATA_REGISTRY)[number]) => boolean) => CONTACT_DATA_REGISTRY.filter(f).length;
  out("");
  out(
    `Totais: ${CONTACT_DATA_REGISTRY.length} entradas = ` +
      ["raiz", "com_fk", "sem_fk", "pii_sem_chave", "backup"].map((c) => `${c} ${flag((e) => e.category === c)}`).join(" + ") +
      `. Marcas: sem FK ${flag((e) => Object.values(e.keys).includes("sem_fk"))} (sem_fk + backups com chave), ` +
      `dado sem chave ${flag((e) => e.category === "pii_sem_chave")}, backup ${flag((e) => e.category === "backup")}, só produção ${flag((e) => e.origin === "manual_producao")}.`,
  );
} else {
  out("uso: --catalog-sql | --backlog-sql | --report <arquivo.tsv>");
  process.exitCode = 2;
}
