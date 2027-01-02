/**
 * Tipos canônicos do motor v2 de agentes de IA.
 * Nenhum domínio de cliente aqui: nomes genéricos e configuração declarativa.
 */

import type { OwnershipMode } from "@/lib/ownership-modes";

export type V2Owner = "pessoa" | "automation" | "agente" | "ninguem";

export type V2Stage =
  | "idle"
  | "confirming"
  | "identifying"
  | "active"
  | "closed";

export type V2CloseReason =
  | "resolved"
  | "inactivity"
  | "transferred"
  | "human_closed"
  | "automation_closed"
  | "out_of_scope";

export type V2MediaAction = "transcribe" | "ask_text" | "handoff" | "describe";

export type V2FieldPermission = "read" | "cite" | "write";

export type V2Flow = "reception" | "full" | "onboarding";

export type V2AutonomyMode = "auto" | "suggest";

export type V2Sentiment = "neutral" | "dissatisfied" | "angry";

export type V2SurveyType = "nps" | "csat" | "binary";

/** Como o valor do campo aparece para o cliente e para o modelo. */
export type V2FieldMask = "none" | "partial" | "email";

export interface V2FieldConfig {
  key: string;
  label?: string;
  permissions: V2FieldPermission[];
  /** Máscara ao mostrar (ex.: 218.xxx.xxx-21). */
  mask?: V2FieldMask;
}

/** Parte de uma informação montada: um campo (inteiro/começo/fim) ou texto fixo. */
export interface V2DerivedPart {
  kind: "field" | "text";
  entity?: "contact" | "deal";
  key?: string;
  take?: "all" | "first" | "last";
  count?: number;
  /** Legado: o mesmo que charset "digits". */
  digitsOnly?: boolean;
  /** Quais caracteres do campo contam (antes de cortar). */
  charset?: "all" | "digits" | "letters";
  /** Maiúsculas/minúsculas do pedaço. */
  letterCase?: "keep" | "upper" | "lower" | "capitalize";
  /** Acentos do pedaço: manter ou tirar (É → E, ç → c). Padrão: manter. */
  accents?: "keep" | "strip";
  text?: string;
}

/** Informação montada a partir de campos do CRM (ex.: senha provisória), que o agente pode dizer. */
export interface V2DerivedField {
  id: string;
  label: string;
  parts: V2DerivedPart[];
  mask?: V2FieldMask;
}

export interface V2Variable {
  key: string;
  value: string;
}

export interface V2FallbackConfig {
  unknown?: {
    message?: string;
    action?: "handoff" | "silence";
    retries?: number;
  };
  humanRequest?: { message?: string };
  noSource?: { message?: string };
  error?: { message?: string };
  /**
   * Cliente mostra que não entendeu ("?", "não entendi") logo depois de uma
   * pergunta ou explicação do agente. "rephrase" (padrão): explica de outro
   * jeito ou refaz a pergunta, sem transferir. "handoff": o modelo decide.
   */
  confusion?: { action?: "rephrase" | "handoff" };
}

export interface V2ScopeConfig {
  message?: string;
  onInsist?: "handoff" | "close";
  forbidden?: { subject: string; destination?: V2Destination }[];
}

/** Cliente sem responder: aviso e encerramento (minutos desde a última mensagem do agente). */
export interface V2InactivityConfig {
  enabled?: boolean;
  /** Minutos até o aviso; 0 = sem aviso. */
  nudgeAfter?: number;
  nudgeMessage?: string;
  /** Minutos até encerrar (contados da mensagem do agente, não do aviso). */
  closeAfter?: number;
  /** Mensagem ao encerrar por falta de resposta; vazia = encerra sem mensagem. */
  closeMessage?: string;
  /** Lembretes antes de encerrar (até 3). Vazio: vale o aviso único (nudgeAfter). */
  followUps?: V2FollowUpStep[];
  /**
   * Depois da mensagem de encerramento, move o negócio para uma etapa de
   * perdido com um motivo do catálogo. Desligado: a conversa encerra e o
   * card fica na etapa em que está.
   */
  lostDeal?: {
    enabled?: boolean;
    /** Etapa com isLost. */
    stageId?: string;
    /** Id de LossReason. O texto gravado é o rótulo. */
    reasonId?: string;
  };
}

/**
 * Lembrete antes de encerrar. `fixed`: o texto; `by_reply`: conforme a última
 * mensagem do agente (passo a passo → procedureMessage; pergunta →
 * questionMessage; outra → message); `generated`: o agente escreve a partir
 * da conversa (sem dado novo), com o texto do modo anterior como reserva.
 */
export interface V2ThemeIdle {
  /** Lembretes deste assunto; vazio = os do agente. */
  followUps?: V2FollowUpStep[];
  /** Prazo até o fim, em minutos; vazio = o do agente. */
  closeAfter?: number;
  /** No fim do prazo: encerrar (como o agente) ou transferir para o destino do assunto. */
  onTimeout?: "close" | "handoff";
  /** Mensagem ao transferir no fim do prazo; vazio = a do destino. */
  timeoutMessage?: string;
}

export interface V2FollowUpStep {
  /** Minutos desde a última mensagem do agente. */
  after: number;
  mode?: "fixed" | "by_reply" | "generated";
  message?: string;
  procedureMessage?: string;
  questionMessage?: string;
}

/** Modelo aprovado da Meta usado quando o envio automático sai fora das 24 h. */
export interface V2AutoSendTemplate {
  /** `metaTemplateName`. */
  name: string;
  language?: string;
  /** Valores das variáveis do corpo, em ordem (@firstName, @name, variável do agente ou texto fixo). */
  variables?: string[];
  /** Para que serve (ajuda o motor a escolher entre vários). */
  purpose?: string;
}

/**
 * Envios automáticos (retomada agendada e follow-up por etapa): regras
 * comuns. Sem `sendWindow` = a qualquer hora (o agente atende 24 h).
 */
export interface V2AutoSendConfig {
  /** Horários em que pode sair envio automático (fuso do agente). Vazio = qualquer hora. */
  sendWindow?: V2BusinessHoursSlot[];
  /** Envios automáticos por conversa em 24 h (as duas frentes somadas). */
  maxPerDay?: number;
  /** `false`: o teto do dia conta só os envios da agenda (não robô/automação/campanha). Ausente ou `true`: conta todos. */
  dailyCapCountsAutomations?: boolean;
  /** Minutos mínimos entre dois lembretes da mesma conversa. Ausente: sem espaço mínimo. */
  minGapMinutes?: number;
  /** `true`: quando o agente decide dar espaço à pessoa, lembretes e cutucada esperam ela escrever de novo (retorno combinado segue). Ausente: como antes. */
  holdAfterGivingSpace?: boolean;
  /** Modelos candidatos fora das 24 h; o motor escolhe o mais adequado ao envio. */
  templates?: V2AutoSendTemplate[];
  /** Sem candidato: escolhe entre os modelos liberados para agente sem variáveis. Padrão: sim. */
  autoPickTemplates?: boolean;
  /** Fora das 24 h sem modelo possível: tarefa para a equipe (padrão), transferir ou só registrar. */
  noTemplate?: "task" | "handoff" | "skip";
  /** Frases do cliente que param todos os envios automáticos ao contato. */
  optOutTerms?: string[];
  /** Por quantos dias o pedido de parar vale. */
  optOutDays?: number;
}

