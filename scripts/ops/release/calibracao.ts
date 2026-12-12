/**
 * Modo "calibracao" (somente leitura): repete as regras de M3 (falha de envio) e M5 (erro da IA por classe) sobre os últimos
 * N dias, em janelas fixas de 30 min, e conta quantos alarmes cada regra teria dado por empresa e por dia.
 * Serve para fixar os limites ao fim dos 14 dias de observação. Mesmas proteções: conexão de leitura e lint de privacidade.
 * Conta o alarme de LINHA (cada janela de 30 min isolada), não o alarme sustentado em 60 min: superestima os alarmes humanos (G5, G3).
 * Aproximações (FATO do desenho): janela fixa alinhada ao relógio, não deslizante; a base de M3 é a taxa da empresa e
 * categoria em TODO o período (não os 7 dias anteriores); só as regras de taxa de erro e de falha de envio (sem queda de turnos).
 */
import { garantirLeitura, type Banco } from "./banco";
import { lintSql } from "./consultas";
import { CODIGOS_ERRO_IGNORADO, CODIGOS_ERRO_PREVISTO, CODIGOS_ERRO_PROVEDOR, M5_MIN_ERROS_ALARME, julgarErroIa, julgarFalhaEnvio, num, type CategoriaEnvio } from "./regras";

export const REGRAS_CALIBRACAO = ["atendimento", "campanhas_modelos", "provedor", "aplicacao"] as const;
export type RegraCalibracao = (typeof REGRAS_CALIBRACAO)[number];

const lista = (cs: readonly string[]) => cs.map((c) => `'${c}'`).join(", ");
const diaBrt = (coluna: string) => `(${coluna} AT TIME ZONE 'America/Sao_Paulo')::date`;

/** Envios por categoria, empresa, dia e janela de 30 min (só janelas com 5 ou mais falhas), com a taxa do período como base. */
export const SQL_CALIBRACAO_M3 = `WITH w AS (
  SELECT m."organizationId" AS org_id,
         CASE WHEN m."messageType" = 'template' THEN 'campanhas_modelos' ELSE 'atendimento' END AS categoria,
         ${diaBrt('m."createdAt"')} AS dia,
         floor(extract(epoch FROM m."createdAt") / 1800) AS janela,
         count(*) AS total,
         count(*) FILTER (WHERE m."sendStatus" = 'failed') AS falhas
  FROM messages m
  WHERE m.direction = 'out' AND m."createdAt" > now() - ((:'dias') || ' days')::interval
  GROUP BY 1, 2, 3, 4
), b AS (
  SELECT w.*, round(100.0 * sum(w.falhas) OVER (PARTITION BY w.org_id, w.categoria) / nullif(sum(w.total) OVER (PARTITION BY w.org_id, w.categoria), 0), 2) AS base_pct
  FROM w
)
SELECT o.name AS org, b.categoria, b.dia::text AS dia, b.total, b.falhas, b.base_pct
FROM b JOIN organizations o ON o.id = b.org_id
WHERE b.falhas >= 5
ORDER BY 1, 3`;

/** Turnos e erros por classe, por agente, empresa, dia e janela (só janelas com erro de provedor ou de aplicação suficiente). */
export const SQL_CALIBRACAO_M5 = `WITH w AS (
  SELECT t."organizationId" AS org_id,
         ${diaBrt('t."createdAt"')} AS dia,
         floor(extract(epoch FROM t."createdAt") / 1800) AS janela,
         count(*) AS turnos,
         count(*) FILTER (WHERE t.error IN (${lista(CODIGOS_ERRO_PROVEDOR)})) AS erros_provedor,
         count(*) FILTER (WHERE t.error IS NOT NULL AND t.error NOT IN (${lista([...CODIGOS_ERRO_PREVISTO, ...CODIGOS_ERRO_PROVEDOR, ...CODIGOS_ERRO_IGNORADO])})) AS erros_aplicacao
  FROM ai_simple_turn_logs t
  WHERE t."createdAt" > now() - ((:'dias') || ' days')::interval
  GROUP BY t."organizationId", t."agentId", 2, 3
)
SELECT o.name AS org, w.dia::text AS dia, w.turnos, w.erros_provedor, w.erros_aplicacao
FROM w JOIN organizations o ON o.id = w.org_id
WHERE w.erros_provedor >= ${M5_MIN_ERROS_ALARME} OR w.erros_aplicacao >= ${M5_MIN_ERROS_ALARME}
ORDER BY 1, 2`;

