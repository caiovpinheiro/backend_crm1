/**
 * Testes de apoio do corpus de regressão (E1.0): privacidade dos casos,
 * cobertura mínima sobre produção, e as peças do executor (comparador,
 * banco em memória, classificador de chamadas ao modelo).
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { classifyCaseDiffs, diffValues, formatReport } from "./compare";
import { layer3CaseSchema } from "./camada3/contract";
import { corpusCaseSchema, layer2CaseSchema, type CorpusCase, type DecisionRecord } from "./contract";
import { computeCoverage, formatComponentCoverage, formatCoverage, formatLayerCoverage, layerCoverage, type LayerCaseView, type ProductionAggregates } from "./coverage";
import { createFakeDb, matchesWhere } from "./fake-db";
import { classifyModelCall, deterministicEmbedding } from "./scripted-llm";

const HERE = dirname(fileURLToPath(import.meta.url));

function jsonFiles(dir: string): string[] {
  // Pasta da operação nova pode não ter caso ainda; o teste de cobertura acusa.
  if (!existsSync(join(HERE, dir))) return [];
  return readdirSync(join(HERE, dir), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".json"))
    .map((f) => join(HERE, dir, f));
}

describe("privacidade dos casos", () => {
  // Telefone (8+ dígitos seguidos, exceto o prefixo fictício 5500), e-mail,
  // CPF/CNPJ formatados. Datas ISO e ids do corpus não casam.
  const PATTERNS: Array<[string, RegExp]> = [
    ["e-mail", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
    ["CPF", /\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/],
    ["CNPJ", /\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/],
    ["telefone", /(?<![\d-])(?!5500)\+?\d{10,13}(?![\d-])/],
    ["telefone formatado", /\(\d{2}\)\s?9?\d{4}-\d{4}/],
    ["CEP", /\b\d{5}-\d{3}\b/],
    ["URL", /https?:\/\/|www\./i],
    ["chave de API", /\b(sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}/],
    ["segredo longo (hex/base64)", /\b[a-f0-9]{32,}\b|\b[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/],
    ["token JWT", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ];

  const scanned = [...jsonFiles("cases"), ...jsonFiles("golden"), ...jsonFiles("camada2/cases"), ...jsonFiles("camada3/cases"), join(HERE, "producao-30d.json"), join(HERE, "expected-diffs.json")];
  for (const file of scanned) {
    it(`sem dado pessoal: ${file.split("/regression-corpus/")[1]}`, () => {
      const text = readFileSync(file, "utf8");
      for (const [name, re] of PATTERNS) expect(re.test(text), `${name} em ${file}`).toBe(false);
      // Nomes de contato só os fictícios do corpus.
      const parsed = JSON.parse(text) as { crm?: { contact?: { name?: string } | null } };
      const name = parsed.crm?.contact?.name;
      if (name) expect(name, "nome de contato fora da lista fictícia").toMatch(/Exemplo|Teste/);
    });
  }
});

describe("pareamento caso ↔ referência", () => {
  it("todo caso tem referência e toda referência tem caso", () => {
    const base = (f: string) => f.split("/").pop()!.replace(/\.json$/, "");
    const cases = jsonFiles("cases").map(base).sort();
    const golden = jsonFiles("golden").map(base).sort();
    expect(golden).toEqual(cases);
  });

  it("a referência tem um registro por turno do caso", () => {
    for (const f of jsonFiles("cases")) {
      const c = JSON.parse(readFileSync(f, "utf8")) as { id: string; turns: unknown[] };
      const g = JSON.parse(readFileSync(join(HERE, "golden", `${c.id}.json`), "utf8")) as unknown[];
      expect(g.length, c.id).toBe(c.turns.length);
    }
  });
});

describe("cobertura por camada e por operação", () => {
  const layer1 = jsonFiles("cases").map((f) => corpusCaseSchema.parse(JSON.parse(readFileSync(f, "utf8"))));
  const byId = new Map<string, CorpusCase>(layer1.map((c) => [c.id, c]));
  const layer2 = jsonFiles("camada2/cases").map((f) => layer2CaseSchema.parse(JSON.parse(readFileSync(f, "utf8"))));
  const layer3 = jsonFiles("camada3/cases").map((f) => layer3CaseSchema.parse(JSON.parse(readFileSync(f, "utf8"))));
  const view = (c: CorpusCase): LayerCaseView => ({ operation: c.operation, covers: c.covers, turns: c.turns.length });
  // Camada 2: o caso cobre o que o caso repetido cobre, porque roda o mesmo
  // turno com os componentes reais declarados.
  const layer2Views = layer2.map((c) => view(byId.get(c.replays)!));
  const rows = [
    ...layerCoverage(1, layer1.map(view)),
    ...layerCoverage(2, layer2Views),
    ...layerCoverage(3, layer3.map((c) => ({ operation: c.operation, covers: [], turns: 0 }))),
  ];

  it("imprime a cobertura por camada, por operação e por componente", () => {
    process.stdout.write(`\nCobertura por camada e operação:\n${formatLayerCoverage(rows)}\n\nComponentes da camada 2:\n${formatComponentCoverage(layer2)}\n\n`);
    expect(rows.length).toBe(27);
  });

  it("camada 1: as nove operações cobertas, com todos os cenários representativos", () => {
    const l1 = rows.filter((r) => r.layer === 1);
    expect(l1.filter((r) => r.status !== "coberta").map((r) => `${r.operation}: faltam ${r.missing.join(", ")}`)).toEqual([]);
  });

  it("camada 2: toda operação tem ao menos um caso com componentes reais", () => {
    const l2 = rows.filter((r) => r.layer === 2);
    expect(l2.filter((r) => r.cases === 0).map((r) => r.operation)).toEqual([]);
  });

  it("camada 3: reservada, sem caso; o contrato aceita os três tipos de avaliação", () => {
    expect(layer3).toEqual([]);
    const base = { layer: 3, operation: "comercial", trilha: "B", title: "Exemplo", dependsOn: ["E1.4"] };
    const rubric = [{ criterion: "Acolhe a objeção antes de responder", scale: { min: 1, max: 3 }, anchors: { "1": "ignora", "3": "acolhe e responde" } }];
    expect(layer3CaseSchema.safeParse({ ...base, id: "comercial-301-rubrica-objecao", kind: "rubrica", rubric }).success).toBe(true);
    expect(layer3CaseSchema.safeParse({ ...base, id: "comercial-302-juiz", kind: "juiz-calibrado", rubric, judge: { model: "modelo-juiz", calibrationSetId: "calibracao-1", agreementMetric: "kappa", minAgreement: 0.7 } }).success).toBe(true);
    expect(layer3CaseSchema.safeParse({ ...base, id: "comercial-303-piloto", kind: "piloto", pilot: { primaryMetric: "conversão incremental", control: "holdout", windowDays: 30, population: "contatos do funil comercial", denominator: "contatos por braço", guardrails: ["reclamação"] } }).success).toBe(true);
    expect(layer3CaseSchema.safeParse({ ...base, id: "comercial-304-piloto-incompleto", kind: "piloto" }).success).toBe(false);
  });
});

describe("cobertura sobre produção (30 dias)", () => {
  const prod = JSON.parse(readFileSync(join(HERE, "producao-30d.json"), "utf8")) as ProductionAggregates;
  const records = jsonFiles("golden").flatMap((f) => JSON.parse(readFileSync(f, "utf8")) as DecisionRecord[]);
  const rows = computeCoverage(records, prod);

  it("imprime a tabela de cobertura", () => {
    process.stdout.write(`\nCobertura do corpus (${records.length} turnos de referência):\n${formatCoverage(rows)}\n\n`);
    expect(rows.length).toBeGreaterThan(0);
  });

  it("toda causa de transferência com 50 ou mais ocorrências em 30 dias tem caso", () => {
    const causes = rows.find((r) => r.dimension === "handoffCause")!;
    expect(causes.missing.filter((m) => m.count >= 50)).toEqual([]);
  });

  it("todos os resultados de turno e todas as etapas observadas têm caso", () => {
    for (const dim of ["outcome", "stage", "appliedRule", "themeMethod"]) {
      expect(rows.find((r) => r.dimension === dim)!.missing, dim).toEqual([]);
    }
  });

  it("piso de cobertura por volume em cada dimensão: 99%", () => {
    for (const r of rows) expect(r.coveredVolume / r.volume, r.dimension).toBeGreaterThanOrEqual(0.99);
  });
});

describe("comparador", () => {
  it("diferença campo a campo, com listas inteiras", () => {
    expect(diffValues({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [2, 1] } })).toEqual([{ path: "b.c", before: [1, 2], after: [2, 1] }]);
    expect(diffValues({ a: 1 }, { a: 1 })).toEqual([]);
  });

  it("classifica como esperada só com entrada do mesmo caso e caminho", () => {
    const golden = [{ outcome: "reply", handoff: null }];
    const actual = [{ outcome: "handoff", handoff: { cause: "model" } }];
    const entry = { case: "x", path: "outcome", reason: "motivo" };
    const res = classifyCaseDiffs({ caseId: "x", operation: "sac", agent: "A", golden, actual, expected: [entry] });
    expect(res.diffs.map((d) => [d.path, d.classification])).toEqual([
      ["turno 1 › handoff", "inesperada"],
      ["turno 1 › outcome", "esperada"],
    ]);
    expect(res.usedEntries.has(entry)).toBe(true);
    const other = classifyCaseDiffs({ caseId: "y", operation: "sac", agent: "A", golden, actual, expected: [entry] });
    expect(other.diffs.every((d) => d.classification === "inesperada")).toBe(true);
  });

  it("caminho \"*\" não cobre nada: cada campo precisa ser declarado", () => {
    const res = classifyCaseDiffs({ caseId: "x", operation: "sac", agent: "A", golden: [{ a: 1 }], actual: [{ a: 2 }], expected: [{ case: "x", path: "*", reason: "tudo" }] });
    expect(res.diffs[0].classification).toBe("inesperada");
    expect(res.usedEntries.size).toBe(0);
  });

  it("caso sem referência é diferença inesperada", () => {
    const res = classifyCaseDiffs({ caseId: "novo", operation: "sac", agent: "A", golden: null, actual: [{}], expected: [] });
    expect(res.diffs[0].classification).toBe("inesperada");
  });

  it("relatório agrupa por operação e agente", () => {
    const res = classifyCaseDiffs({ caseId: "x", operation: "triagem", agent: "Triagem A", golden: [{ a: 1 }], actual: [{ a: 2 }], expected: [] });
    const text = formatReport({ diffs: res.diffs, totalCases: 1, totalTurns: 1, staleEntries: [] });
    expect(text).toContain("## Operação: triagem");
    expect(text).toContain("### Agente: Triagem A");
    expect(text).toContain("[inesperada] x › turno 1 › a: 1 → 2");
  });
});

describe("contrato do caso: o que ele recusa", () => {
  const valid = {
    id: "sac-999-exemplo",
    layer: 1,
    operation: "sac",
    agent: "SAC Exemplo",
    title: "Exemplo",
    covers: ["resposta:modelo"],
    agentConfig: {},
    crm: { contact: null, deals: [] },
    turns: [{ message: "Oi", expect: { outcome: "reply" } }],
  };

  it("aceita o caso mínimo", () => {
    expect(corpusCaseSchema.safeParse(valid).success).toBe(true);
  });

  it("recusa campo desconhecido, id fora do padrão, turno sem resultado e operação inválida", () => {
    expect(corpusCaseSchema.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    expect(corpusCaseSchema.safeParse({ ...valid, id: "SAC 1" }).success).toBe(false);
    expect(corpusCaseSchema.safeParse({ ...valid, turns: [{ message: "Oi", expect: {} }] }).success).toBe(false);
    expect(corpusCaseSchema.safeParse({ ...valid, operation: "operacao-inexistente" }).success).toBe(false);
    expect(corpusCaseSchema.safeParse({ ...valid, turns: [{ message: "Oi", expect: { outcome: "reply", textoDaResposta: "x" } }] }).success).toBe(false);
  });

  it("recusa resposta roteirizada com output e texto ao mesmo tempo", () => {
    const turn = { message: "Oi", llm: { principal: [{ output: { reply: "a" }, text: "b" }] }, expect: { outcome: "reply" } };
    expect(corpusCaseSchema.safeParse({ ...valid, turns: [turn] }).success).toBe(false);
  });
});

describe("banco em memória", () => {
  it("avalia operadores, relações e ordenação", async () => {
    const db = createFakeDb();
    db.reset({
      message: [
        { id: "m1", conversationId: "c", direction: "in", createdAt: new Date("2026-01-01T10:00:00Z"), isPrivate: false },
        { id: "m2", conversationId: "c", direction: "out", createdAt: new Date("2026-01-01T10:01:00Z"), isPrivate: false },
        { id: "m3", conversationId: "d", direction: "in", createdAt: new Date("2026-01-01T10:02:00Z"), isPrivate: false },
      ],
    });
    const api = db.client.message as { findMany: (a: unknown) => Promise<Array<{ id: string }>>; updateMany: (a: unknown) => Promise<{ count: number }> };
    expect((await api.findMany({ where: { conversationId: "c" }, orderBy: { createdAt: "desc" }, take: 1 })).map((r) => r.id)).toEqual(["m2"]);
    expect((await api.findMany({ where: { createdAt: { gt: new Date("2026-01-01T10:00:30Z") }, direction: "in" } })).map((r) => r.id)).toEqual(["m3"]);
    expect((await api.findMany({ where: { id: { in: ["m1", "m3"] }, NOT: { conversationId: "d" } } })).map((r) => r.id)).toEqual(["m1"]);
    expect(await api.updateMany({ where: { conversationId: "zzz" }, data: { x: 1 } })).toEqual({ count: 0 });
    expect(db.writes).toEqual(["message.updateMany"]);
  });

  it("campo ausente: filtro escalar só casa com null; relação é ignorada", () => {
    expect(matchesWhere({ a: 1 }, { b: null })).toBe(true);
    expect(matchesWhere({ a: 1 }, { b: false })).toBe(false);
    expect(matchesWhere({ a: 1 }, { contact: { phone: "1" } })).toBe(true);
    expect(matchesWhere({ a: 1, contact: { phone: "2" } }, { contact: { phone: "1" } })).toBe(false);
  });
});

describe("LLM simulado", () => {
  it("classifica as chamadas pela instrução de sistema", () => {
    expect(classifyModelCall("# Tom de voz\nx\n# Saída\ny")).toBe("principal");
    expect(classifyModelCall("# Tom de voz\n# Saída\n\n# REVISÃO\nz")).toBe("revisao");
    expect(classifyModelCall("# Tom de voz\n# Saída\n\n# NORMALIZAÇÃO FINAL\nz")).toBe("normalizacao");
    expect(classifyModelCall("# Tom de voz\n# Saída\n\n# RESPOSTA FINAL\nz")).toBe("resposta_final");
    expect(classifyModelCall("Você confere se a resposta de um atendente está sustentada pelas fontes")).toBe("checagem");
    expect(classifyModelCall("Você transforma a mensagem de um cliente em consultas de busca")).toBe("consultas");
    expect(classifyModelCall("Outra coisa")).toBe("outra");
  });

  it("embedding determinístico: mesma entrada, mesmo vetor; palavras em comum aproximam", () => {
    const a = deterministicEmbedding("onde está o meu pedido");
    expect(deterministicEmbedding("onde está o meu pedido")).toEqual(a);
    const cos = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i], 0);
    expect(cos(a, deterministicEmbedding("rastrear meu pedido"))).toBeGreaterThan(cos(a, deterministicEmbedding("segunda via da fatura")));
  });
});
