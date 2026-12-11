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
  L.push(`- Publicação (ou rollback) em: ${r.publicado_em ?? "não se aplica"}${r.decorrido_min !== null ? `, decorridos ${r.decorrido_min} min` : ""}`);
  L.push(`- SHA esperado do backend: ${r.sha_esperado}. SHA esperado do frontend: ${r.sha_frontend_esperado ?? "não informado"}`);
  L.push("", `## Veredito: ${r.veredito.toUpperCase()}`, "");
  for (const m of r.motivos) L.push(`- ${m}`);

  L.push("", "## Gatilhos objetivos de rollback", "", "| Gatilho | Situação | Evidência | Alvo |", "|---|---|---|---|");
  for (const g of r.gatilhos_rollback) {
    const sit = g.situacao === true ? "**ATINGIDO**" : g.situacao === false ? "não atingido" : g.situacao === "pendente" ? "pendente" : "não avaliável";
    L.push(`| ${g.id}: ${celula(g.descricao)} | ${sit} | ${celula(g.evidencia)} | ${celula(g.alvo)} |`);
  }

  L.push("", "## As 11 verificações", "", "| Id | Verificação | Janela | Estado | Resumo |", "|---|---|---|---|---|");
  for (const v of r.verificacoes) L.push(`| ${v.id} | ${celula(v.titulo)} | ${v.janela}${v.janelaParcial ? " (parcial)" : ""} | ${ROTULO[v.estado]} | ${celula(v.resumo)} |`);

  L.push("", "## Serviços, workers e versões", "", ...tabelaServicos(r.servicos));

  if (r.pendencias_manuais.length) {
    L.push("", "## Pendências manuais (o script não consegue verificar)", "");
    for (const p of r.pendencias_manuais) L.push(`- ${p}`);
  }

  L.push("", "## Detalhe por verificação", "");
  for (const v of r.verificacoes.filter((x) => x.estado !== "nao_aplicavel")) L.push(...blocoVerificacao(v));
  L.push("---", "Somente leitura: SELECT pelo serviço crm_leitura e GET em endpoints públicos. Sem conteúdo de mensagem nem dado pessoal.", "");
  return L.join("\n");
}
