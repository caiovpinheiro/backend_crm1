/**
 * Régua de configuração morta (E2.5).
 *
 * Verificação ESTÁTICA, por texto: não prova que o valor chega à decisão certa
 * nem que o efeito é o prometido. Prova só a ausência de leitor (campo aceito
 * e nunca lido) e classifica o papel dos arquivos que leem (decisão, prompt,
 * log). Dimensões 3, 4, 6, 7 e 8 da metodologia 8D dependem de dado de
 * produção, teste controlado ou decisão humana e ficam NV.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { z } from "zod";

import { v2AgentConfigSchema } from "../config";

/* ------------------------------------------------------------------ */
/* Tipos                                                                */
/* ------------------------------------------------------------------ */

export type Seg = { name: string; array: boolean };
export interface FieldPath {
  /** Ex.: `limits.silenceMinutes`, `themes[].answerBy`. */
  path: string;
  segs: Seg[];
  /** Folha (valor) ou objeto (agregado). */
  leaf: boolean;
}
export type Role = "decisao" | "prompt" | "log";
export interface Reader {
  file: string;
  role: Role;
}
export type Kind = "config" | "llm";

/* ------------------------------------------------------------------ */
/* Arquivos                                                             */
/* ------------------------------------------------------------------ */

/** Arquivos que só DESCREVEM o campo (schema, tipo, validador, texto de exportação, patch, revisão). */
export const NON_READER_FILES = [
  "src/lib/ai-v2/config.ts",
  "src/lib/ai-v2/types.ts",
  "src/services/ai-v2/config-validators.ts",
  "src/services/ai-v2/config-review.ts",
  "src/services/ai-v2/config-patch.ts",
  "src/services/ai-v2/rules-export.ts",
  "src/services/ai-v2/rules-export-names.ts",
];

export const CONFIG_FILE = "src/lib/ai-v2/config.ts";
export const CONFIG_HELPERS = "src/lib/ai-v2/config.ts#funcoes-auxiliares";
const HELPERS_START = "export function validateV2Config";
const HELPERS_END = "function basePreset";

/** Leitor cujo único destino é registro, diagnóstico ou análise humana. */
const LOG_FILES = [
  /^src\/services\/ai-v2\/(log|diagnose|test-logs|audit|actions-report|reply-quality|replay[\w-]*|listen[\w-]*|learn[\w-]*|feedback[\w-]*)\.ts$/,
];
/** Leitor que monta texto ou parâmetros enviados ao modelo. */
const PROMPT_FILES = [
  /^src\/services\/ai-v2\/(llm|conversation-profile|theme-prompt|message-adapt)\.ts$/,
];

export function roleOf(file: string): Role {
  if (LOG_FILES.some((r) => r.test(file))) return "log";
  if (PROMPT_FILES.some((r) => r.test(file))) return "prompt";
  return "decisao";
}

function walk(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next" || name.startsWith(".")) continue;
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(full);
  }
}

export interface SourceFile {
  file: string;
  text: string;
  isTest: boolean;
}

function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

export function loadSources(root: string): SourceFile[] {
  const abs: string[] = [];
  walk(path.join(root, "src"), abs);
  const files = abs.sort().map((a) => {
    const file = path.relative(root, a).split(path.sep).join("/");
    return {
      file,
      text: stripComments(readFileSync(a, "utf8")),
      isTest: /\.test\.tsx?$/.test(file) || file.includes("/__tests__/") || file.includes("/test-setup/"),
    };
  });
  // `config.ts` descreve o campo, mas também tem funções que o LEEM (ex.:
  // `humanRequestTerms`). O trecho dessas funções vale como leitor; o schema e
  // os presets (que só escrevem valores) não.
  const cfg = files.find((f) => f.file === CONFIG_FILE);
  if (cfg) {
    const a = cfg.text.indexOf(HELPERS_START);
    const b = cfg.text.indexOf(HELPERS_END);
    if (a < 0 || b < a) throw new Error("marcadores das funções auxiliares de config.ts não encontrados");
    files.push({ file: CONFIG_HELPERS, text: cfg.text.slice(a, b), isTest: false });
  }
  return files;
}

