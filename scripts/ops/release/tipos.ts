/** Tipos compartilhados da verificação automatizada da publicação (somente leitura). */

export type Modo = "linha-de-base" | "pos-30min" | "pos-24h" | "pos-rollback";

export const MODOS: readonly Modo[] = ["linha-de-base", "pos-30min", "pos-24h", "pos-rollback"];

/**
 * ok / atencao / alarme: resultado contra o limiar.
 * referencia: valor registrado sem julgamento (esperado diferente de zero neste momento).
 * nao_verificavel: não há como medir (sem permissão ou sem sinal). NUNCA vira "ok".
 * erro: a consulta ou a chamada falhou por outro motivo. NUNCA vira "ok".
 * nao_aplicavel: a verificação não faz parte deste modo.
 */
export type Estado = "ok" | "atencao" | "alarme" | "referencia" | "nao_verificavel" | "erro" | "nao_aplicavel";

export type Veredito = "seguir" | "observar" | "voltar";

export type Row = Record<string, unknown>;

export type Detalhes = Record<string, string | number | boolean | null>;

export interface Linha {
  /** Chave estável da linha (org, org|agente...). Usada para comparar com a linha de base. */
  chave: string;
  /** Valor principal da linha (número que o limiar julga). */
  valor: number | null;
  estado: Estado;
  limiar: string;
  /** Valor da mesma linha na linha de base gravada, se houver. */
  base: number | null;
  nota?: string;
  detalhes: Detalhes;
}

export type GatilhoId = "G1" | "G2" | "G3" | "G4" | "G5";

export interface GatilhoHit {
  id: GatilhoId;
  evidencia: string;
  /** Minutos mínimos desde a publicação para o gatilho valer (janela completa). */
  exigeMin: number;
  /** Subtipo do alarme (ex.: "atendimento", "falha do provedor"). */
  rotulo?: string;
  /** Número medido e base, em texto, para a lista de alarmes de decisão humana. */
  medido?: string;
  base?: string;
  /** Observação sobre o alvo sugerido (ex.: voltar não resolve falha do provedor). */
  notaAlvo?: string;
}

export interface Avaliacao {
  linhas: Linha[];
  resumo: string;
  gatilhos: GatilhoHit[];
}

export interface CtxRegra {
  modo: Modo;
  /** Minutos desde a publicação (ou do rollback), pelo relógio do banco. Null na linha de base. */
  decorridoMin: number | null;
  /** Valor da linha de base gravada para (id da consulta, chave), se houver. */
  baseline: (id: string, chave: string) => number | null;
  /** Só no pos-rollback: o alvo da volta mantém o #407. */
  alvoMantem407?: boolean;
  /** Minutos da janela efetiva da consulta que está sendo avaliada (G2 só vale com a janela completa). */
  janelaMin?: number | null;
}

export interface Consulta {
  id: string;
  arquivo: string;
  titulo: string;
  correcao: string;
  janelaPadrao: string;
  significado: string;
  limiar: string;
  privacidade: string;
  sql: string;
}

export interface Verificacao {
  id: string;
  titulo: string;
  correcao: string;
  janela: string;
  /** Minutos da janela (para saber se ela já cobre só o período depois da publicação). */
  janelaMin: number | null;
  janelaParcial: boolean;
  estado: Estado;
  resumo: string;
  limiar: string;
  significado: string;
  linhas: Linha[];
  erro?: string;
}

export interface GatilhoRollback {
  id: GatilhoId;
  descricao: string;
  alvo: string;
  /** true atingido, false não atingido, "pendente" sem janela completa, "nao_avaliavel" sem dado. */
  situacao: boolean | "pendente" | "nao_avaliavel";
  evidencia: string;
}

/** Domínio da leitura de um serviço: versão declarada, sinal de vida ou saúde. */
export type DominioServico = "versao" | "sinal_de_vida" | "saude";

