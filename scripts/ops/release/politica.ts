/**
 * Política aprovada pelo dono em 11/12/2026 para o veredito "voltar" e para os alarmes.
 * As frases abaixo são as palavras dele e aparecem em todo relatório.
 */
export const FRASES_POLITICA = [
  "Rollback automático apenas para falhas técnicas inequívocas de publicação, com confirmação suficiente para evitar falsos positivos por falhas transitórias de monitoramento.",
  "Erros de IA e falhas de envio ficam inicialmente como alarmes para avaliação humana, com 14 dias de observação antes de fixarmos limites definitivos. Separe campanhas de atendimento e diferencie falhas de provedor de regressões da aplicação.",
];

export const OBSERVACAO_INICIO_PADRAO = "2026-12-11";
export const OBSERVACAO_DIAS = 14;

export function fimDaObservacao(inicio: string): string {
  const d = new Date(`${inicio}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + OBSERVACAO_DIAS);
  return d.toISOString().slice(0, 10);
}

/**
 * Decisão do dono (11/12/2026): "Não aceito declarações manuais como prova suficiente para recomendar rollback" e, se a atribuição à
 * publicação não for inequívoca, o alarme em destaque substitui a recomendação automática de rollback. Quinta conferência: a fila da Meta
 * (worker parado OU Redis) e o banco (`degraded`) também não são atribuíveis sem ambiguidade. Resultado: no modo padrão NÃO existe
 * nenhum caminho automático de "voltar". Aparece no topo do relatório, no JSON, na saída de erro da linha de comando, no runbook e no PR.
 */
export const AVISO_SEM_VOLTAR_AUTOMATICO =
  'NESTE MODO A FERRAMENTA NÃO TEM NENHUM CAMINHO AUTOMÁTICO DE "VOLTAR": o veredito só pode ser SEGUIR ou OBSERVAR, e tudo que antes seria motivo de voltar sai como ALARME EM DESTAQUE para uma pessoa decidir. Evolução prevista (NÃO implementada): a recomendação automática volta quando houver prova medida de versão e de sinal de vida por serviço (frente #423).';

/** Modo antigo explícito por métrica: existe, mas não está autorizado durante os 14 dias de observação. */
export const AVISO_MODO_ANTIGO =
  'MODO ANTIGO POR MÉTRICA (--gatilhos-metricas rollback-por-metrica): NÃO AUTORIZADO durante os 14 dias de observação (política de 11/12/2026). Só neste modo um gatilho G1 a G5 atingido dá "voltar"; fora dele a ferramenta não tem nenhum caminho automático de "voltar". Evolução prevista (NÃO implementada): a recomendação automática volta quando houver prova medida de versão e de sinal de vida por serviço (frente #423).';
