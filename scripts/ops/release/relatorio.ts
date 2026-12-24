import type { Estado, ItemServico, RelatorioJson, Verificacao } from "./tipos";

const ROTULO: Record<Estado, string> = {
  ok: "ok",
  atencao: "atenção",
  alarme: "ALARME",
  referencia: "referência",
  nao_verificavel: "não verificável",
  erro: "ERRO",
  nao_aplicavel: "n/a",
};

const MODO: Record<RelatorioJson["modo"], string> = {
  "linha-de-base": "Linha de base (antes da publicação)",
  "pos-30min": "30 minutos depois da publicação",
  "pos-24h": "24 horas depois da publicação",
  "pos-rollback": "Depois de rollback",
};

const celula = (s: string | number | boolean | null | undefined) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

function detalhesTexto(d: Record<string, string | number | boolean | null>): string {
  return Object.entries(d)
    .map(([k, v]) => `${k}=${v === null ? "n/d" : v}`)
    .join(", ");
}

function blocoVerificacao(v: Verificacao): string[] {
  const out = [`### ${v.id}: ${v.titulo} (${v.correcao})`, "", `- Estado: **${ROTULO[v.estado]}**. ${v.resumo}.`, `- Janela: ${v.janela}${v.janelaParcial ? " (parcial: inclui período anterior)" : ""}.`, `- Limiar: ${v.limiar}`, `- Significado: ${v.significado}`];
  if (v.erro) out.push(`- Erro: ${v.erro}`);
  if (v.linhas.length) {
    out.push("", "| Chave | Valor | Linha de base | Estado | Detalhes |", "|---|---|---|---|---|");
    for (const l of v.linhas) {
      out.push(`| ${celula(l.chave)} | ${celula(l.valor)} | ${celula(l.base)} | ${ROTULO[l.estado]} | ${celula(detalhesTexto(l.detalhes))}${l.nota ? ` (${celula(l.nota)})` : ""} |`);
    }
  }
  out.push("");
  return out;
}

function tabelaServicos(itens: ItemServico[]): string[] {
  const out = ["| Serviço | Verificação | Estado | Detalhe |", "|---|---|---|---|"];
  for (const s of itens) out.push(`| ${celula(s.servico)} | ${celula(s.verificacao)} | ${ROTULO[s.estado]} | ${celula(s.detalhe)} |`);
  return out;
}

