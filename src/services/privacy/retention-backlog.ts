/**
 * Linhas além do prazo de retenção, por tabela — só CONTAGEM (E0.5a).
 *
 * Percorre os alvos do registro (`contact-data-registry.ts`) que têm prazo,
 * declarado ou provisório, e conta as linhas mais velhas que o corte. Não
 * apaga nada: o apagamento por prazo é a E0.5c, alvo por alvo, com
 * autorização do dono. Os alvos `declarado` continuam sendo apagados só por
 * `db-retention.ts`, como hoje.
 *
 * Cada contagem roda numa transação própria com `statement_timeout`; tabela
 * ausente (ex.: criada em tempo de execução e ainda não existe) é pulada.
 * Denominador: `pg_class.reltuples` (estimativa), para não varrer a tabela.
 */
import {
  CONTACT_DATA_REGISTRY,
  type RegistryEntry,
  type Retention,
} from "@/services/privacy/contact-data-registry";

export type BacklogTarget = {
  table: string;
  retention: Retention;
};

export type BacklogRow = {
  table: string;
  status: Retention["status"];
  days: number;
  cutoff: string;
  /** Linhas com a coluna de data anterior ao corte; `null` = pulada. */
  overdue: number | null;
  /** Estimativa de linhas da tabela (`reltuples`); `null` se desconhecida. */
  estRows: number | null;
  skipped?: "ausente" | "timeout" | "erro";
};

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function backlogTargets(registry: readonly RegistryEntry[] = CONTACT_DATA_REGISTRY): BacklogTarget[] {
  return registry
    .filter((e): e is RegistryEntry & { retention: Retention } => e.retention !== null)
    .map((e) => {
      // Identificadores vêm de constante versionada; a checagem é defesa extra.
      if (!IDENT_RE.test(e.table) || !IDENT_RE.test(e.retention.column)) {
        throw new Error(`identificador inválido no registro: ${e.table}.${e.retention.column}`);
      }
      return { table: e.table, retention: e.retention };
    });
}

/** SQL de contagem de um alvo, com `$1` = corte. Identificadores constantes. */
export function overdueSql(t: BacklogTarget): string {
  const extra = t.retention.onlyWhere ? ` AND ${t.retention.onlyWhere}` : "";
  return `SELECT count(*)::bigint AS n FROM "${t.table}" WHERE "${t.retention.column}" < $1${extra}`;
}

/**
 * SQL único, para rodar à mão com papel de leitura (`psql service=...`).
 * `query_to_xml` só executa a contagem se a tabela existir.
 */
export function backlogReportSql(targets: BacklogTarget[] = backlogTargets()): string {
  const parts = targets.map((t) => {
    const extra = t.retention.onlyWhere ? ` AND ${t.retention.onlyWhere}` : "";
    const inner = `SELECT count(*) AS n FROM "${t.table}" WHERE "${t.retention.column}" < now() - interval '${t.retention.days} days'${extra}`;
    return `SELECT '${t.table}' AS "table", '${t.retention.status}' AS status, ${t.retention.days} AS days,
       (SELECT c.reltuples::bigint FROM pg_class c WHERE c.oid = to_regclass('"${t.table}"')) AS est_rows,
       CASE WHEN to_regclass('"${t.table}"') IS NULL THEN 'ausente'
            WHEN NOT has_table_privilege(to_regclass('"${t.table}"'), 'SELECT') THEN 'sem acesso'
            ELSE 'ok' END AS situacao,
       CASE WHEN to_regclass('"${t.table}"') IS NULL THEN NULL
            WHEN NOT has_table_privilege(to_regclass('"${t.table}"'), 'SELECT') THEN NULL
            ELSE (xpath('/row/n/text()', query_to_xml(${quoteLiteral(inner)}, false, true, '')))[1]::text::bigint END AS overdue`;
  });
  return `SET statement_timeout = '120s';\n${parts.join("\nUNION ALL\n")}\nORDER BY 1;\n`;
}

function quoteLiteral(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export type BacklogOptions = {
  targets?: BacklogTarget[];
  /** Teto por contagem (ms). Default 20 s. */
  timeoutMs?: number;
  now?: Date;
};

/** Conta as linhas além do prazo. Nunca lança por tabela: marca `skipped`. */
export async function countRetentionBacklog(opts: BacklogOptions = {}): Promise<BacklogRow[]> {
  const targets = opts.targets ?? backlogTargets();
  const timeoutMs = Math.max(1_000, Math.floor(opts.timeoutMs ?? 20_000));
  const now = opts.now ?? new Date();
  const out: BacklogRow[] = [];
  // Import tardio: o script de inventário usa os construtores de SQL deste
  // arquivo sem carregar o cliente do banco.
  const { prismaBase } = await import("@/lib/prisma-base");

  for (const t of targets) {
    const cutoff = new Date(now.getTime() - t.retention.days * 86_400_000);
    const base = {
      table: t.table,
      status: t.retention.status,
      days: t.retention.days,
      cutoff: cutoff.toISOString(),
    };
    try {
      const result = await prismaBase.$transaction(async (tx) => {
        // raw-sql-revisado: catálogo, sem dado de cliente; nome da tabela é constante do registro
        const meta = await tx.$queryRawUnsafe<{ exists: boolean; est: bigint | null }[]>(
          `SELECT to_regclass($1) IS NOT NULL AS exists,
                  (SELECT c.reltuples::bigint FROM pg_class c WHERE c.oid = to_regclass($1)) AS est`,
          `"${t.table}"`,
        );
        if (!meta[0]?.exists) return { overdue: null, estRows: null, skipped: "ausente" as const };
        // raw-sql-revisado: SET LOCAL do teto de tempo, só nesta transação
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${timeoutMs}`);
        // raw-sql-revisado: contagem agregada entre organizações, sem dado de cliente; identificadores constantes do registro
        const rows = await tx.$queryRawUnsafe<{ n: bigint }[]>(overdueSql(t), cutoff);
        const est = meta[0].est === null ? null : Number(meta[0].est);
        return { overdue: Number(rows[0]?.n ?? 0), estRows: est !== null && est >= 0 ? est : null };
      });
      out.push({ ...base, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      out.push({ ...base, overdue: null, estRows: null, skipped: /statement timeout|57014/i.test(msg) ? "timeout" : "erro" });
    }
  }
  return out;
}
