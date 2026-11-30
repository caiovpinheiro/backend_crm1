/**
 * Contrato de um caso do corpus de regressão determinística (E1.0).
 *
 * Um caso é um atendimento sintético: configuração de agente fictícia,
 * cadastro fictício, histórico, estado inicial e um ou mais turnos. Em cada
 * turno o modelo de linguagem é substituído por respostas roteirizadas
 * (`llm`), e o executor compara só decisões determinísticas: resultado do
 * turno, ações executadas e descartadas, ferramentas consultadas,
 * transferência (causa e destino), guardas acionadas, etapa e dono da
 * conversa, regra e assunto aplicados, chamadas ao modelo. O texto da
 * resposta nunca é comparado.
 *
 * Nenhum dado pessoal: nomes, telefones e textos são inventados para o
 * corpus (ver `privacy.test.ts`, que barra padrões de telefone, e-mail e
 * documento).
 *
 * O contrato em prosa, com as decisões e limitações, está no README.md.
 */

import { z } from "zod";

/** Operações com tráfego que o corpus precisa cobrir (seção E1.0 do plano). */
export const OPERATIONS = ["sac", "triagem", "recepcao", "retencao", "comercial"] as const;
export type CorpusOperation = (typeof OPERATIONS)[number];

/**
 * Tipos de chamada ao modelo que o LLM simulado reconhece, pela instrução de
 * sistema que o motor manda (ver `classifyModelCall`).
 * - principal: a resposta do turno (com ou sem ferramentas);
 * - resposta_final: pedido da resposta depois de o modelo parar nas consultas;
 * - revisao: reescrita pedida por uma verificação ("# REVISÃO");
 * - normalizacao: conversão de texto livre em JSON ("# NORMALIZAÇÃO FINAL");
 * - checagem: conferência de afirmações contra as fontes;
 * - consultas: reformulação da pergunta em consultas de busca;
 * - outra: qualquer chamada que o classificador não conhece.
 */
export const MODEL_CALL_KINDS = ["principal", "resposta_final", "revisao", "normalizacao", "checagem", "consultas", "outra"] as const;
export type ModelCallKind = (typeof MODEL_CALL_KINDS)[number];

const toolCallSchema = z.object({
  toolName: z.string().min(1),
  args: z.unknown().optional(),
  result: z.unknown().optional(),
});

/**
 * Uma resposta roteirizada do modelo. `output` é mesclado sobre a saída
 * neutra (sem transferência, sem ações) e vira o JSON que o modelo
 * "escreveu". `text` manda o texto cru (para testar JSON inválido ou texto
 * livre). `error` faz a chamada falhar com essa mensagem.
 */
export const scriptedResponseSchema = z
  .object({
    output: z.record(z.string(), z.unknown()).optional(),
    text: z.string().optional(),
    toolCalls: z.array(toolCallSchema).optional(),
    finishReason: z.string().optional(),
    error: z.string().optional(),
  })
  .refine((r) => [r.output, r.text, r.error].filter((x) => x !== undefined).length <= 1, {
    message: "use só um de output, text ou error",
  });
export type ScriptedResponse = z.infer<typeof scriptedResponseSchema>;

const llmScriptSchema = z
  .object({
    principal: z.array(scriptedResponseSchema).optional(),
    resposta_final: z.array(scriptedResponseSchema).optional(),
    revisao: z.array(scriptedResponseSchema).optional(),
    normalizacao: z.array(scriptedResponseSchema).optional(),
    checagem: z.array(scriptedResponseSchema).optional(),
    consultas: z.array(scriptedResponseSchema).optional(),
    outra: z.array(scriptedResponseSchema).optional(),
  })
  .strict();
export type LlmScript = z.infer<typeof llmScriptSchema>;

const listCheckSchema = z.object({
  includes: z.array(z.string()).optional(),
  excludes: z.array(z.string()).optional(),
}).strict();