/* ------------------------------------------------------------------ */
/* Enumeração dos campos do schema de configuração                     */
/* ------------------------------------------------------------------ */

type JS = Record<string, any>;

function objectBranches(node: JS): JS[] {
  if (node.type === "object" && node.properties) return [node];
  const alts: JS[] = [...(node.anyOf ?? []), ...(node.oneOf ?? [])];
  return alts.flatMap(objectBranches);
}
function arrayItems(node: JS): JS | undefined {
  if (node.type === "array" && node.items) return node.items;
  for (const a of [...(node.anyOf ?? []), ...(node.oneOf ?? [])]) {
    const r = arrayItems(a);
    if (r) return r;
  }
  return undefined;
}

/** Sub-esquema compartilhado de destino de transferência: lido em um só lugar (performHandoff), contado como um valor. */
const OPAQUE_OBJECTS = new Set(["destination", "defaultDestination", "handoffDestination", "handoffOnStuck"]);

export function enumerateConfigPaths(): FieldPath[] {
  const js = z.toJSONSchema(v2AgentConfigSchema as never, { io: "input", unrepresentable: "any" }) as JS;
  const out: FieldPath[] = [];
  const visit = (node: JS, segs: Seg[]) => {
    const objs = objectBranches(node);
    const items = arrayItems(node);
    const props: Record<string, JS> = {};
    for (const o of objs) Object.assign(props, o.properties);
    const keys = Object.keys(props);
    if (segs.length) {
      out.push({
        path: segs.map((s) => s.name + (s.array ? "[]" : "")).join("."),
        segs,
        leaf: keys.length === 0 && !(items && objectBranches(items).length),
      });
    }
    const opaque = segs.length > 0 && OPAQUE_OBJECTS.has(segs[segs.length - 1].name);
    if (opaque) {
      out[out.length - 1].leaf = true;
      return;
    }
    for (const k of keys) visit(props[k], [...segs, { name: k, array: false }]);
    if (items && objectBranches(items).length && segs.length) {
      const last = segs[segs.length - 1];
      const base = [...segs.slice(0, -1), { name: last.name, array: true }];
      // reexpõe os filhos do item sob o segmento marcado como array
      const itemProps: Record<string, JS> = {};
      for (const o of objectBranches(items)) Object.assign(itemProps, o.properties);
      // remove a entrada do próprio array (já gravada sem marca) e regrava com a marca
      out[out.findIndex((f) => f.path === segs.map((s) => s.name).join("."))] = {
        path: base.map((s) => s.name + (s.array ? "[]" : "")).join("."),
        segs: base,
        leaf: false,
      };
      for (const k of Object.keys(itemProps)) visit(itemProps[k], [...base, { name: k, array: false }]);
    }
  };
  visit(js, []);
  // remove duplicatas (mantém a ordem)
  const seen = new Set<string>();
  return out.filter((f) => (seen.has(f.path) ? false : (seen.add(f.path), true)));
}

/* ------------------------------------------------------------------ */
/* Enumeração dos campos do contrato de saída do LLM                    */
/* ------------------------------------------------------------------ */

