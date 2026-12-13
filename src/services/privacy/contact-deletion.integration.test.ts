/**
 * E0.5a — teste sintético de exclusão de contato (Postgres local de teste).
 *
 * Só roda com as TRÊS condições:
 *   - DATABASE_URL em localhost/127.0.0.1/::1 (nunca host gerenciado);
 *   - nome do banco terminado em `_test` (um túnel SSH para produção também
 *     aparece como localhost; o nome é a segunda trava);
 *   - PRIVACY_SYNTHETIC_DB=1 (o teste cria tabelas de tempo de execução e
 *     FKs de migração no banco; use um banco descartável).
 * Sem isso, skip — e skip não é validação. No CI roda no workflow
 * `privacy-integration.yml`, com Postgres efêmero.
 *
 * Preparação do banco (uma vez), com as MIGRAÇÕES aplicadas:
 *   createdb -h localhost crm_e05a_mig_test
 *   DATABASE_URL=postgresql://<user>@localhost:5432/crm_e05a_mig_test scripts/ci/migrate-test-db.sh
 *     (sem pgvector na máquina: MIGRATE_TEST_EXTRA_SKIP=20260424000000_add_ai_agents)
 *   DATABASE_URL=... PRIVACY_SYNTHETIC_DB=1 [PRIVACY_SYNTHETIC_REPORT=/caminho/relatorio.md] \
 *     npx vitest run src/services/privacy/contact-deletion.integration.test.ts
 *
 * As cinco coisas que a E0.5a separa:
 *   (a) validação do schema Prisma ........ contact-data-registry.test.ts (CI, sem banco)
 *   (b) validação do catálogo PostgreSQL .. este arquivo, no banco migrado (CI: privacy-integration.yml);
 *                                           em produção, só leitura de catálogo, com autorização do dono
 *                                           (scripts/privacy-inventory.ts)
 *   (c) teste sintético .................... este arquivo (contato sintético, deleteContact atual)
 *   (d) dry-run ............................ NÃO implementado: é a E0.5b (assinada)
 *   (e) verificação pós-exclusão ........... post-deletion-check.ts, exercitada aqui no contato sintético
 *
 * O que faz:
 *  1. Completa o schema do `db push` com o que só existe fora do Prisma: FK
 *     de migração (log de turno e estado de IA) e TODAS as tabelas criadas
 *     em tempo de execução em `src/` (DDL extraído do próprio código-fonte),
 *     para que tabela nova criada assim também seja pega pelo catálogo.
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
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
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

function isTestDatabaseName(url: string | undefined): boolean {
  try {
    return new URL(url ?? "").pathname.replace(/^\//, "").endsWith("_test");
  } catch {
    return false;
  }
}

const ENABLED =
  isSafeLocalPostgres(process.env.DATABASE_URL) &&
  isTestDatabaseName(process.env.DATABASE_URL) &&
  process.env.PRIVACY_SYNTHETIC_DB === "1";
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

/** Todo `CREATE TABLE IF NOT EXISTS` literal em `src/` (sem testes). */
function runtimeDdl(): Map<string, { sql: string; file: string }> {
  const out = new Map<string, { sql: string; file: string }>();
  const walk = (rel: string) => {
    for (const ent of readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${ent.name}`;
      if (ent.isDirectory()) {
        if (!["generated", "test-setup", "__tests__"].includes(ent.name)) walk(child);
      } else if (/\.tsx?$/.test(ent.name) && !/\.test\.tsx?$/.test(ent.name)) {
        const src = readFileSync(path.join(ROOT, child), "utf8");
        for (const m of src.matchAll(/`(\s*CREATE TABLE IF NOT EXISTS "(\w+)"[\s\S]*?)`/g)) {
          if (!out.has(m[2])) out.set(m[2], { sql: m[1], file: child });
        }
      }
    }
  };
  walk("src");
  return out;
}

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
  const ddl = runtimeDdl();
  for (const t of wanted) expect(ddl.has(t), `DDL de ${t} não achado no código`).toBe(true);
  // DDL com interpolação (`${...}`) não é executável fora do código; fica listado.
  let pending = [...ddl.entries()].filter(([, d]) => !d.sql.includes("${"));
  runtimeDdlSkipped.push(...[...ddl.entries()].filter(([, d]) => d.sql.includes("${")).map(([t, d]) => `${t} (${d.file})`));
  // Em rodadas: uma tabela pode referenciar outra criada em outro arquivo.
  for (let round = 0; pending.length > 0 && round < 5; round++) {
    const failed: typeof pending = [];
    for (const entry of pending) {
      try {
        await db.$executeRawUnsafe(entry[1].sql);
      } catch {
        failed.push(entry);
      }
    }
    if (failed.length === pending.length) break;
    pending = failed;
  }
  expect(pending.map(([t, d]) => `${t} (${d.file})`), "DDL de tempo de execução que não roda no banco de teste").toEqual([]);
}

/** Tabelas de DDL em tempo de execução que o teste não consegue criar. */
const runtimeDdlSkipped: string[] = [];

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
    // `id` sempre preenchido: cópia sem PK (ex.: _bkp_deals_terminal_20261010) precisa de identificação.
    else if (c.name === "id" && !c.hasDefault) v = syntheticValue(c);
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
    cols.length === 0
      ? `INSERT INTO "${table}" DEFAULT VALUES RETURNING *`
      : `INSERT INTO "${table}" (${cols.join(", ")}) VALUES (${casts.join(", ")}) RETURNING *`,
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

/** Telefone fictício do contato sintético (DDI 55 + prefixo inexistente 00900). */
const SYNTHETIC_PHONE = `5500900${String(Date.now()).slice(-6)}`;

/** Tabelas sem FK (13) e com dado sem chave (14) presentes no banco de teste: provadas uma a uma. */
const SEM_FK = CONTACT_DATA_REGISTRY.filter(
  (e) => e.origin !== "manual_producao" && Object.values(e.keys).includes("sem_fk"),
).map((e) => e.table);
const PII_SEM_CHAVE = CONTACT_DATA_REGISTRY.filter((e) => e.category === "pii_sem_chave").map((e) => e.table);

describe.skipIf(!ENABLED)("(b) catálogo PostgreSQL, (c) teste sintético e (e) verificação pós-exclusão — Postgres de teste (E0.5a)", () => {
  let db: Db;
  const base = new Map<string, Row>();
  const seeded: Seeded[] = [];
  let contactId = "";
  let conversationId = "";
  let conversationIdsBefore: string[] = [];

  beforeAll(async () => {
    const { prismaBase } = await import("@/lib/prisma-base");
    db = prismaBase as unknown as Db;
    await completeSchema(db);
  }, 60_000);

  it("(b) validação do catálogo PostgreSQL: o catálogo do banco migrado bate com o registro", async () => {
    const rows = await db.$queryRawUnsafe<CatalogSqlRow[]>(CATALOG_SQL);
    const report = checkCatalog(rows.map(parseCatalogRow));
    expect(report.findings).toEqual([]);
    // Ausentes aqui: só o que existe apenas em produção.
    expect(report.absent.filter((e) => e.origin !== "manual_producao").map((e) => e.table)).toEqual([]);
  });

  it("(c) teste sintético: semeia contato, conversa e uma linha sintética por tabela do registro", async () => {
    const org = await insertSynthetic(db, "organizations", {}, base);
    base.set("organizations", org);
    base.set("users", await insertSynthetic(db, "users", orgOverride(base), base));
    const contact = await insertSynthetic(db, "contacts", { ...orgOverride(base), phone: SYNTHETIC_PHONE }, base);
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
      // Dado sem chave: o telefone do contato sintético vai nas colunas onde
      // o dado do contato fica, para provar que a exclusão não o alcança.
      if (entry.contactColumns?.length) {
        const { columns } = await tableInfo(db, entry.table);
        for (const col of entry.contactColumns) {
          const c = columns.find((x) => x.name === col);
          expect(c, `${entry.table}.${col} não existe`).toBeDefined();
          overrides[col] = /^jsonb?$/.test(c!.type) ? JSON.stringify({ telefone: SYNTHETIC_PHONE }) : `${SYNTHETIC_PHONE} sintetico`;
        }
      }
      try {
        // Cache de linhas-pai compartilhado: FK com UNIQUE (ex.: ai_agent_configs.userId) não pode duplicar.
        const row = await insertSynthetic(db, entry.table, overrides, base);
        // Linha já semeada serve de pai às seguintes (ex.: deal_conversation_outcomes.dealId),
        // sem inserir um segundo pai com a mesma chave única sintética.
        if (!base.has(entry.table)) base.set(entry.table, row);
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

  it("(c) teste sintético: roda a exclusão atual e confere, tabela por tabela, o caminho registrado", async () => {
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
    // (e) precisa das conversas lidas ANTES da exclusão.
    conversationIdsBefore = [conversationId];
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
      `DDL de tempo de execução criado a partir do código: ${runtimeDdl().size - runtimeDdlSkipped.length} tabelas. Com interpolação, não criado: ${runtimeDdlSkipped.join(", ") || "nenhum"}.`,
    ];
    const report = `${summary.join("\n\n")}\n\n${lines.join("\n")}\n`;
    if (process.env.PRIVACY_SYNTHETIC_REPORT) writeFileSync(process.env.PRIVACY_SYNTHETIC_REPORT, report);
    expect(mismatches, report).toEqual([]);
  }, 60_000);

  it("(e) verificação pós-exclusão: sobra linha só onde o registro diz que a exclusão não alcança", async () => {
    const { verifyPostDeletion } = await import("@/services/privacy/post-deletion-check");
    const { prismaBase } = await import("@/lib/prisma-base");
    const rows = await verifyPostDeletion(prismaBase as never, { contactId, conversationIds: conversationIdsBefore });
    const present = rows.filter((r) => r.remaining !== null);
    // Tabela ausente aqui só pode ser cópia manual de produção.
    const absent = rows.filter((r) => r.remaining === null).map((r) => r.table);
    const manual = new Set(CONTACT_DATA_REGISTRY.filter((e) => e.origin === "manual_producao").map((e) => e.table));
    expect(absent.filter((t) => !manual.has(t))).toEqual([]);
    const wrong = present
      .filter((r) => (r.deletion === "nao_alcanca") !== (r.remaining! > 0))
      .map((r) => `${r.table}.${r.column}: ${r.remaining} (registro: ${r.deletion})`);
    expect(wrong).toEqual([]);
    const leftover = [...new Set(present.filter((r) => r.remaining! > 0).map((r) => r.table))].sort();
    expect(leftover).toEqual(SEM_FK.filter((t) => t !== "automation_logs").sort());
  });

  it.todo("(d) dry-run da exclusão proposta: E0.5b, em ambiente de teste, com relatório assinado pelo controlador e pelo dono");

  it("(c) as listas explícitas têm 14 tabelas sem FK e 14 com dado sem chave", () => {
    expect(SEM_FK).toHaveLength(14);
    expect(PII_SEM_CHAVE).toHaveLength(14);
  });

  it.each(SEM_FK)("(c) sem FK: %s — a linha sintética fica apontando para o contato apagado (ou sai, se o registro diz que a exclusão apaga)", async (table) => {
    const s = seeded.find((x) => x.entry.table === table);
    expect(s && "pk" in s, `${table} não foi semeada`).toBe(true);
    const seededRow = s as Extract<Seeded, { pk: Row }>;
    const cols = seededRow.keyCols.map((k) => `"${k}"::text AS "${k}"`).join(", ");
    const rows = await db.$queryRawUnsafe<Row[]>(`SELECT ${cols} FROM "${table}" WHERE "id"::text = $1`, String(seededRow.pk.id));
    if (seededRow.entry.deletion === "apaga_no_delete_contact") {
      expect(rows).toHaveLength(0);
    } else {
      expect(rows).toHaveLength(1);
      expect(Object.values(rows[0]).some((v) => v === contactId || v === conversationId)).toBe(true);
    }
  });

  it.each(PII_SEM_CHAVE)("(c) dado sem chave: %s — o telefone do contato apagado continua na linha", async (table) => {
    const s = seeded.find((x) => x.entry.table === table);
    expect(s && "pk" in s, `${table} não foi semeada`).toBe(true);
    const seededRow = s as Extract<Seeded, { pk: Row }>;
    const contactCols = seededRow.entry.contactColumns ?? [];
    const where = Object.keys(seededRow.pk).map((c, i) => `"${c}"::text = $${i + 1}`).join(" AND ");
    const hit = contactCols.map((c) => `"${c}"::text LIKE '%' || $${Object.keys(seededRow.pk).length + 1} || '%'`).join(" OR ");
    const rows = await db.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "${table}" WHERE ${where} AND (${hit})`,
      ...Object.values(seededRow.pk).map(String),
      SYNTHETIC_PHONE,
    );
    expect(rows[0].n, `${table}: a exclusão por contato não alcança ${contactCols.join(", ")}`).toBe(1);
  });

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

  describe("contagem além do prazo: teto de tempo da transação interativa do Prisma", () => {
    const SLOW = "zz_privacy_slow_view";
    const slowTarget = [{ table: SLOW, retention: { column: "createdAt", days: 120, status: "provisorio" as const } }];

    beforeAll(async () => {
      // Visão que leva ~6 s para contar e devolve 1 linha além do prazo.
      await db.$executeRawUnsafe(
        `CREATE OR REPLACE VIEW "${SLOW}" AS SELECT (now() - interval '400 days')::timestamp AS "createdAt" FROM pg_sleep(6)`,
      );
    });

    it("contagem de ~6 s termina com o teto de 20 s (o padrão do Prisma, 5 s, cortaria)", async () => {
      const { countRetentionBacklog } = await import("@/services/privacy/retention-backlog");
      const [row] = await countRetentionBacklog({ targets: slowTarget, timeoutMs: 20_000 });
      expect(row).toMatchObject({ table: SLOW, overdue: 1 });
      expect(row.skipped).toBeUndefined();
      expect(row.durationMs).toBeGreaterThanOrEqual(5_500);
    }, 60_000);

    it("sem as opções, a transação do Prisma expira em 5 s (o defeito que a revisão apontou)", async () => {
      const { prismaBase } = await import("@/lib/prisma-base");
      await expect(
        prismaBase.$transaction(async (tx) => {
          await tx.$queryRawUnsafe(`SELECT count(*) FROM "${SLOW}"`);
        }),
      ).rejects.toThrow();
    }, 60_000);

    it("teto menor que a consulta vira skipped: timeout, não erro", async () => {
      const { countRetentionBacklog } = await import("@/services/privacy/retention-backlog");
      const [row] = await countRetentionBacklog({ targets: slowTarget, timeoutMs: 2_000 });
      expect(row).toMatchObject({ table: SLOW, overdue: null, skipped: "timeout" });
    }, 60_000);
  });
});
