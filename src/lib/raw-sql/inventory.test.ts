import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import {
  acceptEdit,
  evaluateGate,
  extractTables,
  scanSource,
  toException,
} from "@/lib/raw-sql/inventory";
import {
  assertOrganizationBound,
  MissingOrganizationScopeError,
  queryRawForOrg,
} from "@/lib/raw-sql/org-scoped";

const SRC = `
import { randomUUID } from "node:crypto";
const SQL_CONST = \`SELECT "id" FROM "ai_v2_learn_runs" WHERE "id" = $1\`;
export async function a(db, orgId: string, conversationId: string) {
  const runId = randomUUID();
  await db.$executeRawUnsafe(\`UPDATE "ai_v2_learn_runs" SET "status"='x' WHERE "id"=$1\`, runId);
  const rows = await db.$queryRaw\`SELECT * FROM "messages" WHERE "organizationId" = \${orgId}\`;
  const ids = rows.map((r) => r.id);
  await db.$queryRawUnsafe(\`SELECT * FROM "conversations" c JOIN "contacts" ct ON ct."id" = c."contactId" WHERE c."id" = ANY($1)\`, ids);
  await db.$queryRawUnsafe(SQL_CONST, conversationId);
  // raw-sql-revisado: só lê o catálogo do Postgres, sem dado de cliente
  await db.$queryRawUnsafe(\`SELECT 1\`);
  await db.$executeRawUnsafe(\`CREATE TABLE IF NOT EXISTS "x" ("id" text)\`);
}
`;

describe("scanSource", () => {
  const calls = scanSource("src/services/ai-v2/exemplo.ts", SRC);

  it("acha template marcado e chamada, com método e função", () => {
    expect(calls.map((c) => [c.line, c.method, c.enclosing])).toEqual([
      [6, "$executeRawUnsafe", "a"],
      [7, "$queryRaw", "a"],
      [9, "$queryRawUnsafe", "a"],
      [10, "$queryRawUnsafe", "a"],
      [12, "$queryRawUnsafe", "a"],
      [13, "$executeRawUnsafe", "a"],
    ]);
  });

  it("classifica org no texto, sem org e catálogo/DDL", () => {
    expect(calls.map((c) => c.classe)).toEqual([
      "sem_org_no_texto",
      "org_no_texto",
      "sem_org_no_texto",
      "sem_org_no_texto",
      "catalogo_ou_ddl",
      "catalogo_ou_ddl",
    ]);
  });

  it("resolve const do arquivo e tabelas, e marca dado pessoal e motor", () => {
    expect(calls[3].tables).toEqual(["ai_v2_learn_runs"]);
    expect(calls[2].tables).toEqual(["contacts", "conversations"]);
    expect(calls[2].personalData).toBe(true);
    expect(calls[0].personalData).toBe(false);
    expect(calls.every((c) => c.motor)).toBe(true);
  });

  it("fonte do id: gerado, derivado de consulta, parâmetro", () => {
    expect(calls[0].idSources).toEqual(["gerado"]);
    expect(calls[2].idSources).toEqual(["derivado_de_consulta"]);
    expect(calls[3].idSources).toEqual(["parametro"]);
  });

  it("lê a anotação revisada", () => {
    expect(calls[4].annotation).toBe("só lê o catálogo do Postgres, sem dado de cliente");
    expect(calls[0].annotation).toBeNull();
  });

  it("fingerprint não depende da linha", () => {
    const shifted = scanSource("src/services/ai-v2/exemplo.ts", `\n\n\n${SRC}`);
    expect(shifted.map((c) => c.fingerprint)).toEqual(calls.map((c) => c.fingerprint));
  });
});

describe("extractTables", () => {
  it("ignora CTE e funções de conjunto", () => {
    expect(
      extractTables(
        `WITH t AS (SELECT 1) SELECT * FROM t JOIN "deals" d ON true, unnest($1) AS u INSERT INTO "notes" (a) VALUES (1) ON CONFLICT DO NOTHING`,
      ),
    ).toEqual(["deals", "notes"]);
  });
});