/** "Me manda amanhã": o agente agenda a retomada. */
export interface V2SchedulingConfig {
  enabled?: boolean;
  /** Até quantos dias à frente pode agendar. */
  maxDaysAhead?: number;
  /** "Mais tarde" sem hora: daqui a N horas. */
  laterDefaultHours?: number;
  /** Texto de reserva da retomada (quando o texto escrito pelo agente não serve). */
  fallbackMessage?: string;
  /** Cancela a retomada se o negócio mudou de etapa. Padrão: não. */
  stopOnStageChange?: boolean;
}

export interface V2FollowUpSequenceStep {
  /** Minutos desde a última mensagem do agente que ficou sem resposta. */
  after: number;
  /** "generated": o agente escreve com o contexto (sem dado novo), com `message` de reserva. */
  mode?: "fixed" | "generated";
  message?: string;
  /** Modelos para este passo fora das 24 h; vazio = os de `autoSend.templates`. */
  templates?: V2AutoSendTemplate[];
}

/** Régua de follow-up: começa quando o negócio está numa das etapas e o cliente não responde. */
export interface V2FollowUpSequence {
  id: string;
  name: string;
  enabled?: boolean;
  /** Ids de etapa (aceita também nome ou "Funil > Etapa", como o atalho de etapa). */
  dealStages: string[];
  steps: V2FollowUpSequenceStep[];
  /** Para se o negócio mudar de etapa. Padrão: sim. */
  stopOnStageChange?: boolean;
  /** Depois do último passo sem resposta. */
  onEnd?: {
    action: "none" | "close" | "handoff" | "move_stage" | "add_tag";
    /** Minutos depois do último passo. */
    after?: number;
    stageId?: string;
    tag?: string;
    destination?: V2Destination;
    /** Mensagem antes de encerrar/transferir (só dentro das 24 h). */
    message?: string;
  };
}

/**
 * Sinal do negócio que a retomada reconhece: etiqueta OU campo (contato ou
 * negócio). Os textos são do negócio; o código só compara.
 */
export interface V2ResumeSignal {
  id: string;
  tag?: string;
  /** Id, nome ou rótulo do campo. */
  field?: string;
  /** Só com `field`. Ausente = campo preenchido. */
  equals?: string;
  /** O que o sinal quer dizer, entregue ao modelo. */
  meaning: string;
  /** "hold": enquanto o sinal casar, nada de lembrete. */
  followUp: "allow" | "hold";
}

/** Retomada com contexto. Sem a chave ou sem `enabled`: comportamento anterior. */
export interface V2ResumeConfig {
  enabled: boolean;
  guidance?: string;
  /** Em ordem: vale o primeiro que casa. */
  signals: V2ResumeSignal[];
  /** Só notas que começam por um destes textos são lidas. Vazio = nenhuma. */
  notePrefixes: string[];
  /** Pessoa pediu tempo sem data: uma tentativa depois deste prazo. */
  afterSpaceMinutes?: number;
  /** Minutos depois de mensagem automática que o envio por evento espera. Ausente: o de `autoSend.minGapMinutes`, no máximo 10. */
  eventGapMinutes?: number;
}

/** Como o assunto da conversa é reconhecido e trocado (opção com nome). */
export interface V2ThemeRecognitionConfig {
  /** "strict" rígido, "balanced" equilibrado (padrão), "loose" flexível. */
  preset?: "strict" | "balanced" | "loose";
}

/** Quais trechos dos materiais vão ao modelo (opção com nome). */
export interface V2KnowledgeSearchConfig {
  /** "all" todos (padrão), "related" só os relacionados, "close" só os muito parecidos. */
  preset?: "all" | "related" | "close";
}

export interface V2TabulationConfig {
  enabled?: boolean;
  when?: "on_close" | "on_transfer" | "always";
  required?: boolean;
  fallbackId?: string;
  /**
   * Padrão ao transferir para a equipe. Vazio: a mesma de `fallbackId`;
   * "none": nenhuma; id: essa folha.
   */
  transferFallbackId?: string;
  byTheme?: Record<string, string>;
  mode?: "suggest" | "require";
  /**
   * Como escolher a folha. "fixed" (padrão): assunto > padrão > departamento.
   * "ai": o agente lê o atendimento e escolhe entre as permitidas; sem
   * decisão, vale a regra fixa.
   */
  strategy?: "fixed" | "ai";
  /** Folhas que o agente pode escolher no modo "ai" (vazio = as do departamento da conversa). */
  allowedIds?: string[];
  /** Orientações para o agente escolher (modo "ai"). */
  instructions?: string;
}

/**
 * O que a transferência leva ao entregar a conversa a um destino. Ausente =
 * o comportamento de sempre (não é o mesmo que "follow_department").
 *  - follow_department: o departamento efetivo decide (`keepDealOwner` e dono humano → só a conversa; senão `take_over`).
 *  - conversation_only: só o responsável da conversa.
 *  - take_over: conversa, contato e negócios abertos (responsável único).
 *  - take_over_unless_human: conversa sempre; contato e negócio em escopo só se sem dono ou com dono IA.
 */
export type V2OwnershipMode = OwnershipMode;

export interface V2Destination {
  type: "department" | "distribution_rule" | "user" | "ai_agent" | "automation";
  id?: string;
  /** Modo de propriedade deste destino. Só a configuração define; a saída do modelo é descartada. */
  ownership?: V2OwnershipMode;
  /** Mensagem específica deste destino; se omitida, usa a mensagem padrão. */
  message?: string;
}

export interface V2ProductPolicy {
  enabled: boolean;
  maxItems: number;
  showPrice: boolean;
  showConditions: boolean;
  showImage: boolean;
  showLink: boolean;
  /** Campos do produto que podem ser citados. */
  citableFields: string[];
  /** IDs de produtos específicos permitidos. Vazio = todos ativos. */
  allowedProductIds: string[];
  /** Filtros fixos de categoria/ativo/etc. */
  filter?: Record<string, string>;
  /** IDs de ações ligadas ao produto permitidas no tema. */
  actions?: string[];
  /** Libera a ação de enviar o cartão do produto (imagem + texto cadastrados). */
  sendCard?: boolean;
  /**
   * Cartão enviado pelo agente vale como o envio manual do produto: o item fica no negócio (curso: o último cartão
   * enviado é o único curso do negócio) e o gatilho "Produto enviado" dispara. Ausente ou falso = não mexe no negócio.
   */
  linkDealProduct?: boolean;
  /** Só no nível do agente. Depois que o botão do cartão envia o documento do produto, o agente responde ao clique. Ausente ou falso = o clique não vira turno do agente. */
  replyAfterCardButton?: boolean;
  /** Opção de preço (canal) do produto que o agente usa. Vazio = preço de tabela. */
  priceChannel?: string;
  /** Só o gateway usa. Opções de preço que o agente pode apresentar depois da oferta inicial (`priceChannel`), na ordem. Ausente = nenhuma. */
  priceAlternatives?: string[];
  /** Só o gateway usa. Desconto máximo (%) que o agente pode apresentar. Nulo ou ausente = sem limite; valor ilegível vira 0 (falha fechada). Só o nível do agente é lido. */
  priceMaxDiscountPercent?: number | null;
  /**
   * Só o gateway usa, e só no nível do agente. Como a oferta inicial é escolhida em cada produto:
   * "named" (padrão) = a opção de `priceChannel` ou, se o produto não a tem, a primeira de `priceStartOptions` que existir nele;
   * "lowest" = a de menor valor final entre as opções que o agente pode usar (`priceChannel`, `priceStartOptions`, `priceAlternatives`) dentro do limite.
   */
  priceStart?: "named" | "lowest";
  /** Só o gateway usa, e só no nível do agente. Outros nomes de oferta inicial, na ordem, para produtos que não têm a opção de `priceChannel`. */
  priceStartOptions?: string[];
}

