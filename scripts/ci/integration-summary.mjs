#!/usr/bin/env node
// Resumo do job `integration-postgres`: passados/falhos/pulados e quais
// arquivos ainda têm teste pulado (esperado: só os skips documentados).
// Uso: node scripts/ci/integration-summary.mjs <vitest.json>
import { readFileSync } from "node:fs";

const d = JSON.parse(readFileSync(process.argv[2], "utf8"));
const pulados = new Map();
for (const f of d.testResults) {
  for (const t of f.assertionResults) {
    if (t.status === "skipped" || t.status === "pending") {
      const n = f.name.replace(/^.*?\/src\//, "src/");
      pulados.set(n, (pulados.get(n) ?? 0) + 1);
    }
  }
}
console.log(`testes: ${d.numTotalTests} | passaram: ${d.numPassedTests} | falharam: ${d.numFailedTests} | pulados: ${d.numPendingTests} | todo: ${d.numTodoTests}`);
for (const [n, c] of [...pulados].sort((a, b) => b[1] - a[1])) console.log(`  pulado ${c}x  ${n}`);
