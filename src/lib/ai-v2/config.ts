import { z } from "zod";

import { ACADEMIC_PROFILE, MISSION_BLOCK_IDS, VOICE_IDENTITY_MAX_CHARS, PROFILE_GUIDE_MAX, PROFILE_ID_PATTERN, PROFILE_LABEL_MAX, RETENTION_PROFILE, isBuiltinProfileId, type V2ProfilePreset } from "./profile-presets";
import { V2_MODELS } from "./models";
import { SYSTEM_MESSAGE_KEYS } from "./system-messages";
import { MESSAGE_MODEL_MODES } from "./message-model-mode";
import { OWNERSHIP_MODES } from "@/lib/ownership-modes";

/** Modelos da tela (id + nome); detalhes em `./models`. */
export const SUPPORTED_V2_MODELS = V2_MODELS.map((m) => ({ id: m.id, label: m.label }));

import type {
  V2AgentConfig,
  V2Destination,
  V2ProductPolicy,
  V2Sentiment,
  V2SurveyType,
} from "./types";

/**
 * Texto que a tela grava vazio ("") quando a pessoa apaga o campo. Vazio
 * vale como "não preenchido": sem isto, `mensagem ?? padrão` mandava
 * mensagem em branco e o cliente era transferido ou questionado sem texto.
 */
const optionalText = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().optional(),
);

const destinationSchema = z.object({
  type: z.enum(["department", "distribution_rule", "user", "ai_agent", "automation"]),
  id: z.string().optional(),
  message: optionalText,
  /** Sem `.default()`: ausente é o comportamento de sempre; valor desconhecido volta a ausente. */
  ownership: z.enum(OWNERSHIP_MODES).optional().catch(undefined),
});

const productPolicySchema = z.object({
  enabled: z.boolean(),
  maxItems: z.number().int().min(1).max(10).optional().default(3),
  showPrice: z.boolean().optional().default(false),
  showConditions: z.boolean().optional().default(false),
  showImage: z.boolean().optional().default(false),
  showLink: z.boolean().optional().default(false),
  citableFields: z.array(z.string()).optional().default([]),
  allowedProductIds: z.array(z.string()).optional().default([]),
  filter: z.record(z.string(), z.string()).optional(),
  actions: z.array(z.string()).optional().default([]),
  /** Libera a ação de enviar o cartão do produto (imagem + texto cadastrados). */
  sendCard: z.boolean().optional().default(false),
  /** Opção de preço (canal) do produto que o agente usa. Vazio = preço de tabela. */
  priceChannel: optionalText,
});

/** Lista de termos: só texto, sem vazio nem repetido (sem diferenciar maiúscula), até 200. */
const termListSchema = z.preprocess(
  (v) => {
    if (!Array.isArray(v)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of v) {
      if (typeof raw !== "string") continue;
      const t = raw.trim().slice(0, 80);
      const k = t.toLowerCase();
      if (!t || seen.has(k)) continue;
      seen.add(k);
      out.push(t);
    }
    return out.slice(0, 200);
  },
  z.array(z.string()),
);

/**
 * Vocabulário do negócio (ver V2Vocabulary). Tudo vazio = motor neutro.
 * Cada campo se conserta sozinho (item inválido sai, nome longo é cortado):
 * um campo ruim nunca apaga o vocabulário inteiro.
 */
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const vocabularySchema = z.preprocess(
  (v) => (isPlainObject(v) ? v : undefined),
  z.object({
    productIgnoreWords: termListSchema,
    productCategories: z.preprocess(
      (v) => (Array.isArray(v)
        ? v
            .filter((c): c is Record<string, unknown> => isPlainObject(c) && typeof c.name === "string" && c.name.trim() !== "")
            .map((c) => ({ name: String(c.name).trim().slice(0, 80), terms: c.terms }))
            .slice(0, 20)
        : []),
      z.array(z.object({ name: z.string(), terms: termListSchema })),
    ),
    priceTerms: termListSchema,
    conditionTerms: termListSchema,
    verifiableTerms: termListSchema,
    cardEquivalents: z.preprocess(
      (v) => (Array.isArray(v) ? v.filter(Array.isArray).slice(0, 50) : []),
      z.array(termListSchema),
    ).transform((groups) => groups.filter((g) => g.length >= 2)),
    processSteps: termListSchema,
    offerTerms: termListSchema,
    offerNameIgnore: termListSchema,
    advancedLevelTerms: termListSchema,
    completedMarkers: termListSchema,
  }).optional(),
);

const fieldConfigSchema = z.object({
  key: z.string(),
  label: z.string().optional(),
  permissions: z.array(z.enum(["read", "cite", "write"])).optional().default(["read"]),
  mask: z.enum(["none", "partial", "email"]).optional(),
});

const derivedFieldSchema = z.object({
  id: z.string(),
  label: z.string(),
  parts: z
    .array(
      z.object({
        kind: z.enum(["field", "text"]),
        entity: z.enum(["contact", "deal"]).optional(),
        key: z.string().optional(),
        take: z.enum(["all", "first", "last"]).optional(),
        count: z.number().int().min(0).max(100).optional(),
        digitsOnly: z.boolean().optional(),
        charset: z.enum(["all", "digits", "letters"]).optional(),
        letterCase: z.enum(["keep", "upper", "lower", "capitalize"]).optional(),
        accents: z.enum(["keep", "strip"]).optional(),
        text: z.string().optional(),
      }),
    )
    .optional()
    .default([]),
  mask: z.enum(["none", "partial", "email"]).optional(),
});

// Fecho das respostas: frases que o motor põe no fim, por tipo de resposta.
const replyEndingRuleSchema = z.object({
  enabled: z.boolean().optional().default(false),
  phrases: z.array(z.string()).optional().default([]),
  buttons: z.array(z.string()).optional(),
});
const replyEndingSchema = z.object({
  /** No assunto: true = segue o agente. */
  inherit: z.boolean().optional(),
  procedure: replyEndingRuleSchema.optional().default({ enabled: false, phrases: [] }),
  info: replyEndingRuleSchema.optional().default({ enabled: false, phrases: [] }),
});

/** Lembretes antes de encerrar (até 3), cada um com o próprio prazo. */
const followUpStepsSchema = z.preprocess(
  (v) => (Array.isArray(v) ? v.filter((s) => s && typeof s === "object" && Number((s as { after?: unknown }).after) > 0).slice(0, 3) : []),
  z.array(z.object({
    after: z.coerce.number().int().min(1),
    mode: z.enum(["fixed", "by_reply", "generated"]).optional().default("fixed"),
    message: optionalText,
    procedureMessage: optionalText,
    questionMessage: optionalText,
  })),
);

/**
 * Cliente sem responder neste assunto. Vazio: vale a regra do agente.
 * Lembretes próprios substituem os do agente; no fim do prazo, encerra (como
 * o agente) ou transfere para o destino do assunto.
 */
const themeIdleSchema = z.object({
  followUps: followUpStepsSchema.optional(),
  closeAfter: z.coerce.number().int().min(1).optional(),
  onTimeout: z.enum(["close", "handoff"]).optional().default("close"),
  /** Mensagem ao transferir no fim do prazo. Vazio: a do destino do assunto. */
  timeoutMessage: optionalText,
}).optional();

/** Ligação do consumidor (régua, assunto, inatividade) a um objetivo. Validada na publicação. */
const objectiveIdRefSchema = z.string().trim().min(1).max(64).optional();