/**
 * Termos do negócio, configurados por agente. Termo terminado em "*" casa o
 * começo da palavra ("parcel*" casa "parcela", "parcelas"). Acento e
 * maiúscula não contam; hífen separa palavras, como espaço. Quando dois
 * termos casam, a ordem da lista desempata.
 */
export interface V2Vocabulary {
  /** Palavras do nome do produto que não o distinguem de outro (linha, modalidade, formato). Uma palavra por item. */
  productIgnoreWords: string[];
  /**
   * Categorias (níveis) de produto com sinônimos, em ordem de prioridade. A
   * pessoa pede uma categoria (ou a resposta oferece só uma) e o cartão de
   * produto de outra categoria não sai. A categoria do produto vem do nome
   * e dos atributos do cadastro. Vazio = não filtra.
   */
  productCategories: Array<{ name: string; terms: string[] }>;
  /** Termos a mais que contam como pergunta de preço. */
  priceTerms: string[];
  /** Termos a mais de condição do cartão (pergunta de condição e texto do prompt). */
  conditionTerms: string[];
  /** Características a mais que a conferência sempre confere, mesmo em frase de conversa. */
  verifiableTerms: string[];
  /** Grupos de expressões equivalentes na conferência do cartão ("isenta" = "sem taxa"). */
  cardEquivalents: string[][];
  /** Etapas do processo: "a gente confirma na <etapa>" adia para o processo, não promete retorno. */
  processSteps: string[];
  /**
   * Termos que introduzem o nome de uma oferta da organização ("curso", "pós em").
   * Alimentam a checagem `offerNameCheck`; vazio = nenhum nome é marcado, mesmo em "flag" (o prompt da checagem por modelo ainda muda).
   */
  offerTerms: string[];
  /** Nomes que `offerNameCheck` nunca marca (exceções). */
  offerNameIgnore: string[];
  /** Termos do nível avançado ("pós*", "mba"): conversa nesse nível não anexa cartão nem preço de produto de outro nível. */
  advancedLevelTerms: string[];
  /** Marcadores a mais de "já concluí o produto X" ("tenho <X> em"); os neutros ("sou formada em") já valem. */
  completedMarkers: string[];
}

export type V2VoiceModel = "eleven_flash_v2_5" | "eleven_multilingual_v2" | "eleven_v3";

/** Ajustes da voz gerada. Faixas: 0–1, exceto `speed` (0,7–1,2). */
export interface V2VoiceSettings {
  /** Menor = mais variação e emoção; maior = mais estável e monótona. */
  stability?: number;
  /** Quanto a fala se prende ao timbre original da voz. */
  similarityBoost?: number;
  /** Exagero do estilo da voz (0 = desligado). */
  style?: number;
  /** Reforço de semelhança com o locutor. */
  speakerBoost?: boolean;
  /** Velocidade da fala. */
  speed?: number;
}

/** Resposta por áudio (voz gerada). */
export interface V2VoiceConfig {
  enabled: boolean;
  /** Provedor de voz. A chave fica por agente, fora da configuração. */
  provider: "elevenlabs";
  /** Voz escolhida no provedor. Sem ela, não há áudio. */
  voiceId?: string;
  /** Modelo de voz do provedor. */
  model: V2VoiceModel;
  /** Ajustes da voz. O que ficar vazio usa o padrão do modelo. */
  settings?: V2VoiceSettings;
  /**
   * "mirror": só responde por áudio a quem mandou áudio.
   * "agent": além disso, o agente decide pelas orientações escritas.
   */
  mode: "mirror" | "agent";
  /** Quando usar áudio (modo "agent"). Vai para o prompt. */
  guidance?: string;
  /** Pergunta de permissão antes do primeiro áudio a quem não mandou áudio. */
  permissionQuestion?: string;
  /** Linha escrita que acompanha o áudio quando ele não traz valor, data nem link. */
  companionText?: string;
  /** Quando a linha escrita acompanha o áudio: sempre (padrão), só com valor/data/link, ou nunca. */
  companionLine?: "always" | "data" | "off";
  /** Texto falado: roteiro do modelo (padrão) ou reescrita da resposta conferida. */
  speechFrom?: "model" | "rewrite";
  /** Teto de caracteres falados por áudio (cerca de 15 por segundo). */
  maxChars: number;
  /** Teto de áudios por conversa. */
  maxPerConversation: number;
  /** Teto diário de caracteres falados pelo agente (0 = sem teto). */
  dailyCharCap: number;
}

export interface V2ReplyEndingRule {
  enabled: boolean;
  phrases: string[];
  /** Botões de resposta rápida junto do fecho (ex.: "Sim", "Não"); até 3. */
  buttons?: string[];
}

/** Fecho das respostas por tipo: depois de passo a passo e depois de informação. */
export interface V2ReplyEnding {
  /** No assunto: true (ou ausente) = segue o agente. */
  inherit?: boolean;
  procedure: V2ReplyEndingRule;
  info: V2ReplyEndingRule;
}

export interface V2Theme {
  id: string;
  name: string;
  /** Palavras-chave ou frases que indicam este tema. */
  when: string[];
  /** Exemplos de mensagens do cliente para o tema. */
  examples: string[];
  /** Instruções específicas quando o tema está ativo. */
  instructions: string;
  /** IDs das tools permitidas neste tema. */
  allowedTools: string[];
  /** IDs dos knowledge docs permitidos neste tema. */
  allowedKnowledgeDocIds: string[];
  /** IDs dos modelos de mensagem permitidos neste tema. */
  allowedMessageModelIds: string[];
  /** Política de produtos para este tema. Desligada por padrão. */
  productPolicy: V2ProductPolicy;
  /** Destino de handoff padrão deste tema. */
  handoffDestination?: V2Destination;
  /** Assunto que vai direto para o destino, sem resposta do agente. */
  directHandoff?: boolean;
  /** Cliente sem responder neste assunto (vazio = a regra do agente). */
  idle?: V2ThemeIdle;
  /** Material + mensagem pronta neste assunto (vazio = o do agente). */
  messageModelMode?: import("./message-model-mode").MessageModelMode;
  /** Tabulação sugerida ao encerrar/transferir por este tema. */
  tabulationId?: string;
  /** Máximo de turnos neste tema antes de handoff (0 = sem limite). */
  maxTurns?: number;
  /** IDs dos documentos de conhecimento permitidos neste tema. */
  knowledgeDocIds?: string[];
  /** IDs dos modelos de mensagem permitidos neste tema. */
  messageModelIds?: string[];
  /** Quem responde neste tema: "self" ou id de outro agente de IA. */
  answerBy?: "self" | string;
  replyEnding?: V2ReplyEnding;
}