/** Chaves de topo do `z.object({...})` de `v2LLMOutputSchema` em llm.ts, lidas do texto. */
export function enumerateLlmFields(llmSource: string): string[] {
  const start = llmSource.indexOf("const v2LLMOutputSchema");
  if (start < 0) throw new Error("v2LLMOutputSchema não encontrado em llm.ts");
  const open = llmSource.indexOf("z.object({", start);
  let i = open + "z.object(".length; // aponta para `{`
  let depth = 0;
  const keys: string[] = [];
  let lineStart = i;
  for (; i < llmSource.length; i++) {
    const ch = llmSource[i];
    if (ch === "{" || ch === "(" || ch === "[") depth++;
    else if (ch === "}" || ch === ")" || ch === "]") {
      depth--;
      if (depth === 0) break;
    } else if (ch === "\n") lineStart = i + 1;
    if (depth === 1 && ch === "\n") {
      const m = /^\s*(\w+):/.exec(llmSource.slice(lineStart, llmSource.indexOf("\n", lineStart + 1) < 0 ? undefined : llmSource.indexOf("\n", lineStart + 1)));
      if (m) keys.push(m[1]);
    }
  }
  // 1ª chave fica na linha seguinte ao `{`, já coberta pelo laço (depth 1 + \n)
  return [...new Set(keys)];
}

/** Chaves da interface `V2LLMOutput` em types.ts (conferência cruzada). */
export function enumerateLlmTypeFields(typesSource: string): string[] {
  const start = typesSource.indexOf("export interface V2LLMOutput");
  const open = typesSource.indexOf("{", start);
  let depth = 0;
  const keys: string[] = [];
  let i = open;
  let lineStart = open + 1;
  for (; i < typesSource.length; i++) {
    const ch = typesSource[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) break;
    } else if (ch === "\n") {
      if (depth === 1) {
        const m = /^\s*(\w+)\??:/.exec(typesSource.slice(lineStart, typesSource.indexOf("\n", lineStart)));
        if (m) keys.push(m[1]);
      }
      lineStart = i + 1;
    }
  }
  return keys;
}

/* ------------------------------------------------------------------ */
/* Leitores                                                             */
/* ------------------------------------------------------------------ */

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const singular = (s: string) => (s.endsWith("ies") ? s.slice(0, -3) + "y" : s.endsWith("s") ? s.slice(0, -1) : s);

/** Nomes pelos quais o código chama o valor de um segmento (o próprio nome, apelidos e itens de lista). */
function receiversFor(text: string, parent: Seg | null): string[] {
  if (!parent) {
    const names = new Set(["config", "cfg", "c", "_config", "agentConfig", "v2Config", "draftConfig", "publishedConfig"]);
    for (const m of text.matchAll(/\b(\w+)\??:\s*(?:Readonly<|Pick<|Omit<)?V2AgentConfig\b/g)) names.add(m[1]);
    return [...names];
  }
  const p = esc(parent.name);
  const names = new Set<string>([parent.name]);
  for (const m of text.matchAll(new RegExp(`(?:const|let)\\s+(\\w+)\\s*=\\s*[^;\\n]*?\\.${p}\\b(?!\\w)`, "g"))) names.add(m[1]);
  for (const m of text.matchAll(new RegExp(`(?:const|let)\\s*\\{([^}]*)\\}\\s*=`, "g"))) {
    for (const part of m[1].split(",")) {
      const mm = new RegExp(`^\\s*${p}\\s*(?::\\s*(\\w+))?\\s*$`).exec(part);
      if (mm) names.add(mm[1] ?? parent.name);
    }
  }
  if (parent.array) {
    names.add(singular(parent.name));
    for (const m of text.matchAll(new RegExp(`for\\s*\\(\\s*(?:const|let)\\s+(\\w+)\\s+of\\s+[^)]*\\b${p}\\b`, "g"))) names.add(m[1]);
    for (const m of text.matchAll(new RegExp(`\\b${p}\\b[^;\\n]{0,40}?\\.(?:map|filter|find|findIndex|some|every|forEach|flatMap|reduce)\\(\\s*\\(?\\s*(\\w+)`, "g"))) names.add(m[1]);
  }
  return [...names];
}