describe("evaluateGate", () => {
  const base = scanSource("src/services/ai-v2/exemplo.ts", SRC);
  const list = base.filter((c) => c.annotation === null).map(toException);

  it("tudo listado ou anotado passa", () => {
    const r = evaluateGate(base, list, "2026-12-01");
    expect(r.violations).toEqual([]);
    expect(r.stale).toEqual([]);
  });

  it("consulta nova é violação", () => {
    const novo = scanSource(
      "src/services/ai-v2/exemplo.ts",
      SRC.replace("}\n", `  await db.$queryRawUnsafe(\`SELECT * FROM "contacts" WHERE "id"=$1\`, conversationId);\n}\n`),
    );
    // A nova chamada ganhou slot já ocupado? Não: os slots da função estão todos casados.
    const r = evaluateGate(novo, list, "2026-12-01");
    expect(r.violations.map((c) => c.tables)).toEqual([["contacts"]]);
  });

  it("consulta nova em outra função também é violação", () => {
    const novo = scanSource(
      "src/services/ai-v2/exemplo.ts",
      `${SRC}\nexport async function b(db) { await db.$executeRawUnsafe(\`DELETE FROM "notes"\`); }\n`,
    );
    expect(evaluateGate(novo, list, "2026-12-01").violations.map((c) => c.enclosing)).toEqual(["b"]);
  });

  it("SQL editado na mesma função é acusado como edição (o teste da catraca falha até --accept-edits)", () => {
    const editado = scanSource("src/services/ai-v2/exemplo.ts", SRC.replace(`"status"='x'`, `"status"='y'`));
    const r = evaluateGate(editado, list, "2026-12-01");
    expect(r.violations).toEqual([]);
    expect(r.edited).toHaveLength(1);
    expect(r.stale).toEqual([]);
    // Depois de aceita, a lista casa de novo e nada fica pendente.
    const aceita = list.map((e) => (e.fingerprint === r.edited[0].previous.fingerprint ? acceptEdit(e, r.edited[0].call) : e));
    expect(evaluateGate(editado, aceita, "2026-12-01").edited).toEqual([]);
  });

  it("edição aceita nunca ganha prazo: fica o grupo mais restritivo", () => {
    const antes = { ...toException(base[0]), grupo: "G1" as const, prazo: "2027-01-31" };
    const depois = acceptEdit(antes, base[1]); // base[1] tem org no texto → G4
    expect([depois.grupo, depois.prazo]).toEqual(["G1", "2027-01-31"]);
  });

  it("consulta removida deixa exceção obsoleta", () => {
    const r = evaluateGate(base.slice(1), list, "2026-12-01");
    expect(r.stale.map((e) => e.line)).toEqual([6]);
  });

  it("anotação curta não vale", () => {
    const fraca = scanSource("src/services/ai-v2/exemplo.ts", SRC.replace("só lê o catálogo do Postgres, sem dado de cliente", "ok"));
    expect(evaluateGate(fraca, list, "2026-12-01").weakAnnotations).toHaveLength(1);
  });

  it("prazo vencido aparece", () => {
    const r = evaluateGate(base, list, "2099-01-01");
    expect(r.expired).toHaveLength(list.length);
  });
});

/**
 * Matriz de falsos negativos do detector. Cada caso diz o que o scanner vê.
 * Fora de escopo, declarado: arquivos .js/.mjs (não há em `src/`), SQL via
 * outra biblioteca (`pg` direto: não há em `src/`; os Pool só alimentam o
 * adaptador do Prisma) e SQL montado em outro arquivo (vira `<dinâmico>`).
 */
