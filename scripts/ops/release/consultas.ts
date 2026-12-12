import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Consulta } from "./tipos";

const CAMPOS = ["id", "titulo", "correcao", "janela_padrao", "significado", "limiar", "privacidade"] as const;

/** Lê o cabeçalho `-- chave: valor` do arquivo .sql. Linhas repetidas da mesma chave se concatenam. */
export function lerConsulta(arquivo: string, texto: string): Consulta {
  const campos: Record<string, string> = {};
  for (const linha of texto.split("\n")) {
    const m = /^--\s*([a-z_]+):\s*(.*)$/.exec(linha);
    if (!m) continue;
    campos[m[1]] = campos[m[1]] ? `${campos[m[1]]} ${m[2].trim()}` : m[2].trim();
  }
  for (const c of CAMPOS) {
    if (!campos[c]) throw new Error(`${arquivo}: cabeçalho sem o campo "${c}"`);
  }
  return {
    id: campos.id,
    arquivo,
    titulo: campos.titulo,
    correcao: campos.correcao,
    janelaPadrao: campos.janela_padrao,
    significado: campos.significado,
    limiar: campos.limiar,
    privacidade: campos.privacidade,
    sql: texto,
  };
}

export function carregarConsultas(dir: string): Consulta[] {
  const arquivos = readdirSync(dir)
    .filter((f) => /^M\d+_.*\.sql$/.test(f))
    .sort();
  return arquivos
    .map((f) => lerConsulta(f, readFileSync(join(dir, f), "utf8")))
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

/** Remove comentários e esvazia literais de texto ('...' vira ''), e tira as aspas dos identificadores. */
export function codigoSemRuido(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, "$1");
}

const PALAVRAS_DE_ESCRITA =
  /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|call|do|vacuum|lock|set|reset|execute|merge|refresh|listen|notify)\b/i;

/** Colunas e dados que as regras de privacidade proíbem (selecionar, filtrar ou derivar). */
const COLUNAS_PROIBIDAS: Array<[RegExp, string]> = [
  [/\bcontent\b/i, "content (messages.content)"],
  [/\bpayload\b/i, "payload"],
  [/\bmessage\b/i, "message (automation_logs.message)"],
  [/\binboundtext\b/i, "inboundText"],
  [/\bprompt\b/i, "prompt"],
  [/\breply\b/i, "reply"],
  [/\bllmoutput\b/i, "llmOutput"],
  [/\bwajid\b/i, "waJid"],
  [/\b(phone|telefone|e164)\b/i, "telefone"],
  [/\b(email|e_mail)\b/i, "e-mail"],
  [/\bcpf\b/i, "CPF"],
  [/\b(comment|comentario|notes?|observacao)\b/i, "comentário livre"],
];

/**
 * Confere uma consulta contra as regras: só leitura, uma instrução, e nenhuma coluna proibida.
 * Devolve a lista de violações (vazia = ok).
 */
export function lintSql(sql: string): string[] {
  const erros: string[] = [];
  const codigo = codigoSemRuido(sql);
  const limpo = codigo.trim().replace(/;\s*$/, "");

  if (!/^(select|with)\b/i.test(limpo)) erros.push("deve começar com SELECT ou WITH");
  if (limpo.includes(";")) erros.push("só pode haver uma instrução");
  const escrita = PALAVRAS_DE_ESCRITA.exec(limpo);
  if (escrita) erros.push(`palavra de escrita ou de sessão proibida: ${escrita[1].toUpperCase()}`);

  for (const [re, nome] of COLUNAS_PROIBIDAS) {
    if (re.test(limpo)) erros.push(`coluna proibida: ${nome}`);
  }

  // `name` só vale como o.name (nome da empresa, alias o de organizations).
  for (const m of limpo.matchAll(/(?:(\w+)\.)?\bname\b/gi)) {
    if ((m[1] ?? "").toLowerCase() !== "o") erros.push("coluna name só é permitida como o.name (nome da empresa)");
  }

  // sendError só pode aparecer comparado com um prefixo constante (LIKE '...').
  for (const m of limpo.matchAll(/senderror/gi)) {
    const resto = limpo.slice((m.index ?? 0) + m[0].length);
    if (!/^\s+like\s+''/i.test(resto)) erros.push("sendError só pode ser usado em LIKE com prefixo constante");
  }

  // error de ai_simple_turn_logs: só teste de nulidade ou comparação com lista constante de códigos (IN / NOT IN), nunca o valor.
  // Vale com alias (t.error, t."error"), sem alias (error, "error") e em qualquer caixa: as aspas já saíram em codigoSemRuido e
  // \berror\b não casa com sendError nem com last_error. Os literais já viraram '' ali; subconsulta, LIKE e igualdade não passam.
  for (const m of limpo.matchAll(/(?:\b\w+\s*\.\s*)?\berror\b/gi)) {
    const resto = limpo.slice((m.index ?? 0) + m[0].length);
    const nulidade = /^\s+is\s+(not\s+)?null/i.test(resto);
    const listaConstante = /^\s+(not\s+)?in\s*\(\s*''(\s*,\s*'')*\s*\)/i.test(resto);
    if (!nulidade && !listaConstante) erros.push("coluna error só pode aparecer em IS [NOT] NULL ou em IN / NOT IN com lista constante de códigos");
  }

  return [...new Set(erros)];
}