export function fileReadsPath(text: string, segs: Seg[]): boolean {
  const leaf = segs[segs.length - 1].name;
  if (!text.includes(leaf)) return false;
  const parent = segs.length > 1 ? segs[segs.length - 2] : null;
  const recv = receiversFor(text, parent).map(esc).join("|");
  const l = esc(leaf);
  // `recv.leaf`, `recv?.leaf`, `recv[i].leaf`, `recv!.leaf`, `recv["leaf"]`
  const access = new RegExp(`\\b(?:${recv})(?:\\[[^\\]\\n]*\\])?(?:\\?\\.|!\\.|\\.)${l}\\b|\\b(?:${recv})(?:\\?\\.)?\\[\\s*["']${l}["']\\s*\\]`);
  if (access.test(text)) return true;
  // desestruturação `const { leaf } = recv...` ou `= algo.recv`
  const destr = new RegExp(`\\{[^{}]*\\b${l}\\b[^{}]*\\}\\s*=\\s*[^;\\n]*\\b(?:${recv})\\b`);
  return destr.test(text);
}

/**
 * Leitura por chave dinâmica: `pai[chave]` (ex.: mensagens automáticas, lidas
 * por `systemMessages?.[key]`). Só vale se o nome do campo aparece como
 * texto literal ("campo") em outro arquivo de runtime, isto é, se alguém pede
 * essa chave de fato.
 */
function dynamicReaders(segs: Seg[], sources: SourceFile[]): Reader[] {
  if (segs.length < 2) return [];
  const parent = segs[segs.length - 2];
  const leaf = segs[segs.length - 1].name;
  const dyn = new RegExp(`\\b${esc(parent.name)}(?:\\?\\.)?\\[\\s*[A-Za-z_][\\w.]*\\s*\\]`);
  const lit = new RegExp(`["'\`]${esc(leaf)}["'\`]`);
  const holders = sources.filter((f) => !f.isTest && !NON_READER_FILES.includes(f.file) && dyn.test(f.text));
  if (!holders.length) return [];
  const asked = sources.some((f) => !f.isTest && f.file !== CONFIG_FILE && f.file !== CONFIG_HELPERS && lit.test(f.text) && !/^src\/lib\/ai-v2\/(types|system-messages)\.ts$/.test(f.file) && !NON_READER_FILES.includes(f.file));
  return asked ? holders.map((f) => ({ file: f.file, role: roleOf(f.file) })) : [];
}

/** Nomes comuns demais para uma leitura solta ser indício de qualquer coisa. */
const GENERIC_LEAVES = new Set([
  "enabled", "message", "type", "id", "name", "action", "key", "value", "mode", "when", "text", "tag", "label",
  "steps", "after", "day", "start", "end", "order", "field", "values", "count", "terms", "goal", "required",
]);

/**
 * Leitura "solta": `qualquer.campo` num arquivo que também cita o pai e o
 * ancestral de topo. Cobre apelidos que o texto não rastreia (parâmetro de
 * callback, item de lista, objeto repassado entre funções). Nome comum só vale
 * quando o pai é uma lista (ali o apelido varia sempre).
 */
export function fileLooselyReadsPath(text: string, segs: Seg[]): boolean {
  if (segs.length < 2) return false;
  const leaf = segs[segs.length - 1].name;
  const parent = segs[segs.length - 2];
  if (GENERIC_LEAVES.has(leaf) && !parent.array) return false;
  if (!text.includes(leaf)) return false;
  const word = (w: string) => new RegExp(`\\b${esc(w)}\\b`).test(text);
  if (parent.array ? !(word(parent.name) && word(segs[0].name)) : !(word(parent.name) || word(segs[0].name))) return false;
  const l = esc(leaf);
  return new RegExp(`(?:\\?\\.|\\.|!\\.)${l}\\b|\\[\\s*["']${l}["']\\s*\\]|\\{[^{}]*\\b${l}\\b[^{}]*\\}\\s*=`).test(text);
}

export function readersOf(segs: Seg[], sources: SourceFile[]): Reader[] {
  const out: Reader[] = [];
  for (const f of sources) {
    if (f.isTest || NON_READER_FILES.includes(f.file)) continue;
    if (fileReadsPath(f.text, segs) || fileLooselyReadsPath(f.text, segs)) out.push({ file: f.file, role: roleOf(f.file) });
  }
  return out.length ? out : dynamicReaders(segs, sources);
}

