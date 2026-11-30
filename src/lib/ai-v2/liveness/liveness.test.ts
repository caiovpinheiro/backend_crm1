/**
 * Catraca de configuração morta (E2.5). Roda no `npm test` do CI.
 *
 * Falha quando:
 *  - um campo que o `normalizeV2Config` aceita (ou um campo do contrato de
 *    saída do LLM) não tem leitor fora de `config.ts`, dos validadores e dos
 *    testes, e não está em `exceptions.json`;
 *  - uma exceção "morta" ganhou leitor (ligue: remova a exceção) ou o campo
 *    deixou de existir (limpe a exceção): a lista só diminui;
 *  - uma exceção não traz motivo, ação (ligar, remover ou manter) e justificativa;
 *  - uma leitura registrada à mão perdeu o trecho citado;
 *  - o schema do LLM e `V2LLMOutput` divergem;
 *  - `docs/matriz-8d-config-ia.{json,md}` está desatualizada
 *    (`npx tsx scripts/config-liveness.ts --write`).
 *
 * É checagem textual: não prova que o efeito está correto (dimensões 2 e 5 da
 * matriz dizem exatamente o que foi e o que não foi provado).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  analyze,
  MATRIX_JSON,
  MATRIX_MD,
  renderMatrixJson,
  renderMatrixMd,
  type ExcecoesFile,
} from "./scan";

const ROOT = path.resolve(__dirname, "../../../..");
const ex = JSON.parse(readFileSync(path.join(__dirname, "exceptions.json"), "utf8")) as ExcecoesFile;
const a = analyze(ROOT, ex); // varre src/ uma vez (alguns segundos)
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("catraca de configuração morta (E2.5)", { timeout: 60_000 }, () => {
  it("todo campo aceito pelo schema tem leitor ou exceção registrada", () => {
    expect(
      a.semLeitor.map((s) => `${s.escopo}:${s.campo}`),
      "Campo novo sem leitor. Ligue-o (leia-o no motor) ou, só com decisão do dono, registre a exceção em " +
        "src/lib/ai-v2/liveness/exceptions.json com motivo, ação e justificativa.",
    ).toEqual([]);
  });

  it("exceção 'morta' continua sem leitor (a lista só diminui)", () => {
    const vivas = ex.excecoes
      .filter((e) => e.tipo === "morto")
      .filter((e) => {
        const row = a.rows.find((r) => r.escopo === e.escopo && r.campo === e.campo);
        return row && row.leitores.length > 0;
      })
      .map((e) => `${e.escopo}:${e.campo}`);
    expect(vivas, "Campo ganhou leitor: remova a exceção de exceptions.json e rode --write.").toEqual([]);
  });

  it("exceção 'parcial' ou 'só log' tem leitor (senão é morta)", () => {
    const erradas = ex.excecoes
      .filter((e) => e.tipo !== "morto")
      .filter((e) => {
        const row = a.rows.find((r) => r.escopo === e.escopo && r.campo === e.campo);
        return !row || row.leitores.length === 0;
      })
      .map((e) => `${e.escopo}:${e.campo}`);
    expect(erradas).toEqual([]);
  });

  it("toda exceção aponta para um campo que ainda existe", () => {
    const existentes = new Set(a.rows.map((r) => `${r.escopo}:${r.campo}`));
    const orfas = ex.excecoes.map((e) => `${e.escopo}:${e.campo}`).filter((k) => !existentes.has(k));
    expect(orfas, "Campo removido do schema: apague a exceção.").toEqual([]);
  });

  it("não há exceção duplicada", () => {
    const keys = ex.excecoes.map((e) => `${e.escopo}:${e.campo}`);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  it("toda exceção traz motivo, evidência, ação válida, justificativa e entrega futura", () => {
    const ruins = ex.excecoes
      .filter(
        (e) =>
          !["ligar", "remover", "manter"].includes(e.acao) ||
          !["morto", "parcial", "so_log"].includes(e.tipo) ||
          [e.motivo, e.evidencia, e.justificativa, e.entregaFutura].some((t) => typeof t !== "string" || t.trim().length < 8),
      )
      .map((e) => `${e.escopo}:${e.campo}`);
    expect(ruins).toEqual([]);
  });

  it("leitura registrada à mão ainda existe no arquivo citado", () => {
    expect(a.manualFalhas).toEqual([]);
  });

  it("schema do LLM e V2LLMOutput têm os mesmos campos", () => {
    expect(a.llmSchemaVsType).toEqual({ soNoSchema: [], soNoTipo: [] });
  });

  it("a análise enxerga campos de configuração e do contrato do LLM", () => {
    const valores = a.rows.filter((r) => r.tipo === "valor");
    expect(valores.filter((r) => r.escopo === "config").length).toBeGreaterThan(300);
    expect(a.rows.filter((r) => r.escopo === "llm").map((r) => r.campo)).toEqual(
      expect.arrayContaining(["reply", "handoff", "sentiment", "tabulationId", "reason", "actions"]),
    );
  });

  it(`${MATRIX_JSON} e ${MATRIX_MD} estão em dia com o código`, () => {
    expect(read(MATRIX_JSON) === renderMatrixJson(a, ex), "Rode `npx tsx scripts/config-liveness.ts --write`.").toBe(true);
    expect(read(MATRIX_MD) === renderMatrixMd(a, ex), "Rode `npx tsx scripts/config-liveness.ts --write`.").toBe(true);
  });
});