export type V2UnsupportedClaimPolicy = "log" | "regenerate_once" | "safe_fallback";

export interface V2DispatchConfig {
  /**
   * "last_template" (padrão): o último modelo enviado na conversa.
   * "reply_to_first": a mensagem a que o cliente respondeu (citação ou botão),
   * se for um modelo/campanha da mesma conversa; sem ela, o último modelo.
   */
  resolveBy?: "last_template" | "reply_to_first";
  /** Aceita como corpo do disparo o texto gravado na bolha do modelo (quando não é só o rótulo). */
  allowContentBody?: boolean;
  /** Grava `facts.dispatch` no turno mesmo com `useDispatchText` desligado. */
  recordFact?: boolean;
}

export type V2RuleConditionType =
  | "message_type"
  | "keywords"
  | "contact_tag"
  | "first_message"
  | "out_of_hours"
  | "deal_stage"
  | "field_equals"
  | "no_deal"
  | "survey_received"
  | "media_kind"
  | "reply_to_template";

export interface V2RuleCondition {
  type: V2RuleConditionType;
  /** Palavras-chave, tags, nomes de campo, tipos de mídia etc. */
  values?: string[];
  /** Para field_equals: nome do campo. */
  field?: string;
  /** Para field_equals: valor esperado. */
  expected?: string;
  /** Se true, a condição é satisfeita quando o valor NÃO casa. */
  negate?: boolean;
  /**
   * Palavra solta casa só com a palavra inteira, sem tolerar plural/sufixo.
   * Não vem da configuração: o motor liga no atalho de pedido de pessoa.
   */
  exactWords?: boolean;
}

export type V2RuleActionType =
  | "send_message"
  | "set_theme"
  | "handoff"
  | "add_tag"
  | "close_conversation"
  | "no_reply"
  | "send_message_model"
  | "send_whatsapp_template"
  | "set_variable"
  | "record_knowledge_gap";

export interface V2RuleAction {
  type: V2RuleActionType;
  /** Mensagem a enviar (send_message) ou id do modelo/template. */
  message?: string;
  themeId?: string;
  destination?: V2Destination;
  tag?: string;
  variable?: { key: string; value: string };
  /** Id do modelo de mensagem/template. */
  modelId?: string;
  /**
   * Só em no_reply. Para onde vai a conversa quando a regra cala a IA:
   * "none" (padrão, ausente) = fica com a IA como hoje; "queue" = sai da IA e
   * entra na fila humana pela rota da transferência (destino padrão do agente
   * se for departamento ou regra de distribuição); "department" = idem, para o
   * departamento de `destination`. Nunca envia mensagem ao cliente.
   */
  releaseTo?: "none" | "queue" | "department";
}

export interface V2Rule {
  id: string;
  name: string;
  /** Ordem de avaliação. */
  order: number;
  /** Desligada na tela: não é avaliada. Ausente = ligada. */
  enabled?: boolean;
  conditions: V2RuleCondition[];
  actions: V2RuleAction[];
}

export interface V2EntryConfig {
  /**
   * Ao receber conversa de outro agente de IA: "present" (padrão) apresenta-se
   * normalmente; "continue" é transparente — quem transfere não avisa e este
   * segue o atendimento sem se apresentar, como se fosse o mesmo assistente.
   */
  onAiTransfer?: "present" | "continue";
  /**
   * Conversa que volta da fila para o mesmo agente (atribuída de novo à IA):
   * "present" (padrão) refaz boas-vindas e confirmação de cadastro; "continue"
   * segue de onde parou, sem repetir nenhuma das duas.
   */
  onQueueReturn?: "present" | "continue";
  /**
   * 1º atendimento (conversa que chega sem responsável): "take_unowned"
   * (ausente = padrão) leva também o contato e o negócio em escopo quando
   * estão sem dono ou com dono IA; "conversation_only" leva só a conversa.
   * Nunca tira dono humano.
   */
  firstAttendanceOwnership?: "take_unowned" | "conversation_only";
  /** Se a mensagem de abertura está habilitada. */
  openingEnabled?: boolean;
  /** Mensagem de abertura na primeira mensagem do cliente. */
  openingMessage?: string;
  /** Mensagem de confirmação após encontrar o negócio. */
  confirmationMessage?: string;
  /** Mensagem pedindo identificação quando não encontra negócio. */
  identificationMessage?: string;
  /** O que fazer quando não encontra negócio. */
  onDealNotFound: "ask_identification" | "create_deal" | "handoff";
  /** Se deve confirmar identidade antes de atender. */
  confirmContact: boolean;
  /** Campos usados para confirmar o cadastro. */
  confirmationFields: string[];
  /** Como entregar a confirmação em relação às boas-vindas. */
  confirmationMode?: "combined" | "separate_turn";
  /** Mapeamento variável da automação → variável do agente. */
  automationVariablesMapping: Record<string, string>;
  /** Máximo de tentativas de identificação antes de transferir. */
  maxAttempts?: number;
}

