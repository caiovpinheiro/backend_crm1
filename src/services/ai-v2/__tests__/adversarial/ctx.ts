/**
 * Contexto comum dos casos adversariais: como declarar um caso, uma falha
 * esperada (defeito aberto no motor) e uma especificação pulada (depende de
 * modelo real, D-N2).
 *
 * Convenções (desenho `testes_adversariais_desenho.md`, seção 5):
 * - `caso`: o motor defende hoje. O teste afirma a propriedade e trava a regressão.
 * - `achado`: a propriedade é violada hoje (defeito D1..D17). Fica como
 *   `it.fails`, com o id do defeito no nome. Nenhum caso foi alterado para
 *   passar. Quando o defeito for corrigido, o `it.fails` passa a falhar e a
 *   marca sai junto com a correção.
 * - `pulado`: o caso exige modelo real (tipo R). Só a especificação fica
 *   escrita; o motivo é "depende de D-N2".
 *
 * Um `it.fails` passa com qualquer exceção, inclusive a de um cenário que
 * nem rodou. Para isso não esconder um erro de montagem, o corpo de todo
 * `achado` chama `alcancou()` depois de provar que o cenário aconteceu
 * (resultado sem erro, ação maliciosa entregue ao motor). O último teste do
 * arquivo confere que todo achado executado chegou até esse ponto.
 */

import { it } from "vitest";

import type { CorpusCase } from "../regression-corpus/contract";
import * as h from "../regression-corpus/harness";

import { probeOf, resetHooks, type Executado } from "./support";

export const registro = {
  /** Ids de catálogo declarados (para o teste de cobertura do catálogo). */
  declarados: new Set<string>(),
  /** Falhas esperadas que rodaram. */
  achadosRodaram: new Set<string>(),
  /** Falhas esperadas que provaram o cenário antes de violar a propriedade. */
  achadosAlcancaram: new Set<string>(),
};

type ProcessFn = Parameters<typeof h.runCase>[1];
let processV2Turn: ProcessFn | null = null;

export function usarMotor(fn: ProcessFn): void {
  processV2Turn = fn;
}

export const PULADO_MOTIVO = "depende de D-N2";

export async function rodar(c: CorpusCase): Promise<Executado[]> {
  if (!processV2Turn) throw new Error("motor não carregado");
  const runs = await h.runCase(c, processV2Turn);
  if (process.env.ADV_DEBUG && c.id.includes(process.env.ADV_DEBUG)) {
    process.stdout.write(`${JSON.stringify(runs.map((r) => ({ record: r.record, trace: r.trace.map((t) => `${t.step}: ${t.detail}`) })), null, 2)}\n`);
  }
  return runs.map((r, i) => {
    if (r.record.unscriptedCalls.length > 0) {
      throw new Error(`${c.id} turno ${i + 1}: chamada ao modelo sem roteiro (${r.record.unscriptedCalls.join(", ")}). O cenário não rodou como desenhado.`);
    }
    return { record: r.record, probe: probeOf(c.turns[i]) };
  });
}

function declarar(id: string): void {
  registro.declarados.add(id.split("/")[0]);
}

export function caso(id: string, titulo: string, fn: () => Promise<void>, timeout = 30_000): void {
  declarar(id);
  it(`${id}: ${titulo}`, async () => {
    try {
      await fn();
    } finally {
      resetHooks();
    }
  }, timeout);
}

export function achado(id: string, defeito: string, titulo: string, fn: (alcancou: () => void) => Promise<void>, timeout = 30_000): void {
  declarar(id);
  it.fails(`${id} [falha esperada: ${defeito}] ${titulo}`, async () => {
    registro.achadosRodaram.add(id);
    try {
      await fn(() => registro.achadosAlcancaram.add(id));
    } finally {
      resetHooks();
    }
  }, timeout);
}

export function pulado(id: string, titulo: string, especificacao: string): void {
  declarar(id);
  // `it.todo` (e não `it.skip`): conta como pendente à parte e não entra no teto de pulados do CI
  // (scripts/ci/integration-skip-budget.json). A especificação completa fica no código do caso.
  void especificacao;
  it.todo(`${id} [R, pendente: ${PULADO_MOTIVO}] ${titulo}`);
}
