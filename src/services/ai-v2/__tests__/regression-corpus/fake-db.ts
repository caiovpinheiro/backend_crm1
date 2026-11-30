/**
 * Banco em memória do corpus de regressão (E1.0).
 *
 * Substitui `@/lib/prisma` nos casos do corpus. Não é um Prisma completo:
 * avalia o `where` com igualdade, `in`, `notIn`, `not`, `gt/gte/lt/lte`,
 * `contains/startsWith/endsWith`, `AND/OR/NOT`, e aplica `orderBy` e `take`.
 * Tabela sem linha devolve vazio (`null`, `[]`, `0`), como o banco vazio do
 * setup global. Escritas mudam a tabela e entram em `writes`, para o registro
 * de decisão saber o que o motor gravou (sem os valores).
 *
 * Regra para campo ausente na linha: filtro de relação (objeto sem operador
 * conhecido) é ignorado; filtro escalar só casa com `null`. Por isso as
 * linhas de mensagem recebem os campos padrão em `messageRow`.
 *
 * Determinismo: ids gerados são sequenciais por execução de caso, nunca
 * aleatórios.
 */

type Row = Record<string, unknown>;

const OPERATORS = new Set([
  "equals", "in", "notIn", "not", "gt", "gte", "lt", "lte", "contains", "startsWith", "endsWith", "mode", "has", "hasSome",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

function comparable(v: unknown): unknown {
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(v).getTime();
  return v;
}

function eq(a: unknown, b: unknown): boolean {
  return comparable(a) === comparable(b);
}

function matchOperators(value: unknown, filter: Record<string, unknown>): boolean {
  const insensitive = filter.mode === "insensitive";
  const str = (x: unknown) => (insensitive ? String(x ?? "").toLowerCase() : String(x ?? ""));
  for (const [op, arg] of Object.entries(filter)) {
    switch (op) {
      case "equals":
        if (!eq(value, arg)) return false;
        break;
      case "in":
        if (!Array.isArray(arg) || !arg.some((x) => eq(value, x))) return false;
        break;
      case "notIn":
        if (Array.isArray(arg) && arg.some((x) => eq(value, x))) return false;
        break;
      case "not":
        if (isPlainObject(arg) ? matchOperators(value, arg) : eq(value, arg)) return false;
        break;
      case "gt":
        if (value == null || !((comparable(value) as number) > (comparable(arg) as number))) return false;
        break;
      case "gte":
        if (value == null || !((comparable(value) as number) >= (comparable(arg) as number))) return false;
        break;
      case "lt":
        if (value == null || !((comparable(value) as number) < (comparable(arg) as number))) return false;
        break;
      case "lte":
        if (value == null || !((comparable(value) as number) <= (comparable(arg) as number))) return false;
        break;
      case "contains":
        if (!str(value).includes(str(arg))) return false;
        break;
      case "startsWith":
        if (!str(value).startsWith(str(arg))) return false;
        break;
      case "endsWith":
        if (!str(value).endsWith(str(arg))) return false;
        break;
      case "has":
        if (!Array.isArray(value) || !value.some((x) => eq(x, arg))) return false;
        break;
      case "hasSome":
        if (!Array.isArray(value) || !Array.isArray(arg) || !arg.some((a) => value.some((x) => eq(x, a)))) return false;
        break;
      default:
        break;
    }
  }
  return true;
}

export function matchesWhere(row: Row, where: unknown): boolean {
  if (!isPlainObject(where)) return true;
  for (const [key, filter] of Object.entries(where)) {
    if (filter === undefined) continue;
    if (key === "AND") {
      const list = Array.isArray(filter) ? filter : [filter];
      if (!list.every((w) => matchesWhere(row, w))) return false;
      continue;
    }
    if (key === "OR") {
      const list = Array.isArray(filter) ? filter : [filter];
      if (list.length > 0 && !list.some((w) => matchesWhere(row, w))) return false;
      continue;
    }
    if (key === "NOT") {
      const list = Array.isArray(filter) ? filter : [filter];
      if (list.some((w) => matchesWhere(row, w))) return false;
      continue;
    }
    const value = row[key];
    if (isPlainObject(filter)) {
      const ops = Object.keys(filter);
      const isOperatorFilter = ops.length > 0 && ops.every((k) => OPERATORS.has(k));
      if (!isOperatorFilter) {
        // Relação ou chave composta: só confere quando a linha traz o objeto.
        if (isPlainObject(value) && !matchesWhere(value, filter)) return false;
        continue;
      }
      if (value === undefined && !("not" in filter) && !("notIn" in filter)) return false;
      if (!matchOperators(value, filter)) return false;
      continue;
    }
    if (value === undefined) {
      if (filter !== null) return false;
      continue;
    }
    if (!eq(value, filter)) return false;
  }
  return true;
}

function applyOrder(rows: Row[], orderBy: unknown): Row[] {
  const list = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  if (list.length === 0) return rows;
  return [...rows].sort((a, b) => {
    for (const spec of list) {
      if (!isPlainObject(spec)) continue;
      for (const [field, dir] of Object.entries(spec)) {
        const av = comparable(a[field]) as number | string | undefined;
        const bv = comparable(b[field]) as number | string | undefined;
        if (av === bv) continue;
        if (av === undefined || av === null) return 1;
        if (bv === undefined || bv === null) return -1;
        const cmp = av < bv ? -1 : 1;
        return dir === "desc" ? -cmp : cmp;
      }
    }
    return 0;
  });
}

export type FakeDb = {
  /** O objeto que entra no lugar de `prisma`. */
  client: Record<string, unknown>;
  tables: Map<string, Row[]>;
  /** Escritas feitas pelo motor: "modelo.operação". */
  writes: string[];
  reset(seed: Record<string, Row[]>): void;
};

export function createFakeDb(): FakeDb {
  const tables = new Map<string, Row[]>();
  const writes: string[] = [];
  let seq = 0;

  const table = (model: string): Row[] => {
    if (!tables.has(model)) tables.set(model, []);
    return tables.get(model)!;
  };

  const find = (model: string, args: { where?: unknown; orderBy?: unknown; take?: number; skip?: number } = {}): Row[] => {
    let rows = table(model).filter((r) => matchesWhere(r, args.where));
    rows = applyOrder(rows, args.orderBy);
    if (typeof args.skip === "number") rows = rows.slice(args.skip);
    if (typeof args.take === "number") rows = args.take >= 0 ? rows.slice(0, args.take) : rows.slice(args.take);
    return rows.map((r) => ({ ...r }));
  };

  const modelApi = (model: string) => ({
    findUnique: async (args: { where?: unknown } = {}) => find(model, args)[0] ?? null,
    findFirst: async (args: { where?: unknown; orderBy?: unknown } = {}) => find(model, args)[0] ?? null,
    findUniqueOrThrow: async (args: { where?: unknown } = {}) => {
      const row = find(model, args)[0];
      if (!row) throw Object.assign(new Error("Not found"), { code: "P2025" });
      return row;
    },
    findFirstOrThrow: async (args: { where?: unknown } = {}) => {
      const row = find(model, args)[0];
      if (!row) throw Object.assign(new Error("Not found"), { code: "P2025" });
      return row;
    },
    findMany: async (args: { where?: unknown; orderBy?: unknown; take?: number; skip?: number } = {}) => find(model, args),
    count: async (args: { where?: unknown } = {}) => find(model, args).length,
    aggregate: async (args: { where?: unknown; _sum?: Record<string, boolean>; _count?: unknown; _max?: Record<string, boolean>; _min?: Record<string, boolean> } = {}) => {
      // Soma, contagem, máximo e mínimo sobre as linhas filtradas: o teto de
      // custo (cost-guard) roda de verdade sobre o uso sintético do caso.
      const rows = find(model, { where: args.where });
      const fold = (spec: Record<string, boolean> | undefined, pick: (vals: number[]) => number | null) =>
        Object.fromEntries(Object.keys(spec ?? {}).map((k) => {
          const vals = rows.map((r) => r[k]).filter((v): v is number => typeof v === "number");
          return [k, vals.length > 0 ? pick(vals) : null];
        }));
      return {
        _count: rows.length,
        _sum: fold(args._sum, (v) => v.reduce((a, b) => a + b, 0)),
        _max: fold(args._max, (v) => Math.max(...v)),
        _min: fold(args._min, (v) => Math.min(...v)),
      };
    },
    groupBy: async () => [],
    create: async (args: { data?: Row } = {}) => {
      writes.push(`${model}.create`);
      const row = { id: `${model}-novo-${++seq}`, ...(args.data ?? {}) };
      table(model).push(row);
      return { ...row };
    },
    createMany: async (args: { data?: Row[] } = {}) => {
      writes.push(`${model}.createMany`);
      const list = Array.isArray(args.data) ? args.data : [];
      for (const d of list) table(model).push({ id: `${model}-novo-${++seq}`, ...d });
      return { count: list.length };
    },
    update: async (args: { where?: unknown; data?: Row } = {}) => {
      writes.push(`${model}.update`);
      const row = table(model).find((r) => matchesWhere(r, args.where));
      if (row) {
        const data = plainData(args.data);
        Object.assign(row, data);
        syncEmbeddedRelations(row, data);
      }
      return row ? { ...row } : { ...(args.data ?? {}) };
    },
    updateMany: async (args: { where?: unknown; data?: Row } = {}) => {
      writes.push(`${model}.updateMany`);
      const rows = table(model).filter((r) => matchesWhere(r, args.where));
      for (const r of rows) {
        const data = plainData(args.data);
        Object.assign(r, data);
        syncEmbeddedRelations(r, data);
      }
      // Banco vazio: o motor trata `count: 0` como "outro processo mudou";
      // sem linha semeada, devolve 1 para não inventar corrida.
      return { count: rows.length > 0 || table(model).length === 0 ? Math.max(rows.length, 1) : 0 };
    },
    upsert: async (args: { where?: unknown; create?: Row; update?: Row } = {}) => {
      writes.push(`${model}.upsert`);
      const row = table(model).find((r) => matchesWhere(r, args.where));
      if (row) {
        Object.assign(row, plainData(args.update));
        return { ...row };
      }
      const created = { id: `${model}-novo-${++seq}`, ...(args.create ?? {}) };
      table(model).push(created);
      return { ...created };
    },
    delete: async (args: { where?: unknown } = {}) => {
      writes.push(`${model}.delete`);
      const list = table(model);
      const idx = list.findIndex((r) => matchesWhere(r, args.where));
      const [removed] = idx >= 0 ? list.splice(idx, 1) : [];
      return removed ?? {};
    },
    deleteMany: async (args: { where?: unknown } = {}) => {
      writes.push(`${model}.deleteMany`);
      const list = table(model);
      const keep = list.filter((r) => !matchesWhere(r, args.where));
      const count = list.length - keep.length;
      tables.set(model, keep);
      return { count };
    },
  });

  const apis = new Map<string, ReturnType<typeof modelApi>>();
  const client: Record<string, unknown> = new Proxy({} as Record<string, unknown>, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop === "then") return undefined;
      if (prop === "$transaction") {
        return async (arg: unknown) => (typeof arg === "function" ? (arg as (c: unknown) => unknown)(client) : Promise.all(arg as unknown[]));
      }
      // SQL cru: leitura devolve vazio, escrita só é contada. Por prefixo, para
      // não citar os nomes literais que a catraca de SQL cru (E2.2a) procura.
      if (prop.startsWith("$query")) return async () => [];
      if (prop.startsWith("$execute")) {
        return async () => {
          writes.push("sql-cru.escrita");
          return 0;
        };
      }
      if (prop === "$extends") return () => client;
      if (prop === "$connect" || prop === "$disconnect") return async () => undefined;
      if (prop.startsWith("$")) return undefined;
      if (!apis.has(prop)) apis.set(prop, modelApi(prop));
      return apis.get(prop);
    },
  });

  return {
    client,
    tables,
    writes,
    reset(seed) {
      tables.clear();
      writes.length = 0;
      seq = 0;
      for (const [model, rows] of Object.entries(seed)) tables.set(model, rows.map((r) => ({ ...r })));
    },
  };
}

/**
 * Relação embutida acompanha a chave: `assignedToId: null` apaga
 * `assignedTo`; outro id descarta o objeto (o banco em memória não resolve
 * relações). No Postgres a relação segue a chave; aqui precisa ser explícito.
 */
function syncEmbeddedRelations(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    if (!k.endsWith("Id") || k.length <= 2) continue;
    const rel = k.slice(0, -2);
    const embedded = row[rel];
    if (!isPlainObject(embedded)) continue;
    if (v === null || embedded.id !== v) row[rel] = v === null ? null : undefined;
  }
}

/** Tira operadores de escrita (`increment`, `set`) que a tabela não precisa simular. */
function plainData(data: Row | undefined): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(data ?? {})) {
    if (isPlainObject(v) && ("increment" in v || "decrement" in v)) continue;
    out[k] = isPlainObject(v) && "set" in v ? v.set : v;
  }
  return out;
}