/**
 * Asserções declaradas do turno. Todas opcionais: o que não está declarado
 * continua protegido pelo registro de referência (`golden/`).
 */
export const turnExpectSchema = z
  .object({
    /**
     * Obrigatório em todo turno: reply (respondeu e seguiu), handoff
     * (transferiu), close (encerrou), silent (não respondeu), error (falhou).
     * Sem ele a regravação da referência poderia abençoar uma mudança de
     * resultado sem ninguém declarar.
     */
    outcome: z.enum(["reply", "handoff", "close", "silent", "error"]),
    handoff: z
      .union([
        z.boolean(),
        z.object({
          cause: z.string().optional(),
          destination: z.object({ type: z.string(), id: z.string().optional() }).optional(),
        }).strict(),
      ])
      .optional(),
    closed: z.boolean().optional(),
    /** Tipos das ações entregues ao executor, na ordem. */
    executedActions: z.array(z.string()).optional(),
    /** Tipos das ações que o motor descartou, na ordem. */
    discardedActions: z.array(z.string()).optional(),
    /** Ferramentas de consulta usadas no turno, na ordem. */
    tools: z.array(z.string()).optional(),
    /** Ferramentas que o motor oferece ao modelo (incluídas/excluídas). */
    offeredTools: listCheckSchema.optional(),
    /** Guardas: cada item casa com a categoria ("verificação") ou com um trecho da assinatura. */
    guards: listCheckSchema.optional(),
    /** Categorias do rastro do turno ("regra", "transferência"…). */
    steps: listCheckSchema.optional(),
    stage: z.enum(["idle", "confirming", "identifying", "active", "closed"]).optional(),
    owner: z.enum(["pessoa", "automation", "agente", "ninguem"]).optional(),
    appliedRuleId: z.string().nullable().optional(),
    themeId: z.string().nullable().optional(),
    /** Sequência exata dos tipos de chamada ao modelo. */
    modelCalls: z.array(z.enum(MODEL_CALL_KINDS)).optional(),
  })
  .strict();
export type TurnExpect = z.infer<typeof turnExpectSchema>;

export const turnSchema = z
  .object({
    message: z.string(),
    messageType: z.string().optional(),
    llm: llmScriptSchema.optional(),
    /** Envio ao canal barrado com este motivo (ex.: "assignee_changed"). */
    sendFailure: z.string().optional(),
    /** Ações que o executor devolve com falha, por tipo. */
    failingActions: z.array(z.string()).optional(),
    expect: turnExpectSchema,
  })
  .strict();
export type CorpusTurn = z.infer<typeof turnSchema>;

const historyItemSchema = z
  .object({
    from: z.enum(["cliente", "agente", "pessoa"]),
    text: z.string(),
    type: z.string().optional(),
    /** Minutos antes do "agora" do caso. */
    minutesAgo: z.number().nonnegative(),
  })
  .strict();

