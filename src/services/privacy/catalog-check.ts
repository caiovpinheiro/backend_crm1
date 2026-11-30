/**
 * Compara o catálogo do banco com o registro de dado de contato (E0.5a).
 *
 * Função pura: recebe as linhas do catálogo (tabela, colunas, FKs de coluna
 * única) e devolve a classificação de cada tabela e as divergências. Usada
 * por `scripts/privacy-inventory.ts` (produção, via psql de leitura) e pelo
 * teste de integração (Postgres local). Não lê dado, só metadado.
 */
import {
  CONTACT_DATA_REGISTRY,
  KEY_COLUMNS,
  REVIEWED_WITHOUT_CONTACT_DATA,
  SENSITIVE_COLUMN_RE,
  type FkAction,
  type RegistryEntry,
} from "@/services/privacy/contact-data-registry";

export type CatalogTable = {
  table: string;
  columns: string[];
  /** FK de coluna única: coluna → ação (`pg_constraint.confdeltype`). */
  fks: Record<string, string>;
  estRows?: number;
  bytes?: number;
};

export type CatalogFinding =
  /** Tabela com coluna de contato/conversa fora do registro. */
  | { kind: "chave_fora_do_registro"; table: string; detail: string }
  /** Coluna sensível sem chave, fora do registro e da lista revisada. */
  | { kind: "sensivel_fora_do_registro"; table: string; detail: string }
  /** Nome de backup fora do registro. */
  | { kind: "backup_fora_do_registro"; table: string; detail: string }
  /** FK no banco diferente da registrada. */
  | { kind: "fk_divergente"; table: string; detail: string };

const BACKUP_NAME_RE = /^(_bkp_|_bak_|_restore_|backup_)|_(bkp|backup)$|_20\d{6}(_|$)/i;

export function fkActionOf(code: string | undefined): FkAction {
  switch (code) {
    case "c":
      return "cascade";
    case "n":
      return "set_null";
    case "r":
    case "a":
      return "restrict";
    default:
      return "sem_fk";
  }
}

export function isBackupName(table: string): boolean {
  return BACKUP_NAME_RE.test(table) && table !== "_prisma_migrations";
}

export type CatalogReport = {
  findings: CatalogFinding[];
  /** Tabelas do registro presentes no catálogo. */
  present: Array<{ entry: RegistryEntry; catalog: CatalogTable }>;
  /** Tabelas do registro ausentes do catálogo (ex.: backups num banco de teste). */
  absent: RegistryEntry[];
};

/**
 * `registry` e `reviewed` injetáveis para teste. Divergência de FK só é
 * apontada para tabelas presentes; ausência não é erro (o banco de teste não
 * tem os backups de produção nem as tabelas criadas em tempo de execução).
 */
export function checkCatalog(
  tables: CatalogTable[],
  registry: readonly RegistryEntry[] = CONTACT_DATA_REGISTRY,
  reviewed: Readonly<Record<string, string>> = REVIEWED_WITHOUT_CONTACT_DATA,
): CatalogReport {
  const byName = new Map(registry.map((e) => [e.table, e]));
  const findings: CatalogFinding[] = [];
  const present: CatalogReport["present"] = [];

  for (const t of tables) {
    const entry = byName.get(t.table);
    const keyCols = t.columns.filter((c) => (KEY_COLUMNS as readonly string[]).includes(c));

    if (entry) {
      present.push({ entry, catalog: t });
      for (const col of keyCols) {
        const actual = fkActionOf(t.fks[col]);
        const declared = entry.keys[col];
        if (declared === undefined) {
          findings.push({ kind: "fk_divergente", table: t.table, detail: `coluna ${col} (${actual}) não registrada` });
        } else if (declared !== actual) {
          findings.push({ kind: "fk_divergente", table: t.table, detail: `${col}: registro ${declared}, banco ${actual}` });
        }
      }
      for (const col of Object.keys(entry.keys)) {
        if (!keyCols.includes(col)) {
          findings.push({ kind: "fk_divergente", table: t.table, detail: `coluna registrada ${col} não existe` });
        }
      }
      continue;
    }

    if (keyCols.length > 0) {
      findings.push({
        kind: "chave_fora_do_registro",
        table: t.table,
        detail: keyCols.map((c) => `${c}:${fkActionOf(t.fks[c])}`).join(", "),
      });
      continue;
    }
    if (isBackupName(t.table)) {
      findings.push({ kind: "backup_fora_do_registro", table: t.table, detail: "nome de cópia ou data" });
      continue;
    }
    const sensitive = t.columns.filter((c) => SENSITIVE_COLUMN_RE.test(c));
    if (sensitive.length > 0 && !(t.table in reviewed)) {
      findings.push({ kind: "sensivel_fora_do_registro", table: t.table, detail: sensitive.join(", ") });
    }
  }

  const seen = new Set(present.map((p) => p.entry.table));
  return { findings, present, absent: registry.filter((e) => !seen.has(e.table)) };
}

/**
 * SQL de catálogo, só metadado: uma linha por tabela do esquema atual
 * (sem partições), com colunas e FKs de coluna única. Roda com papel de
 * leitura. Não lê nenhuma linha de dado.
 */
export const CATALOG_SQL = `
SELECT c.relname AS "table",
       c.reltuples::bigint AS "estRows",
       pg_total_relation_size(c.oid)::bigint AS "bytes",
       (SELECT string_agg(a.attname::text, ' ' ORDER BY a.attnum)
          FROM pg_attribute a
         WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS "columns",
       (SELECT string_agg(a.attname::text || ':' || con.confdeltype::text, ' ')
          FROM pg_constraint con
          JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
         WHERE con.conrelid = c.oid AND con.contype = 'f' AND array_length(con.conkey, 1) = 1) AS "fks"
  FROM pg_class c
 WHERE c.relnamespace = current_schema()::regnamespace
   AND c.relkind IN ('r', 'p')
   AND NOT c.relispartition
 ORDER BY c.relname`;

export type CatalogSqlRow = {
  table: string;
  estRows: bigint | number | string | null;
  bytes: bigint | number | string | null;
  columns: string | null;
  fks: string | null;
};

export function parseCatalogRow(r: CatalogSqlRow): CatalogTable {
  const fks: Record<string, string> = {};
  for (const pair of (r.fks ?? "").split(" ").filter(Boolean)) {
    const i = pair.lastIndexOf(":");
    fks[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return {
    table: r.table,
    columns: (r.columns ?? "").split(" ").filter(Boolean),
    fks,
    estRows: r.estRows === null ? undefined : Number(r.estRows),
    bytes: r.bytes === null ? undefined : Number(r.bytes),
  };
}
