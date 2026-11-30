/**
 * E0.5a — teste sintético de exclusão de contato (Postgres local de teste).
 *
 * Só roda com as DUAS condições:
 *   - DATABASE_URL em localhost/127.0.0.1/::1 (nunca host gerenciado);
 *   - PRIVACY_SYNTHETIC_DB=1 (o teste cria tabelas de tempo de execução e
 *     FKs de migração no banco; use um banco descartável).
 * Sem isso, skip — e skip não é validação.
 *
 * Preparação do banco (uma vez):
 *   createdb -h localhost crm_e05a_test
 *   DATABASE_URL=postgresql://<user>@localhost:5432/crm_e05a_test npx prisma db push --skip-generate
 *   DATABASE_URL=... PRIVACY_SYNTHETIC_DB=1 [PRIVACY_SYNTHETIC_REPORT=/caminho/relatorio.md] \
 *     npx vitest run src/services/privacy/contact-deletion.integration.test.ts
 *
 * O que faz:
 *  1. Completa o schema do `db push` com o que só existe fora do Prisma: FK
 *     de migração (log de turno e estado de IA) e tabelas criadas em tempo
 *     de execução (DDL extraído do próprio código-fonte).
 *  2. Compara o catálogo com o registro (`checkCatalog`): zero divergência.
 *  3. Cria um contato e uma conversa sintéticos e UMA linha sintética em
 *     cada tabela do registro presente no banco (preenchedor genérico a
 *     partir do catálogo; nenhum texto de cliente).
 *  4. Roda a exclusão ATUAL (`deleteContact`, sem mudança) e mede, tabela
 *     por tabela, se a linha sumiu, ficou com a referência anulada ou ficou
 *     apontando para o contato apagado.
 *  5. Falha se o resultado divergir do caminho de exclusão registrado: o
 *     registro não pode mentir sobre o que a exclusão alcança.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import {
  CATALOG_SQL,
  checkCatalog,
  parseCatalogRow,
  type CatalogSqlRow,
} from "@/services/privacy/catalog-check";
import {
  CONTACT_DATA_REGISTRY,
  type DeletionPath,
  type RegistryEntry,
} from "@/services/privacy/contact-data-registry";
import {
  hostnameFromConnectionUrl,
  isDigitalOceanManagedHost,
} from "@/lib/warn-public-do-managed-hosts";

function isSafeLocalPostgres(url: string | undefined): boolean {
  if (!url?.trim()) return false;
  const host = hostnameFromConnectionUrl(url);
  if (!host || isDigitalOceanManagedHost(host)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

const ENABLED = isSafeLocalPostgres(process.env.DATABASE_URL) && process.env.PRIVACY_SYNTHETIC_DB === "1";
const ROOT = path.resolve(__dirname, "../../..");

type Db = {
  $queryRawUnsafe<T = unknown>(sql: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>;
};

/** FK que só existe na migração 20260919182957_ai_simple_engine. */
const MIGRATION_FKS: Array<[table: string, name: string]> = [
  ["ai_simple_turn_logs", "ai_simple_turn_logs_conversationId_fkey"],
  ["ai_simple_conversation_states", "ai_simple_conversation_states_conversationId_fkey"],
];

/** Fonte do DDL das tabelas criadas em tempo de execução. */
const RUNTIME_DDL_SOURCES = [
  "src/services/ai-v2/replay.ts",
  "src/services/ai-v2/voice.ts",
  "src/services/ai-v2/listen.ts",
  "src/services/ai-v2/media-understanding.ts",
];

