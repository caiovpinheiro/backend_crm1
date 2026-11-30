/**
 * Inventário estático de SQL cru (E2.2a).
 *
 * Varre o código com o AST do TypeScript e acha toda chamada a
 * `$queryRaw`, `$queryRawUnsafe`, `$executeRaw` e `$executeRawUnsafe`,
 * em qualquer cliente (`prisma`, `prismaBase`, `tx`, `db`…), na forma de
 * template marcado ou de chamada.
 *
 * Para cada uma registra: arquivo e linha, método, texto normalizado da
 * consulta (interpolações viram `?`), tabelas citadas, se a organização
 * aparece no texto ou nas interpolações, e de onde vêm os identificadores
 * usados (heurística: gerado no serviço, parâmetro da função, derivado de
 * consulta anterior, rota, contexto).
 *
 * LIMITE: é análise de texto. A organização aparecer no texto não prova
 * isolamento (pode estar num ramo `OR`, num `SELECT` sem filtro ou num id
 * de outra org). Isolamento só se prova com o teste cruzado entre duas
 * organizações (E2.2b). Este inventário serve para listar caminhos e para
 * a catraca de consulta nova (`raw-sql-gate.test.ts`), não como aceite.
 *
 * Sem dependência de banco: roda no CI.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import ts from "typescript";

export const RAW_METHODS = [
  "$queryRaw",
  "$queryRawUnsafe",
  "$executeRaw",
  "$executeRawUnsafe",
  "$queryRawTyped",
] as const;
export type RawMethod = (typeof RAW_METHODS)[number];

/** Funções do invólucro (`org-scoped.ts`): o SQL é o 3º argumento. */
export const WRAPPER_FNS = ["queryRawForOrg", "executeRawForOrg"] as const;
export type WrapperFn = (typeof WRAPPER_FNS)[number];

/**
 * Método da chamada. `uso_indireto` = o nome de um método cru aparece fora
 * de uma chamada direta (desestruturação, `client["$queryRaw"]`, `.bind`,
 * referência passada adiante): o SQL não é visível ao scanner.
 */
export type CallMethod = RawMethod | WrapperFn | "uso_indireto";

/** Como a consulta chega ao banco. */
export type CallVia = "cru" | "involucro" | "indireto";

/** Anotação revisada que libera uma consulta crua fora do invólucro. */
export const ANNOTATION_TAG = "raw-sql-revisado:";
/** Motivo mínimo da anotação, para não virar carimbo vazio. */
export const ANNOTATION_MIN_REASON = 15;

/** O próprio scanner cita os nomes dos métodos. */
export const SCANNER_FILE = "src/lib/raw-sql/inventory.ts";

/** Arquivo do invólucro: as chamadas cruas dele são o próprio invólucro. */
export const WRAPPER_FILE = "src/lib/raw-sql/org-scoped.ts";

/** Diretórios do motor de IA (o recorte de 22 arquivos da auditoria). */
const MOTOR_DIRS = ["src/services/ai-v2/", "src/services/ai/"];

/**
 * Tabelas cuja leitura devolve dado pessoal ou conteúdo de conversa. Usado
 * só para priorizar (grupo de prazo), não para decidir isolamento.
 */
const PERSONAL_TABLES = new Set([
  "contacts",
  "conversations",
  "messages",
  "ai_simple_turn_logs",
  "ai_simple_conversation_states",
  "conversation_turns",
  "ai_agent_runs",
  "ai_agent_messages",
  "ai_v2_scheduled_sends",
  "ai_v2_pending_interactives",
  "ai_v2_listen_samples",
  "ai_simple_replay_items",
  "ai_simple_media_texts",
  "ai_v2_reply_quality",
  "automation_logs",
  "notes",
  "activities",
  "deals",
  "emails",
  "calls",
  "contact_custom_field_values",
  "student_academic_records",
  "meta_webhook_events",
  "whatsapp_group_messages",
  "whatsapp_group_members",
]);

