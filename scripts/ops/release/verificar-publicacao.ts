#!/usr/bin/env -S npx tsx
/**
 * Verificação automatizada da publicação (SOMENTE LEITURA: SELECT via crm_leitura e GET público).
 *
 * Uso:
 *   npx tsx scripts/ops/release/verificar-publicacao.ts \
 *     --modo linha-de-base|pos-30min|pos-24h|pos-rollback \
 *     --sha <sha esperado do backend> [--sha-frontend <sha esperado do frontend>] \
 *     [--publicado-em 2026-12-15T10:00:00Z] [--baseline linha_de_base.json] \
 *     [--declaracoes-versao declaracoes.json] [--janela-m4 "2 hours"] [--rollback-mantem-407 sim|nao (só pos-rollback)] \
 *     [--inicio-publicacao 2026-12-15T09:50:00Z] [--tolerancia-boot-min 10] [--margem-relogio-min 2] [--observacao-inicio 2026-12-11] [--gatilhos-metricas observacao|rollback-por-metrica] \
 *     --saida-md rel.md --saida-json rel.json
 *
 *   Calibração dos limites (somente leitura): npx tsx scripts/ops/release/verificar-publicacao.ts --modo calibracao [--dias 14] [--saida-md cal.md]
 *
 * --declaracoes-versao: declarações digitadas por pessoa (SHA, boot, saúde). Viram só anotação ("declarado por pessoa: não é prova medida") ou
 * alarme em destaque; NUNCA mudam o estado de um serviço e NUNCA liberam "seguir". Enquanto houver serviço sem medição de versão ou de
 * saúde (hoje: todos os de versão e quatro de saúde; medição virá da frente #423) o resultado máximo depois da publicação é "observar".
 *
 * No modo padrão a ferramenta NÃO tem nenhum caminho automático de "voltar" (só seguir e observar, com alarmes em destaque); o status 2
 * só existe no modo antigo explícito --gatilhos-metricas rollback-por-metrica, NÃO autorizado durante os 14 dias de observação.
 * Saída de status: 0 seguir, 1 observar, 2 voltar (só no modo antigo), 3 uso inválido ou conexão recusada.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PsqlBanco, SERVICO_LEITURA } from "./banco";
import { calibracaoParaMarkdown, calibrar } from "./calibracao";
import { carregarConsultas } from "./consultas";
import { UsoInvalidoError, executar } from "./executor";
import { paraMarkdown } from "./relatorio";
import { MARGEM_RELOGIO_MIN_PADRAO, TOLERANCIA_BOOT_MIN_PADRAO, lerInstante, provedorDeCaminho, type Fetcher } from "./servicos";
import { MODOS, type Modo, type ModoMetricas, type RelatorioJson } from "./tipos";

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
  if (a.modo === "calibracao") {
    const dias = a.dias === undefined ? 14 : Number(a.dias);
    if (!Number.isInteger(dias) || dias < 1 || dias > 60) throw new UsoInvalidoError("--dias deve ser um inteiro de 1 a 60");
    const md = calibracaoParaMarkdown(await calibrar(new PsqlBanco(a["servico-psql"] ?? SERVICO_LEITURA), dias));
    if (a["saida-md"]) {
      mkdirSync(dirname(a["saida-md"]), { recursive: true });
      writeFileSync(a["saida-md"], md);
    } else process.stdout.write(md);
    return 0;
  }
  const modo = a.modo as Modo;
  if (!MODOS.includes(modo)) throw new UsoInvalidoError(`--modo deve ser um de: ${MODOS.join(", ")}`);
  if (!a.sha || !/^[0-9a-f]{8,40}$/i.test(a.sha)) throw new UsoInvalidoError("--sha deve ser o SHA (8 a 40 hex) esperado do backend");
  if (a["sha-frontend"] && !/^[0-9a-f]{40}$/i.test(a["sha-frontend"])) throw new UsoInvalidoError("--sha-frontend deve ter 40 caracteres hex (a revisão pública é um hash do SHA completo)");
  let publicadoEm: Date | null = null;
  if (a["publicado-em"]) {
    // Fuso explícito (Z ou ±hh:mm) é obrigatório: sem ele o mesmo texto vale instantes diferentes conforme o fuso da máquina.
    const l = lerInstante(a["publicado-em"]);
    if (!l.ok) throw new UsoInvalidoError(`--publicado-em inválido: ${l.motivo} (use ISO 8601 com fuso, ex.: 2026-12-15T10:00:00Z)`);
    publicadoEm = l.data;
  }
  let inicioPublicacao: Date | null = null;
  if (a["inicio-publicacao"]) {
    const l = lerInstante(a["inicio-publicacao"]);
    if (!l.ok) throw new UsoInvalidoError(`--inicio-publicacao inválido: ${l.motivo} (use ISO 8601 com fuso, ex.: 2026-12-15T09:50:00Z)`);
    inicioPublicacao = l.data;
    if (publicadoEm && inicioPublicacao.getTime() > publicadoEm.getTime()) throw new UsoInvalidoError("--inicio-publicacao não pode ser depois de --publicado-em");
  }
  const toleranciaBootMin = a["tolerancia-boot-min"] === undefined ? TOLERANCIA_BOOT_MIN_PADRAO : Number(a["tolerancia-boot-min"]);
  if (!Number.isInteger(toleranciaBootMin) || toleranciaBootMin < 0 || toleranciaBootMin > 1440) throw new UsoInvalidoError("--tolerancia-boot-min deve ser um inteiro de 0 a 1440 (minutos)");
  const margemRelogioMin = a["margem-relogio-min"] === undefined ? MARGEM_RELOGIO_MIN_PADRAO : Number(a["margem-relogio-min"]);
  if (!Number.isInteger(margemRelogioMin) || margemRelogioMin < 0 || margemRelogioMin > 60) throw new UsoInvalidoError("--margem-relogio-min deve ser um inteiro de 0 a 60 (minutos)");
  if (a["rollback-mantem-407"] !== undefined && !["sim", "nao"].includes(a["rollback-mantem-407"])) throw new UsoInvalidoError("--rollback-mantem-407 deve ser sim ou nao");
  const modoMetricas = (a["gatilhos-metricas"] ?? "observacao") as ModoMetricas;
  if (!["observacao", "rollback-por-metrica"].includes(modoMetricas)) throw new UsoInvalidoError("--gatilhos-metricas deve ser observacao (padrão) ou rollback-por-metrica (modo antigo, fora da política)");
  if (a["observacao-inicio"] !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(a["observacao-inicio"])) throw new UsoInvalidoError("--observacao-inicio deve ser AAAA-MM-DD");
  const baseline = a.baseline ? (JSON.parse(readFileSync(a.baseline, "utf8")) as RelatorioJson) : null;
  if (baseline && baseline.modo !== "linha-de-base") throw new UsoInvalidoError(`--baseline deve ser um relatório do modo linha-de-base (o arquivo é do modo ${baseline.modo})`);
  const provedorVersao = a["declaracoes-versao"] ? provedorDeCaminho(a["declaracoes-versao"]) : null;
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
    modoMetricas,
    inicioPublicacao,
    toleranciaBootMin,
    margemRelogioMin,
    observacaoInicio: a["observacao-inicio"],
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
  process.stderr.write(`${rel.politica.aviso_voltar}\n`);
  process.stderr.write(`Veredito: ${rel.veredito.toUpperCase()}${modoMetricas === "rollback-por-metrica" ? " (MODO ANTIGO: rollback por métrica)" : ""}\n`);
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
