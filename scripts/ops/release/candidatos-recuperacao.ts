#!/usr/bin/env -S npx tsx
/**
 * Lista de candidatos à recuperação de mensagens (SOMENTE LEITURA: SELECT via crm_leitura).
 * NÃO envia nem reenvia nada e não tem modo de envio.
 *
 * Uso:
 *   candidatos-recuperacao.ts --modo listar     --ini "2026-12-15 09:55" --fim "2026-12-15 11:00" [--org "Cruzeiro EaD"] \
 *                             [--orgs-com-freio "Cruzeiro EaD"|nenhuma; padrão: Cruzeiro EaD] [--sem-q5] [--saida-md r.md --saida-json r.json --saida-csv r.csv]
 *   candidatos-recuperacao.ts --modo reconferir --ids lista_aprovada.csv [--orgs-com-freio ...] [--saida-md ... --saida-json ...]
 *   candidatos-recuperacao.ts --modo conferir   --ids lista_final.csv --reenviado-em "2026-12-15 12:30" [--saida-md ... --saida-json ...]
 *
 * Momentos em UTC. Status de saída: 0 ok, 1 conferir com duplicidade ou item que não saiu, 3 uso inválido ou conexão recusada.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { PsqlBanco, SERVICO_LEITURA } from "./banco";
import {
  UsoInvalidoRecuperacaoError,
  conferir,
  conferirParaMarkdown,
  lerIds,
  listaParaCsv,
  listaParaMarkdown,
  listar,
  politicaDe,
  reconferir,
  reconferirParaMarkdown,
} from "./recuperacao";

const MODOS = ["listar", "reconferir", "conferir"] as const;
const FLAGS_SEM_VALOR = new Set(["sem-q5"]);

function argumentos(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new UsoInvalidoRecuperacaoError(`argumento inesperado: ${a}`);
    const nome = a.slice(2);
    if (FLAGS_SEM_VALOR.has(nome)) {
      out[nome] = "1";
      continue;
    }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsoInvalidoRecuperacaoError(`falta o valor de ${a}`);
    out[nome] = v;
    i++;
  }
  return out;
}

function gravar(caminho: string | undefined, conteudo: string): void {
  if (!caminho) return;
  mkdirSync(dirname(caminho), { recursive: true });
  writeFileSync(caminho, conteudo);
}

const json = (o: unknown) => `${JSON.stringify(o, null, 2)}\n`;

async function main(): Promise<number> {
  const a = argumentos(process.argv.slice(2));
  const modo = a.modo as (typeof MODOS)[number];
  if (!MODOS.includes(modo)) throw new UsoInvalidoRecuperacaoError(`--modo deve ser um de: ${MODOS.join(", ")}`);
  const banco = new PsqlBanco(a["servico-psql"] ?? SERVICO_LEITURA);
  const politica = politicaDe(a["orgs-com-freio"]);

  if (modo === "listar") {
    if (!a.ini || !a.fim) throw new UsoInvalidoRecuperacaoError("--ini e --fim (UTC) são obrigatórios no modo listar");
    const r = await listar({ banco, ini: a.ini, fim: a.fim, org: a.org, politica, incluirQ5: a["sem-q5"] === undefined });
    const md = listaParaMarkdown(r);
    gravar(a["saida-md"], md);
    gravar(a["saida-json"], json(r));
    gravar(a["saida-csv"], listaParaCsv(r.linhas));
    if (!a["saida-md"]) process.stdout.write(md);
    process.stderr.write(`Linhas: ${r.linhas.length}. CANDIDATO ${r.porDecisao.CANDIDATO}, REVISAR_AMBIGUO ${r.porDecisao.REVISAR_AMBIGUO}, NAO_REENVIAR ${r.porDecisao.NAO_REENVIAR}, FORA_DO_ESCOPO ${r.porDecisao.FORA_DO_ESCOPO}\n`);
    return 0;
  }

  if (!a.ids) throw new UsoInvalidoRecuperacaoError(`--ids (arquivo com message_id) é obrigatório no modo ${modo}`);
  const ids = lerIds(readFileSync(a.ids, "utf8"));

  if (modo === "reconferir") {
    const r = await reconferir({ banco, ids, politica });
    const md = reconferirParaMarkdown(r);
    gravar(a["saida-md"], md);
    gravar(a["saida-json"], json(r));
    if (!a["saida-md"]) process.stdout.write(md);
    process.stderr.write(`Solicitados ${r.totais.solicitados}, elegíveis ${r.totais.elegiveis}, caem ${r.totais.caem}\n`);
    return 0;
  }

  if (!a["reenviado-em"]) throw new UsoInvalidoRecuperacaoError("--reenviado-em (UTC) é obrigatório no modo conferir");
  const r = await conferir({ banco, ids, reenviadoEm: a["reenviado-em"] });
  const md = conferirParaMarkdown(r);
  gravar(a["saida-md"], md);
  gravar(a["saida-json"], json(r));
  if (!a["saida-md"]) process.stdout.write(md);
  process.stderr.write(`OK ${r.totais.OK}, DUPLICOU ${r.totais.DUPLICOU}, NAO_SAIU ${r.totais.NAO_SAIU}\n`);
  return r.totais.DUPLICOU + r.totais.NAO_SAIU + r.naoEncontrados.length > 0 ? 1 : 0;
}

main().then(
  (c) => process.exit(c),
  (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`${msg}\n`);
    process.exit(3);
  },
);
