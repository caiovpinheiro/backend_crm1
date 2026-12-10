import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

export type NeutralityTerm = { id: string; padrao: string; flags: string };
export type NeutralityException = {
  arquivo: string;
  termo: string;
  max: number;
  justificativa: string;
  prazo: string;
};
export type NeutralityConfig = {
  escopo: string[];
  termos: NeutralityTerm[];
  excecoes: NeutralityException[];
};
export type Hit = { arquivo: string; termo: string; linha: number };

const IGNORED_FILE = /(\.test\.tsx?|\.spec\.tsx?|\.d\.ts)$/;

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "__tests__" || e.name === "neutrality" || e.name === "node_modules") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(e.name) && !IGNORED_FILE.test(e.name)) out.push(p);
  }
}

/** Expande o escopo (diretorio, arquivo ou glob simples `prefixo-*.ts`) em arquivos. */
export function listScopeFiles(root: string, escopo: string[]): string[] {
  const out: string[] = [];
  for (const entry of escopo) {
    if (entry.includes("*")) {
      const dir = path.join(root, path.dirname(entry));
      const re = new RegExp(
        "^" + path.basename(entry).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$",
      );
      if (!fs.existsSync(dir)) continue;
      for (const n of fs.readdirSync(dir)) {
        if (re.test(n) && /\.tsx?$/.test(n) && !IGNORED_FILE.test(n)) out.push(path.join(dir, n));
      }
      continue;
    }
    const abs = path.join(root, entry);
    if (!fs.existsSync(abs)) continue;
    if (fs.statSync(abs).isDirectory()) walk(abs, out);
    else out.push(abs);
  }
  return [...new Set(out)].sort();
}

/**
 * Separa o texto em codigo (comentarios trocados por espacos, linhas preservadas) e comentarios.
 * Usa a AST do TypeScript (o scanner cru nao distingue regex de divisao e se perde apos `/\//`):
 * os comentarios sao os intervalos de trivia lidos nas bordas de cada token.
 */
export function splitCodeAndComments(
  source: string,
  fileName = "x.ts",
): { code: string; comments: string } {
  const kind = /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, kind);
  const code = source.split("");
  const comments: string[] = source.split("").map((c) => (c === "\n" ? "\n" : " "));
  const seen = new Set<number>();
  const mark = (pos: number, end: number): void => {
    if (seen.has(pos)) return;
    seen.add(pos);
    for (let i = pos; i < end; i++) {
      if (source[i] !== "\n") {
        comments[i] = source[i]!;
        code[i] = " ";
      }
    }
  };
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.JsxText) return; // texto de JSX nao tem comentarios
    const children = node.getChildren(sf);
    if (children.length === 0) {
      ts.forEachLeadingCommentRange(source, node.pos, (pos, end) => mark(pos, end));
      ts.forEachTrailingCommentRange(source, node.end, (pos, end) => mark(pos, end));
      return;
    }
    for (const c of children) visit(c);
  };
  visit(sf);
  return { code: code.join(""), comments: comments.join("") };
}

export function compileTerms(terms: NeutralityTerm[]): Array<{ id: string; re: RegExp }> {
  return terms.map((t) => ({ id: t.id, re: new RegExp(t.padrao, (t.flags ?? "").replace(/g/g, "") + "g") }));
}

export function scanText(text: string, terms: Array<{ id: string; re: RegExp }>, arquivo: string): Hit[] {
  const hits: Hit[] = [];
  const lines = text.split("\n");
  lines.forEach((line, idx) => {
    if (!line.trim()) return;
    for (const t of terms) {
      t.re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = t.re.exec(line)) !== null) {
        hits.push({ arquivo, termo: t.id, linha: idx + 1 });
        if (m[0].length === 0) t.re.lastIndex++;
      }
    }
  });
  return hits;
}

export function scanRepo(root: string, config: NeutralityConfig): { code: Hit[]; comments: Hit[] } {
  const terms = compileTerms(config.termos);
  const code: Hit[] = [];
  const comments: Hit[] = [];
  for (const file of listScopeFiles(root, config.escopo)) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const split = splitCodeAndComments(fs.readFileSync(file, "utf8"), rel);
    code.push(...scanText(split.code, terms, rel));
    comments.push(...scanText(split.comments, terms, rel));
  }
  return { code, comments };
}

export function countBy(hits: Hit[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const h of hits) {
    const k = `${h.arquivo}::${h.termo}`;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

/** Dias de antecedencia para avisar (sem falhar) que uma excecao esta perto do prazo. */
export const DEADLINE_WARN_DAYS = 30;

/** `vencida` (prazo < hoje), `a-vencer` (ate DEADLINE_WARN_DAYS dias) ou `ok`. Datas `YYYY-MM-DD`. */
export function deadlineStatus(prazo: string, hoje: string): "vencida" | "a-vencer" | "ok" {
  if (prazo < hoje) return "vencida";
  const dias = (Date.parse(prazo) - Date.parse(hoje)) / 86_400_000;
  return dias <= DEADLINE_WARN_DAYS ? "a-vencer" : "ok";
}
