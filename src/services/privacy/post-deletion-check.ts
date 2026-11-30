/**
 * (e) Verificação pós-exclusão (E0.5a; usada na E0.5c).
 *
 * Depois de uma exclusão de contato, conta por tabela do registro quantas
 * linhas ainda apontam para o contato ou para as conversas dele, pelas
 * colunas de chave registradas. Só leitura: transação `READ ONLY`, só
 * `SELECT count(*)`, nenhuma linha de dado devolvida.
 *
 * Não está ligada a nenhum caminho de produção. Neste PR roda só no teste
 * sintético, contra o contato sintético. Rodar contra um contato real (aceite
 * da E0.5c: "zero linha do contato nas tabelas aprovadas") exige autorização
 * do dono, porque consulta por um identificador de titular.
 *
 * Não vê tabela sem chave (`pii_sem_chave`): o dado delas só é achado por
 * telefone ou texto, o que fica para o dry-run da E0.5b.
 */
import {
  CONTACT_DATA_REGISTRY,
  type RegistryEntry,
} from "@/services/privacy/contact-data-registry";

export type PostDeletionTarget = { table: string; column: string; refersTo: "contact" | "conversation" };

export type PostDeletionRow = {
  table: string;
  column: string;
  /** Linhas que ainda apontam para o contato/conversas; `null` = tabela ausente. */
  remaining: number | null;
  /** Caminho de exclusão registrado para a tabela. */
  deletion: RegistryEntry["deletion"];
};

const CONTACT_COLS = new Set(["contactId", "contact_id"]);
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Toda coluna de chave do registro, com o que ela referencia. */
export function postDeletionTargets(registry: readonly RegistryEntry[] = CONTACT_DATA_REGISTRY): PostDeletionTarget[] {
  const out: PostDeletionTarget[] = [];
  for (const e of registry) {
    for (const column of Object.keys(e.keys)) {
      if (!IDENT_RE.test(e.table) || !IDENT_RE.test(column)) throw new Error(`identificador inválido: ${e.table}.${column}`);
      out.push({ table: e.table, column, refersTo: CONTACT_COLS.has(column) ? "contact" : "conversation" });
    }
  }
  return out;
}

/** SQL de contagem de um alvo: `$1` = id do contato ou array de ids de conversa. */
export function postDeletionSql(t: PostDeletionTarget): string {
  return t.refersTo === "contact"
    ? `SELECT count(*)::int AS n FROM "${t.table}" WHERE "${t.column}" = $1`
    : `SELECT count(*)::int AS n FROM "${t.table}" WHERE "${t.column}" = ANY($1::text[])`;
}

type ReadClient = {
  $transaction<T>(fn: (tx: {
    $queryRawUnsafe<R = unknown>(sql: string, ...values: unknown[]): Promise<R>;
    $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>;
  }) => Promise<T>, opts?: { timeout?: number; maxWait?: number }): Promise<T>;
};

/**
 * Conta o que sobrou. `conversationIds` precisa ser lido ANTES da exclusão
 * (as conversas somem com ela).
 */
export async function verifyPostDeletion(
  db: ReadClient,
  ids: { contactId: string; conversationIds: string[] },
  registry: readonly RegistryEntry[] = CONTACT_DATA_REGISTRY,
): Promise<PostDeletionRow[]> {
  const byTable = new Map(registry.map((e) => [e.table, e]));
  return db.$transaction(
    async (tx) => {
      // raw-sql-revisado: SET TRANSACTION READ ONLY, sem dado de cliente
      await tx.$executeRawUnsafe(`SET TRANSACTION READ ONLY`);
      const out: PostDeletionRow[] = [];
      for (const t of postDeletionTargets(registry)) {
        const deletion = byTable.get(t.table)!.deletion;
        // raw-sql-revisado: catálogo (to_regclass), nome de tabela constante do registro
        const exists = await tx.$queryRawUnsafe<{ ok: boolean }[]>(`SELECT to_regclass($1) IS NOT NULL AS ok`, `"${t.table}"`);
        if (!exists[0]?.ok) {
          out.push({ table: t.table, column: t.column, remaining: null, deletion });
          continue;
        }
        const arg = t.refersTo === "contact" ? ids.contactId : ids.conversationIds;
        // raw-sql-revisado: só count(*) por id do titular, sem devolver linha; uso real só com autorização do dono (E0.5c)
        const rows = await tx.$queryRawUnsafe<{ n: number }[]>(postDeletionSql(t), arg);
        out.push({ table: t.table, column: t.column, remaining: Number(rows[0]?.n ?? 0), deletion });
      }
      return out;
    },
    { timeout: 60_000, maxWait: 10_000 },
  );
}
