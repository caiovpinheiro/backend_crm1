#!/usr/bin/env node
// Resumo e portão do job `integration-postgres`: imprime passados/falhos/pulados
// e FALHA (código 1) se os testes voltarem a ser pulados em silêncio:
//  (a) pulados/pendentes acima do teto de scripts/ci/integration-skip-budget.json;
//  (b) arquivo de teste inteiro pulado fora de `allowedSkippedFiles`.
// Uso: node scripts/ci/integration-summary.mjs <vitest.json> [orcamento.json]
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const norm = (name) => name.replace(/^.*?\/src\//, "src/");

/** Avalia o relatório JSON do vitest contra o orçamento. Puro, sem I/O. */
export function evaluate(report, budget) {
  const skippedByFile = new Map();
  const fullySkipped = [];
  for (const f of report.testResults) {
    const n = norm(f.name);
    const tests = f.assertionResults ?? [];
    const skipped = tests.filter((t) => t.status === "skipped" || t.status === "pending").length;
    if (skipped > 0) skippedByFile.set(n, skipped);
    // Inteiro pulado: todos os testes do arquivo pulados (todo não conta como execução).
    const considered = tests.filter((t) => t.status !== "todo");
    if (considered.length > 0 && skipped === considered.length) fullySkipped.push(n);
  }
  const totalSkipped = report.numPendingTests ?? [...skippedByFile.values()].reduce((a, b) => a + b, 0);
  const problems = [];
  if (totalSkipped > budget.maxSkipped) {
    problems.push(`pulados (${totalSkipped}) acima do teto ${budget.maxSkipped} (scripts/ci/integration-skip-budget.json)`);
  }
  const allowed = new Set(budget.allowedSkippedFiles ?? []);
  for (const n of fullySkipped) {
    if (!allowed.has(n)) problems.push(`arquivo de teste inteiro pulado fora da lista permitida: ${n}`);
  }
  return { totalSkipped, skippedByFile, fullySkipped, problems };
}

function main() {
  const [report, budgetPath] = [process.argv[2], process.argv[3] ?? fileURLToPath(new URL("./integration-skip-budget.json", import.meta.url))];
  const d = JSON.parse(readFileSync(report, "utf8"));
  const budget = JSON.parse(readFileSync(budgetPath, "utf8"));
  const r = evaluate(d, budget);
  console.log(`testes: ${d.numTotalTests} | passaram: ${d.numPassedTests} | falharam: ${d.numFailedTests} | pulados: ${d.numPendingTests} | todo: ${d.numTodoTests}`);
  for (const [n, c] of [...r.skippedByFile].sort((a, b) => b[1] - a[1])) console.log(`  pulado ${c}x  ${n}`);
  if (r.problems.length > 0) {
    for (const p of r.problems) console.log(`PORTÃO FALHOU: ${p}`);
    process.exit(1);
  }
  console.log(`portão de pulados OK (${r.totalSkipped} <= ${budget.maxSkipped}; arquivos inteiros pulados: ${r.fullySkipped.length})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