/** Relatório em Markdown. Só contém contagens, marcas md5 curtas, nomes de empresa e estados. */
export function paraMarkdown(r: RelatorioJson): string {
  const L: string[] = [];
  L.push(`# Verificação da publicação: ${MODO[r.modo]}`, "");
  L.push(`- Gerado em: ${r.gerado_em} (relógio do banco: ${r.momento_db ?? "indisponível"})`);
  L.push(`- Publicação (ou rollback) em: ${r.publicado_em ?? "não se aplica"}${r.decorrido_min !== null ? `, decorridos ${r.decorrido_min} min${r.decorrido_aproximado ? " (aproximação pelo relógio da máquina: relógio do banco indisponível)" : ""}` : ""}`);
  L.push(`- SHA esperado do backend: ${r.sha_esperado}. SHA esperado do frontend: ${r.sha_frontend_esperado ?? "não informado"}`);
  L.push("", `## Veredito: ${r.veredito.toUpperCase()}`, "");
  L.push(`> **${r.politica.aviso_voltar}**`, "");
  for (const a of r.alarmes_destacados ?? []) L.push(`> **ALARME: ${a}**`, "");
  for (const m of r.motivos) L.push(`- ${m}`);

  const p = r.politica;
  L.push("", "## Política de rollback e alarmes (aprovada pelo dono em 11/12/2026)", "");
  for (const f of p.frases) L.push(`> ${f}`, "");
  L.push(`- Modo dos gatilhos por métrica (G1 a G5): **${p.modo_metricas === "observacao" ? "OBSERVAÇÃO (padrão)" : "MODO ANTIGO: ROLLBACK POR MÉTRICA (parâmetro explícito, fora da política)"}**.`);
  if (p.modo_metricas === "observacao") L.push("- Neste modo nenhuma métrica dá VOLTAR: vira alarme para decisão de uma pessoa, e a ferramenta não tem nenhum caminho automático de VOLTAR (só SEGUIR e OBSERVAR).");
  L.push(`- Período de observação: ${p.observacao_inicio} a ${p.observacao_fim} (14 dias). Os limites de envio e de IA marcados PROPOSTO são revistos ao fim dele.`);
  L.push("", "## Alarmes para decisão de uma pessoa", "");
  if (!r.alarmes_humanos.length) L.push("Nenhum alarme por métrica (G1 a G5) neste momento.");
  else {
    L.push("Cada item abaixo exige decisão humana. O alvo é só uma SUGESTÃO, caso a pessoa decida voltar.", "", "| Alarme | Situação | Medido | Base | Alvo sugerido se a pessoa decidir voltar |", "|---|---|---|---|---|");
    for (const a of r.alarmes_humanos) L.push(`| ${a.id}: ${celula(a.rotulo)} | ${a.situacao === "atingido" ? "**ATINGIDO**" : "pendente (janela incompleta)"} | ${celula(a.medido)} | ${celula(a.base)} | ${celula(a.alvo)}${a.notaAlvo ? ` Atenção: ${celula(a.notaAlvo)}` : ""} |`);
  }

  L.push("", "## Gatilhos por métrica (G1 a G5)", "", "| Gatilho | Situação | Evidência | Alvo |", "|---|---|---|---|");
  for (const g of r.gatilhos_rollback) {
    const sit = g.situacao === true ? "**ATINGIDO**" : g.situacao === false ? "não atingido" : g.situacao === "pendente" ? "pendente" : "não avaliável";
    L.push(`| ${g.id}: ${celula(g.descricao)} | ${sit} | ${celula(g.evidencia)} | ${celula(g.alvo)} |`);
  }

  L.push("", "## As 11 verificações", "", "| Id | Verificação | Janela | Estado | Resumo |", "|---|---|---|---|---|");
  for (const v of r.verificacoes) L.push(`| ${v.id} | ${celula(v.titulo)} | ${v.janela}${v.janelaParcial ? " (parcial)" : ""} | ${ROTULO[v.estado]} | ${celula(v.resumo)} |`);

  L.push("", "## Serviços, workers e versões", "", ...tabelaServicos(r.servicos));

  if (r.limitacoes_observabilidade?.length) {
    L.push("", "## Limitações de observabilidade desta execução", "");
    L.push("Estas verificações NÃO puderam julgar por volume insuficiente nesta execução. Não é alarme, não é diagnóstico de queda e não altera o veredito: só diz o que esta execução não enxergou. Repetir mais tarde, em horário de maior movimento, ou com janela maior onde a opção existir (M4: --janela-m4).", "");
    L.push("| Verificação | Chave | Nota | De onde vem o N |", "|---|---|---|---|");
    for (const l of r.limitacoes_observabilidade) L.push(`| ${celula(l.verificacao)} | ${celula(l.chave)} | ${celula(l.nota)} | ${celula(l.base)} |`);
  }

  if (r.pendencias_manuais.length) {
    L.push("", "## Pendências manuais (o script não consegue verificar)", "");
    for (const p of r.pendencias_manuais) L.push(`- ${p}`);
  }

  L.push("", "## Detalhe por verificação", "");
  for (const v of r.verificacoes.filter((x) => x.estado !== "nao_aplicavel")) L.push(...blocoVerificacao(v));
  L.push("---", "Somente leitura: SELECT pelo serviço crm_leitura e GET em endpoints públicos. Sem conteúdo de mensagem nem dado pessoal.", "");
  return L.join("\n");
}