export type StatementKind =
  | "SELECT"
  | "WITH"
  | "INSERT"
  | "UPDATE"
  | "DELETE"
  | "DDL"
  | "OTHER";

export type IdSource =
  | "gerado"
  | "parametro"
  | "derivado_de_consulta"
  | "rota"
  | "contexto"
  | "constante"
  | "outro";

export type RawSqlClass =
  /** DDL, catálogo do Postgres ou consulta sem tabela (SET, SELECT 1, lock). */
  | "catalogo_ou_ddl"
  /** A organização aparece no texto ou nas interpolações. Não prova filtro. */
  | "org_no_texto"
  /** Nenhuma menção textual à organização. */
  | "sem_org_no_texto";

export type RawSqlCall = {
  /** Caminho relativo à raiz do repo, com `/`. */
  file: string;
  line: number;
  method: CallMethod;
  via: CallVia;
  /** Texto do cliente antes do método (`prismaBase`, `tx`, `db`…). */
  receiver: string;
  /** Função (ou método) que contém a chamada; `<módulo>` no topo do arquivo. */
  enclosing: string;
  /** SQL normalizado (espaços colapsados; interpolação = `?`). */
  sql: string;
  /** SQL montado fora da chamada e não resolvido no arquivo. */
  dynamicSql: boolean;
  statement: StatementKind;
  tables: string[];
  mentionsOrg: boolean;
  catalogOnly: boolean;
  /** Toca tabela de dado pessoal ou de conversa. */
  personalData: boolean;
  motor: boolean;
  idSources: IdSource[];
  classe: RawSqlClass;
  /** Motivo da anotação `raw-sql-revisado:` quando houver. */
  annotation: string | null;
  viaWrapper: boolean;
  /** Estável a mudanças de linha: arquivo + função + método + SQL. */
  fingerprint: string;
  /** Chave de pareamento quando o SQL foi editado: arquivo + função + método. */
  slot: string;
};

const SKIP_DIRS = new Set(["node_modules", "generated", "test-setup", ".next"]);

/** Lista os `.ts`/`.tsx` de produção sob `src/` (sem testes). */
export function listSourceFiles(repoRoot: string, rel = "src"): string[] {
  const out: string[] = [];
  const abs = path.join(repoRoot, rel);
  for (const name of readdirSync(abs)) {
    if (SKIP_DIRS.has(name)) continue;
    const childRel = `${rel}/${name}`;
    const st = statSync(path.join(repoRoot, childRel));
    if (st.isDirectory()) {
      out.push(...listSourceFiles(repoRoot, childRel));
    } else if (
      /\.(ts|tsx)$/.test(name) &&
      !/\.test\.(ts|tsx)$/.test(name) &&
      !name.endsWith(".d.ts")
    ) {
      out.push(childRel);
    }
  }
  return out.sort();
}

function normalizeSql(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function hash(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 12);
}

const CATALOG_TABLE = /^(pg_|information_schema)/i;