const themeSchema = z.object({
  id: z.string(),
  name: z.string(),
  when: z.array(z.string()).optional().default([]),
  examples: z.array(z.string()).optional().default([]),
  instructions: z.string(),
  allowedTools: z.array(z.string()).optional().default([]),
  allowedKnowledgeDocIds: z.array(z.string()).optional().default([]),
  allowedMessageModelIds: z.array(z.string()).optional().default([]),
  knowledgeDocIds: z.array(z.string()).optional().default([]),
  messageModelIds: z.array(z.string()).optional().default([]),
  productPolicy: productPolicySchema.optional().default({
    enabled: false,
    maxItems: 3,
    showPrice: false,
    showConditions: false,
    showImage: false,
    showLink: false,
    citableFields: [],
    allowedProductIds: [],
    actions: [],
  } as any),
  handoffDestination: destinationSchema.optional(),
  // A tela tinha o botão, mas o schema descartava o valor ao salvar.
  directHandoff: z.boolean().optional().default(false),
  /** Objetivo da inatividade deste assunto (lembretes só enquanto pendente). Vazio: como antes. */
  objectiveId: objectiveIdRefSchema,
  idle: themeIdleSchema,
  tabulationId: z.string().optional(),
  maxTurns: z.number().int().min(0).optional(),
  answerBy: z.enum(["self"]).or(z.string()).optional().default("self"),
  replyEnding: replyEndingSchema.optional(),
  /** Material + mensagem pronta neste assunto (vazio = o do agente). */
  messageModelMode: z.enum(MESSAGE_MODEL_MODES).optional(),
});

const ruleConditionSchema = z.object({
  type: z.enum([
    "message_type",
    "keywords",
    "contact_tag",
    "first_message",
    "out_of_hours",
    "deal_stage",
    "field_equals",
    "no_deal",
    "survey_received",
    "media_kind",
    "reply_to_template",
  ]),
  values: z.array(z.string()).optional().default([]),
  field: z.string().optional(),
  expected: z.string().optional(),
  negate: z.boolean().optional(),
});

const ruleActionSchema = z.object({
  type: z.enum([
    "send_message",
    "set_theme",
    "handoff",
    "add_tag",
    "close_conversation",
    "no_reply",
    "send_message_model",
    "send_whatsapp_template",
    "set_variable",
    "record_knowledge_gap",
  ]),
  message: optionalText,
  themeId: z.string().optional(),
  destination: destinationSchema.optional(),
  tag: z.string().optional(),
  variable: z
    .object({ key: z.string(), value: z.string() })
    .optional(),
  modelId: z.string().optional(),
  /** Só no_reply. Valor desconhecido volta ao padrão ("none"). */
  releaseTo: z.enum(["none", "queue", "department"]).optional().catch(undefined),
});

const ruleSchema = z.object({
  id: z.string(),
  name: z.string(),
  order: z.number().int().min(0).optional().default(0),
  // A tela liga/desliga a regra; sem o campo no schema o valor sumia ao
  // salvar e a regra desligada continuava rodando.
  enabled: z.boolean().optional().default(true),
  conditions: z.array(ruleConditionSchema).optional().default([]),
  actions: z.array(ruleActionSchema).optional().default([]),
});

const fallbackSchema = z.object({
  unknown: z.object({
    message: optionalText,
    action: z.enum(["handoff", "silence"]).optional(),
    retries: z.number().int().min(0).optional(),
  }).optional(),
  humanRequest: z.object({ message: optionalText }).optional(),
  noSource: z.object({ message: optionalText }).optional(),
  error: z.object({ message: optionalText }).optional(),
  confusion: z.object({ action: z.enum(["rephrase", "handoff"]).optional() }).optional(),
}).optional();

const scopeSchema = z.object({
  message: optionalText,
  onInsist: z.enum(["handoff", "close"]).optional(),
  forbidden: z.array(z.object({
    subject: z.string(),
    destination: destinationSchema.optional(),
  })).optional().default([]),
}).optional();

const inactivitySchema = z.object({
  enabled: z.boolean().optional().default(false),
  nudgeAfter: z.number().int().min(0).optional().default(30),
  nudgeMessage: optionalText,
  closeAfter: z.number().int().min(0).optional().default(1440),
  closeMessage: optionalText,
  /**
   * Lembretes antes de encerrar (até 3), cada um com o próprio prazo desde a
   * última mensagem do agente. Vazio: vale o aviso único (nudgeAfter).
   */
  lostDeal: z.object({
    enabled: z.boolean().optional(),
    stageId: z.string().optional(),
    reasonId: z.string().optional(),
  }).optional(),
  followUps: followUpStepsSchema.optional(),
  /** Objetivo que decide se o lembrete sai. Vazio: como antes. */
  objectiveId: objectiveIdRefSchema,
}).optional();

/** Modelo da Meta para envio automático fora das 24 h. */
const autoSendTemplateSchema = z.object({
  name: z.string().trim().min(1),
  language: optionalText,
  variables: z.array(z.string()).max(10).optional(),
  purpose: optionalText,
});

