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

/**
 * Verificação (ou linha dela) que NÃO pôde julgar por volume insuficiente (ex.: queda com base abaixo do mínimo). Não é alarme, não é
 * diagnóstico e não muda estado nem veredito: só deixa explícito o que esta execução não conseguiu enxergar.
 */
export interface LimitacaoObservabilidade {
  verificacao: string;
  chave: string;
  /** Texto padronizado: "volume insuficiente para julgar queda: N na janela, mínimo M". */
  nota: string;
  n: number;
  minimo: number;
  /** De onde vem o N (ex.: "mesma janela da semana passada"). */
  base: string;
}

export interface Avaliacao {
  linhas: Linha[];
  resumo: string;
  gatilhos: GatilhoHit[];
  /** Linhas que não puderam ser julgadas por volume (só texto: o estado da linha não muda por causa delas). */
  limitacoes?: LimitacaoObservabilidade[];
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
  /** Alarme em destaque quando a verificação está em alarme, falhou ou não é verificável: nomeia o id e diz o que conferir. */
  alarmeDestacado?: string;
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
   * sem atividade). O serviço fica "não verificável" e nenhuma declaração digitada o tira daí: só medição. Nunca vale para uma
   * medição que foi tentada e falhou (timeout, HTTP, corpo ilegível), nem para medição boa ou ruim.
   */
  semMedicao?: boolean;
  /** O que falta medir para este item sair de "não verificável" (aparece nas pendências manuais). */
  faltaMedir?: string;
  /** true quando a medição foi TENTADA e a leitura falhou (falha de monitoramento): nunca "seguir". */
  falhaDeLeitura?: boolean;
  /** Alarme destacado para uma pessoa olhar agora (ex.: "API não respondeu: verificar agora"). Aparece no topo do relatório. */
  alarmeDestacado?: string;
  /**
   * true quando o item carrega uma declaração de pessoa (arquivo). É só ANOTAÇÃO ("declarado por pessoa: não é prova medida"): uma
   * declaração digitada nunca é a origem do estado do item, em nenhum sentido.
   */
  declaradoPorPessoa?: boolean;
  /** true quando o item recebeu um ciclo de quedas DECLARADO por pessoa (vira alarme em destaque, sem mudar o estado; a linha de base o guarda para comparação). */
  cicloDeclarado?: boolean;
  detalhes?: Detalhes;
  /** O que esta leitura mede. */
  dominio?: DominioServico;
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

export interface PoliticaRelatorio {
  modo_metricas: ModoMetricas;
  /**
   * false no modo padrão: a ferramenta NÃO tem nenhum caminho automático de "voltar" (só "seguir" e "observar", com alarmes em
   * destaque). true só no modo antigo explícito por métrica, que não está autorizado durante os 14 dias de observação.
   */
  voltar_automatico: boolean;
  /** Frase que diz isso com todas as letras e a evolução prevista (frente #423). Aparece no topo do relatório. */
  aviso_voltar: string;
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
  /**
   * true quando o relógio do banco não pôde ser lido e `decorrido_min` foi calculado pelo relógio da MÁQUINA (aproximação, sempre
   * acompanhada de alarme em destaque e de veredito "observar").
   */
  decorrido_aproximado: boolean;
  sha_esperado: string;
  sha_frontend_esperado: string | null;
  verificacoes: Verificacao[];
  servicos: ItemServico[];
  gatilhos_rollback: GatilhoRollback[];
  politica: PoliticaRelatorio;
  alarmes_humanos: AlarmeHumano[];
  /** Alarmes destacados de leitura que falhou (ex.: "API não respondeu: verificar agora"). Vazio quando não há. */
  alarmes_destacados: string[];
  pendencias_manuais: string[];
  /**
   * Verificações que não puderam julgar por volume insuficiente nesta execução. Só aparece quando há item; nunca altera o veredito.
   */
  limitacoes_observabilidade?: LimitacaoObservabilidade[];
  veredito: Veredito;
  motivos: string[];
}
