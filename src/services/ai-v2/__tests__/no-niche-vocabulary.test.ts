/**
 * Guarda: o motor de IA não tem vocabulário de ramo no código.
 *
 * Regra do AGENTS.md ("Motor sem viés de produto"): termo de um negócio
 * (ensino, por exemplo) vai para `vocabulary` na configuração do agente,
 * com padrão neutro. Este teste lê todo texto, template e regex do motor
 * (comentários ficam de fora) e falha se achar um termo da lista abaixo.
 * A lista de termos fica só aqui.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..", "..", "..");
const DIRS = ["src/services/ai-v2", "src/lib/ai-v2", "src/services/ai", "src/services/ai-gateway"];

/**
 * Termos de nicho (já sem acento). Palavra inteira; hífen conta como parte da
 * palavra ("pós-venda" não é "pós"). Fora da lista de propósito, por serem
 * português comum em qualquer negócio: proposta, prova (= comprovação),
 * isento/grátis, taxa, parcela, CPF/RG.
 */
const NICHE_TERMS = [
  // Ensino
  "curso", "cursos", "graduacao", "pos", "pos-graduacao", "pos-gradua", "posgraduacao", "mba", "especializacao",
  "bacharelado", "licenciatura", "tecnologo", "tecnologico", "matricula", "matriculas", "rematricula",
  "mensalidade", "mensalidades", "vestibular", "enem", "semestre", "semestres", "semipresencial",
  "faculdade", "universidade", "aluno", "alunos", "aluna", "alunas", "diploma", "disciplina", "disciplinas",
  "mec", "ead", "inscricao", "inscricoes", "bolsa", "bolsas", "polo", "polos",
  // Clientes
  "cruzeiro", "unicesumar",
];

const NICHE_RE = new RegExp(`(?<![a-z0-9-])(?:${[...NICHE_TERMS].sort((a, b) => b.length - a.length).join("|")})(?![a-z0-9-])`, "g");

const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

/** Fonte de regex legível como texto: `p[óo]s` → "pós", `isen\p{L}*` → "isen". */
function regexAsText(src: string): string {
  const plain = (r: string) => r
    .replace(/\[\^?([^\]\\])(?:[^\]\\]|\\.)*\]/g, "$1")
    .replace(/\\[sS][*+?]?/g, " ")
    .replace(/\\[wWdDbB][*+?]?/g, "")
    .replace(/\(\?(?:[:=!]|<[=!])/g, "(")
    .replace(/[()|?*+{}0-9,]/g, " ");
  const base = src
    .replace(/\\u\{?([0-9a-fA-F]{4,5})\}?/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\\[pP]\{[^}]+\}[*+?]?/g, "");
  // Alternativa colada na palavra (`inscri(?:ção|cao)`): lê também com a
  // primeira opção de cada grupo, além do texto com todas as opções.
  let glued = base;
  for (let i = 0; i < 5; i++) glued = glued.replace(/\((?:\?:)?([^()|]*)\|[^()]*\)/g, "$1");
  return `${plain(base)} ${plain(glued)}`;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__tests__") continue;
      out.push(...sourceFiles(p));
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && !name.endsWith(".d.ts")) {
      out.push(p);
    }
  }
  return out;
}

/** Textos que o código usa: strings, templates e regex (sem comentários). */
function codeTexts(file: string): Array<{ line: number; text: string }> {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out: Array<{ line: number; text: string }> = [];
  const visit = (node: ts.Node) => {
    const line = () => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ line: line(), text: node.text });
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push({ line: line(), text: node.text });
    else if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const raw = node.getText(sf);
      out.push({ line: line(), text: regexAsText(raw.slice(1, raw.lastIndexOf("/"))) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function nicheHits(): string[] {
  const hits: string[] = [];
  for (const dir of DIRS) {
    for (const file of sourceFiles(join(ROOT, dir))) {
      for (const { line, text } of codeTexts(file)) {
        const found = fold(text).match(NICHE_RE);
        if (found) hits.push(`${relative(ROOT, file)}:${line} → ${[...new Set(found)].join(", ")}`);
      }
    }
  }
  return hits;
}

describe("motor sem viés de produto", () => {
  it("nenhum termo de nicho em texto, template ou regex do motor", () => {
    expect(nicheHits()).toEqual([]);
  });

  it("a guarda enxerga texto e regex, e ignora comentário", () => {
    const sample = [
      "// curso em comentário não conta",
      "const a = \"Taxa de matrícula\";",
      "const b = /p[óo]s-gradua\\p{L}*/iu;",
      "const c = `primeira ${'x'} mensalidade`;",
      "const d = \"pós-venda e recurso\";",
      "const e = /inscri(?:ção|cao)/;",
      "const f = /(?:valor|curso)/;",
    ].join("\n");
    const sf = ts.createSourceFile("x.ts", sample, ts.ScriptTarget.Latest, true);
    const texts: string[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) texts.push(n.text);
      else if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) { const r = n.getText(sf); texts.push(regexAsText(r.slice(1, r.lastIndexOf("/")))); }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    const flagged = texts.map((t) => [...new Set(fold(t).match(NICHE_RE) ?? [])].join(",")).filter(Boolean);
    expect(flagged).toEqual(["matricula", "pos-gradua", "mensalidade", "inscricao", "curso"]);
  });
});