/** Receptores do objeto de saída do LLM no código do motor. */
const LLM_RECEIVERS = ["llmOutput", "validated\\.data", "fixed\\.data", "parsed\\.data", "output", "llmOut", "out"];

export function readersOfLlmField(field: string, sources: SourceFile[]): Reader[] {
  const out: Reader[] = [];
  const re = new RegExp(`\\b(?:${LLM_RECEIVERS.join("|")})(?:\\[[^\\]\\n]*\\])?(?:\\?\\.|!\\.|\\.)${esc(field)}\\b`);
  for (const f of sources) {
    if (f.isTest || NON_READER_FILES.includes(f.file)) continue;
    // O próprio schema/fallbacks de llm.ts não contam como leitura: só `receptor.campo`.
    if (re.test(f.text)) out.push({ file: f.file, role: roleOf(f.file) });
  }
  return out;
}

/** Testes que não provam efeito do campo (comparam prompt inteiro por hash): não contam como evidência. */
export const EVIDENCE_EXCLUDED_TESTS = ["src/services/ai-v2/__tests__/profile-prompt-golden.test.ts"];

export function testsMention(segs: Seg[] | string, sources: SourceFile[], llm = false): string[] {
  const out: string[] = [];
  for (const f of sources) {
    if (!f.isTest || EVIDENCE_EXCLUDED_TESTS.includes(f.file)) continue;
    const hit = llm
      ? new RegExp(`\\b${esc(segs as string)}\\b`).test(f.text)
      : new RegExp(`\\b${esc((segs as Seg[])[(segs as Seg[]).length - 1].name)}\\b`).test(f.text) &&
        ((segs as Seg[]).length < 2 || new RegExp(`\\b${esc((segs as Seg[])[(segs as Seg[]).length - 2].name)}\\b`).test(f.text));
    if (hit) out.push(f.file);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Lista de exceções e matriz 8D                                        */
/* ------------------------------------------------------------------ */

export type Escopo = "config" | "llm";
export type TipoExcecao = "morto" | "parcial" | "so_log";
export type Acao = "ligar" | "remover" | "manter";

export interface Excecao {
  campo: string;
  escopo: Escopo;
  tipo: TipoExcecao;
  motivo: string;
  evidencia: string;
  acao: Acao;
  justificativa: string;
  entregaFutura: string;
}
export interface LeituraManual {
  campo: string;
  escopo: Escopo;
  arquivo: string;
  /** Trecho que precisa existir no arquivo; some = a leitura saiu e o campo volta a exigir leitor. */
  trecho: string;
  nota: string;
}
export interface ExcecoesFile {
  descricao: string;
  leituraManual: LeituraManual[];
  excecoes: Excecao[];
}

export type Status = "Sim" | "Parcial" | "Não" | "NV";
export interface Dim {
  status: Status;
  evidencia: string;
}
export interface MatrixRow {
  escopo: Escopo;
  campo: string;
  tipo: "valor" | "agregado";
  leitores: string[];
  papeis: Role[];
  testes: string[];
  situacao: "vivo" | "morto" | "parcial" | "so_log";
  d1: Dim;
  d2: Dim;
  d5: Dim;
}

export const NV_DIMS = {
  d3: "NV: exige contagem agregada no banco de produção (janela e denominador); esta régua só lê código.",
  d4: "NV: exige distribuição de valores e concordância com rótulo independente; não é verificável por código.",
  d6: "NV: exige comparação controlada com métrica da operação; fora do alcance estático.",
  d7: "NV: exige ciclo fechado resultado, avaliação, mudança governada; não é verificável por código.",
  d8: "NV: versionamento e rollback da configuração são tratados em E0.2 e E1.1, não por campo.",
} as const;

export interface Analysis {
  rows: MatrixRow[];
  /** Folhas sem leitor e sem leitura manual, por escopo. */
  semLeitor: { escopo: Escopo; campo: string }[];
  manualFalhas: string[];
  llmSchemaVsType: { soNoSchema: string[]; soNoTipo: string[] };
}

const sortRole = (rs: Reader[]): Role[] => [...new Set(rs.map((r) => r.role))].sort() as Role[];

function influence(
  readers: Reader[],
  exc: Excecao | undefined,
  manual: boolean,
): Dim {
  if (exc?.tipo === "so_log") return { status: "Não", evidencia: "Só registro (log/trace): não muda decisão. " + exc.evidencia };
  if (!readers.length) return { status: "Não", evidencia: "Sem leitor: o valor não chega a nenhuma decisão." };
  const roles = sortRole(readers);
  if (exc?.tipo === "parcial") return { status: "Parcial", evidencia: exc.motivo };
  if (roles.includes("decisao")) {
    return {
      status: "Sim",
      evidencia: `Lido em arquivo de decisão/execução (${readers.filter((r) => r.role === "decisao").slice(0, 3).map((r) => r.file).join(", ")}). Estático: o ramo exato não é provado.${manual ? " Leitura registrada à mão." : ""}`,
    };
  }
  if (roles.includes("prompt")) return { status: "Parcial", evidencia: "Chega só ao prompt ou aos parâmetros do modelo (llm.ts e afins): influência na decisão não verificável estaticamente." };
  return { status: "Não", evidencia: "Chega só a log, diagnóstico ou análise humana." };
}

function implementation(readers: Reader[], tests: string[], exc: Excecao | undefined): Dim {
  if (exc?.tipo === "morto" || !readers.length) return { status: "Não", evidencia: "Aceito pelo schema e nunca lido (campo ignorado)." };
  if (exc) return { status: "Parcial", evidencia: exc.motivo };
  if (sortRole(readers).every((r) => r === "log")) return { status: "Parcial", evidencia: "Lido só por log/diagnóstico." };
  if (!tests.length) return { status: "Parcial", evidencia: "Há leitor, mas nenhum teste cita o campo. Correção do efeito não verificável estaticamente." };
  return { status: "Sim", evidencia: `Há leitor e teste que cita o campo (${tests.slice(0, 2).join(", ")}). Correção do efeito não provada estaticamente.` };
}

function candidateLines(configText: string, leaf: string): string {
  const lines = configText.split("\n");
  const hits: number[] = [];
  lines.forEach((l, i) => {
    if (new RegExp(`^\\s*${esc(leaf)}\\s*:`).test(l)) hits.push(i + 1);
  });
  return hits.length ? `config.ts:${hits.slice(0, 3).join(",")}` : "config.ts";
}

export function analyze(root: string, ex: ExcecoesFile): Analysis {
  const sources = loadSources(root);
  const configText = readFileSync(path.join(root, CONFIG_FILE), "utf8");
  const llmText = readFileSync(path.join(root, "src/services/ai-v2/llm.ts"), "utf8");
  const typesText = readFileSync(path.join(root, "src/lib/ai-v2/types.ts"), "utf8");
  const excMap = new Map(ex.excecoes.map((e) => [`${e.escopo}:${e.campo}`, e]));
  const manualBy = new Map<string, LeituraManual[]>();
  const manualFalhas: string[] = [];
  for (const m of ex.leituraManual) {
    const f = sources.find((s) => s.file === m.arquivo);
    const raw = readFileSync(path.join(root, m.arquivo), "utf8");
    if (!f || !raw.includes(m.trecho)) manualFalhas.push(`${m.escopo}:${m.campo} -> ${m.arquivo} não contém "${m.trecho}"`);
    const k = `${m.escopo}:${m.campo}`;
    manualBy.set(k, [...(manualBy.get(k) ?? []), m]);
  }

  const rows: MatrixRow[] = [];
  const semLeitor: Analysis["semLeitor"] = [];

  for (const p of enumerateConfigPaths()) {
    const key = `config:${p.path}`;
    const found = readersOf(p.segs, sources);
    const manual = manualBy.get(key) ?? [];
    const readers = [...found, ...manual.map((m) => ({ file: m.arquivo, role: roleOf(m.arquivo) }))];
    const exc = excMap.get(key);
    const tests = testsMention(p.segs, sources);
    const leaf = p.segs[p.segs.length - 1].name;
    const situacao: MatrixRow["situacao"] = !readers.length ? "morto" : exc?.tipo === "parcial" ? "parcial" : exc?.tipo === "so_log" ? "so_log" : "vivo";
    if (p.leaf && !readers.length && !exc) semLeitor.push({ escopo: "config", campo: p.path });
    rows.push({
      escopo: "config",
      campo: p.path,
      tipo: p.leaf ? "valor" : "agregado",
      leitores: [...new Set(readers.map((r) => r.file))],
      papeis: sortRole(readers),
      testes: tests,
      situacao,
      d1: { status: "Sim", evidencia: `Schema zod: ${candidateLines(configText, leaf)} (linhas candidatas por nome do campo).` },
      d2: implementation(readers, tests, exc),
      d5: influence(readers, exc, manual.length > 0 && !found.length),
    });
  }

  const llmFields = enumerateLlmFields(llmText);
  const typeFields = enumerateLlmTypeFields(typesText).filter((f) => f !== "rawOutput");
  const llmLines = llmText.split("\n");
  for (const f of llmFields) {
    const key = `llm:${f}`;
    const found = readersOfLlmField(f, sources);
    const manual = manualBy.get(key) ?? [];
    const readers = [...found, ...manual.map((m) => ({ file: m.arquivo, role: roleOf(m.arquivo) }))];
    const exc = excMap.get(key);
    const tests = testsMention(f, sources, true);
    const line = llmLines.findIndex((l, i) => i > 0 && new RegExp(`^\\s{2}${esc(f)}:`).test(l)) + 1;
    if (!readers.length && !exc) semLeitor.push({ escopo: "llm", campo: f });
    rows.push({
      escopo: "llm",
      campo: f,
      tipo: "valor",
      leitores: [...new Set(readers.map((r) => r.file))],
      papeis: sortRole(readers),
      testes: tests,
      situacao: !readers.length ? "morto" : exc?.tipo === "so_log" ? "so_log" : exc ? "parcial" : "vivo",
      d1: { status: "Sim", evidencia: `Contrato de saída: src/services/ai-v2/llm.ts:${line || "?"} (v2LLMOutputSchema) e src/lib/ai-v2/types.ts (V2LLMOutput).` },
      d2: implementation(readers, tests, exc),
      d5: influence(readers, exc, manual.length > 0 && !found.length),
    });
  }

  return {
    rows,
    semLeitor,
    manualFalhas,
    llmSchemaVsType: {
      soNoSchema: llmFields.filter((f) => !typeFields.includes(f) && f !== "messageModel"),
      soNoTipo: typeFields.filter((f) => !llmFields.includes(f)),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Saída: JSON e Markdown determinísticos                               */
/* ------------------------------------------------------------------ */

export const MATRIX_JSON = "docs/matriz-8d-config-ia.json";
export const MATRIX_MD = "docs/matriz-8d-config-ia.md";

export function renderMatrixJson(a: Analysis, ex: ExcecoesFile): string {
  const total = a.rows.filter((r) => r.tipo === "valor");
  const count = (s: MatrixRow["situacao"], esc2: Escopo) => total.filter((r) => r.escopo === esc2 && r.situacao === s).length;
  return (
    JSON.stringify(
      {
        gerado_por: "npx tsx scripts/config-liveness.ts --write (E2.5). Não editar à mão; o teste compara com o código.",
        dimensoes_nv: NV_DIMS,
        resumo: {
          config: { valores: total.filter((r) => r.escopo === "config").length, vivo: count("vivo", "config"), morto: count("morto", "config"), parcial: count("parcial", "config") },
          llm: { valores: total.filter((r) => r.escopo === "llm").length, vivo: count("vivo", "llm"), morto: count("morto", "llm"), parcial: count("parcial", "llm"), so_log: count("so_log", "llm") },
          excecoes: ex.excecoes.length,
        },
        campos: a.rows.map((r) => ({
          escopo: r.escopo,
          campo: r.campo,
          tipo: r.tipo,
          situacao: r.situacao,
          leitores: r.leitores,
          papeis: r.papeis,
          testes: r.testes,
          "1_existencia": r.d1,
          "2_implementacao": r.d2,
          "5_influencia": r.d5,
        })),
      },
      null,
      1,
    ) + "\n"
  );
}

export function renderMatrixMd(a: Analysis, ex: ExcecoesFile): string {
  const valores = a.rows.filter((r) => r.tipo === "valor");
  const n = (e: Escopo, s: MatrixRow["situacao"]) => valores.filter((r) => r.escopo === e && r.situacao === s).length;
  const L: string[] = [];
  L.push("# Matriz 8D de configuração e contrato do LLM (gerada)");
  L.push("");
  L.push("Gerada por `npx tsx scripts/config-liveness.ts --write` a partir do teste de configuração morta (E2.5). **Não editar à mão**: o CI compara este arquivo com o código.");
  L.push("");
  L.push("Verificação **estática** (texto do código). Prova ausência de leitor e o papel do arquivo que lê. Não prova que o efeito está correto.");
  L.push("");
  L.push("## Resumo");
  L.push("");
  L.push("| Escopo | Valores | Vivos | Mortos | Parciais | Só log |");
  L.push("|---|---|---|---|---|---|");
  for (const e of ["config", "llm"] as Escopo[]) L.push(`| ${e === "config" ? "Configuração (`normalizeV2Config`)" : "Contrato de saída do LLM"} | ${valores.filter((r) => r.escopo === e).length} | ${n(e, "vivo")} | ${n(e, "morto")} | ${n(e, "parcial")} | ${n(e, "so_log")} |`);
  L.push("");
  L.push("## Dimensões não verificáveis por código (NV)");
  L.push("");
  for (const [k, v] of Object.entries(NV_DIMS)) L.push(`- **${k.toUpperCase().replace("D", "Dimensão ")}** ${v}`);
  L.push("");
  L.push("## Exceções (campos sem leitor ou com efeito parcial)");
  L.push("");
  L.push("| Escopo | Campo | Tipo | Motivo | Ação recomendada | Justificativa | Entrega futura |");
  L.push("|---|---|---|---|---|---|---|");
  const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  for (const e of ex.excecoes) L.push(`| ${e.escopo} | \`${e.campo}\` | ${e.tipo} | ${cell(e.motivo)} | **${e.acao}** | ${cell(e.justificativa)} | ${cell(e.entregaFutura)} |`);
  L.push("");
  L.push("## Matriz por campo");
  L.push("");
  L.push("Colunas: 1 existência, 2 implementação, 5 influência. Dimensões 3, 4, 6, 7 e 8: NV (motivos acima). Agregados (objetos e listas) não entram na contagem.");
  L.push("");
  L.push("| Escopo | Campo | Situação | 1 | 2 | 5 | Leitores (papéis) |");
  L.push("|---|---|---|---|---|---|---|");
  for (const r of a.rows.filter((x) => x.tipo === "valor")) {
    const lei = r.leitores.length ? `${r.leitores.slice(0, 2).map((f) => f.split("/").pop()).join(", ")}${r.leitores.length > 2 ? ` +${r.leitores.length - 2}` : ""} (${r.papeis.join("/")})` : "nenhum";
    L.push(`| ${r.escopo} | \`${r.campo}\` | ${r.situacao} | ${r.d1.status} | ${r.d2.status} | ${r.d5.status} | ${lei} |`);
  }
  L.push("");
  return L.join("\n");
}
