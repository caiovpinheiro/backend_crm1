#!/usr/bin/env -S npx tsx
/**
 * Verificação automatizada da publicação (SOMENTE LEITURA: SELECT via crm_leitura e GET público).
 *
 * Uso:
 *   npx tsx scripts/ops/release/verificar-publicacao.ts \
 *     --modo linha-de-base|pos-30min|pos-24h|pos-rollback \
 *     --sha <sha esperado do backend> [--sha-frontend <sha esperado do frontend>] \
 *     [--publicado-em 2026-12-15T10:00:00Z] [--baseline linha_de_base.json] \
 *     [--declaracoes-versao declaracoes.json] [--janela-m4 "2 hours"] [--rollback-mantem-407 sim|nao (só pos-rollback)] --saida-md rel.md --saida-json rel.json
 *
 * Saída de status: 0 seguir, 1 observar, 2 voltar, 3 uso inválido ou conexão recusada.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PsqlBanco, SERVICO_LEITURA } from "./banco";
import { carregarConsultas } from "./consultas";
import { UsoInvalidoError, executar } from "./executor";
import { paraMarkdown } from "./relatorio";
import { provedorDeArquivo, type Fetcher } from "./servicos";
import { MODOS, type Modo, type RelatorioJson } from "./tipos";

function argumentos(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new UsoInvalidoError(`argumento inesperado: ${a}`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsoInvalidoError(`falta o valor de ${a}`);
    out[a.slice(2)] = v;
    i++;
  }
  return out;
}

async function main(): Promise<number> {
  const a = argumentos(process.argv.slice(2));
  const modo = a.modo as Modo;
  if (!MODOS.includes(modo)) throw new UsoInvalidoError(`--modo deve ser um de: ${MODOS.join(", ")}`);
  if (!a.sha || !/^[0-9a-f]{8,40}$/i.test(a.sha)) throw new UsoInvalidoError("--sha deve ser o SHA (8 a 40 hex) esperado do backend");
  if (a["sha-frontend"] && !/^[0-9a-f]{40}$/i.test(a["sha-frontend"])) throw new UsoInvalidoError("--sha-frontend deve ter 40 caracteres hex (a revisão pública é um hash do SHA completo)");
  let publicadoEm: Date | null = null;
  if (a["publicado-em"]) {
    publicadoEm = new Date(a["publicado-em"]);
    if (Number.isNaN(publicadoEm.getTime())) throw new UsoInvalidoError("--publicado-em inválido (use ISO 8601, ex.: 2026-12-15T10:00:00Z)");
  }
  if (a["rollback-mantem-407"] !== undefined && !["sim", "nao"].includes(a["rollback-mantem-407"])) throw new UsoInvalidoError("--rollback-mantem-407 deve ser sim ou nao");
  const baseline = a.baseline ? (JSON.parse(readFileSync(a.baseline, "utf8")) as RelatorioJson) : null;
  if (baseline && baseline.modo !== "linha-de-base") throw new UsoInvalidoError(`--baseline deve ser um relatório do modo linha-de-base (o arquivo é do modo ${baseline.modo})`);
  const provedorVersao = a["declaracoes-versao"] ? provedorDeArquivo(readFileSync(a["declaracoes-versao"], "utf8")) : null;
  const dir = dirname(fileURLToPath(import.meta.url));

  const fetcher: Fetcher = (url, init) => fetch(url, { method: "GET", signal: init?.signal, redirect: "manual" });
  const rel = await executar({
    modo,
    sha: a.sha,
    shaFrontend: a["sha-frontend"] ?? null,
    publicadoEm,
    baseline,
    consultas: carregarConsultas(join(dir, "consultas")),
    banco: new PsqlBanco(a["servico-psql"] ?? SERVICO_LEITURA),
    fetcher,
    provedorVersao,
    urlApi: a["url-api"],
    urlFrontend: a["url-frontend"],
    janelas: a["janela-m4"] ? { M4: a["janela-m4"] } : undefined,
    alvoMantem407: a["rollback-mantem-407"] === undefined ? undefined : a["rollback-mantem-407"] === "sim",
  });

  const md = paraMarkdown(rel);
  const json = JSON.stringify(rel, (_k, v) => (v === Number.POSITIVE_INFINITY ? null : v), 2) + "\n";
  if (a["saida-md"]) {
    mkdirSync(dirname(a["saida-md"]), { recursive: true });
    writeFileSync(a["saida-md"], md);
  }
  if (a["saida-json"]) {
    mkdirSync(dirname(a["saida-json"]), { recursive: true });
    writeFileSync(a["saida-json"], json);
  }
  if (!a["saida-md"]) process.stdout.write(md);
  process.stderr.write(`Veredito: ${rel.veredito.toUpperCase()}\n`);
  return rel.veredito === "seguir" ? 0 : rel.veredito === "observar" ? 1 : 2;
}

main().then(
  (c) => process.exit(c),
  (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`${msg}\n`);
    process.exit(3);
  },
);
