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

export interface ItemServico {
  servico: string;
  verificacao: string;
  estado: Estado;
  detalhe: string;
  /** Quando true, "nao_verificavel" aqui impede o veredito "seguir". */
  bloqueiaSeguir?: boolean;
  detalhes?: Detalhes;
}

export interface RelatorioJson {
  versao_schema: 1;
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
  pendencias_manuais: string[];
  veredito: Veredito;
  motivos: string[];
}