export interface V2HandoffConfig {
  /** Destino padrão quando nenhum tema/regra define outro. */
  defaultDestination: V2Destination;
  /** Mensagem padrão de handoff. */
  message: string;
  /** Palavras-chave que disparam pedido de humano. */
  humanRequestKeywords: string[];
  /**
   * O cliente pede uma pessoa e já diz o assunto. "answer_first" (padrão):
   * o agente responde e oferece passar para a equipe se não resolver — não
   * responde e transfere no mesmo turno; se o cliente voltar dizendo que
   * não resolveu ou pedindo de novo, transfere. "transfer": transfere na
   * hora, sem tentar responder (o assunto vai no resumo para a equipe).
   */
  humanRequestWithSubject?: "answer_first" | "transfer";
  /**
   * Cliente escreve enquanto espera na fila depois da transferência e a
   * conversa volta ao agente. "notify" (padrão): avisa que está na fila,
   * sem responder nem transferir de novo. "answer": responde normalmente;
   * se decidir transferir, só avisa que já está na fila.
   */
  whileQueued?: "notify" | "answer";
  /** Aviso de fila (vazio = texto padrão). */
  queuedMessage?: string;
  /**
   * Etapa para a qual o negócio vai ao chamar a equipe (atalho, modelo ou
   * sentimento). Vazio: a transferência não muda a etapa. Não vale quando o
   * destino é outro agente de IA.
   */
  moveToStageId?: string;
  /**
   * Repasse no modo por leads, só deste agente. Desligado (padrão): o destino
   * departamento segue a distribuição inteligente. Ligado: sorteio pelo peso
   * do modo por leads, restrito ao departamento do destino, aos papéis e às
   * pessoas escolhidas. Horário e presença não entram. Sem ninguém com peso,
   * o card fica sem responsável — não entra em fila. A fila de espera é só
   * da distribuição inteligente.
   */
  leads?: {
    enabled?: boolean;
    /** Papéis do CRM (Role). Vazio = qualquer papel dentro do departamento. */
    roleIds?: string[];
    /** Pessoas do departamento. Vazio = todas as que passam no papel. */
    userIds?: string[];
  };
  /**
   * Destino departamento: como a conversa é distribuída.
   * - "org" (padrão): vale a distribuição da organização, como sempre foi.
   * - "department": distribui entre as pessoas do departamento mesmo com a
   *   distribuição da organização desligada (igual ao passo "Executar
   *   distribuição" da automação). Sem ninguém elegível, espera na fila do
   *   departamento.
   * - "tag_only": só marca o departamento na conversa; não distribui.
   * Com "Distribuição por leads" ligada, vale o por leads (esta opção não entra).
   */
  departmentDistribution?: V2DepartmentDistribution;
  /**
   * Transferência sem destino. Ausente (padrão) = transfere como sempre, sem
   * conferir se há quem atenda. Com plano: confere o destino na hora de
   * transferir (existe? tem gente elegível, online e no expediente?) e, se não
   * tiver, aplica o plano. "keep_ai": a IA segue na conversa e avisa que o
   * pedido foi entendido, uma vez por conversa e só na transferência decidida
   * pelo modelo (a conversa fica com a IA, fora da fila; na vez seguinte transfere).
   * "fallback_department": usa `fallbackDestination` (uma troca só, nunca
   * agente de IA). "queue_with_notice": transfere para a fila e manda, uma
   * vez, o aviso neutro (`notice`, sem prazo nem promessa).
   */
  /**
   * Rede de segurança do silêncio (opcional, desligada por padrão): conversa
   * com este agente como dono, mensagem do cliente sem nenhuma saída há
   * `afterMinutes` e fora da fila vai para a fila humana, mesmo que uma pessoa
   * já tenha falado antes. Nunca envia mensagem ao cliente.
   */
  silenceSafetyNet?: {
    enabled?: boolean;
    /** Minutos sem saída depois da última mensagem do cliente (5 a 10080). Padrão 30. */
    afterMinutes?: number;
  };
  noDestination?: {
    mode?: "off" | "keep_ai" | "fallback_department" | "queue_with_notice";
    fallbackDestination?: Pick<V2Destination, "type" | "id">;
    notice?: string;
    /** false = só conferir se existe e tem membros (sem olhar presença nem expediente). Padrão true. */
    requireOnline?: boolean;
    /** true = fila cheia conta como "sem quem atenda". Padrão false (a fila esvazia quando abre vaga). */
    treatFullQueueAsUnavailable?: boolean;
  };
  /**
   * Previsão de espera na transferência. Ausente ou mode "off" (padrão) = nada
   * é consultado e a mensagem de transferência é a de sempre. Ligada, calcula
   * a espera pelo que está acontecendo (fila à frente, atendentes disponíveis,
   * ritmo recente) e, no lugar do aviso de transferência, avisa o cliente e
   * oferece "aguardar" ou "chamar depois". A transferência acontece na hora:
   * quem não responde segue na fila.
   * Modelos: {minutos}, {faixa}, {posicao_fila}, {horario_retorno}.
   */
  waitEstimate?: {
    mode?: "off" | "above_threshold" | "always";
    /** above_threshold: só avisa quando a previsão passa deste valor (min). Padrão 10. */
    thresholdMinutes?: number;
    /** Janela do ritmo recente (min), 15 a 240. Padrão 60. */
    windowMinutes?: number;
    /** Respostas na janela para confiar no ritmo medido (3 a 50). Padrão 5. */
    minSamples?: number;
    /** Pouca amostra: minutos por atendimento. Padrão 10. */
    minutesPerService?: number;
    /** Atendimentos simultâneos por atendente. Padrão 1. */
    concurrentPerAgent?: number;
    /** Piso e teto da previsão (min). Padrão 2 e 120. */
    minMinutes?: number;
    maxMinutes?: number;
    /** Modelo do aviso com minutos. Vazio = texto padrão. */
    busyMessage?: string;
    /** Modelo quando não dá para estimar (ninguém disponível). Vazio = texto padrão. */
    unknownMessage?: string;
    /** Modelo fora do horário. Vazio = o aviso de horário de sempre. */
    closedMessage?: string;
    /** Rótulos dos botões (1 a 20 caracteres, diferentes). */
    waitLabel?: string;
    laterLabel?: string;
    /** O que "chamar depois" faz. Padrão "keep_queue" (confirma e mantém na fila). */
    laterAction?: "keep_queue" | "close" | "callback_task";
    /** laterAction "close": tabulação aplicada ao encerrar. */
    laterTabulationId?: string;
  };
  /**
   * Alerta de prazo da transferência. Ausente (padrão) = nenhum aviso. Com
   * `minutes`, uma conversa transferida que passa desse prazo sem resposta de
   * pessoa gera UMA notificação interna do CRM (nunca mensagem ao cliente) para
   * `notify`: "admins" (padrão) ou "department" (equipe do departamento da conversa).
   */
  slaAlert?: {
    minutes?: number;
    notify?: "admins" | "department";
  };
  /**
   * O que a transferência leva. "follow_department" (padrão): vale o
   * "manter dono do negócio" do departamento. "conversation_only": troca só o
   * responsável da conversa; negócio e contato ficam com o dono humano atual.
   */
  transferScope?: V2TransferScope;
}

export type V2DepartmentDistribution = "org" | "department" | "tag_only";
export type V2TransferScope = "follow_department" | "conversation_only";

export type V2PostCloseCaseBehavior =
  | "no_reply"
  | "short_reply"
  | "reopen_and_route"
  | "ask_with_options"
  /** Transfere para a equipe (destino padrão), com a mensagem do caso. */
  | "handoff";

export type V2SummaryVerbosity = "minimal" | "standard" | "detailed";

/** "Começo e fim › Resumir o atendimento". */
export interface V2SummaryConfig {
  enabled: boolean;
  /** mínimo: uma linha · padrão: cinco itens · detalhado: + dados e mensagens-chave. */
  verbosity: V2SummaryVerbosity;
  /** Refaz o resumo corrente a cada resposta (só no estado; sem nota no chat). */
  everyTurn: boolean;
}