export interface ItemServico {
  servico: string;
  verificacao: string;
  estado: Estado;
  detalhe: string;
  /** Quando true, "nao_verificavel" aqui impede o veredito "seguir". */
  bloqueiaSeguir?: boolean;
  /**
   * true quando NÃO existe medição automática possível para este serviço (sem endpoint, sem permissão de leitura, sinal indireto
   * sem atividade). Só nesse caso uma declaração de saúde de pessoa pode trocar "nao_verificavel" por ok. Nunca vale para uma
   * medição que foi tentada e falhou (timeout, HTTP, corpo ilegível), nem para medição boa ou ruim.
   */
  semMedicao?: boolean;
  /** true quando a medição foi TENTADA e a leitura falhou (falha de monitoramento): nunca "voltar" e nunca "seguir". */
  falhaDeLeitura?: boolean;
  /** Alarme destacado para uma pessoa olhar agora (ex.: "API não respondeu: verificar agora"). Aparece no topo do relatório. */
  alarmeDestacado?: string;
  /** true quando o estado ok veio de declaração de pessoa (arquivo), não de medição. */
  declaradoPorPessoa?: boolean;
  detalhes?: Detalhes;
  /** O que esta leitura mede. A identidade da falha técnica é servico + dominio. */
  dominio?: DominioServico;
  /**
   * true só quando o estado "alarme" é uma FALHA TÉCNICA INEQUÍVOCA DE PUBLICAÇÃO, com PROVA POSITIVA, DATADA, POSTERIOR ao início
   * da publicação (menos a tolerância) e ATRIBUÍVEL a ela:
   * - SHA válido e diferente do esperado, com data de boot legível, com fuso, não no futuro e posterior ao limite;
   * - 100 ou mais eventos da Meta recebidos DEPOIS do limite sem processar, nenhum processado entre os recebidos em 20 min, e a API
   *   saudável na mesma leitura;
   * - /api/health "degraded" identificado como BANCO apenas, com a ferramenta alcançando o banco na mesma leitura;
   * - ciclo de quedas declarado em serviço do backend, com data de evidência nas mesmas condições do SHA.
   * Nunca são técnicos: falha de monitoramento, zero atividade sozinho, saídas do robô pendentes, revisão do frontend, chave que não
   * é serviço do backend, "draining", "degraded" por Redis ou sem causa, fila da Meta anterior à publicação ou com worker
   * processando, e qualquer data ausente, sem fuso, ilegível, no futuro ou anterior ao limite.
   */
  tecnica?: boolean;
}

/** Modo dos gatilhos por métrica (G1 a G5). "observacao" é o padrão da política de 11/12/2026. */
export type ModoMetricas = "observacao" | "rollback-por-metrica";

export interface AlarmeHumano {
  id: GatilhoId;
  rotulo: string;
  situacao: "atingido" | "pendente";
  medido: string;
  base: string;
  /** Alvo sugerido SE a pessoa decidir voltar. */
  alvo: string;
  notaAlvo?: string;
}

export interface FalhaTecnicaConfirmacao {
  servico: string;
  dominio: DominioServico;
  detalhe: string;
  /** true quando a prova é DECLARADA por pessoa (arquivo de declarações), não medida: a segunda leitura relê o arquivo. */
  declarada?: boolean;
}

export interface Confirmacao {
  intervalo_s: number;
  primeira_leitura: FalhaTecnicaConfirmacao[];
  confirmadas: FalhaTecnicaConfirmacao[];
  nao_confirmadas: Array<FalhaTecnicaConfirmacao & { motivo: string }>;
}

export interface PoliticaRelatorio {
  modo_metricas: ModoMetricas;
  observacao_inicio: string;
  observacao_fim: string;
  frases: string[];
}

export interface RelatorioJson {
  versao_schema: 2;
  modo: Modo;
  gerado_em: string;
  momento_db: string | null;
  publicado_em: string | null;
  decorrido_min: number | null;
  sha_esperado: string;
  sha_frontend_esperado: string | null;
  verificacoes: Verificacao[];
  servicos: ItemServico[];
  gatilhos_rollback: GatilhoRollback[];
  politica: PoliticaRelatorio;
  alarmes_humanos: AlarmeHumano[];
  /** Alarmes destacados de leitura que falhou (ex.: "API não respondeu: verificar agora"). Vazio quando não há. */
  alarmes_destacados: string[];
  /** Leitura repetida dos serviços quando a primeira indicou falha técnica; null se não houve falha técnica. */
  confirmacao: Confirmacao | null;
  pendencias_manuais: string[];
  veredito: Veredito;
  motivos: string[];
}