/** Tabelas citadas em FROM/JOIN/UPDATE/INTO/TABLE, sem CTEs. */
export function extractTables(sql: string): string[] {
  const ctes = new Set<string>();
  const cteRe = /(?:\bWITH\s+(?:RECURSIVE\s+)?|,\s*)"?([A-Za-z_]\w*)"?\s+AS\s*(?:NOT\s+)?(?:MATERIALIZED\s*)?\(/gi;
  for (const m of sql.matchAll(cteRe)) ctes.add(m[1].toLowerCase());
  const found = new Set<string>();
  const re =
    /\b(?:FROM|JOIN|UPDATE|INTO|TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?|ON\s+(?=")|TRUNCATE)\s+(?:ONLY\s+)?((?:"[^"]+"|[A-Za-z_][\w]*)(?:\.(?:"[^"]+"|[A-Za-z_][\w]*))?)/gi;
  for (const m of sql.matchAll(re)) {
    const raw = m[1].replace(/"/g, "");
    const name = raw.includes(".") ? raw.split(".").pop()! : raw;
    const lower = name.toLowerCase();
    if (!lower || ctes.has(lower)) continue;
    if (
      [
        "select",
        "lateral",
        "unnest",
        "jsonb_array_elements",
        "jsonb_each",
        "generate_series",
        "json_array_elements",
        "jsonb_to_recordset",
        "values",
        "conflict",
        "set",
        "only",
      ].includes(lower)
    ) {
      continue;
    }
    found.add(raw.startsWith("pg_catalog.") || raw.startsWith("information_schema.") ? raw : name);
  }
  return [...found].sort();
}

function statementKind(sql: string): StatementKind {
  const head = sql.replace(/^[\s(]+/, "").split(/\s+/)[0]?.toUpperCase() ?? "";
  if (head === "SELECT") return "SELECT";
  if (head === "WITH") return "WITH";
  if (head === "INSERT") return "INSERT";
  if (head === "UPDATE") return "UPDATE";
  if (head === "DELETE") return "DELETE";
  if (["CREATE", "ALTER", "DROP", "COMMENT", "TRUNCATE", "GRANT", "REINDEX", "VACUUM", "ANALYZE"].includes(head)) {
    return "DDL";
  }
  return "OTHER";
}

const ORG_RE = /organization_?id|\borg_?id\b|\borgId\b|organizationId/i;
const ORG_EXPR_RE = /org(anization)?(_?id)?|tenant/i;

type SqlParts = { sql: string; exprs: ts.Expression[]; dynamic: boolean };

/**
 * Texto do SQL de um argumento: template, string, `Prisma.sql`, concatenação
 * e `const` do mesmo arquivo. O resto vira `<dinâmico:expr>`.
 */
function sqlFromNode(
  node: ts.Node,
  sf: ts.SourceFile,
  consts: Map<string, ts.Expression>,
  depth = 0,
): SqlParts {
  if (depth > 6) return { sql: "<dinâmico>", exprs: [], dynamic: true };
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
    return sqlFromNode(node.expression, sf, consts, depth + 1);
  }
  if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
    return { sql: node.text, exprs: [], dynamic: false };
  }
  if (ts.isTemplateExpression(node)) {
    let sql = node.head.text;
    const exprs: ts.Expression[] = [];
    let dynamic = false;
    for (const span of node.templateSpans) {
      exprs.push(span.expression);
      const inner = innerFragment(span.expression, sf, consts, depth);
      if (inner) {
        sql += inner.sql;
        exprs.push(...inner.exprs);
        dynamic ||= inner.dynamic;
      } else {
        sql += "?";
      }
      sql += span.literal.text;
    }
    return { sql, exprs, dynamic };
  }
  if (ts.isTaggedTemplateExpression(node)) {
    // Prisma.sql`...` / sql`...`
    return sqlFromNode(node.template, sf, consts, depth + 1);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = sqlFromNode(node.left, sf, consts, depth + 1);
    const r = sqlFromNode(node.right, sf, consts, depth + 1);
    return { sql: l.sql + r.sql, exprs: [...l.exprs, ...r.exprs], dynamic: l.dynamic || r.dynamic };
  }
  if (ts.isIdentifier(node) && consts.has(node.text)) {
    return sqlFromNode(consts.get(node.text)!, sf, consts, depth + 1);
  }
  return { sql: `<dinâmico:${node.getText(sf).slice(0, 60)}>`, exprs: [node as ts.Expression], dynamic: true };
}

/**
 * Fragmento SQL interpolado num template (`${Prisma.sql`...`}`,
 * `${Prisma.raw("...")}`, `${whereSql}` com `const` resolvível). Interpolação
 * de valor comum devolve `null` (vira `?`).
 */
function innerFragment(
  expr: ts.Expression,
  sf: ts.SourceFile,
  consts: Map<string, ts.Expression>,
  depth: number,
): SqlParts | null {
  if (ts.isTaggedTemplateExpression(expr)) return sqlFromNode(expr.template, sf, consts, depth + 1);
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === "raw" &&
    expr.arguments[0]
  ) {
    const a = expr.arguments[0];
    if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) {
      return { sql: a.text, exprs: [], dynamic: false };
    }
    return { sql: "<raw>", exprs: [a], dynamic: true };
  }
  if (ts.isIdentifier(expr) && consts.has(expr.text)) {
    const init = consts.get(expr.text)!;
    if (ts.isTaggedTemplateExpression(init)) return sqlFromNode(init.template, sf, consts, depth + 1);
  }
  return null;
}

function collectFileConsts(sf: ts.SourceFile): Map<string, ts.Expression> {
  const out = new Map<string, ts.Expression>();
  const visit = (n: ts.Node) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      n.parent &&
      ts.isVariableDeclarationList(n.parent) &&
      n.parent.flags & ts.NodeFlags.Const
    ) {
      // Primeiro vence: nomes repetidos em funções diferentes ficam ambíguos.
      if (!out.has(n.name.text)) out.set(n.name.text, n.initializer);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function enclosingFunction(node: ts.Node, sf: ts.SourceFile): { name: string; fn: ts.Node | null } {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isGetAccessorDeclaration(cur) ||
      ts.isConstructorDeclaration(cur)
    ) {
      // Nome do container nomeado mais próximo (arrow anônima herda o nome
      // da const ou da função que a contém).
      let named: ts.Node | undefined = cur;
      while (named) {
        if ((ts.isFunctionDeclaration(named) || ts.isMethodDeclaration(named)) && named.name) {
          return { name: named.name.getText(sf), fn: cur };
        }
        if (ts.isVariableDeclaration(named) && ts.isIdentifier(named.name)) {
          return { name: named.name.text, fn: cur };
        }
        if (ts.isPropertyAssignment(named) && named.name) {
          return { name: named.name.getText(sf), fn: cur };
        }
        named = named.parent;
      }
      return { name: "<anônima>", fn: cur };
    }
    cur = cur.parent;
  }
  return { name: "<módulo>", fn: null };
}

/** Nomes de parâmetros (inclusive desestruturados) e declarações da função. */
function scopeInfo(fn: ts.Node | null): { params: Set<string>; decls: Map<string, string> } {
  const params = new Set<string>();
  const decls = new Map<string, string>();
  const addBinding = (b: ts.BindingName, set: (n: string) => void) => {
    if (ts.isIdentifier(b)) set(b.text);
    else for (const el of b.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name, set);
  };
  // Sobe pelas funções aninhadas: id usado no callback pode ser parâmetro
  // da função de fora.
  let cur: ts.Node | null | undefined = fn;
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      for (const p of (cur as ts.SignatureDeclaration).parameters) addBinding(p.name, (n) => params.add(n));
    }
    cur = cur.parent;
  }
  if (fn) {
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && n.initializer) {
        const text = n.initializer.getText();
        addBinding(n.name, (name) => {
          if (!decls.has(name)) decls.set(name, text);
        });
      }
      ts.forEachChild(n, visit);
    };
    let root: ts.Node = fn;
    while (root.parent && !ts.isSourceFile(root.parent)) root = root.parent;
    visit(root);
  }
  return { params, decls };
}

