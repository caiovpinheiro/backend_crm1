/**
 * Cobertura do corpus sobre os tipos de decisão observados em produção (E1.0).
 *
 * Métrica do plano: decisões cobertas pelo corpus sobre tipos de decisão
 * observados em produção. Fonte do denominador: `producao-30d.json`
 * (agregados do log de turno, 30 dias). Fonte do numerador: os registros de
 * referência em `golden/` (o que o corpus de fato exercita, não o que os
 * casos dizem cobrir).
 *
 * Cada dimensão conta tipos (quantos tipos observados aparecem no corpus) e
 * volume (que fração dos turnos de produção cai num tipo coberto).
 *
 * Mapeamento que não é um para um:
 * - executedAction "handoff": em produção o log grava a transferência como
 *   ação executada; no corpus ela é a transferência por regra ou pelo modelo
 *   (o motor não a entrega ao executor).
 * - handoffCause "(sem causa)": transferência sem fato de causa.
 * - themeMethod "(sem fato)": turno que termina antes da escolha de assunto.
 */

import type { DecisionRecord } from "./contract";

export type ProductionAggregates = {
  turnos: number;
  dimensoes: Record<string, Record<string, number>>;
};

export type DimensionCoverage = {
  dimension: string;
  observedTypes: number;
  coveredTypes: number;
  volume: number;
  coveredVolume: number;
  missing: Array<{ type: string; count: number }>;
};

/** Tipos que o corpus exercita, por dimensão. */
export function corpusTypes(records: DecisionRecord[]): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  const add = (dim: string, type: string | null | undefined) => {
    if (type === null || type === undefined) return;
    (out[dim] ??= new Set()).add(type);
  };
  for (const r of records) {
    if (r.handoff) add("handoffCause", r.handoff.cause ?? "(sem causa)");
    for (const a of r.executedActions) add("executedAction", a);
    if (r.handoff && (r.handoff.cause === "rule" || r.handoff.cause === "model")) add("executedAction", "handoff");
    for (const a of r.discardedActions) add("discardedAction", a);
    const theme = r.facts.theme as { method?: string } | undefined;
    add("themeMethod", theme?.method ?? "(sem fato)");
    add("stage", r.stage);
    const send = r.facts.send as { reason?: string | null } | undefined;
    add("sendBlocked", send?.reason ?? null);
    const v = r.facts.verification as { forcedHandoff?: boolean; rewritten?: boolean } | undefined;
    if (v) add("verification", v.forcedHandoff ? "forcedHandoff" : "rewritten");
    for (const t of r.tools) add("tool", t);
    add("outcome", r.outcome);
    add("appliedRule", r.appliedRuleId ? "true" : "false");
  }
  return out;
}

export function computeCoverage(records: DecisionRecord[], prod: ProductionAggregates): DimensionCoverage[] {
  const types = corpusTypes(records);
  return Object.entries(prod.dimensoes).map(([dimension, counts]) => {
    const covered = types[dimension] ?? new Set<string>();
    const entries = Object.entries(counts);
    const missing = entries.filter(([t]) => !covered.has(t)).map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count);
    const volume = entries.reduce((s, [, n]) => s + n, 0);
    return {
      dimension,
      observedTypes: entries.length,
      coveredTypes: entries.length - missing.length,
      volume,
      coveredVolume: volume - missing.reduce((s, m) => s + m.count, 0),
      missing,
    };
  });
}

/**
 * Unidade de contagem de cada dimensão (o denominador do volume). Nenhum tipo
 * observado é excluído: tipo sem caso conta no denominador e não no numerador.
 */
export const DIMENSION_UNITS: Record<string, string> = {
  handoffCause: "turnos transferidos",
  executedAction: "ações executadas",
  discardedAction: "ações descartadas",
  themeMethod: "turnos",
  stage: "turnos",
  sendBlocked: "envios barrados",
  verification: "turnos com verificação",
  tool: "chamadas de ferramenta",
  outcome: "turnos",
  appliedRule: "turnos",
};

/** Percentual com 3 casas, sem arredondar para cima: 99,9996% nunca vira 100%. */
export function pct(a: number, b: number): string {
  if (b === 0) return "—";
  const v = Math.floor((100_000 * a) / b) / 1000;
  return `${v.toFixed(3).replace(".", ",")}%`;
}

export function formatCoverage(rows: DimensionCoverage[]): string {
  const lines = [
    "| Dimensão | Unidade | Tipos cobertos / observados | Volume coberto / total | % do volume | Tipos sem caso (ocorrências) |",
    "|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    lines.push(`| ${r.dimension} | ${DIMENSION_UNITS[r.dimension] ?? "?"} | ${r.coveredTypes}/${r.observedTypes} | ${r.coveredVolume}/${r.volume} | ${pct(r.coveredVolume, r.volume)} | ${r.missing.map((m) => `${m.type} (${m.count})`).join(", ") || "—"} |`);
  }
  const types = rows.reduce((s, r) => s + r.observedTypes, 0);
  const covered = rows.reduce((s, r) => s + r.coveredTypes, 0);
  lines.push(`| **Total de tipos** | | **${covered}/${types}** | | **${pct(covered, types)} dos tipos** | |`);
  return lines.join("\n");
}