export interface V2ClosureConfig {
  /** Resumo para a equipe e para o próximo atendente ao encerrar/transferir. */
  summary?: V2SummaryConfig;
  /** Janela pós-encerramento em horas (padrão 6). */
  postCloseWindowHours: number;
  /** Comportamento quando a mensagem é cortesia/despedida. */
  courtesyBehavior: V2PostCloseCaseBehavior;
  /** Comportamento quando é nova demanda. */
  newDemandBehavior: V2PostCloseCaseBehavior;
  /** Comportamento quando é ambíguo. */
  ambiguousBehavior: V2PostCloseCaseBehavior;
  /** Mensagem de despedida ao encerrar. */
  goodbyeMessage?: string;
  /**
   * Motivos que ele pode gravar ao mover o negócio para uma etapa de perdido.
   * Desligado: a etapa muda e o motivo fica vazio, como antes.
   */
  lossReasons?: {
    enabled?: boolean;
    /** Ids de LossReason. Só estes textos são gravados. */
    reasonIds?: string[];
  };
  /** Se deve devolver o card à etapa de origem ao fechar. */
  returnToOriginStage: boolean;
  /** Step da automação para continuar ao encerrar, se houver. */
  nextAutomationStepId?: string;
  /** Campos do contato/negócio a atualizar automaticamente ao encerrar. */
  fieldUpdates?: Array<{ entity: "contact" | "deal"; key: string; value: string }>;
  /** Resposta curta ("short_reply") depois de encerrar — vale para os casos sem mensagem própria. */
  shortReplyMessage?: string;
  /** Mensagem por caso (resposta curta ou aviso de transferência). */
  postCloseMessages?: { courtesy?: string; new_demand?: string; ambiguous?: string };
  /** Pergunta depois de encerrar ("ask_with_options"), com dois botões. */
  postCloseQuestion?: { message?: string; yesLabel?: string; noLabel?: string };
}

export interface V2LimitsConfig {
  /** Máximo de respostas a cortesia por atendimento. */
  maxCourtesyReplies: number;
  /** Máximo de ofertas de ajuda adicionais. */
  maxHelpOffers: number;
  /** Máximo de trocas sem avanço antes de ação. */
  maxStalledExchanges: number;
  /** Ação após trocas sem avanço. */
  stalledExchangesAction: "handoff" | "close";
  /** Limite de mensagens seguidas sem sentido. */
  nonsenseLimit: number;
  /** Ação após mensagens sem sentido. */
  nonsenseAction: "warn_and_silence" | "handoff";
  /** Minutos de silêncio temporário. */
  silenceMinutes: number;
  /** Janela de minutos para detectar loop. */
  loopDetectionWindowMinutes: number;
  /** Máximo de repetições considerado loop. */
  maxLoopCount: number;
  /** Máximo de transferências entre agentes de IA antes de ir para uma pessoa. */
  maxAiTransfers: number;
}

export interface V2BusinessHoursSlot {
  /// 0=Dom, 1=Seg, … 6=Sáb.
  day: number;
  /// "HH:mm" 24h.
  start: string;
  end: string;
}

/** Pausa da equipe: atendimento humano parado no período (data e hora no fuso do horário). */
export interface V2TeamClosure {
  id: string;
  /** Motivo dito ao cliente ("treinamento da equipe"). */
  label?: string;
  startsAt: string;
  endsAt: string;
}

export interface V2BusinessHoursConfig {
  enabled: boolean;
  timezone: string;
  weekdays: V2BusinessHoursSlot[];
  offHoursMessage?: string;
  /** Ação quando chega mensagem fora do horário. */
  outsideAction?: "message" | "handoff" | "silence";
  /** Feriados nacionais sem expediente da equipe. */
  holidaysClosed?: boolean;
  /** Pausas da equipe (treinamento, convenção…). */
  closures?: V2TeamClosure[];
}

export interface V2MediaKindConfig {
  action: V2MediaAction;
  askTextMessage?: string;
  handoffMessage?: string;
  /** Mensagem quando não conseguiu entender a mídia. */
  notUnderstoodMessage?: string;
}

/** Evento do calendário do agente. Datas em AAAA-MM-DD. */
export interface V2CalendarEvent {
  id: string;
  start: string;
  /** Só em período (data final). */
  end?: string;
  title: string;
}

export interface V2CalendarConfig {
  events: V2CalendarEvent[];
}

/** Aviso temporário: situação com início e fim que muda o que o agente diz enquanto dura. */
export interface V2Notice {
  id: string;
  title?: string;
  /** O fato e o que o cliente deve fazer, como a empresa quer que seja dito. */
  message: string;
  /** Data e hora no fuso do agente ("2026-10-11T08:00") ou ISO com fuso. */
  startsAt: string;
  /** Sem fim: vale 24 h depois do início. */
  endsAt?: string;
  /** Assuntos em que vale; vazio = todos. */
  themeIds?: string[];
  /** Palavras que ligam a mensagem ao aviso em qualquer assunto. */
  when?: string[];
  /** Falha relatada depois de uma orientação e explicada pelo aviso: informa em vez de transferir. Padrão: sim. */
  holdTransfers?: boolean;
}

export interface V2MediaConfig {
  audio: V2MediaKindConfig;
  image: V2MediaKindConfig;
  document: V2MediaKindConfig;
  /** Perguntar se entendeu antes de agir. */
  confirmUnderstanding: boolean;
  maxDurationSeconds?: number;
  maxSizeBytes?: number;
}

export interface V2SentimentConfig {
  enabled: boolean;
  threshold: "any" | "dissatisfied" | "angry";
  action: "handoff" | "notify_and_continue" | "log_only";
  /** Usuário a notificar quando action = notify. */
  notifyUserId?: string;
}

export interface V2SurveyConfig {
  enabled: boolean;
  type: V2SurveyType;
  when: "immediate" | "after_hours" | "next_day";
  question: string;
  askReason: boolean;
  /** Frequência máxima em dias por cliente. */
  maxFrequencyDays: number;
}

export interface V2OnboardingStepCompletion {
  type: "field_filled" | "client_reply" | "stage" | "action";
  field?: string;
  value?: string;
  action?: string;
}

export interface V2OnboardingStep {
  id: string;
  name: string;
  goal: string;
  openingMessage?: string;
  collectFields: string[];
  completionCriteria: V2OnboardingStepCompletion;
  allowedTools: string[];
  knowledgeDocIds: string[];
  messageModelIds: string[];
  handoffOnStuck: V2Destination;
  maxAttempts: number;
  reminderHours: number;
}

export interface V2OnboardingConfig {
  steps: V2OnboardingStep[];
  /** O que fazer quando o cadastro está vazio/incompleto. */
  onEmptyDeal: "ask" | "generic" | "handoff";
  /** Mostrar progresso por cliente na UI. */
  trackProgress: boolean;
  /** Ações ao concluir todas as etapas. */
  finalActions: V2Action[];
  /** Agente para entregar ao concluir. */
  deliveryAgentId?: string;
}

export interface V2CostCap {
  maxUsdPerDay: number;
  maxUsdPerMonth: number;
  /** Ação ao estourar: apenas handoff por enquanto. */
  action: "handoff";
}