export type ContagemCalibracao = Record<string, Record<string, Record<RegraCalibracao, number>>>;

export interface ResultadoCalibracao {
  dias: number;
  /** empresa -> dia -> regra -> alarmes que a regra teria dado (janelas de 30 min). */
  alarmes: ContagemCalibracao;
}

export async function calibrar(banco: Banco, dias: number): Promise<ResultadoCalibracao> {
  if (!Number.isInteger(dias) || dias < 1 || dias > 60) throw new Error("--dias deve ser um inteiro de 1 a 60");
  await garantirLeitura(banco);
  const violacoes = [SQL_CALIBRACAO_M3, SQL_CALIBRACAO_M5].flatMap((q) => lintSql(q));
  if (violacoes.length) throw new Error(`consultas de calibração fora das regras de privacidade/leitura: ${violacoes.join("; ")}`);
  const vars = { dias: String(dias) };
  const alarmes: ContagemCalibracao = {};
  const somar = (org: string, dia: string, regra: RegraCalibracao) => {
    alarmes[org] ??= {};
    alarmes[org][dia] ??= { atendimento: 0, campanhas_modelos: 0, provedor: 0, aplicacao: 0 };
    alarmes[org][dia][regra]++;
  };
  for (const r of await banco.consultar(SQL_CALIBRACAO_M3, vars)) {
    const categoria: CategoriaEnvio = r.categoria === "campanhas_modelos" ? "campanhas_modelos" : "atendimento";
    const falhas = num(r.falhas) ?? 0;
    const total = num(r.total) ?? 0;
    const pct = total > 0 ? Math.round((10000 * falhas) / total) / 100 : null;
    if (julgarFalhaEnvio(categoria, falhas, total, pct, num(r.base_pct)) === "alarme") somar(String(r.org), String(r.dia), categoria);
  }
  for (const r of await banco.consultar(SQL_CALIBRACAO_M5, vars)) {
    const turnos = num(r.turnos) ?? 0;
    if (julgarErroIa(num(r.erros_provedor) ?? 0, turnos) === "alarme") somar(String(r.org), String(r.dia), "provedor");
    if (julgarErroIa(num(r.erros_aplicacao) ?? 0, turnos) === "alarme") somar(String(r.org), String(r.dia), "aplicacao");
  }
  return { dias, alarmes };
}

const COLUNA: Record<RegraCalibracao, string> = { atendimento: "Envio: atendimento", campanhas_modelos: "Envio: campanhas e modelos", provedor: "IA: falha do provedor", aplicacao: "IA: regressão da aplicação" };

export function calibracaoParaMarkdown(r: ResultadoCalibracao): string {
  const L = [`# Calibração (somente leitura): alarmes que as regras de M3 e M5 teriam dado em ${r.dias} dia(s)`, ""];
  L.push("Janelas fixas de 30 min. Cada célula é o número de janelas de 30 min em alarme de LINHA (a regra de cada janela isolada), e NÃO o alarme sustentado por 60 min que gera o alarme humano (G5 e G3 pedem a mesma condição na janela de 60 min). Por isso a contagem superestima os alarmes humanos reais. Limites PROPOSTOS: servem para fixar os definitivos ao fim dos 14 dias de observação. Aproximações: base de M3 = taxa do período inteiro (não os 7 dias anteriores); só as regras de taxa (sem queda de turnos); IA conta por agente.", "");
  const orgs = Object.keys(r.alarmes).sort();
  if (!orgs.length) L.push("Nenhum alarme no período.");
  for (const org of orgs) {
    const dias = Object.keys(r.alarmes[org]).sort();
    const tot: Record<RegraCalibracao, number> = { atendimento: 0, campanhas_modelos: 0, provedor: 0, aplicacao: 0 };
    L.push(`## ${org}`, "", `| Dia | ${REGRAS_CALIBRACAO.map((x) => COLUNA[x]).join(" | ")} |`, `|---|${REGRAS_CALIBRACAO.map(() => "---").join("|")}|`);
    for (const d of dias) {
      for (const x of REGRAS_CALIBRACAO) tot[x] += r.alarmes[org][d][x];
      L.push(`| ${d} | ${REGRAS_CALIBRACAO.map((x) => r.alarmes[org][d][x]).join(" | ")} |`);
    }
    L.push(`| **Total** | ${REGRAS_CALIBRACAO.map((x) => `**${tot[x]}**`).join(" | ")} |`, "");
  }
  return L.join("\n");
}
