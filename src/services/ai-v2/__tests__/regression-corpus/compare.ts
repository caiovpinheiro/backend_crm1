/**
 * Comparação do registro de decisão com a referência versionada (`golden/`)
 * e classificação de cada diferença (E1.0).
 *
 * Uma diferença é ESPERADA quando `expected-diffs.json` traz uma entrada com
 * o mesmo caso e um caminho que cobre o campo (igual ou prefixo; "*" não vale),
 * com o motivo. Qualquer outra é INESPERADA e reprova a execução. Entrada
 * que não cobre nenhuma diferença também reprova: o arquivo não acumula
 * justificativas velhas.
 *
 * Fluxo num PR do motor (README, "Como usar num PR"):
 * 1. roda o corpus; aparecem as diferenças inesperadas;
 * 2. cada diferença intencional ganha entrada em `expected-diffs.json`;
 * 3. o relatório (por operação e agente) vai para a descrição do PR;
 * 4. antes do merge, `CORPUS_UPDATE=1` absorve as diferenças na referência
 *    e esvazia `expected-diffs.json`.
 */

export type ExpectedDiff = { case: string; path: string; reason: string };

export type FieldDiff = {
  case: string;
  operation: string;
  agent: string;
  /** "turno 1 › handoff.cause" */
  path: string;
  before: unknown;
  after: unknown;
  classification: "esperada" | "inesperada";
  reason?: string;
};

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Diferenças campo a campo; listas comparam inteiras (ordem importa). */
export function diffValues(before: unknown, after: unknown, path = ""): Array<{ path: string; before: unknown; after: unknown }> {
  if (isObj(before) && isObj(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((k) => diffValues(before[k], after[k], path ? `${path}.${k}` : k));
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  return [{ path, before, after }];
}

function covers(entry: ExpectedDiff, caseId: string, path: string): boolean {
  if (entry.case !== caseId) return false;
  // "*" (o caso inteiro) não vale: esconderia regressões sem relação com a mudança.
  if (!entry.path || entry.path === "*") return false;
  return path === entry.path || path.startsWith(`${entry.path}.`) || path.startsWith(`${entry.path} ›`);
}

/** Caminho com o turno: "turno 2 › handoff.cause". */
export function turnPath(turnIndex: number, field: string): string {
  return `turno ${turnIndex + 1} › ${field}`;
}

export function classifyCaseDiffs(args: {
  caseId: string;
  operation: string;
  agent: string;
  golden: unknown[] | null;
  actual: unknown[];
  expected: ExpectedDiff[];
}): { diffs: FieldDiff[]; usedEntries: Set<ExpectedDiff> } {
  const used = new Set<ExpectedDiff>();
  const raw: Array<{ path: string; before: unknown; after: unknown }> = [];
  if (!args.golden) {
    raw.push({ path: "referência", before: null, after: "caso sem referência gravada" });
  } else {
    const turns = Math.max(args.golden.length, args.actual.length);
    for (let i = 0; i < turns; i++) {
      for (const d of diffValues(args.golden[i] ?? null, args.actual[i] ?? null)) {
        raw.push({ ...d, path: turnPath(i, d.path || "turno") });
      }
    }
  }
  const diffs = raw.map((d): FieldDiff => {
    const entry = args.expected.find((e) => covers(e, args.caseId, d.path.replace(/^turno \d+ › /, "")) || covers(e, args.caseId, d.path));
    if (entry) used.add(entry);
    return {
      case: args.caseId,
      operation: args.operation,
      agent: args.agent,
      path: d.path,
      before: d.before,
      after: d.after,
      classification: entry ? "esperada" : "inesperada",
      ...(entry ? { reason: entry.reason } : {}),
    };
  });
  return { diffs, usedEntries: used };
}

function short(v: unknown): string {
  const s = JSON.stringify(v);
  return s === undefined ? "—" : s.length > 90 ? `${s.slice(0, 87)}...` : s;
}

/** Relatório em texto, agrupado por operação e por agente. */
export function formatReport(args: { diffs: FieldDiff[]; totalCases: number; totalTurns: number; staleEntries: ExpectedDiff[] }): string {
  const lines: string[] = [];
  const unexpected = args.diffs.filter((d) => d.classification === "inesperada").length;
  const expected = args.diffs.length - unexpected;
  lines.push(`Corpus de regressão: ${args.totalCases} casos, ${args.totalTurns} turnos; ${args.diffs.length} diferença(s): ${expected} esperada(s), ${unexpected} inesperada(s).`);
  const byOp = new Map<string, FieldDiff[]>();
  for (const d of args.diffs) byOp.set(d.operation, [...(byOp.get(d.operation) ?? []), d]);
  for (const [op, list] of [...byOp.entries()].sort()) {
    lines.push(`\n## Operação: ${op}`);
    const byAgent = new Map<string, FieldDiff[]>();
    for (const d of list) byAgent.set(d.agent, [...(byAgent.get(d.agent) ?? []), d]);
    for (const [agent, items] of [...byAgent.entries()].sort()) {
      lines.push(`### Agente: ${agent}`);
      for (const d of items) {
        lines.push(`- [${d.classification}] ${d.case} › ${d.path}: ${short(d.before)} → ${short(d.after)}${d.reason ? ` (motivo: ${d.reason})` : ""}`);
      }
    }
  }
  if (args.staleEntries.length > 0) {
    lines.push("\n## Entradas de expected-diffs.json que não cobrem nenhuma diferença (remova)");
    for (const e of args.staleEntries) lines.push(`- ${e.case} › ${e.path}`);
  }
  return lines.join("\n");
}
