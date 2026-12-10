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

/** Separa o texto em codigo (comentarios trocados por espacos, linhas preservadas) e comentarios. */
export function splitCodeAndComments(source: string): { code: string; comments: string } {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  const code = source.split("");
  const comments: string[] = source.split("").map((c) => (c === "\n" ? "\n" : " "));
  const braceStack: Array<"template" | "other"> = [];
  let tok = scanner.scan();
  while (tok !== ts.SyntaxKind.EndOfFileToken) {
    if (tok === ts.SyntaxKind.SingleLineCommentTrivia || tok === ts.SyntaxKind.MultiLineCommentTrivia) {
      const s = scanner.getTokenStart();
      const e = scanner.getTokenEnd();
      for (let i = s; i < e; i++) {
        if (source[i] !== "\n") {
          comments[i] = source[i]!;
          code[i] = " ";
        }
      }
    } else if (tok === ts.SyntaxKind.TemplateHead) {
      braceStack.push("template");
    } else if (tok === ts.SyntaxKind.OpenBraceToken) {
      braceStack.push("other");
    } else if (tok === ts.SyntaxKind.CloseBraceToken) {
      const top = braceStack.pop();
      if (top === "template") {
        tok = scanner.reScanTemplateToken(false);
        if (tok === ts.SyntaxKind.TemplateMiddle) braceStack.push("template");
      }
    } else if (tok === ts.SyntaxKind.SlashToken || tok === ts.SyntaxKind.SlashEqualsToken) {
      // regex literal vs divisao: tenta reler como regex quando o token anterior nao e operando
      // (simplificacao: nao reescaneia; literais regex nao carregam termos de dominio relevantes).
    }
    tok = scanner.scan();
  }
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
    const split = splitCodeAndComments(fs.readFileSync(file, "utf8"));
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
