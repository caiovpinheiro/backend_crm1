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
  /**
   * Estimativa de linhas da tabela (`pg_class.reltuples`), NÃO contagem:
   * vale o último ANALYZE/autovacuum (`estAt`). `null` se desconhecida.
   */
  estRows: number | null;
  /** Último ANALYZE (manual ou automático) que atualizou a estimativa. */
  estAt: string | null;
  /** Papel do banco que contou (`current_user`). */
  role: string | null;
  durationMs: number;
  skipped?: "ausente" | "sem_acesso" | "timeout" | "erro";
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

/**
 * Opções da transação interativa. O padrão do Prisma (5 s de vida, 2 s de
 * espera por conexão) cortaria a contagem antes do `statement_timeout`
 * declarado: a transação vive o teto da consulta mais uma margem para os
 * SELECT de catálogo, e espera até 10 s por conexão do pool.
 */
export const TX_MARGIN_MS = 5_000;
export const TX_MAX_WAIT_MS = 10_000;
export function transactionOptions(timeoutMs: number): { timeout: number; maxWait: number } {
  return { timeout: timeoutMs + TX_MARGIN_MS, maxWait: TX_MAX_WAIT_MS };
}

/**
 * Timeout do Postgres (57014, `statement timeout`) ou expiração/espera da
 * transação interativa do Prisma (P2028, "Transaction already closed",
 * "expired", "Unable to start a transaction in the given time").
 */
export function isTimeoutError(err: unknown, msg: string): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return (
    code === "P2028" ||
    /statement timeout|57014|P2028|transaction already closed|expired|unable to start a transaction in the given time/i.test(msg)
  );
}

export type BacklogOptions = {
  targets?: BacklogTarget[];
  /** Só estas tabelas (canário). Vazio/ausente = todos os alvos. */
  only?: string[];
  /** Teto por contagem (ms). Default 20 s. */
  timeoutMs?: number;
  now?: Date;
};

/** Conta as linhas além do prazo. Nunca lança por tabela: marca `skipped`. */
export async function countRetentionBacklog(opts: BacklogOptions = {}): Promise<BacklogRow[]> {
  const all = opts.targets ?? backlogTargets();
  const targets = opts.only?.length ? all.filter((t) => opts.only!.includes(t.table)) : all;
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
    const started = Date.now();
    try {
      const result = await prismaBase.$transaction(async (tx) => {
        // Transação só de leitura: qualquer escrita acidental falha no banco.
        // raw-sql-revisado: SET TRANSACTION READ ONLY, sem dado de cliente
        await tx.$executeRawUnsafe(`SET TRANSACTION READ ONLY`);
        // raw-sql-revisado: catálogo, sem dado de cliente; nome da tabela é constante do registro
        const meta = await tx.$queryRawUnsafe<
          { exists: boolean; est: bigint | null; estAt: Date | null; role: string; canRead: boolean | null }[]
        >(
          `SELECT to_regclass($1) IS NOT NULL AS exists,
                  (SELECT c.reltuples::bigint FROM pg_class c WHERE c.oid = to_regclass($1)) AS est,
                  (SELECT GREATEST(s.last_analyze, s.last_autoanalyze) FROM pg_stat_user_tables s WHERE s.relid = to_regclass($1)) AS "estAt",
                  current_user::text AS role,
                  CASE WHEN to_regclass($1) IS NULL THEN NULL ELSE has_table_privilege(to_regclass($1), 'SELECT') END AS "canRead"`,
          `"${t.table}"`,
        );
        const m = meta[0];
        const est = m?.est === null || m?.est === undefined ? null : Number(m.est);
        const info = {
          estRows: est !== null && est >= 0 ? est : null,
          estAt: m?.estAt ? new Date(m.estAt).toISOString() : null,
          role: m?.role ?? null,
        };
        if (!m?.exists) return { ...info, overdue: null, skipped: "ausente" as const };
        if (m.canRead === false) return { ...info, overdue: null, skipped: "sem_acesso" as const };
        // raw-sql-revisado: SET LOCAL do teto de tempo, só nesta transação
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${timeoutMs}`);
        // raw-sql-revisado: contagem agregada entre organizações, sem dado de cliente; identificadores constantes do registro
        const rows = await tx.$queryRawUnsafe<{ n: bigint }[]>(overdueSql(t), cutoff);
        return { ...info, overdue: Number(rows[0]?.n ?? 0) };
      }, transactionOptions(timeoutMs));
      out.push({ ...base, ...result, durationMs: Date.now() - started });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const skipped = isTimeoutError(err, msg) ? "timeout" : /permission denied|42501/i.test(msg) ? "sem_acesso" : "erro";
      out.push({ ...base, overdue: null, estRows: null, estAt: null, role: null, durationMs: Date.now() - started, skipped });
    }
  }
  return out;
}