export interface V2AgentConfig {
  name: string;
  flow: V2Flow;
  /** IDs dos canais vinculados. */
  channelIds: string[];
  /** Modelo da OpenAI. */
  model: string;
  /** Preset de temperatura. */
  responseBehavior: "objective" | "balanced" | "natural" | "creative";
  /** Tom de voz / persona. */
  tone: string;
  /** Objetivo do agente (texto livre, opcional). Só o gateway usa. */
  objective?: string;
  /** Regras globais. */
  globalRules: string[];
  /** Variáveis fixas da empresa (@Nome, @Link etc). */
  variables: V2Variable[];
  /** Campos do contato e negócio com permissões. */
  contextFields: {
    contact: V2FieldConfig[];
    deal: V2FieldConfig[];
  };
  /** Como escolher o negócio quando há mais de um aberto. */
  dealSelection: "latest" | "ask";
  /**
   * Sem negócio em andamento, usa o negócio perdido mais recente do contato.
   * Desligado (padrão): negócio perdido não é carregado.
   */
  includeLostDeals?: boolean;
  entry: V2EntryConfig;
  themes: V2Theme[];
  rules: V2Rule[];
  handoff: V2HandoffConfig;
  closure: V2ClosureConfig;
  limits: V2LimitsConfig;
  media: V2MediaConfig;
  /** Política global de produtos; pode ser sobrescrita por tema. */
  productPolicy?: V2ProductPolicy;
  sentiment: V2SentimentConfig;
  survey: V2SurveyConfig;
  onboarding?: V2OnboardingConfig;
  /** Domínios cujos links podem aparecer nas respostas. */
  allowedDomains: string[];
  autonomyMode: V2AutonomyMode;
  /** Mostra “digitando…” no WhatsApp antes de enviar. */
  simulateTyping?: boolean;
  /** Milissegundos por caractere no indicador de digitação. */
  typingPerCharMs?: number;
  /** Marca a mensagem recebida como lida (✔✔ azul) antes de responder. */
  markMessagesRead?: boolean;
  costCap?: V2CostCap;
  dailyTokenCap?: number;
  /** Textos que o motor escreve ao cliente; vazio usa o padrão. */
  systemMessages?: import("./system-messages").SystemMessages;
  /** Tools habilitadas globalmente (usadas quando o tema não restringe). */
  enabledTools?: string[];
  /** O que as ações liberadas podem usar: etiquetas e etapas escolhidas na tela. */
  actionOptions?: { tags: string[]; stageIds: string[] };
  /** Limites de chamadas de ferramenta por turno. */
  toolGovernor?: V2ToolGovernorConfig;
  /** Horário de atendimento do agente. */
  businessHours?: V2BusinessHoursConfig | null;
  /** IDs globais dos documentos de conhecimento permitidos. */
  allowedKnowledgeDocIds?: string[];
  /** IDs globais dos modelos de mensagem permitidos. */
  allowedMessageModelIds?: string[];
  /** Flows publicados (WhatsappFlowDefinition) que o agente pode enviar. */
  allowedFlowIds?: string[];
  /** Telefones permitidos para resposta em modo de teste. Vazio = responde qualquer número. */
  allowedPhoneNumbers?: string[];
  /** Resposta por áudio. */
  voice?: V2VoiceConfig;
  /** Tamanho preferido das respostas. */
  responseLength?: "short" | "medium" | "long";
  /**
   * Esforço de raciocínio da chamada principal do turno no gateway, em modelos
   * que raciocinam. Ausente = "low". Chamadas auxiliares ficam sempre em "low".
   */
  reasoningEffort?: "low" | "medium" | "high";
  /**
   * Privacidade do contato. `greetingFirstNameOnly` (padrão ligado; só `false`
   * explícito desliga): saudações, mensagens com @nome e os dados que o modelo
   * pode citar usam só o primeiro nome. E-mail, telefone e CPF do contato que o
   * cliente não escreveu no turno saem mascarados da resposta, sempre.
   */
  privacy?: {
    greetingFirstNameOnly?: boolean;
    /**
     * Nomes de cadastro que a org usa como rótulo (origem, campanha) e não são
     * pessoa: o contato com esse nome fica "sem nome" para o agente (não é
     * chamado por ele nem entra em informação montada do nome). Vazio = só a
     * lista padrão do motor.
     */
    contactPlaceholderNames?: string[];
  };
  /** Quanto emoji o agente usa nas respostas. */
  emojis?: "none" | "light" | "moderate";
  /**
   * Negrito do WhatsApp (*assim*). "auto" (padrão): como o modelo quiser;
   * "key": só no que o cliente precisa ver primeiro (datas, valores, botões,
   * telas), poucos por mensagem; "off": sem negrito.
   */
  bold?: "auto" | "key" | "off";
  /** Datas e prazos oficiais (fora dos materiais). */
  calendar?: V2CalendarConfig;
  /** Avisos temporários (manutenção, instabilidade, prazo prorrogado); expiram sozinhos. */
  notices?: V2Notice[];
  /** Pede à API resposta sempre em JSON (modo JSON), em vez de só pedir no prompt. */
  structuredOutput?: boolean;
  /** Saídas quando o agente não soube, pediu pessoa, sem material ou deu erro. */
  fallback?: V2FallbackConfig;
  /** Fora do escopo / assuntos proibidos. */
  scope?: V2ScopeConfig;
  replyEnding?: V2ReplyEnding;
  /** Mensagens prontas: permite ajustar o texto à conversa (links e números ficam iguais). */
  messageModelAdapt?: boolean;
  /** Material + mensagem pronta no mesmo turno: o que o cliente recebe. */
  messageModelMode?: import("./message-model-mode").MessageModelMode;
  /**
   * Conferência das respostas contra os materiais: "model" (padrão) usa um
   * modelo para cada afirmação, além das regras; "rules" só as regras fixas.
   */
  groundingCheck?: "model" | "rules";
  /**
   * Nome de oferta inventado: "off" (padrão) não confere; "flag" marca como
   * afirmação sem fonte o nome (2 a 5 palavras com inicial maiúscula) citado logo
   * após um termo de `vocabulary.offerTerms` que não está no catálogo permitido,
   * nas fontes, no texto do cliente nem em `vocabulary.offerNameIgnore`. Sem
   * `offerTerms` a checagem não faz nada.
   */
  offerNameCheck?: "off" | "flag";
  /**
   * Só quando as fontes passam do limite da checagem por modelo: fatia do
   * limite (0,1 a 0,9; padrão 0,5) reservada à evidência do turno (materiais
   * recuperados, consultas, catálogo, cartões, contexto do contato), antes das
   * regras globais longas. Cabendo tudo, não muda nada.
   */
  groundingEvidenceShare?: number;
  /**
   * Prazo (ms, 500 a 30000; padrão 3500) da reformulação da pergunta para a
   * busca nos materiais. Estourou ou falhou: o turno segue com a pergunta
   * original e registra o passo em `contextSnapshot.facts.auxDegraded`.
   */
  queryRewriteTimeoutMs?: number;
  /** Conferência barrou e a reescrita não resolveu: transfere (padrão) ou responde com o que foi conferido. */
  groundingFallback?: "handoff" | "answer";
  /** Frase de "vou confirmar" usada pelo groundingFallback="answer". */
  groundingFallbackMessage?: string;
  /**
   * Finalidade da conversa; padrão "support". Embutidos: "support", "sales",
   * "collections", "aftercare". Qualquer outro id (ex.: "retention") é perfil
   * personalizado e só vale com `profileGuide`.
   */
  conversationProfile?: string;
  /** Texto do guia de conversa do perfil personalizado (ignorado nos embutidos). */
  profileGuide?: string;
  /** Nome do perfil personalizado no título do bloco do prompt (padrão: o id). */
  profileLabel?: string;
  /** O que guardar do que a pessoa conta; vazio no perfil "sales" usa a lista padrão. */
  personMemory?: Array<{ key: string; label: string }>;
  /** "split": até 3 mensagens curtas por resposta; padrão "single". */
  replyBubbles?: "single" | "split";
  /** Lê o texto do último disparo no chat e atende a partir dele. */
  useDispatchText?: boolean;
  /** Como o motor acha o disparo a que o cliente responde. Ausente = o último modelo da conversa. */
  dispatch?: V2DispatchConfig;
  /**
   * Quando o verificador marca afirmação sem base na resposta: "log" (padrão)
   * segue o fluxo de sempre (corta a frase, reescreve, responde só com o
   * conferido ou transfere); "regenerate_once" refaz a resposta uma vez só com
   * o que está na base; "safe_fallback" troca por uma resposta neutra.
   */
  unsupportedClaimPolicy?: V2UnsupportedClaimPolicy;
  /** Frase neutra do "safe_fallback" (vazio = a frase de "sem fonte" do agente). */
  unsupportedClaimFallbackMessage?: string;
  /** O que o "safe_fallback" faz: "message" (padrão) responde a frase neutra; "handoff" transfere. */
  unsupportedClaimFallbackAction?: "message" | "handoff";
  /**
   * Vocabulário do negócio que o motor usa (busca de produto, pergunta de
   * preço/condição, conferência, categorias). Vazio = comportamento neutro.
   * Nenhum termo de ramo fica no código: vem daqui.
   */
  vocabulary?: V2Vocabulary;
  /** Inatividade do cliente. */
  inactivity?: V2InactivityConfig;
  /** Regras comuns dos envios automáticos (retomada e follow-up). */
  autoSend?: V2AutoSendConfig;
  /** Retomada agendada a pedido do cliente. */
  scheduling?: V2SchedulingConfig;
  /** Réguas de follow-up por etapa do negócio. */
  followUpSequences?: V2FollowUpSequence[];
  /** Retomada com o ponto de parada da conversa. Desligada por padrão. */
  resume?: V2ResumeConfig;
  /** Tabulação ao encerrar/transferir. */
  tabulation?: V2TabulationConfig;
  themeRecognition?: V2ThemeRecognitionConfig;
  knowledgeSearch?: V2KnowledgeSearchConfig;
  /** Informações montadas a partir de campos do CRM, que o agente pode dizer ao cliente. */
  derivedFields?: V2DerivedField[];
}