export const corpusCaseSchema = z
  .object({
    /** Identificador estável; prefixo = operação. Vira o nome do arquivo de referência. */
    id: z.string().regex(/^[a-z]+-\d{3}-[a-z0-9-]+$/),
    operation: z.enum(OPERATIONS),
    /** Nome fictício do agente: agrupa o relatório de diferenças. */
    agent: z.string().min(1),
    title: z.string().min(1),
    /** Tipos de decisão que o caso exercita (ver README, "Cobertura"). */
    covers: z.array(z.string().min(1)).min(1),
    /**
     * Defeito conhecido que o caso registra sem corrigir (o corpus não muda o
     * motor). A referência guarda o comportamento atual; quando o defeito for
     * corrigido, a diferença aparece e o campo sai junto com a correção.
     */
    knownDefect: z.object({ id: z.string().min(1), description: z.string().min(1), removeWhen: z.string().min(1) }).strict().optional(),
    /** Instante do caso (ISO com fuso). Padrão: quarta-feira, horário comercial. */
    now: z.string().optional(),
    /** Configuração do agente (`simpleConfig`), parcial: o motor normaliza. */
    agentConfig: z.record(z.string(), z.unknown()),
    agentActive: z.boolean().optional(),
    /** Liga/desliga o atendimento por IA da organização (padrão: ligado). */
    aiAttendanceEnabled: z.boolean().optional(),
    crm: z
      .object({
        contact: z.record(z.string(), z.unknown()).nullable(),
        deals: z.array(z.record(z.string(), z.unknown())).default([]),
        selectedDealId: z.string().nullable().optional(),
      })
      .strict(),
    conversation: z
      .object({
        channel: z.string().optional(),
        /** Telefone fictício (prefixo de teste 5500). */
        phone: z.string().optional(),
        status: z.string().optional(),
      })
      .strict()
      .optional(),
    /** Estado do atendimento antes do primeiro turno; ausente = primeiro contato. */
    state: z
      .object({
        stage: z.enum(["idle", "confirming", "identifying", "active", "closed"]),
        owner: z.enum(["pessoa", "automation", "agente", "ninguem"]).default("agente"),
        themeId: z.string().nullable().optional(),
        counters: z.record(z.string(), z.unknown()).optional(),
        entryConfirmationPending: z.boolean().optional(),
        postCloseMinutesLeft: z.number().optional(),
        closeReason: z.string().nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    history: z.array(historyItemSchema).default([]),
    /** Resultados das buscas (base de conhecimento, produtos) que as ferramentas devolvem. */
    fixtures: z
      .object({
        knowledge: z.array(z.record(z.string(), z.unknown())).optional(),
        products: z.array(z.record(z.string(), z.unknown())).optional(),
      })
      .strict()
      .optional(),
    turns: z.array(turnSchema).min(1),
  })
  .strict();
export type CorpusCase = z.infer<typeof corpusCaseSchema>;

/**
 * Registro de decisão de um turno: o que o executor compara com a
 * referência. Só campos determinísticos; nenhum texto de resposta.
 */
export type DecisionRecord = {
  outcome: "reply" | "handoff" | "close" | "silent" | "error";
  /** Mensagens enviadas ao cliente no turno, pelo envio de texto e pelo executor de ações (conta, não texto). */
  sentMessages: number;
  handoff: null | { cause: string | null; destination: { type: string; id: string | null } | null };
  closed: boolean;
  error: string | null;
  executedActions: string[];
  discardedActions: string[];
  /** Ações com os parâmetros de configuração (ids, etapa, etiqueta, campo, destino, nº de opções); nunca valores livres. */
  actionDetails: { executed: string[]; discarded: string[] };
  /** Ferramentas que o modelo usou (do roteiro: mostram a reação do motor ao uso, não a escolha). */
  tools: string[];
  /** Ferramentas que o motor ofereceu ao modelo na chamada principal (decisão do motor); null se não houve chamada. */
  offeredTools: string[] | null;
  /** Buscas feitas pelo próprio motor, com argumentos estruturais (documentos, limite, similaridade). */
  lookups: string[];
  /** "categoria: assinatura" de cada passo de guarda, na ordem. */
  guards: string[];
  /** Categorias do rastro, na ordem, sem repetição consecutiva. */
  steps: string[];
  stage: string | null;
  owner: string | null;
  appliedRuleId: string | null;
  themeId: string | null;
  modelCalls: ModelCallKind[];
  /** Chamadas auxiliares respondidas pela resposta neutra padrão (não roteirizadas no caso). */
  defaultedCalls: ModelCallKind[];
  /** Fatos estruturados do turno, sem texto livre. */
  facts: Record<string, unknown>;
  /** Efeitos fora da conversa: transferências, negócios criados, escritas no banco. */
  effects: { handoffCalls: number; dealsCreated: number; distributions: number; dbWrites: string[] };
  /** Chamadas ao modelo sem roteiro (o caso falha quando houver). */
  unscriptedCalls: string[];
};