const autoSendTemplatesSchema = z.preprocess(
  (v) => (Array.isArray(v) ? v.filter((t) => t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string" && (t as { name: string }).name.trim()).slice(0, 10) : undefined),
  z.array(autoSendTemplateSchema).optional(),
);

/** Regras comuns dos envios automáticos. Sem a chave: nada muda. */
const autoSendSchema = z.object({
  sendWindow: z.array(z.object({
    day: z.number().int().min(0).max(6),
    start: z.string(),
    end: z.string(),
  })).max(21).optional(),
  maxPerDay: z.coerce.number().int().min(1).max(5).optional().default(2),
  templates: autoSendTemplatesSchema,
  autoPickTemplates: z.boolean().optional().default(true),
  noTemplate: z.enum(["task", "handoff", "skip"]).optional().default("task"),
  optOutTerms: z.array(z.string()).max(30).optional(),
  optOutDays: z.coerce.number().int().min(1).max(365).optional().default(30),
  presendRecheck: z.boolean().optional(),
}).optional();

const schedulingSchema = z.object({
  enabled: z.boolean().optional().default(false),
  maxDaysAhead: z.coerce.number().int().min(1).max(30).optional().default(7),
  laterDefaultHours: z.coerce.number().int().min(1).max(24).optional().default(3),
  fallbackMessage: optionalText,
  stopOnStageChange: z.boolean().optional().default(false),
}).optional();

// ─── Objetivo da missão (follow-up orientado a resultado) ───────────────
// Esquema próprio de objetivo (NÃO reaproveita ainda o completionCriteria do
// onboarding nem o leitor de context.ts: decisão do dono pendente, ver PR).
// Liga o resultado ao follow-up (régua, assunto, inatividade).
// Sem a chave `objectives` nada muda. Nenhum termo de produto aqui.

/** Mesmo formato de id de `decision-record.ts` (só caracteres seguros). */
export const OBJECTIVE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/** De onde vem o fato: fontes genéricas do CRM. */
const factRefSchema = z.discriminatedUnion("source", [
  /** Campo do negócio: embutido (status, value, expectedClose, lostReason) ou id de campo personalizado. */
  z.object({ source: z.literal("deal_field"), key: z.string().trim().min(1) }),
  /** Campo do contato: embutido (email, phone...) ou id de campo personalizado. */
  z.object({ source: z.literal("contact_field"), key: z.string().trim().min(1) }),
  /** Etiqueta do contato, pelo nome ou pelo id. */
  z.object({ source: z.literal("contact_tag"), tag: z.string().trim().min(1) }),
  /** Etiqueta do negócio, pelo nome ou pelo id. */
  z.object({ source: z.literal("deal_tag"), tag: z.string().trim().min(1) }),
  /** Etapa atual do negócio (valor = ids de etapa). */
  z.object({ source: z.literal("deal_stage") }),
  /** Evento do negócio (`deal_events.type`); com `metaKey`, só conta se o evento traz essa chave. */
  z.object({
    source: z.literal("deal_event"),
    eventType: z.string().trim().min(1),
    metaKey: z.string().trim().min(1).optional(),
    /** A partir de quando o evento conta. Padrão "any": conclusão anterior à âncora (última mensagem do agente) também vale. */
    since: z.enum(["anchor", "row_created", "any"]).optional().default("any"),
  }),
  /** Variável coletada na conversa. */
  z.object({ source: z.literal("collected_variable"), key: z.string().trim().min(1) }),
]);

const factConditionSchema = z.object({
  ref: factRefSchema,
  operator: z.enum([
    "equals", "not_equals", "in", "not_in",
    "filled", "empty",
    "present", "absent",
    "gte", "lte",
    "date_passed", "date_future",
    "occurred",
  ]),
  value: z.union([z.string().max(200), z.array(z.string().max(200)).max(20)]).optional(),
  /** Fonte sem valor (campo vazio, negócio ausente): "unknown" (padrão) ou "no_match". */
  missing: z.enum(["unknown", "no_match"]).optional().default("unknown"),
});

/** Uma condição ou uma lista (qualquer uma verdadeira vale). */
const factConditionsSchema = z.preprocess(
  (v) => (v && typeof v === "object" && !Array.isArray(v) ? [v] : v),
  z.array(factConditionSchema).min(1).max(5),
);

const objectiveWindowSchema = z.object({
  /** Dias desde o 1º passo do objetivo; depois disso a janela fecha. */
  windowDays: z.coerce.number().int().min(1).max(90).optional(),
  /** Campo de data que fecha a janela (ex.: validade de uma proposta). */
  deadline: factRefSchema.optional(),
  /** Teto de envios por objetivo na conversa (soma todas as réguas ligadas). */
  maxFollowups: z.coerce.number().int().min(1).max(10).optional().default(3),
  /** Horário próprio. Vazio: o de `autoSend.sendWindow`. */
  sendWindow: z.array(z.object({
    day: z.number().int().min(0).max(6),
    start: z.string(),
    end: z.string(),
  })).max(21).optional(),
});

const objectiveSchema = z.object({
  id: z.string().trim().regex(OBJECTIVE_ID_PATTERN),
  description: z.string().trim().min(1).max(300),
  /** Concluído quando qualquer condição é verdadeira. */
  completionFact: factConditionsSchema,
  /** Pendente quando qualquer condição é verdadeira. Ausente: "legível e não concluído" = pendente. */
  pendingFact: factConditionsSchema.optional(),
  /** Quando o follow-up pode sair. Só vale com o estado "pendente". */
  followupCondition: objectiveWindowSchema.optional().default({ maxFollowups: 3 }),
  /** Fato desconhecido: segura (padrão), cancela ou envia. */
  unknownPolicy: z.enum(["hold", "cancel", "send"]).optional().default("hold"),
  /**
   * Conclusão e pendência verdadeiras ao mesmo tempo: "unknown" (padrão, a
   * decisão fica exposta e segura) ou "completion" (a conclusão vence, para
   * fontes que se acumulam, como etiquetas).
   */
  onConflict: z.enum(["unknown", "completion"]).optional().default("unknown"),
  /** "hold": reconfere a cada N min e desiste depois do teto. */
  recheckMinutes: z.coerce.number().int().min(5).max(24 * 60).optional().default(30),
  holdMaxMinutes: z.coerce.number().int().min(10).max(7 * 24 * 60).optional().default(24 * 60),
  /** false (padrão): decide e registra, mas não envia (modo sombra). */
  sendEnabled: z.boolean().optional().default(false),
});

/** Até 5 objetivos por agente. Sem a chave, nada muda. */
const objectivesSchema = z.preprocess(
  (v) => (Array.isArray(v) ? v.filter((o) => o && typeof o === "object").slice(0, 5) : undefined),
  z.array(objectiveSchema).optional(),
);

/** Réguas de follow-up por etapa: até 10, cada uma com até 5 passos. */
const followUpSequencesSchema = z.preprocess(
  (v) => (Array.isArray(v) ? v.filter((s) => s && typeof s === "object").slice(0, 10) : undefined),
  z.array(z.object({
    id: z.string().trim().min(1),
    name: z.string().optional().default(""),
    enabled: z.boolean().optional().default(true),
    dealStages: z.array(z.string()).optional().default([]),
    steps: z.preprocess(
      (v) => (Array.isArray(v) ? v.filter((s) => s && typeof s === "object" && Number((s as { after?: unknown }).after) > 0).slice(0, 5) : []),
      z.array(z.object({
        after: z.coerce.number().int().min(10).max(60 * 24 * 30),
        mode: z.enum(["fixed", "generated"]).optional().default("fixed"),
        message: optionalText,
        templates: autoSendTemplatesSchema,
      })),
    ),
    stopOnStageChange: z.boolean().optional().default(true),
    /** Objetivo que decide se o passo sai (conclusão, janela, teto). Vazio: como antes. */
    objectiveId: objectiveIdRefSchema,
    onEnd: z.object({
      action: z.enum(["none", "close", "handoff", "move_stage", "add_tag"]).optional().default("none"),
      after: z.coerce.number().int().min(10).max(60 * 24 * 30).optional(),
      stageId: optionalText,
      tag: optionalText,
      destination: destinationSchema.optional(),
      message: optionalText,
    }).optional(),
  })).optional(),
);

// Réguas de similaridade são opções com nome; os números ficam no motor
// (services/ai-v2/similarity-presets).
const themeRecognitionSchema = z.object({
  preset: z.enum(["strict", "balanced", "loose"]).optional(),
}).optional();

/** `tabulation.transferFallbackId` = sem padrão ao transferir. */
export const TRANSFER_FALLBACK_NONE = "none";

const tabulationSchema = z.object({
  enabled: z.boolean().optional().default(false),
  when: z.enum(["on_close", "on_transfer", "always"]).optional().default("on_close"),
  required: z.boolean().optional().default(false),
  fallbackId: z.string().optional(),
  transferFallbackId: z.string().optional(),
  byTheme: z.record(z.string(), z.string()).optional().default({}),
  mode: z.enum(["suggest", "require"]).optional().default("suggest"),
  strategy: z.enum(["fixed", "ai"]).optional(),
  allowedIds: z.array(z.string()).optional(),
  instructions: optionalText,
}).optional();

const entryConfigSchema = z.object({
  openingEnabled: z.boolean().optional().default(true),
  openingMessage: optionalText,
  confirmationMessage: optionalText,
  identificationMessage: optionalText,
  onDealNotFound: z.enum(["ask_identification", "create_deal", "handoff"]).optional().default("ask_identification"),
  confirmContact: z.boolean().optional().default(true),
  confirmationFields: z.array(z.string()).optional().default([]),
  confirmationMode: z.enum(["combined", "separate_turn"]).optional().default("combined"),
  automationVariablesMapping: z.record(z.string(), z.string()).optional().default({}),
  maxAttempts: z.number().int().min(1).optional().default(2),
  /** Ao receber conversa de outro agente de IA: apresenta-se ou segue como se fosse o mesmo. */
  onAiTransfer: z.enum(["present", "continue"]).optional().default("present"),
  /** Volta da fila para o mesmo agente: refaz boas-vindas/confirmação ("present") ou segue ("continue"). */
  onQueueReturn: z.enum(["present", "continue"]).optional().catch(undefined),
  /**
   * 1º atendimento: o que o agente leva ao assumir uma conversa sem responsável.
   * Ausente = `take_unowned` (contato e negócio em escopo sem dono ou com dono IA).
   * Sem `.default()`: valor desconhecido volta a ausente, como os vizinhos.
   */
  firstAttendanceOwnership: z.enum(["take_unowned", "conversation_only"]).optional().catch(undefined),
});

const summaryConfigSchema = z.object({
  enabled: z.boolean().optional().default(false),
  verbosity: z.enum(["minimal", "standard", "detailed"]).optional().default("standard"),
  everyTurn: z.boolean().optional().default(false),
});

const closureConfigSchema = z.object({
  summary: summaryConfigSchema.optional(),
  postCloseWindowHours: z.number().min(0).optional().default(6),
  courtesyBehavior: z.enum(["no_reply", "short_reply", "reopen_and_route", "ask_with_options", "handoff"]).optional().default("no_reply"),
  newDemandBehavior: z.enum(["no_reply", "short_reply", "reopen_and_route", "ask_with_options", "handoff"]).optional().default("reopen_and_route"),
  ambiguousBehavior: z.enum(["no_reply", "short_reply", "reopen_and_route", "ask_with_options", "handoff"]).optional().default("ask_with_options"),
  goodbyeMessage: optionalText,
  lossReasons: z.object({
    enabled: z.boolean().optional(),
    reasonIds: z.array(z.string()).optional(),
  }).optional(),
  returnToOriginStage: z.boolean().optional().default(true),
  nextAutomationStepId: z.string().optional(),
  fieldUpdates: z
    .array(z.object({ entity: z.enum(["contact", "deal"]), key: z.string(), value: z.string() }))
    .optional()
    .default([]),
  shortReplyMessage: optionalText,
  postCloseMessages: z.object({ courtesy: optionalText, new_demand: optionalText, ambiguous: optionalText }).optional(),
  postCloseQuestion: z.object({ message: optionalText, yesLabel: optionalText, noLabel: optionalText }).optional(),
});

const limitsConfigSchema = z.object({
  maxCourtesyReplies: z.number().int().min(0).optional().default(1),
  maxHelpOffers: z.number().int().min(0).optional().default(1),
  maxStalledExchanges: z.number().int().min(0).optional().default(2),
  stalledExchangesAction: z.enum(["handoff", "close"]).optional().default("handoff"),
  nonsenseLimit: z.number().int().min(0).optional().default(3),
  nonsenseAction: z.enum(["warn_and_silence", "handoff"]).optional().default("warn_and_silence"),
  silenceMinutes: z.number().int().min(0).optional().default(30),
  loopDetectionWindowMinutes: z.number().int().min(0).optional().default(60),
  maxLoopCount: z.number().int().min(0).optional().default(3),
  /** Sem efeito desde a detecção de ciclo (engine.resolveHandoffDestination); fica só para configs antigas. */
  maxAiTransfers: z.number().int().min(0).optional().default(3),
});

const mediaKindConfigSchema = z.object({
  action: z.enum(["transcribe", "ask_text", "handoff", "describe"]),
  askTextMessage: optionalText,
  handoffMessage: optionalText,
  notUnderstoodMessage: optionalText,
});

const mediaConfigSchema = z.object({
  audio: mediaKindConfigSchema.optional().default({ action: "handoff" }),
  image: mediaKindConfigSchema.optional().default({ action: "handoff" }),
  document: mediaKindConfigSchema.optional().default({ action: "handoff" }),
  confirmUnderstanding: z.boolean().optional().default(true),
  maxDurationSeconds: z.number().int().optional(),
  maxSizeBytes: z.number().int().optional(),
});

const sentimentConfigSchema = z.object({
  enabled: z.boolean().optional().default(false),
  threshold: z.enum(["any", "dissatisfied", "angry"]).optional().default("dissatisfied"),
  action: z.enum(["handoff", "notify_and_continue", "log_only"]).optional().default("handoff"),
  notifyUserId: z.string().optional(),
});

const surveyConfigSchema = z.object({
  enabled: z.boolean().optional().default(false),
  type: z.enum(["nps", "csat", "binary"]).optional().default("nps"),
  when: z.enum(["immediate", "after_hours", "next_day"]).optional().default("immediate"),
  question: z.string().optional().default("Como foi o atendimento?"),
  askReason: z.boolean().optional().default(true),
  maxFrequencyDays: z.number().int().min(0).optional().default(30),
});

const onboardingStepSchema = z.object({
  id: z.string(),
  name: z.string(),
  goal: z.string(),
  openingMessage: optionalText,
  collectFields: z.array(z.string()).optional().default([]),
  completionCriteria: z.object({
    type: z.enum(["field_filled", "client_reply", "stage", "action"]),
    field: z.string().optional(),
    value: z.string().optional(),
    action: z.string().optional(),
  }),
  allowedTools: z.array(z.string()).optional().default([]),
  knowledgeDocIds: z.array(z.string()).optional().default([]),
  messageModelIds: z.array(z.string()).optional().default([]),
  handoffOnStuck: destinationSchema,
  maxAttempts: z.number().int().min(1).optional().default(2),
  reminderHours: z.number().int().min(0).optional().default(24),
});

const onboardingConfigSchema = z.object({
  steps: z.array(onboardingStepSchema).optional().default([]),
  onEmptyDeal: z.enum(["ask", "generic", "handoff"]).optional().default("ask"),
  trackProgress: z.boolean().optional().default(true),
  finalActions: z.array(z.record(z.string(), z.unknown())).optional().default([]),
  deliveryAgentId: z.string().optional(),
});

const costCapSchema = z.object({
  maxUsdPerDay: z.number().min(0),
  maxUsdPerMonth: z.number().min(0),
  action: z.enum(["handoff"]).optional().default("handoff"),
});

export const v2AgentConfigSchema = z.object({
  name: z.string(),
  flow: z.enum(["reception", "full", "onboarding"]).optional().default("full"),
  channelIds: z.array(z.string()).optional().default([]),
  model: z.string().optional().default("gpt-4o-mini"),
  responseBehavior: z.enum(["objective", "balanced", "natural", "creative"]).optional().default("balanced"),
  tone: z.string().min(1),
  globalRules: z.array(z.string()).optional().default([]),
  variables: z.array(z.object({ key: z.string(), value: z.string() })).optional().default([]),
  contextFields: z.object({
    contact: z.array(fieldConfigSchema).optional().default([]),
    deal: z.array(fieldConfigSchema).optional().default([]),
  }).optional().default({ contact: [], deal: [] }),
  dealSelection: z.enum(["latest", "ask"]).optional().default("latest"),
  includeLostDeals: z.boolean().optional(),
  entry: entryConfigSchema.prefault({}),
  themes: z.array(themeSchema).optional().default([]),
  rules: z.array(ruleSchema).optional().default([]),
  handoff: z.object({
    defaultDestination: destinationSchema,
    message: optionalText.default("Vou transferir para um atendente."),
    humanRequestKeywords: z.array(z.string()).optional().default(["humano", "pessoa", "atendente", "consultor"]),
    /** Pediu uma pessoa e já disse o assunto: tenta resolver antes (padrão) ou transfere direto. */
    humanRequestWithSubject: z.enum(["answer_first", "transfer"]).optional(),
    whileQueued: z.enum(["notify", "answer"]).optional(),
    queuedMessage: optionalText,
    moveToStageId: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().optional(),
    ),
    leads: z.object({
      enabled: z.boolean().optional(),
      roleIds: z.array(z.string()).optional(),
      userIds: z.array(z.string()).optional(),
    }).optional(),
    /** Rede de segurança do silêncio. Ausente ou desligada = nada muda. */
    silenceSafetyNet: z.object({
      enabled: z.boolean().optional().catch(undefined),
      afterMinutes: z.number().int().min(5).max(10080).optional().catch(undefined),
    }).optional().catch(undefined),
    /** Transferência sem destino. Ausente ou valor desconhecido = comportamento de sempre. */
    noDestination: z.object({
      mode: z.enum(["off", "keep_ai", "fallback_department", "queue_with_notice"]).optional().catch(undefined),
      fallbackDestination: z.object({ type: z.enum(["department", "user", "distribution_rule"]), id: z.string().optional() }).optional().catch(undefined),
      notice: optionalText,
      requireOnline: z.boolean().optional().catch(undefined),
      treatFullQueueAsUnavailable: z.boolean().optional().catch(undefined),
    }).optional().catch(undefined),
    /** Previsão de espera na transferência. Ausente ou "off" = comportamento de sempre. */
    waitEstimate: z.object({
      mode: z.enum(["off", "above_threshold", "always"]).optional().catch(undefined),
      thresholdMinutes: z.number().int().min(1).max(1440).optional().catch(undefined),
      windowMinutes: z.number().int().min(15).max(240).optional().catch(undefined),
      minSamples: z.number().int().min(3).max(50).optional().catch(undefined),
      minutesPerService: z.number().int().min(1).max(240).optional().catch(undefined),
      concurrentPerAgent: z.number().int().min(1).max(50).optional().catch(undefined),
      minMinutes: z.number().int().min(1).max(1440).optional().catch(undefined),
      maxMinutes: z.number().int().min(1).max(1440).optional().catch(undefined),
      busyMessage: optionalText,
      unknownMessage: optionalText,
      closedMessage: optionalText,
      waitLabel: optionalText,
      laterLabel: optionalText,
      laterAction: z.enum(["keep_queue", "close", "callback_task"]).optional().catch(undefined),
      laterTabulationId: optionalText,
    }).optional().catch(undefined),
    /** Alerta de prazo da transferência. Ausente (padrão) = nenhum aviso. */
    slaAlert: z.object({
      minutes: z.number().int().min(1).max(10080).optional().catch(undefined),
      notify: z.enum(["admins", "department"]).optional().catch(undefined),
    }).optional().catch(undefined),
    /** Valor desconhecido volta ao padrão em vez de derrubar a leitura da config. */
    departmentDistribution: z.enum(["org", "department", "tag_only"]).optional().catch(undefined),
    transferScope: z.enum(["follow_department", "conversation_only"]).optional().catch(undefined),
  }).optional().default({
    defaultDestination: { type: "department" } as V2Destination,
    message: "Vou transferir para um atendente.",
    humanRequestKeywords: ["humano", "pessoa", "atendente", "consultor"],
  } as any),
  closure: closureConfigSchema.prefault({}),
  limits: limitsConfigSchema.prefault({}),
  media: mediaConfigSchema.prefault({}),
  productPolicy: productPolicySchema.optional(),
  sentiment: sentimentConfigSchema.prefault({}),
  survey: surveyConfigSchema.prefault({}),
  onboarding: onboardingConfigSchema.optional(),
  allowedDomains: z.array(z.string()).optional().default([]),
  autonomyMode: z.enum(["auto", "suggest"]).optional().default("suggest"),
  simulateTyping: z.boolean().optional().default(true),
  typingPerCharMs: z.number().int().min(0).max(200).optional().default(25),
  markMessagesRead: z.boolean().optional().default(true),
  costCap: costCapSchema.optional(),
  dailyTokenCap: z.number().int().min(0).optional(),
  enabledTools: z.array(z.string()).optional().default([]),
  // Etiquetas e etapas que as ações liberadas podem usar. Sem lista, o
  // modelo inventava o nome da etiqueta e o id da etapa.
  actionOptions: z
    .object({
      tags: z.array(z.string()).optional().default([]),
      stageIds: z.array(z.string()).optional().default([]),
    })
    .optional(),
  toolGovernor: z
    .object({
      maxCallsPerTurn: z.number().int().min(1).optional().default(6),
      maxRepeatsPerTool: z.number().int().min(1).optional().default(2),
    })
    .optional()
    .default({ maxCallsPerTurn: 6, maxRepeatsPerTool: 2 } as any),
  allowedKnowledgeDocIds: z.array(z.string()).optional().default([]),
  allowedMessageModelIds: z.array(z.string()).optional().default([]),
  /** Flows publicados que o agente pode enviar. Vazio = nenhum. */
  allowedFlowIds: z.array(z.string()).optional().default([]),
  allowedPhoneNumbers: z.array(z.string()).optional().default([]),
  // Resposta por áudio. Desligada por padrão; a chave do provedor é do agente.
  voice: z
    .object({
      enabled: z.boolean().optional().default(false),
      provider: z.enum(["elevenlabs"]).optional().default("elevenlabs").catch("elevenlabs"),
      voiceId: optionalText,
      model: z.enum(["eleven_flash_v2_5", "eleven_multilingual_v2", "eleven_v3"]).optional().default("eleven_flash_v2_5").catch("eleven_flash_v2_5"),
      // Ajustes da voz: vazio = padrão do modelo. Valor fora da faixa é descartado.
      settings: z
        .object({
          stability: z.number().min(0).max(1).optional().catch(undefined),
          similarityBoost: z.number().min(0).max(1).optional().catch(undefined),
          style: z.number().min(0).max(1).optional().catch(undefined),
          speakerBoost: z.boolean().optional().catch(undefined),
          speed: z.number().min(0.7).max(1.2).optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
      mode: z.enum(["mirror", "agent"]).optional().default("mirror").catch("mirror"),
      guidance: optionalText,
      permissionQuestion: optionalText,
      companionText: optionalText,
      companionLine: z.enum(["always", "data", "off"]).optional().default("always").catch("always"),
      // De onde vem o texto falado: "model" (padrão) usa o roteiro que o
      // modelo escreve junto da resposta; "rewrite" sempre reescreve a
      // resposta conferida para fala, com o estilo das orientações.
      // Roteiro de áudio no jeito da missão (ausente = como antes).
      scriptStyle: z.enum(["mission"]).optional().catch(undefined),
      // Frase de identificação do 1º áudio com scriptStyle=mission, se o roteiro não trouxer.
      identityText: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().max(VOICE_IDENTITY_MAX_CHARS).optional()),
      speechFrom: z.enum(["model", "rewrite"]).optional().default("model").catch("model"),
      maxChars: z.number().int().min(80).max(1200).optional().default(450).catch(450),
      maxPerConversation: z.number().int().min(1).max(30).optional().default(4).catch(4),
      dailyCharCap: z.number().int().min(0).optional().default(20000).catch(20000),
      // Entrega protegida do áudio (desligada por padrão, como antes): espera de 30 s sem desfecho = incerta,
      // descarte se chegou mensagem nova na síntese, cancelamento no job e reconciliador.
      deliveryGuard: z.boolean().optional().catch(undefined),
    })
    .optional(),
  responseLength: z.enum(["short", "medium", "long"]).optional().default("medium"),
  /** Privacidade do contato nas mensagens. Ausente = primeiro nome apenas (padrão). */
  privacy: z.object({
    greetingFirstNameOnly: z.boolean().optional().catch(undefined),
    contactPlaceholderNames: z.array(z.string().min(1).max(60)).max(50).optional().catch(undefined),
  }).optional().catch(undefined),
  emojis: z.enum(["none", "light", "moderate"]).optional().default("none"),
  bold: z.enum(["auto", "key", "off"]).optional(),
  // Avisos temporários. Linha sem texto ou sem início (recém-adicionada na
  // tela) é descartada em vez de recusar o rascunho inteiro.
  notices: z.preprocess(
    (v) =>
      Array.isArray(v)
        ? v
            .filter((n) => n && typeof n === "object" && typeof n.message === "string" && n.message.trim() && typeof n.startsAt === "string" && n.startsAt.trim())
            .map((n) => ({ ...n, message: n.message.trim(), id: typeof n.id === "string" && n.id ? n.id : `aviso-${String(n.startsAt)}` }))
            .slice(0, 20)
        : [],
    z.array(
      z.object({
        id: z.string(),
        title: optionalText,
        message: z.string(),
        startsAt: z.string(),
        endsAt: optionalText,
        themeIds: z.array(z.string()).optional().default([]),
        when: z.array(z.string()).optional().default([]),
        holdTransfers: z.boolean().optional().default(true),
      }),
    ),
  ),
  calendar: z
    .object({
      // Linha incompleta (recém-adicionada na tela, sem descrição ou data)
      // é descartada em vez de recusar o rascunho inteiro.
      events: z.preprocess(
        (v) =>
          Array.isArray(v)
            ? v
                .filter((e) => e && typeof e === "object" && typeof e.title === "string" && e.title.trim() && /^\d{4}-\d{2}-\d{2}$/.test(String(e.start)))
                .map((e) => ({ ...e, title: e.title.trim(), end: /^\d{4}-\d{2}-\d{2}$/.test(String(e.end ?? "")) && e.end >= e.start ? e.end : undefined }))
                .slice(0, 500)
            : [],
        z.array(
          z.object({
            id: z.string(),
            start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            title: z.string().min(1),
          }),
        ),
      ),
    })
    .optional(),
  structuredOutput: z.boolean().optional().default(false),
  fallback: fallbackSchema,
  scope: scopeSchema,
  replyEnding: replyEndingSchema.optional(),
  /** Mensagens prontas: o modelo pode pedir para ajustar o texto à conversa. */
  messageModelAdapt: z.boolean().optional().default(false),
  /** Material + mensagem pronta no mesmo turno: o que o cliente recebe. */
  messageModelMode: z.enum(MESSAGE_MODEL_MODES).optional(),
  // "model" (padrão): além das regras, um modelo confere cada afirmação da
  // resposta contra os materiais. "rules": só as regras fixas.
  groundingCheck: z.enum(["model", "rules"]).optional(),
  // Nome de oferta inventado: "off" (padrão) não confere; "flag" marca o nome
  // citado após um termo de vocabulary.offerTerms que não está no catálogo, nas
  // fontes nem no texto do cliente. Sem offerTerms, inerte.
  offerNameCheck: z.enum(["off", "flag"]).optional(),
  // Fatia do limite de fontes da checagem por modelo reservada à evidência do
  // turno quando as fontes passam do limite (padrão 0,5). Cabendo, sem efeito.
  groundingEvidenceShare: z.number().min(0.1).max(0.9).optional(),
  // Prazo (ms) da reformulação da pergunta para a busca nos materiais. Estourou
  // ou falhou: o turno segue com a pergunta original (padrão 3500).
  queryRewriteTimeoutMs: z.number().int().min(500).max(30000).optional(),
  // Quando a conferência barra uma frase e a reescrita não resolve:
  // "handoff" (padrão) transfere; "answer" manda o que sobrou da resposta
  // conferida e diz que vai confirmar o ponto, sem transferir.
  groundingFallback: z.enum(["handoff", "answer"]).optional(),
  // Finalidade da conversa: muda só o jeito de conduzir (venda consultiva,
  // cobrança, pós-venda). "support" (padrão) mantém o comportamento de antes.
  // Também aceita um id livre de perfil personalizado (retenção, acadêmico…):
  // vale com `profileGuide`; sem o guia, o motor trata como "support".
  conversationProfile: z.string().trim().regex(PROFILE_ID_PATTERN).optional(),
  profileGuide: z.string().trim().max(PROFILE_GUIDE_MAX).optional(),
  profileLabel: z.string().trim().max(PROFILE_LABEL_MAX).optional(),
  // Condução da conversa: trecho comum + bloco da missão. Desligada por padrão.
  conversationCraft: z
    .object({
      enabled: z.boolean().optional().default(false),
      mission: z.enum(MISSION_BLOCK_IDS).optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
  // O que o agente guarda do que a pessoa conta (motivo, momento, objeção…).
  // Vazio no perfil "sales" usa a lista padrão; nos outros, nada.
  personMemory: z
    .array(z.object({ key: z.string().trim().min(1).max(40), label: z.string().trim().min(1).max(120) }))
    .max(8)
    .optional()
    .catch(undefined),
  // "split": a resposta pode sair em até 3 mensagens curtas, como alguém
  // digitando. "single" (padrão): uma mensagem só.
  replyBubbles: z.enum(["single", "split"]).optional(),
  /** Frase usada quando groundingFallback="answer" tira o ponto que a pessoa pediu. */
  groundingFallbackMessage: z.string().max(300).optional(),
  /**
   * Ligado: se o cliente responde um disparo, o agente lê o texto do modelo
   * gravado no chat (e, se a bolha só tiver o nome, o texto salvo do modelo)
   * e continua a partir dessa resposta. Desligado: não busca esse texto.
   */
  useDispatchText: z.boolean().optional().default(false),
  /**
   * Disparo a que o cliente responde. Sem o bloco: o último modelo da
   * conversa (comportamento de sempre). "reply_to_first" usa a mensagem
   * respondida (citação ou botão) quando ela for um modelo da conversa.
   */
  dispatch: z
    .object({
      resolveBy: z.enum(["last_template", "reply_to_first"]).optional(),
      allowContentBody: z.boolean().optional(),
      recordFact: z.boolean().optional(),
    })
    .optional(),
  /**
   * Afirmação sem base marcada pelo verificador: "log" (padrão, fluxo de
   * sempre), "regenerate_once" (uma nova tentativa só com o que está na base)
   * ou "safe_fallback" (resposta neutra ou transferência).
   */
  unsupportedClaimPolicy: z.enum(["log", "regenerate_once", "safe_fallback"]).optional(),
  unsupportedClaimFallbackMessage: z.string().max(300).optional(),
  unsupportedClaimFallbackAction: z.enum(["message", "handoff"]).optional(),
  vocabulary: vocabularySchema,
  inactivity: inactivitySchema,
  autoSend: autoSendSchema,
  scheduling: schedulingSchema,
  followUpSequences: followUpSequencesSchema,
  objectives: objectivesSchema,
  tabulation: tabulationSchema,
  themeRecognition: themeRecognitionSchema,
  knowledgeSearch: z.object({ preset: z.enum(["all", "related", "close"]).optional() }).optional(),
  derivedFields: z.array(derivedFieldSchema).optional(),
  // Textos que o motor escreve ao cliente (aviso de fila, reenvio de anexo…).
  systemMessages: z
    .object(Object.fromEntries(SYSTEM_MESSAGE_KEYS.map((k) => [k, optionalText])) as Record<string, typeof optionalText>)
    .partial()
    .optional(),
  businessHours: z
    .object({
      enabled: z.boolean().optional().default(false),
      timezone: z.string().optional().default("America/Sao_Paulo"),
      weekdays: z
        .array(
          z.object({
            day: z.number().int().min(0).max(6),
            start: z.string(),
            end: z.string(),
          }),
        )
        .optional()
        .default([]),
      offHoursMessage: optionalText,
      outsideAction: z.enum(["message", "handoff", "silence"]).optional().default("message"),
      /** Feriados nacionais sem expediente da equipe (o "próximo horário" pula o feriado). */
      holidaysClosed: z.boolean().optional(),
      /** Pausas da equipe (treinamento, convenção…): atendimento humano parado no período. */
      closures: z.preprocess(
        (v) =>
          Array.isArray(v)
            ? v
                .filter((c) => c && typeof c === "object" && typeof c.startsAt === "string" && c.startsAt.trim() && typeof c.endsAt === "string" && c.endsAt.trim())
                .map((c) => ({ ...c, id: typeof c.id === "string" && c.id ? c.id : `pausa-${String(c.startsAt)}` }))
                .slice(0, 30)
            : [],
        z.array(z.object({ id: z.string(), label: optionalText, startsAt: z.string(), endsAt: z.string() })),
      ),
    })
    .optional()
    .nullable()
    .default(null),
});

export type V2AgentConfigInput = z.input<typeof v2AgentConfigSchema>;

const FIELD_LIKE = new Set(["deal_field", "contact_field", "collected_variable"]);
/** Operadores aceitos por fonte (objetivo da missão). */
const OBJECTIVE_OPERATORS: Record<string, readonly string[]> = {
  deal_field: ["equals", "not_equals", "in", "not_in", "filled", "empty", "gte", "lte", "date_passed", "date_future"],
  contact_field: ["equals", "not_equals", "in", "not_in", "filled", "empty", "gte", "lte", "date_passed", "date_future"],
  collected_variable: ["equals", "not_equals", "in", "not_in", "filled", "empty", "gte", "lte"],
  deal_stage: ["equals", "not_equals", "in", "not_in"],
  contact_tag: ["present", "absent"],
  deal_tag: ["present", "absent"],
  deal_event: ["occurred"],
};
const NEEDS_VALUE = new Set(["equals", "not_equals", "in", "not_in", "gte", "lte"]);

/**
 * Objetivos da missão: id repetido, ligação a objetivo que não existe (régua,
 * assunto, inatividade) e operador que não serve à fonte. Em execução, id
 * órfão é ignorado (vale o comportamento de antes); aqui ele barra a publicação.
 */
export function objectiveConfigIssues(data: Pick<V2AgentConfig, "objectives" | "followUpSequences" | "themes" | "inactivity">): Array<{ path: Array<string | number>; message: string }> {
  const issues: Array<{ path: Array<string | number>; message: string }> = [];
  const objectives = data.objectives ?? [];
  const ids = new Set<string>();
  objectives.forEach((objective, i) => {
    if (ids.has(objective.id)) issues.push({ path: ["objectives", i, "id"], message: `Objetivo "${objective.id}" repetido.` });
    ids.add(objective.id);
    const check = (kind: "completionFact" | "pendingFact", list: typeof objective.completionFact | undefined) => {
      (list ?? []).forEach((c, j) => {
        if (!(OBJECTIVE_OPERATORS[c.ref.source] ?? []).includes(c.operator)) {
          issues.push({ path: ["objectives", i, kind, j, "operator"], message: `O operador "${c.operator}" não vale para a fonte "${c.ref.source}".` });
        } else if (NEEDS_VALUE.has(c.operator) && (c.value === undefined || (Array.isArray(c.value) && c.value.length === 0) || c.value === "")) {
          issues.push({ path: ["objectives", i, kind, j, "value"], message: `O operador "${c.operator}" precisa de um valor.` });
        }
      });
    };
    check("completionFact", objective.completionFact);
    check("pendingFact", objective.pendingFact);
    const deadline = objective.followupCondition.deadline;
    if (deadline && !FIELD_LIKE.has(deadline.source)) {
      issues.push({ path: ["objectives", i, "followupCondition", "deadline"], message: "A data-limite precisa ser um campo (do negócio, do contato ou variável)." });
    }
  });
  const orphan = (id: string | undefined, path: Array<string | number>) => {
    if (id && !ids.has(id)) issues.push({ path, message: `Objetivo "${id}" não existe em objectives.` });
  };
  (data.followUpSequences ?? []).forEach((seq, i) => orphan(seq.objectiveId, ["followUpSequences", i, "objectiveId"]));
  (data.themes ?? []).forEach((theme, i) => orphan(theme.objectiveId, ["themes", i, "objectiveId"]));
  orphan(data.inactivity?.objectiveId, ["inactivity", "objectiveId"]);
  return issues;
}

export function validateV2Config(input: unknown): { ok: true; data: V2AgentConfig } | { ok: false; errors: z.ZodError } {
  const parsed = v2AgentConfigSchema.safeParse(input);
  if (!parsed.success) return { ok: false, errors: parsed.error };
  const objectiveIssues = objectiveConfigIssues(parsed.data as unknown as V2AgentConfig);
  if (objectiveIssues.length > 0) {
    return { ok: false, errors: new z.ZodError(objectiveIssues.map((i) => ({ code: "custom" as const, path: i.path, message: i.message }))) };
  }
  const { conversationProfile: id, profileGuide, profileLabel } = parsed.data;
  if (profileLabel && /[#\r\n\u2028\u2029]/.test(profileLabel)) {
    return {
      ok: false,
      errors: new z.ZodError([
        { code: "custom", path: ["profileLabel"], message: "O rótulo do perfil deve ter uma linha só, sem '#' e sem quebra de linha." },
      ]),
    };
  }
  // Guia com linha iniciada por '#' viraria um cabeçalho novo dentro do prompt.
  if (profileGuide && /(^|[\r\n\u2028\u2029])[ \t]*#/.test(profileGuide)) {
    return {
      ok: false,
      errors: new z.ZodError([
        { code: "custom", path: ["profileGuide"], message: "O guia do perfil não pode ter linhas começando com '#'." },
      ]),
    };
  }
  if (id && isBuiltinProfileId(id) && (profileGuide?.trim() || profileLabel?.trim())) {
    return {
      ok: false,
      errors: new z.ZodError([
        {
          code: "custom",
          path: [profileGuide?.trim() ? "profileGuide" : "profileLabel"],
          message: "Perfil embutido não aceita guia nem rótulo próprios; use um id personalizado.",
        },
      ]),
    };
  }
  if (id && !isBuiltinProfileId(id) && !profileGuide?.trim()) {
    return {
      ok: false,
      errors: new z.ZodError([
        { code: "custom", path: ["profileGuide"], message: "Perfil personalizado precisa do texto do guia (profileGuide)." },
      ]),
    };
  }
  return { ok: true, data: parsed.data as V2AgentConfig };
}

/**
 * Frases que sempre são pedido de atendente, somadas às palavras da tela.
 * "Falar com equipe" (rótulo comum de botão) não casava com as palavras
 * padrão e a transferência ficava por conta do modelo. Só frases inteiras:
 * palavra solta ("equipe") aparece em outros assuntos.
 */
export const HUMAN_REQUEST_PHRASES = [
  "falar com a equipe",
  "falar com equipe",
  "falar com alguem",
  "falar com uma pessoa",
  "falar com um atendente",
  "falar com atendente",
  "atendimento humano",
];

/** Id da regra de preset "Pedido de humano". */
export const HUMAN_REQUEST_RULE_ID = "human_request";

/**
 * Atalho de pedido de pessoa: o do modelo pronto (id "human_request") ou
 * qualquer atalho ligado que transfere por palavras-chave que são palavras
 * de pedido de pessoa (atalho recriado com outro id).
 */
export function isHumanRequestRule(rule: { id: string; conditions: Array<{ type: string; values?: string[] }>; actions: Array<{ type: string }> }, config: Pick<V2AgentConfig, "handoff">): boolean {
  if (rule.id === HUMAN_REQUEST_RULE_ID) return true;
  if (!rule.actions.some((a) => a.type === "handoff")) return false;
  const own = new Set((config.handoff?.humanRequestKeywords ?? []).map((w) => w.trim().toLowerCase()).filter(Boolean));
  if (own.size === 0) return false;
  return rule.conditions.some((c) => c.type === "keywords" && (c.values ?? []).some((v) => own.has(v.trim().toLowerCase())));
}

/** Palavras da tela + frases explícitas. */
/**
 * Assunto que só repete o pedido de pessoa (metade ou mais dos gatilhos são
 * termos do pedido de pessoa). Escolhido pelo sentido, pegava perguntas
 * comuns ("que horas funciona o atendimento?") e transferia.
 */
export function isHumanRequestTheme(theme: { when?: string[] }, config: Pick<V2AgentConfig, "handoff" | "rules">): boolean {
  const fold = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  const ruleWords = (config.rules ?? [])
    .filter((r) => isHumanRequestRule(r, config))
    .flatMap((r) => r.conditions.flatMap((c) => (c.type === "keywords" ? c.values ?? [] : [])));
  const terms = new Set([...humanRequestTerms(config), ...ruleWords].map(fold));
  const when = (theme.when ?? []).map(fold).filter(Boolean);
  return when.length > 0 && when.filter((w) => terms.has(w)).length >= Math.ceil(when.length / 2);
}

export function humanRequestTerms(config: Pick<V2AgentConfig, "handoff">): string[] {
  const own = (config.handoff?.humanRequestKeywords ?? []).map((w) => w.trim()).filter(Boolean);
  return [...new Set([...own, ...HUMAN_REQUEST_PHRASES])];
}

export function normalizeV2Config(input: unknown): V2AgentConfig {
  const parsed = v2AgentConfigSchema.parse(input);
  return parsed as V2AgentConfig;
}

/** Preset base compartilhado. */
function basePreset(): V2AgentConfig {
  return normalizeV2Config({
    name: "",
    flow: "full",
    channelIds: [],
    model: "gpt-4o-mini",
    responseBehavior: "balanced",
    tone: "Profissional, direto e educado.",
    // Fontes, não prometer retorno e não afirmar ação já estão no prompt
    // fixo; repetidas aqui, em caixa alta, puxavam para transferir demais.
    globalRules: [],
    variables: [],
    contextFields: {
      contact: [
        { key: "name", permissions: ["read", "cite"] },
        { key: "phone", permissions: ["read"] },
        { key: "email", permissions: ["read", "cite"] },
      ],
      deal: [
        { key: "stage", permissions: ["read"] },
        { key: "status", permissions: ["read"] },
        { key: "value", permissions: ["read", "cite"] },
      ],
    },
    entry: {
      onDealNotFound: "ask_identification",
      confirmContact: true,
      confirmationFields: ["name", "email"],
      confirmationMode: "combined",
    },
    themes: [],
    rules: [
      {
        id: "human_request",
        name: "Pedido de humano",
        order: 0,
        conditions: [{ type: "keywords", values: ["humano", "pessoa", "atendente", "consultor"] }],
        actions: [{ type: "handoff" }],
      },
    ],
    handoff: {
      defaultDestination: { type: "department" },
      message: "Vou transferir você para um atendente da equipe.",
      humanRequestKeywords: ["humano", "pessoa", "atendente", "consultor"],
    },
    closure: {
      postCloseWindowHours: 6,
      returnToOriginStage: true,
    },
    limits: {
      maxCourtesyReplies: 1,
      maxHelpOffers: 1,
      maxStalledExchanges: 2,
      nonsenseLimit: 3,
    },
    media: {
      audio: { action: "handoff" },
      image: { action: "handoff" },
      document: { action: "handoff" },
      confirmUnderstanding: true,
    },
    sentiment: { enabled: false },
    survey: { enabled: false },
    allowedDomains: [],
    autonomyMode: "suggest",
  });
}

function emptyProductPolicy(): V2ProductPolicy {
  return {
    enabled: false,
    maxItems: 3,
    showPrice: false,
    showConditions: false,
    showImage: false,
    showLink: false,
    citableFields: [],
    allowedProductIds: [],
  };
}

export function receptionPreset(): V2AgentConfig {
  const base = basePreset();
  base.name = "Recepção";
  base.flow = "reception";
  base.globalRules = [
    ...base.globalRules,
    "Você é uma recepção: identifica o cliente, confirma o cadastro e encaminha para o assunto certo. Não responde dúvidas técnicas.",
  ];
  base.entry.openingMessage = "Olá! Sou o assistente virtual. Para te direcionar, preciso confirmar seus dados. Qual o seu e-mail ou CPF?";
  base.themes = [
    {
      id: "atendimento",
      name: "Atendimento",
      when: ["suporte", "ajuda", "problema", "dúvida"],
      examples: [],
      instructions: "Encaminhar para atendimento humano após confirmar identidade.",
      allowedTools: ["handoff"],
      allowedKnowledgeDocIds: [],
      allowedMessageModelIds: [],
      productPolicy: emptyProductPolicy(),
      handoffDestination: { type: "department", id: "" },
    },
    {
      id: "vendas",
      name: "Vendas",
      when: ["comprar", "preço", "produto", "vendedor"],
      examples: [],
      instructions: "Encaminhar para vendas após confirmar identidade.",
      allowedTools: ["handoff"],
      allowedKnowledgeDocIds: [],
      allowedMessageModelIds: [],
      productPolicy: emptyProductPolicy(),
      handoffDestination: { type: "department", id: "" },
    },
  ];
  return base;
}

export function fullAgentPreset(): V2AgentConfig {
  const base = basePreset();
  base.name = "Atendimento";
  base.flow = "full";
  base.globalRules = [
    ...base.globalRules,
    "Resolva o máximo possível dentro dos materiais e ferramentas disponíveis.",
  ];
  base.entry.openingMessage = "Olá! Sou seu assistente virtual. Vi aqui seu cadastro. Posso te ajudar com o que precisa?";
  base.themes = [
    {
      id: "suporte",
      name: "Suporte",
      when: ["suporte", "ajuda", "problema", "dúvida"],
      examples: [],
      instructions: "Resolver dúvidas usando materiais e modelos de mensagem permitidos. Se não souber, transfira.",
      allowedTools: ["search_crm_records", "knowledge_search", "list_message_models", "send_message_model", "ask_with_options", "handoff"],
      allowedKnowledgeDocIds: [],
      allowedMessageModelIds: [],
      productPolicy: emptyProductPolicy(),
    },
    {
      id: "vendas",
      name: "Vendas",
      when: ["comprar", "preço", "produto", "vendedor"],
      examples: [],
      instructions: "Se o tema tiver productPolicy habilitado, busque produtos. Caso contrário, transfira para vendas.",
      allowedTools: ["search_products", "search_crm_records", "knowledge_search", "handoff"],
      allowedKnowledgeDocIds: [],
      allowedMessageModelIds: [],
      productPolicy: emptyProductPolicy(),
    },
  ];
  return base;
}

export function salesPreset(): V2AgentConfig {
  const base = basePreset();
  base.name = "Vendas";
  base.flow = "full";
  base.globalRules = [
    ...base.globalRules,
    "Você ajuda o cliente a conhecer produtos e dar o próximo passo. Nunca invente preço, condição ou disponibilidade.",
  ];
  base.themes = [
    {
      id: "vendas",
      name: "Vendas",
      when: ["comprar", "preço", "produto", "vendedor", "orçamento"],
      examples: [],
      instructions: "Use search_products para buscar no catálogo. Responda só com dados retornados. ProductPolicy habilitado.",
      allowedTools: ["search_products", "search_crm_records", "send_product", "create_deal", "move_stage", "ask_with_options", "handoff"],
      allowedKnowledgeDocIds: [],
      allowedMessageModelIds: [],
      productPolicy: {
        enabled: true,
        maxItems: 3,
        showPrice: true,
        showConditions: true,
        showImage: true,
        showLink: true,
        citableFields: ["name", "price", "description"],
        allowedProductIds: [],
      },
    },
  ];
  return base;
}

export function supportPreset(): V2AgentConfig {
  const base = basePreset();
  base.name = "Suporte técnico";
  base.flow = "full";
  base.globalRules = [
    ...base.globalRules,
    "Você resolve problemas técnicos usando apenas os materiais oficiais.",
  ];
  base.themes = [
    {
      id: "suporte",
      name: "Suporte técnico",
      when: ["erro", "bug", "não funciona", "falha", "suporte técnico"],
      examples: [],
      instructions: "Use knowledge_search e list_message_models. Se não resolver, transfira.",
      allowedTools: ["search_crm_records", "knowledge_search", "list_message_models", "send_message_model", "create_activity", "handoff"],
      allowedKnowledgeDocIds: [],
      allowedMessageModelIds: [],
      productPolicy: emptyProductPolicy(),
    },
  ];
  return base;
}

export function onboardingPreset(): V2AgentConfig {
  const base = basePreset();
  base.name = "Primeiros dias";
  base.flow = "onboarding";
  base.globalRules = [
    ...base.globalRules,
    "Você acompanha o cliente novo nas primeiras etapas. Não assume dados que não existem.",
  ];
  base.onboarding = {
    steps: [
      {
        id: "boas_vindas",
        name: "Boas-vindas",
        goal: "Confirmar cadastro e explicar próximos passos.",
        collectFields: ["name", "email"],
        completionCriteria: { type: "field_filled", field: "email" },
        handoffOnStuck: { type: "department" },
        maxAttempts: 2,
        reminderHours: 24,
        allowedTools: [],
        knowledgeDocIds: [],
        messageModelIds: [],
      },
      {
        id: "primeiro_acesso",
        name: "Primeiro acesso",
        goal: "Garantir que o cliente conseguiu acessar a área do cliente.",
        collectFields: ["login_ok"],
        completionCriteria: { type: "client_reply" },
        handoffOnStuck: { type: "department" },
        maxAttempts: 2,
        reminderHours: 24,
        allowedTools: [],
        knowledgeDocIds: [],
        messageModelIds: [],
      },
    ],
    onEmptyDeal: "ask",
    trackProgress: true,
    finalActions: [],
  };
  return base;
}

export function blankPreset(): V2AgentConfig {
  const base = basePreset();
  base.name = "";
  base.flow = "full";
  base.themes = [];
  base.rules = [];
  return base;
}

/** Perfil personalizado pronto para o modelo de atendimento (só o perfil; o resto vem do preset base). */
function profilePreset(name: string, profile: V2ProfilePreset): V2AgentConfig {
  const base = basePreset();
  base.name = name;
  base.flow = "full";
  base.conversationProfile = profile.id;
  base.profileGuide = profile.guide;
  base.profileLabel = profile.label;
  return base;
}

export function retentionPreset(): V2AgentConfig {
  return profilePreset("Retenção", RETENTION_PROFILE);
}

export function academicPreset(): V2AgentConfig {
  return profilePreset("Acadêmico", ACADEMIC_PROFILE);
}

/** Cobrança: usa o perfil embutido "collections". */
export function collectionsPreset(): V2AgentConfig {
  const base = basePreset();
  base.name = "Cobrança";
  base.flow = "full";
  base.conversationProfile = "collections";
  return base;
}

/** Pós-venda: usa o perfil embutido "aftercare". */
export function aftercarePreset(): V2AgentConfig {
  const base = basePreset();
  base.name = "Pós-venda";
  base.flow = "full";
  base.conversationProfile = "aftercare";
  return base;
}

export function listV2Presets(): Array<{ key: string; label: string; config: V2AgentConfig }> {
  return [
    { key: "reception", label: "Recepção", config: receptionPreset() },
    { key: "full", label: "Atendimento", config: fullAgentPreset() },
    { key: "sales", label: "Vendedor", config: salesPreset() },
    { key: "support", label: "Suporte técnico", config: supportPreset() },
    { key: "onboarding", label: "Primeiros dias", config: onboardingPreset() },
    { key: "blank", label: "Em branco", config: blankPreset() },
  ];
}