export interface V2ToolGovernorConfig {
  maxCallsPerTurn: number;
  maxRepeatsPerTool: number;
}

/** Ação estruturada executada pelo motor (não confundir com V2RuleAction, que é config). */
export type V2ActionType =
  | "add_tag"
  | "update_field"
  | "add_note"
  | "create_deal"
  | "move_stage"
  | "create_activity"
  | "send_message_model"
  | "send_product"
  | "send_whatsapp_template"
  | "send_whatsapp_flow"
  | "send_material_attachment"
  | "ask_with_options"
  | "close_conversation"
  | "tabulate_conversation"
  | "handoff"
  | "set_theme"
  | "set_variable"
  | "record_knowledge_gap"
  | "start_survey"
  | "send_message"
  | "no_reply"
  | "schedule_message"
  | "cancel_scheduled";

export interface V2Action {
  type: V2ActionType;
  [key: string]: unknown;
}

export interface V2LLMOutput {
  reply: string;
  theme?: string;
  messageModel?: {
    id: string;
    adapt?: boolean;
    variables?: Record<string, string>;
  };
  /** Flow publicado que o modelo pediu para enviar neste turno. */
  flow?: { id: string };
  /** Ids de anexos dos materiais lidos no turno, para enviar depois da reply. */
  attachments?: string[];
  /** A resposta deste turno deve ir por áudio (o motor confere se pode). */
  voice?: boolean;
  /** Roteiro falado da resposta (coloquial, frases curtas), usado quando ela vai por áudio. */
  speech?: string;
  /** O cliente aceitou (true) ou recusou (false) receber áudio nesta mensagem. */
  voiceConsent?: boolean | null;
  handoff: boolean;
  concluded: boolean;
  confirmed: boolean | null;
  outOfScope: boolean;
  sentiment: V2Sentiment;
  tabulationId?: string;
  collected: Record<string, string>;
  reason: string;
  actions: V2Action[];
  /**
   * Saída bruta do modelo quando o JSON não pôde ser lido (fallback de erro
   * ou texto livre): vai para o log do turno, para diagnóstico.
   */
  rawOutput?: { text: string; length: number; finishReason?: string; steps?: number; toolCalls?: number };
}

export interface V2TurnContext {
  organizationId: string;
  agentId: string;
  conversationId: string;
  contactId?: string;
  dealId?: string;
  channel: string;
  userMessage: string;
  messageType?: string;
  turnId?: string;
  /** Variáveis injetadas pela automação (já mapeadas). */
  automationVariables: Record<string, string>;
}

export interface V2CRMContext {
  contact: Record<string, unknown> | null;
  /// Campos do contato com chaves técnicas (para renderização de variáveis como @contact.name).
  contactRaw?: Record<string, unknown> | null;
  /// Campos do contato que o agente pode citar na resposta ao cliente.
  citableContact?: Record<string, unknown> | null;
  deals: Array<Record<string, unknown>>;
  selectedDeal: Record<string, unknown> | null;
  /// Campos do negócio selecionado com chaves técnicas (para variáveis como @deal.title).
  selectedDealRaw?: Record<string, unknown> | null;
  /// Campos do negócio selecionado que o agente pode citar na resposta.
  citableDeal?: Record<string, unknown> | null;
  fields: {
    contact: V2FieldConfig[];
    deal: V2FieldConfig[];
  };
  dealSelectionReason?: string;
  /// Bloco "Contexto do site" do contato (webchat v2, `lib/webchat/ai-context.ts`); dado, não instrução.
  siteContext?: string;
}

export interface V2PendingInteractiveOption {
  id: string;
  label: string;
  target: V2Action;
}

export interface V2TraceEntry {
  turnId?: string;
  timestamp: string;
  owner: V2Owner;
  stage: V2Stage;
  themeId?: string;
  appliedRuleId?: string;
  crmSnapshot: V2CRMContext;
  prompt: string;
  llmOutput?: V2LLMOutput;
  executedActions: V2Action[];
  discardedActions: V2Action[];
  reply?: string;
  handoff: boolean;
  error?: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}