async function completeSchema(db: Db): Promise<void> {
  for (const [table, name] of MIGRATION_FKS) {
    const exists = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = $1`,
      name,
    );
    if (exists[0].n === 0) {
      await db.$executeRawUnsafe(
        `ALTER TABLE "${table}" ADD CONSTRAINT "${name}" FOREIGN KEY ("conversationId") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE`,
      );
    }
  }
  const wanted = new Set(CONTACT_DATA_REGISTRY.filter((e) => e.origin === "ddl_em_execucao").map((e) => e.table));
  const ddl = new Map<string, string>();
  for (const file of RUNTIME_DDL_SOURCES) {
    const src = readFileSync(path.join(ROOT, file), "utf8");
    // Extrai também as tabelas-mãe referenciadas (ex.: runs/sessions), na ordem do arquivo.
    for (const m of src.matchAll(/`(\s*CREATE TABLE IF NOT EXISTS "(\w+)"[\s\S]*?)`/g)) ddl.set(m[2], m[1]);
  }
  for (const t of wanted) expect(ddl.has(t), `DDL de ${t} não achado no código`).toBe(true);
  for (const sql of ddl.values()) await db.$executeRawUnsafe(sql);
}

type Column = { name: string; type: string; notNull: boolean; hasDefault: boolean; enumFirst: string | null };
type Fk = { column: string; refTable: string; refColumn: string };

async function tableInfo(db: Db, table: string): Promise<{ columns: Column[]; fks: Fk[]; pk: string[] }> {
  const columns = await db.$queryRawUnsafe<Column[]>(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS "notNull",
            (a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '') AS "hasDefault",
            (SELECT e.enumlabel FROM pg_enum e WHERE e.enumtypid = a.atttypid ORDER BY e.enumsortorder LIMIT 1) AS "enumFirst"
       FROM pg_attribute a
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    `"${table}"`,
  );
  const fks = await db.$queryRawUnsafe<Fk[]>(
    `SELECT a.attname AS column, rt.relname AS "refTable", ra.attname AS "refColumn"
       FROM pg_constraint con
       JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
       JOIN pg_class rt ON rt.oid = con.confrelid
       JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = con.confkey[1]
      WHERE con.conrelid = to_regclass($1) AND con.contype = 'f' AND array_length(con.conkey, 1) = 1`,
    `"${table}"`,
  );
  const pk = await db.$queryRawUnsafe<{ name: string }[]>(
    `SELECT a.attname AS name
       FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = to_regclass($1) AND i.indisprimary`,
    `"${table}"`,
  );
  return { columns, fks, pk: pk.map((p) => p.name) };
}

const suffix = randomBytes(4).toString("hex");
let seq = 0;

function syntheticValue(c: Column): string {
  const t = c.type;
  if (c.enumFirst !== null) return c.enumFirst;
  if (t.endsWith("[]")) return "{}";
  // Inteiro único: várias tabelas têm UNIQUE (organizationId, number).
  if (/^(integer|bigint|smallint|numeric|double precision|real|decimal)/.test(t)) return String(++seq);
  if (t === "boolean") return "false";
  if (/^(timestamp|date|time)/.test(t)) return "now";
  if (/^jsonb?$/.test(t)) return "{}";
  if (t === "uuid") return randomUUID();
  return `sintetico-${suffix}-${++seq}`;
}

type Row = Record<string, unknown>;

/**
 * Insere uma linha sintética: preenche só o obrigatório, cria a linha
 * referenciada quando a FK obrigatória aponta para outra tabela, e aplica
 * `overrides` (org, contato, conversa).
 */
async function insertSynthetic(
  db: Db,
  table: string,
  overrides: Row,
  base: Map<string, Row>,
  depth = 0,
): Promise<Row> {
  if (depth > 6) throw new Error(`profundidade de FK em ${table}`);
  const info = await tableInfo(db, table);
  const fkOf = new Map(info.fks.map((f) => [f.column, f]));
  const cols: string[] = [];
  const vals: unknown[] = [];
  const casts: string[] = [];
  for (const c of info.columns) {
    let v: unknown;
    if (c.name in overrides) v = overrides[c.name];
    else if (!c.notNull || c.hasDefault) continue;
    else if (fkOf.has(c.name)) {
      const fk = fkOf.get(c.name)!;
      const parent = base.get(fk.refTable) ?? (await insertSynthetic(db, fk.refTable, orgOverride(base), base, depth + 1));
      if (!base.has(fk.refTable)) base.set(fk.refTable, parent);
      v = parent[fk.refColumn];
    } else v = syntheticValue(c);
    cols.push(`"${c.name}"`);
    vals.push(v === null ? null : String(v));
    casts.push(`$${vals.length}::${c.type}`);
  }
  const rows = await db.$queryRawUnsafe<Row[]>(
    `INSERT INTO "${table}" (${cols.join(", ")}) VALUES (${casts.join(", ")}) RETURNING *`,
    ...vals,
  );
  return rows[0];
}

function orgOverride(base: Map<string, Row>): Row {
  const org = base.get("organizations");
  return org ? { organizationId: org.id, organization_id: org.id } : {};
}

type Outcome = "removida" | "referencia_anulada" | "aponta_para_apagado" | "permanece";

const EXPECTED: Record<DeletionPath, Outcome> = {
  cascata: "removida",
  apaga_no_delete_contact: "removida",
  anula_referencia: "referencia_anulada",
  anula_no_delete_contact: "referencia_anulada",
  nao_alcanca: "aponta_para_apagado",
  sem_chave: "permanece",
};

type Seeded = { entry: RegistryEntry; pk: Row; keyCols: string[] } | { entry: RegistryEntry; error: string };

describe.skipIf(!ENABLED)("exclusão de contato sintético (E0.5a, Postgres local)", () => {
  let db: Db;
  const base = new Map<string, Row>();
  const seeded: Seeded[] = [];
  let contactId = "";
  let conversationId = "";

  beforeAll(async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    db = prismaBase as unknown as Db;
    await completeSchema(db);
  }, 60_000);

  it("catálogo do banco de teste bate com o registro (sem divergência)", async () => {
    const rows = await db.$queryRawUnsafe<CatalogSqlRow[]>(CATALOG_SQL);
    const report = checkCatalog(rows.map(parseCatalogRow));
    expect(report.findings).toEqual([]);
    // Ausentes aqui: só o que existe apenas em produção.
    expect(report.absent.filter((e) => e.origin !== "manual_producao").map((e) => e.table)).toEqual([]);
  });

  it("semeia contato, conversa e uma linha sintética por tabela do registro", async () => {
    const org = await insertSynthetic(db, "organizations", {}, base);
    base.set("organizations", org);
    base.set("users", await insertSynthetic(db, "users", orgOverride(base), base));
    const contact = await insertSynthetic(db, "contacts", { ...orgOverride(base) }, base);
    contactId = String(contact.id);
    base.set("contacts", contact);
    const conv = await insertSynthetic(db, "conversations", { ...orgOverride(base), contactId }, base);
    conversationId = String(conv.id);
    base.set("conversations", conv);

    const keyValue: Record<string, string> = {
      contactId,
      contact_id: contactId,
      conversationId,
      conversation_id: conversationId,
    };
    for (const entry of CONTACT_DATA_REGISTRY) {
      if (entry.table === "contacts") {
        seeded.push({ entry, pk: { id: contactId }, keyCols: [] });
        continue;
      }
      if (entry.table === "conversations") {
        seeded.push({ entry, pk: { id: conversationId }, keyCols: ["contactId"] });
        continue;
      }
      const exists = await db.$queryRawUnsafe<{ ok: boolean }[]>(`SELECT to_regclass($1) IS NOT NULL AS ok`, `"${entry.table}"`);
      if (!exists[0].ok) continue;
      const keyCols = Object.keys(entry.keys);
      const overrides: Row = { ...orgOverride(base) };
      for (const k of keyCols) overrides[k] = keyValue[k];
      try {
        // Cache de linhas-pai compartilhado: FK com UNIQUE (ex.: ai_agent_configs.userId) não pode duplicar.
        const row = await insertSynthetic(db, entry.table, overrides, base);
        const { pk } = await tableInfo(db, entry.table);
        // `id` quando existe (PK composta com data não casa como texto, ex.: activity_events).
        const ident = "id" in row ? ["id"] : pk;
        seeded.push({ entry, pk: Object.fromEntries(ident.map((c) => [c, row[c]])), keyCols });
      } catch (err) {
        seeded.push({ entry, error: err instanceof Error ? err.message.split("\n").slice(-1)[0] : String(err) });
      }
    }
    const failed = seeded.filter((s) => "error" in s).map((s) => `${s.entry.table}: ${(s as { error: string }).error}`);
    expect(failed).toEqual([]);
  }, 60_000);

  it("roda a exclusão atual e confere, tabela por tabela, o caminho registrado", async () => {
    const present = seeded.filter((s): s is Extract<Seeded, { pk: Row }> => "pk" in s);
    const state = async (s: (typeof present)[number]): Promise<{ exists: boolean; keyPoints: boolean; keyNull: boolean }> => {
      const where = Object.keys(s.pk).map((c, i) => `"${c}"::text = $${i + 1}`).join(" AND ");
      const sel = s.keyCols.length ? s.keyCols.map((k) => `"${k}"::text AS "${k}"`).join(", ") : "1 AS one";
      const rows = await db.$queryRawUnsafe<Row[]>(
        `SELECT ${sel} FROM "${s.entry.table}" WHERE ${where}`,
        ...Object.values(s.pk).map(String),
      );
      if (rows.length === 0) return { exists: false, keyPoints: false, keyNull: false };
      const r = rows[0];
      const keyPoints = s.keyCols.some((k) => r[k] === contactId || r[k] === conversationId);
      const keyNull = s.keyCols.length > 0 && s.keyCols.every((k) => r[k] === null);
      return { exists: true, keyPoints, keyNull };
    };

    const before = new Map<string, Awaited<ReturnType<typeof state>>>();
    for (const s of present) before.set(s.entry.table, await state(s));
    for (const s of present) expect(before.get(s.entry.table)?.exists, s.entry.table).toBe(true);

    const { runWithContext } = await import("@/lib/request-context");
    const { deleteContact } = await import("@/services/contacts");
    const org = base.get("organizations")!;
    const user = base.get("users")!;
    await runWithContext(
      { organizationId: String(org.id), userId: String(user.id), isSuperAdmin: false },
      () => deleteContact(contactId),
    );

    const lines: string[] = [];
    const mismatches: string[] = [];
    lines.push("| Tabela | Categoria | Caminho registrado | Antes | Depois | Esperado | Confere |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const s of present) {
      const after = await state(s);
      const outcome: Outcome = !after.exists
        ? "removida"
        : after.keyPoints
          ? "aponta_para_apagado"
          : after.keyNull
            ? "referencia_anulada"
            : "permanece";
      const expected = EXPECTED[s.entry.deletion];
      const ok = outcome === expected;
      if (!ok) mismatches.push(`${s.entry.table}: ${outcome}, registro diz ${s.entry.deletion}`);
      lines.push(
        `| \`${s.entry.table}\` | ${s.entry.category} | ${s.entry.deletion} | 1 linha | ${outcome} | ${expected} | ${ok ? "sim" : "**não**"} |`,
      );
    }
    const notReached = present.filter((s) => s.entry.deletion === "nao_alcanca" || s.entry.deletion === "sem_chave");
    const summary = [
      `Contato sintético: 1. Tabelas do registro presentes no banco de teste: ${present.length} de ${CONTACT_DATA_REGISTRY.length}.`,
      `Removidas pela exclusão atual: ${present.length - notReached.length - present.filter((s) => EXPECTED[s.entry.deletion] === "referencia_anulada").length}. ` +
        `Referência anulada: ${present.filter((s) => EXPECTED[s.entry.deletion] === "referencia_anulada").length}. ` +
        `Ficam apontando para o contato/conversa apagados: ${present.filter((s) => s.entry.deletion === "nao_alcanca").length}. ` +
        `Sem chave (nunca alcançadas): ${present.filter((s) => s.entry.deletion === "sem_chave").length}.`,
      `Fora do banco de teste (só em produção): ${CONTACT_DATA_REGISTRY.filter((e) => !present.some((p) => p.entry.table === e.table)).map((e) => `\`${e.table}\``).join(", ")}.`,
    ];
    const report = `${summary.join("\n\n")}\n\n${lines.join("\n")}\n`;
    if (process.env.PRIVACY_SYNTHETIC_REPORT) writeFileSync(process.env.PRIVACY_SYNTHETIC_REPORT, report);
    expect(mismatches, report).toEqual([]);
  }, 60_000);

  it("contagem além do prazo roda no Postgres real, só leitura", async () => {
    const { countRetentionBacklog, backlogTargets } = await import("@/services/privacy/retention-backlog");
    const rows = await countRetentionBacklog({ timeoutMs: 5_000 });
    expect(rows).toHaveLength(backlogTargets().length);
    const prodOnly = new Set(CONTACT_DATA_REGISTRY.filter((e) => e.origin === "manual_producao").map((e) => e.table));
    for (const r of rows) {
      if (prodOnly.has(r.table)) expect(r.skipped, r.table).toBe("ausente");
      else expect([r.table, r.skipped, typeof r.overdue]).toEqual([r.table, undefined, "number"]);
    }
    // A transação da contagem é READ ONLY: uma escrita nela falha no banco.
    const { prismaBase } = await import("@/lib/prisma-base");
    await expect(
      prismaBase.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET TRANSACTION READ ONLY`);
        await tx.$executeRawUnsafe(`DELETE FROM "automation_logs" WHERE false`);
      }),
    ).rejects.toThrow(/read-only transaction/);
  }, 60_000);
});
