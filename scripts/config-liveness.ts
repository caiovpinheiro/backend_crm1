/**
 * Régua de configuração morta (E2.5): grava a matriz 8D gerada.
 *   npx tsx scripts/config-liveness.ts --write   grava docs/matriz-8d-config-ia.{json,md}
 *   npx tsx scripts/config-liveness.ts           só mostra o resumo e o que falta
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { analyze, MATRIX_JSON, MATRIX_MD, renderMatrixJson, renderMatrixMd, type ExcecoesFile } from "../src/lib/ai-v2/liveness/scan";

const root = path.resolve(__dirname, "..");
const ex = JSON.parse(readFileSync(path.join(root, "src/lib/ai-v2/liveness/exceptions.json"), "utf8")) as ExcecoesFile;
const a = analyze(root, ex);
if (process.argv.includes("--write")) {
  writeFileSync(path.join(root, MATRIX_JSON), renderMatrixJson(a, ex));
  writeFileSync(path.join(root, MATRIX_MD), renderMatrixMd(a, ex));
  console.log(`gravado ${MATRIX_JSON} e ${MATRIX_MD}`);
}
console.log(`campos sem leitor e sem exceção: ${a.semLeitor.length}`);
for (const s of a.semLeitor) console.log(`  ${s.escopo}: ${s.campo}`);
if (a.manualFalhas.length) console.log("leituras manuais quebradas:\n  " + a.manualFalhas.join("\n  "));