describe("matriz de detecção", () => {
  const scan = (body: string) => scanSource("src/services/x.ts", `export async function f(db, tx, orgId, id) {\n${body}\n}`);
  const via = (body: string) => scan(body).map((c) => c.via);

  it.each([
    ["template marcado", "await db.$queryRaw`SELECT 1 FROM \"messages\" WHERE id = ${id}`;", ["cru"]],
    ["chamada Unsafe", "await db.$queryRawUnsafe(`SELECT * FROM \"messages\"`);", ["cru"]],
    ["$executeRaw com Prisma.sql", "await tx.$executeRaw(Prisma.sql`DELETE FROM \"notes\" WHERE id = ${id}`);", ["cru"]],
    ["cliente com outro nome", "const banco = db; await banco.$executeRawUnsafe(`DELETE FROM \"notes\"`);", ["cru"]],
    ["dentro de $transaction", "await db.$transaction(async (t) => t.$queryRawUnsafe(`SELECT 1 FROM \"contacts\"`));", ["cru"]],
    ["$queryRawTyped", "await db.$queryRawTyped(q);", ["cru"]],
    ["desestruturação", "const { $queryRawUnsafe } = db; await $queryRawUnsafe(`SELECT 1`);", ["indireto", "indireto"]],
    ["acesso por colchete", "await db[\"$queryRawUnsafe\"](`SELECT 1`);", ["indireto"]],
    ["bind / referência passada", "const q = db.$queryRawUnsafe.bind(db); await q(`SELECT 1`);", ["indireto"]],
    ["invólucro", "await queryRawForOrg(db, orgId, Prisma.sql`SELECT 1 FROM \"deals\" WHERE \"organizationId\" = ${orgId}`);", ["involucro"]],
    ["só checa se existe", "if (!db.$executeRawUnsafe) return; if (typeof db.$queryRaw !== 'function') return;", []],
    ["posição de tipo", "type C = Pick<typeof db, \"$queryRaw\">;", []],
  ])("%s", (_nome, body, esperado) => {
    expect(via(body as string)).toEqual(esperado);
  });

  it("SQL em helper do mesmo arquivo é resolvido; de outro arquivo vira dinâmico", () => {
    const local = scanSource(
      "src/services/x.ts",
      "const Q = Prisma.sql`SELECT * FROM \"contacts\"`;\nexport const f = (db) => db.$queryRaw(Q);",
    );
    expect(local[0].tables).toEqual(["contacts"]);
    const fora = scan("await db.$queryRaw(buildSql(orgId));");
    expect(fora[0].dynamicSql).toBe(true);
  });

  it("uso indireto, sem anotação nem exceção, é violação", () => {
    const calls = scan("const { $queryRawUnsafe: q } = db; await q(`SELECT 1`);");
    expect(evaluateGate(calls, [], "2026-12-01").violations).toHaveLength(1);
  });

  it("invólucro: tabela sem dado pessoal passa; dado pessoal ou SQL dinâmico exige anotação", () => {
    const semPii = scan("await queryRawForOrg(db, orgId, Prisma.sql`SELECT 1 FROM \"pipelines\" WHERE \"organizationId\" = ${orgId}`);");
    expect(evaluateGate(semPii, [], "2026-12-01")).toMatchObject({ violations: [], wrapperUnreviewed: [] });
    const pii = scan("await queryRawForOrg(db, orgId, Prisma.sql`SELECT * FROM \"messages\" WHERE \"organizationId\" = ${orgId} OR true`);");
    expect(evaluateGate(pii, [], "2026-12-01").wrapperUnreviewed).toHaveLength(1);
    const dinamico = scan("await executeRawForOrg(db, orgId, sqlDeFora);");
    expect(evaluateGate(dinamico, [], "2026-12-01").wrapperUnreviewed).toHaveLength(1);
    const anotado = scan(
      "// raw-sql-revisado: filtro por organizationId no WHERE, revisado no PR\nawait queryRawForOrg(db, orgId, Prisma.sql`SELECT * FROM \"messages\" WHERE \"organizationId\" = ${orgId}`);",
    );
    expect(evaluateGate(anotado, [], "2026-12-01").wrapperUnreviewed).toEqual([]);
  });
});

describe("org-scoped", () => {
  it("recusa organização vazia ou ausente dos parâmetros", () => {
    expect(() => assertOrganizationBound("", Prisma.sql`SELECT 1`)).toThrow(MissingOrganizationScopeError);
    expect(() =>
      assertOrganizationBound("org_a", Prisma.sql`SELECT * FROM "messages" WHERE "conversationId" = ${"c1"}`),
    ).toThrow(MissingOrganizationScopeError);
  });

  it("aceita org como parâmetro, inclusive em fragmento aninhado", () => {
    const where = Prisma.sql`"organizationId" = ${"org_a"}`;
    expect(() =>
      assertOrganizationBound("org_a", Prisma.sql`SELECT * FROM "messages" WHERE ${where} AND "id" = ${"m1"}`),
    ).not.toThrow();
  });

  it("org de outra organização não satisfaz", () => {
    expect(() =>
      assertOrganizationBound("org_a", Prisma.sql`SELECT * FROM "messages" WHERE "organizationId" = ${"org_b"}`),
    ).toThrow(MissingOrganizationScopeError);
  });

  it("queryRawForOrg só chama o cliente depois da checagem", async () => {
    const client = { $queryRaw: vi.fn().mockResolvedValue([{ n: 1 }]), $executeRaw: vi.fn() };
    await expect(
      queryRawForOrg(client as never, "org_a", Prisma.sql`SELECT 1 WHERE ${"x"} = ${"y"}`),
    ).rejects.toThrow(MissingOrganizationScopeError);
    expect(client.$queryRaw).not.toHaveBeenCalled();
    await expect(
      queryRawForOrg(client as never, "org_a", Prisma.sql`SELECT 1 WHERE "organizationId" = ${"org_a"}`),
    ).resolves.toEqual([{ n: 1 }]);
  });
});