const GENERATED_RE = /randomUUID|cuid|createId|nanoid|uuid\(|crypto\./;
const QUERY_RE = /\$queryRaw|findMany|findFirst|findUnique|\.map\(|rows|\.filter\(|\[0\]|result/;
const ROUTE_RE = /\bparams\b|searchParams|req\.|request\.|\bbody\b|json\(\)/;
const CONTEXT_RE = /getRequestContext|ctx\.|context\.|session|\.user\b|organizationId/;

function rootIdentifier(e: ts.Expression): string | null {
  let cur: ts.Expression = e;
  for (;;) {
    if (ts.isIdentifier(cur)) return cur.text;
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) cur = cur.expression;
    else if (ts.isCallExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else return null;
  }
}

function classifyIdSource(
  e: ts.Expression,
  scope: { params: Set<string>; decls: Map<string, string> },
  file: string,
  sf: ts.SourceFile,
): IdSource {
  if (ts.isStringLiteral(e) || ts.isNumericLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return "constante";
  const text = e.getText(sf);
  if (GENERATED_RE.test(text)) return "gerado";
  const root = rootIdentifier(e);
  if (!root) return "outro";
  if (/^[A-Z][A-Z0-9_]+$/.test(root)) return "constante";
  if (file.startsWith("src/app/api/") && ROUTE_RE.test(text)) return "rota";
  const decl = scope.decls.get(root);
  if (decl) {
    if (GENERATED_RE.test(decl)) return "gerado";
    if (file.startsWith("src/app/api/") && ROUTE_RE.test(decl)) return "rota";
    if (CONTEXT_RE.test(decl)) return "contexto";
    if (QUERY_RE.test(decl)) return "derivado_de_consulta";
  }
  if (scope.params.has(root)) {
    if (/ctx|context|session/i.test(root)) return "contexto";
    if (/^(row|r|item|it|c|m|conv|msg|rec|entry|job|data|payload)$/i.test(root)) return "derivado_de_consulta";
    return "parametro";
  }
  if (CONTEXT_RE.test(text)) return "contexto";
  return "outro";
}

function leadingAnnotation(node: ts.Node, sf: ts.SourceFile): string | null {
  const full = sf.getFullText();
  // A anotação vale na chamada ou na instrução que a contém (até 3 níveis).
  let cur: ts.Node | undefined = node;
  for (let i = 0; cur && i < 6; i++, cur = cur.parent) {
    const ranges = ts.getLeadingCommentRanges(full, cur.getFullStart()) ?? [];
    for (const r of ranges) {
      const text = full.slice(r.pos, r.end);
      const idx = text.indexOf(ANNOTATION_TAG);
      if (idx >= 0) {
        return text
          .slice(idx + ANNOTATION_TAG.length)
          .replace(/\*\/$/, "")
          .replace(/\n\s*(\/\/|\*)\s?/g, " ")
          .trim();
      }
    }
    if (ts.isStatement(cur) && !ts.isExpressionStatement(cur) && !ts.isVariableStatement(cur) && !ts.isReturnStatement(cur)) break;
  }
  return null;
}

function methodOf(expr: ts.LeftHandSideExpression): { method: RawMethod; receiver: ts.Expression } | null {
  if (ts.isPropertyAccessExpression(expr) && (RAW_METHODS as readonly string[]).includes(expr.name.text)) {
    return { method: expr.name.text as RawMethod, receiver: expr.expression };
  }
  return null;
}

function wrapperOf(expr: ts.LeftHandSideExpression): WrapperFn | null {
  const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : null;
  return name && (WRAPPER_FNS as readonly string[]).includes(name) ? (name as WrapperFn) : null;
}

/** Identificador, nome de propriedade ou string igual a um método cru. */
function isRawNameNode(node: ts.Node): boolean {
  const text =
    ts.isIdentifier(node) || ts.isPrivateIdentifier(node)
      ? node.text
      : ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
        ? node.text
        : null;
  return text !== null && (RAW_METHODS as readonly string[]).includes(text);
}

/** `!db.$executeRawUnsafe` / `typeof db.$queryRaw`: só testa se o método existe. */
function isExistenceCheck(node: ts.Node): boolean {
  const pa = node.parent;
  if (!pa || !ts.isPropertyAccessExpression(pa) || pa.name !== node) return false;
  const up = pa.parent;
  return (
    (ts.isPrefixUnaryExpression(up) && up.operator === ts.SyntaxKind.ExclamationToken) || ts.isTypeOfExpression(up)
  );
}

/** Posição de tipo (`Pick<X, "$queryRaw">`) não executa nada. */
function insideType(node: ts.Node): boolean {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (ts.isTypeNode(cur) || ts.isInterfaceDeclaration(cur) || ts.isTypeAliasDeclaration(cur)) return true;
    if (ts.isStatement(cur) || ts.isSourceFile(cur)) return false;
  }
  return false;
}

/** Varre um arquivo. `file` é o caminho relativo usado no relatório. */
export function scanSource(file: string, text: string): RawSqlCall[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const consts = collectFileConsts(sf);
  const calls: Omit<RawSqlCall, "fingerprint" | "slot">[] = [];

  const record = (
    node: ts.Node,
    method: CallMethod,
    receiver: ts.Expression | null,
    parts: SqlParts,
    extraArgs: readonly ts.Expression[],
  ) => {
    const { name, fn } = enclosingFunction(node, sf);
    const scope = scopeInfo(fn);
    const sql = normalizeSql(parts.sql);
    const tables = extractTables(sql);
    const exprTexts = [...parts.exprs, ...extraArgs].map((e) => e.getText(sf));
    const mentionsOrg = ORG_RE.test(sql) || exprTexts.some((t) => ORG_EXPR_RE.test(t));
    const statement = statementKind(sql);
    // Tabela interpolada (`FROM ${tbl}`) não é "consulta sem tabela".
    const dynamicTable = /\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+(?:\?|<)/i.test(sql);
    const catalogOnly =
      !parts.dynamic && !dynamicTable && (tables.length === 0 || tables.every((t) => CATALOG_TABLE.test(t)));
    const idSources = [...new Set([...parts.exprs, ...extraArgs].map((e) => classifyIdSource(e, scope, file, sf)))].sort();
    const classe: RawSqlClass =
      statement === "DDL" || catalogOnly ? "catalogo_ou_ddl" : mentionsOrg ? "org_no_texto" : "sem_org_no_texto";
    calls.push({
      file,
      line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      method,
      via: method === "uso_indireto" ? "indireto" : (WRAPPER_FNS as readonly string[]).includes(method) ? "involucro" : "cru",
      receiver: receiver ? receiver.getText(sf).replace(/\s+/g, "") : "",
      enclosing: name,
      sql: sql.length > 400 ? `${sql.slice(0, 400)}…` : sql,
      dynamicSql: parts.dynamic,
      statement,
      tables,
      mentionsOrg,
      catalogOnly,
      personalData: tables.some((t) => PERSONAL_TABLES.has(t.toLowerCase())),
      motor: MOTOR_DIRS.some((d) => file.startsWith(d)),
      idSources,
      classe,
      annotation: leadingAnnotation(node, sf),
      viaWrapper: file === WRAPPER_FILE,
    });
  };

  /** Nós de nome de método já consumidos por uma chamada direta. */
  const consumed = new Set<ts.Node>();

  const visit = (node: ts.Node) => {
    if (ts.isTaggedTemplateExpression(node)) {
      const m = methodOf(node.tag);
      if (m) {
        consumed.add((node.tag as ts.PropertyAccessExpression).name);
        record(node, m.method, m.receiver, sqlFromNode(node.template, sf, consts), []);
      }
    } else if (ts.isCallExpression(node)) {
      const m = methodOf(node.expression);
      if (m) {
        consumed.add((node.expression as ts.PropertyAccessExpression).name);
        const [first, ...rest] = node.arguments;
        const parts = first ? sqlFromNode(first, sf, consts) : { sql: "", exprs: [], dynamic: true };
        record(node, m.method, m.receiver, parts, rest);
      }
      const w = wrapperOf(node.expression);
      if (w) {
        // queryRawForOrg(client, organizationId, Prisma.sql`...`)
        const [client, org, query, ...rest] = node.arguments;
        const parts = query ? sqlFromNode(query, sf, consts) : { sql: "", exprs: [], dynamic: true };
        record(node, w, client ?? null, parts, [org, ...rest].filter(Boolean) as ts.Expression[]);
      }
    } else if (isRawNameNode(node) && !consumed.has(node) && !insideType(node) && !isExistenceCheck(node) && file !== SCANNER_FILE) {
      record(node, "uso_indireto", null, { sql: `<uso indireto: ${node.getText(sf).slice(0, 60)}>`, exprs: [], dynamic: true }, []);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // Fingerprint estável: arquivo + função + método + SQL; repetição exata
  // na mesma função ganha sufixo de ordem.
  const seen = new Map<string, number>();
  return calls.map((c) => {
    const base = `${c.file}|${c.enclosing}|${c.method}|${hash(c.sql)}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return {
      ...c,
      fingerprint: n === 0 ? base : `${base}#${n}`,
      slot: `${c.file}|${c.enclosing}|${c.method}`,
    };
  });
}

/** Varre todo `src/` de produção. */
export function scanRepo(repoRoot: string): RawSqlCall[] {
  return listSourceFiles(repoRoot).flatMap((f) =>
    scanSource(f, readFileSync(path.join(repoRoot, f), "utf8")),
  );
}

// ─── Lista de exceções ────────────────────────────────────────────────

export type RawSqlException = {
  fingerprint: string;
  file: string;
  /** Linha no momento da geração (informativa; a chave é o fingerprint). */
  line: number;
  method: CallMethod;
  enclosing: string;
  classe: RawSqlClass;
  tables: string[];
  idSources: IdSource[];
  personalData: boolean;
  motor: boolean;
  grupo: PrazoGrupo;
  /** AAAA-MM-DD. Vencido, aparece em `expired`; só bloqueia com `prazoBloqueante`. */
  prazo: string;
};

export type RawSqlExceptionsFile = {
  descricao: string;
  geradoEm: string;
  /**
   * `false` (padrão até decisão do dono): prazo vencido é listado, não
   * quebra o CI. `true`: prazo vencido quebra o CI.
   */
  prazoBloqueante: boolean;
  total: number;
  entries: RawSqlException[];
};

/**
 * Grupos de prazo, na ordem da E2.2c. Prazos provisórios: decisão do dono.
 *  G1: motor, sem org no texto, lê dado pessoal ou conversa (ex.: posse
 *      transitiva em audit.ts e reply-quality.ts).
 *  G2: resto do motor sem org no texto.
 *  G3: fora do motor, sem org no texto, lê dado pessoal.
 *  G4: org no texto, catálogo/DDL e demais.
 */
export type PrazoGrupo = "G1" | "G2" | "G3" | "G4";
export const PRAZOS: Record<PrazoGrupo, string> = {
  G1: "2027-01-31",
  G2: "2027-03-31",
  G3: "2027-04-30",
  G4: "2027-06-30",
};

export function grupoDe(c: Pick<RawSqlCall, "motor" | "classe" | "personalData">): PrazoGrupo {
  if (c.classe === "sem_org_no_texto" && c.motor && c.personalData) return "G1";
  if (c.classe === "sem_org_no_texto" && c.motor) return "G2";
  if (c.classe === "sem_org_no_texto" && c.personalData) return "G3";
  return "G4";
}

export function toException(c: RawSqlCall): RawSqlException {
  const grupo = grupoDe(c);
  return {
    fingerprint: c.fingerprint,
    file: c.file,
    line: c.line,
    method: c.method,
    enclosing: c.enclosing,
    classe: c.classe,
    tables: c.tables,
    idSources: c.idSources,
    personalData: c.personalData,
    motor: c.motor,
    grupo,
    prazo: PRAZOS[grupo],
  };
}

/**
 * Exceção atualizada depois de edição revisada do SQL: novo fingerprint e
 * classificação; o grupo e o prazo ficam os MAIS RESTRITIVOS entre o antigo
 * e o novo (editar não ganha prazo).
 */
export function acceptEdit(previous: RawSqlException, call: RawSqlCall): RawSqlException {
  const next = toException(call);
  const grupo = previous.grupo < next.grupo ? previous.grupo : next.grupo;
  const prazo = previous.prazo < next.prazo ? previous.prazo : next.prazo;
  return { ...next, grupo, prazo };
}

/**
 * Consulta pelo invólucro que precisa de anotação revisada mesmo assim:
 * lê dado pessoal ou conversa, ou o SQL não é visível ao scanner. O
 * invólucro só prova que a organização é parâmetro, não que ela filtra
 * (isolamento: E2.2b).
 */
export function wrapperNeedsReview(c: RawSqlCall): boolean {
  return c.via === "involucro" && (c.personalData || c.dynamicSql);
}

export type GateResult = {
  /** Consulta crua nova (ou uso indireto) sem anotação válida e fora da lista. */
  violations: RawSqlCall[];
  /** Invólucro em dado pessoal/SQL dinâmico sem anotação revisada. */
  wrapperUnreviewed: RawSqlCall[];
  /** Anotação presente mas com motivo curto demais. */
  weakAnnotations: RawSqlCall[];
  /** Exceção cuja consulta sumiu: precisa sair da lista (a lista só diminui). */
  stale: RawSqlException[];
  /** Exceção com prazo vencido em `today`. */
  expired: RawSqlException[];
  /**
   * SQL editado numa função já listada: FALHA até a exceção ser atualizada
   * com `--accept-edits` (o diff do JSON mostra a mudança para revisão).
   */
  edited: Array<{ call: RawSqlCall; previous: RawSqlException }>;
  /** Chamadas aceitas por anotação revisada (para o relatório). */
  annotated: RawSqlCall[];
};

/**
 * Catraca. Uma chamada passa se: (a) está no invólucro sem dado pessoal e
 * com SQL visível, (b) tem anotação `raw-sql-revisado:` com motivo, ou
 * (c) está na lista de exceções com o MESMO SQL (fingerprint). Mudança só
 * de linha não quebra; mudança do SQL exige atualizar a exceção.
 */
export function evaluateGate(calls: RawSqlCall[], exceptions: RawSqlException[], today: string): GateResult {
  const byFp = new Map(exceptions.map((e) => [e.fingerprint, e]));
  const matched = new Set<string>();
  const pending: RawSqlCall[] = [];
  const weakAnnotations: RawSqlCall[] = [];
  const wrapperUnreviewed: RawSqlCall[] = [];
  const annotated: RawSqlCall[] = [];

  for (const c of calls) {
    if (c.viaWrapper) continue;
    if (byFp.has(c.fingerprint)) {
      matched.add(c.fingerprint);
      continue;
    }
    if (c.annotation !== null) {
      if (c.annotation.length >= ANNOTATION_MIN_REASON) annotated.push(c);
      else weakAnnotations.push(c);
      continue;
    }
    if (c.via === "involucro") {
      if (wrapperNeedsReview(c)) wrapperUnreviewed.push(c);
      continue;
    }
    pending.push(c);
  }

  const leftovers = exceptions.filter((e) => !matched.has(e.fingerprint));
  const edited: GateResult["edited"] = [];
  const violations: RawSqlCall[] = [];
  for (const c of pending) {
    const idx = leftovers.findIndex((e) => `${e.file}|${e.enclosing}|${e.method}` === c.slot);
    if (idx >= 0) {
      edited.push({ call: c, previous: leftovers[idx] });
      leftovers.splice(idx, 1);
    } else {
      violations.push(c);
    }
  }

  const expired = exceptions.filter((e) => e.prazo < today && (matched.has(e.fingerprint) || edited.some((x) => x.previous === e)));
  return { violations, wrapperUnreviewed, weakAnnotations, stale: leftovers, expired, edited, annotated };
}
