/**
 * Política aprovada pelo dono em 11/12/2026 para o veredito "voltar" e para os alarmes.
 * As frases abaixo são as palavras dele e aparecem em todo relatório.
 */
import type { DominioServico, Estado } from "./tipos";

export const FRASES_POLITICA = [
  "Rollback automático apenas para falhas técnicas inequívocas de publicação, com confirmação suficiente para evitar falsos positivos por falhas transitórias de monitoramento.",
  "Erros de IA e falhas de envio ficam inicialmente como alarmes para avaliação humana, com 14 dias de observação antes de fixarmos limites definitivos. Separe campanhas de atendimento e diferencie falhas de provedor de regressões da aplicação.",
];

export const OBSERVACAO_INICIO_PADRAO = "2026-12-11";
export const OBSERVACAO_DIAS = 14;
/** PROPOSTO: intervalo entre a primeira e a segunda leitura dos serviços (parâmetro --confirmar-apos-s). */
export const CONFIRMAR_APOS_S_PADRAO = 120;

export function fimDaObservacao(inicio: string): string {
  const d = new Date(`${inicio}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + OBSERVACAO_DIAS);
  return d.toISOString().slice(0, 10);
}

export const ROTULO_DOMINIO: Record<DominioServico, string> = {
  versao: "serviço obrigatório com versão diferente da esperada",
  sinal_de_vida: "serviço obrigatório sem sinal de vida",
  saude: "serviço em ciclo de quedas ou com saúde ruim",
};

/** Estados que são falha de monitoramento (a leitura em si falhou): nunca viram "voltar". */
export const ESTADOS_DE_MONITORAMENTO: readonly Estado[] = ["nao_verificavel", "erro"];
