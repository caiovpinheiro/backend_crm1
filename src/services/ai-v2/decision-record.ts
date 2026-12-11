/**
 * Registro de decisão mínimo do turno (E1.4): o que era elegível, o que foi
 * descartado e por quê (código de catálogo), o que foi escolhido, com que
 * propensão, a partir de quais observações (fato, inferência ou hipótese), e
 * em que trilha e operação.
 *
 * O motor só anota durante o turno (`noteDecision*`); o registro é montado na
 * gravação do log (`buildV2DecisionRecordSafe`) e vai em
 * `contextSnapshot.facts.decision`. Nada aqui muda o que o turno faz nem o
 * texto da resposta, e a montagem nunca lança.
 *
 * Retenção e privacidade: cada campo tem catálogo fechado ou formato de
 * identificador de configuração. Valor fora do catálogo vira um código
 * genérico (`other`, `unknown_action`, `unclassified`), nunca o texto.
 *
 * Uso posterior (contrato): observação com `origin = hypothesis` nunca é alvo
 * de treino nem de avaliação de efetividade sem validação externa; com
 * `independentOfReply = false`, fica fora por padrão de aprendizado
 * supervisionado e de métricas de qualidade. Turnos com
 * `operationBasis = missing_profile_defaulted` são população própria: não
 * entram como trilha A em avaliação ou aprendizado até o perfil ser explícito.
 *
 * Nenhum domínio de cliente.
 */

import { noteV2Fact, peekV2Fact } from "./trace";
import { PROFILE_ID_PATTERN } from "@/lib/ai-v2/profile-presets";
import { CONVERSATION_PROFILES, customProfileOf } from "./conversation-profile";
import type { V2ActionType, V2AgentConfig } from "@/lib/ai-v2/types";

export const DECISION_SCHEMA_VERSION = 1;

// --- formatos e catálogos ------------------------------------------------------

/** Identificador de configuração (assunto, regra, política): sem espaço, @, barra nem número de telefone. */
const CONFIG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const PHONE_LIKE_RE = /^\+?\d{8,}$/;
export function configId(v: unknown): string | null {
  return typeof v === "string" && CONFIG_ID_RE.test(v) && !PHONE_LIKE_RE.test(v) ? v : null;
}

function inCatalog<T extends string>(catalog: readonly T[], v: unknown, fallback: T): T {
  return typeof v === "string" && (catalog as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Tipos de ação do motor (espelho de `V2ActionType`; a checagem abaixo quebra a compilação se divergir). */
export const DECISION_ACTION_TYPES = [
  "add_tag",
  "update_field",
  "add_note",
  "create_deal",
  "move_stage",
  "create_activity",
  "send_message_model",
  "send_product",
  "send_whatsapp_template",
  "send_whatsapp_flow",
  "send_material_attachment",
  "ask_with_options",
  "close_conversation",
  "tabulate_conversation",
  "handoff",
  "set_theme",
  "set_variable",
  "record_knowledge_gap",
  "start_survey",
  "send_message",
  "no_reply",
  "schedule_message",
  "cancel_scheduled",
] as const satisfies readonly V2ActionType[];
type MissingActionType = Exclude<V2ActionType, (typeof DECISION_ACTION_TYPES)[number]>;
const actionCatalogIsComplete: [MissingActionType] extends [never] ? true : false = true;
void actionCatalogIsComplete;
export type DecisionActionType = (typeof DECISION_ACTION_TYPES)[number] | "unknown_action";
const actionType = (v: unknown): DecisionActionType => inCatalog([...DECISION_ACTION_TYPES, "unknown_action"] as const, v, "unknown_action");

/** Causas de transferência que o motor anota (`facts.handoffCause`). */
export const DECISION_HANDOFF_CAUSES = [
  "model",
  "human_request",
  "verification",
  "no_source",
  "rule",
  "direct_theme",
  "media",
  "media_failed",
  "identification",
  "onboarding",
  "sentiment",
  "limit",
  "guard",
  "message_model_not_allowed",
  "message_model_failed",
  "error",
  "cost_cap",
  "tried_and_failed",
  "no_reply_release",
  "other",
] as const;
export type DecisionHandoffCause = (typeof DECISION_HANDOFF_CAUSES)[number];

/** Trilha de validação (diretriz do dono): A = resolução; B = objetivo. */
export type DecisionTrack = "A" | "B";

/**
 * Trilha por perfil de conversa da configuração. Mapeamento declarado e
 * provisório: perfis de objetivo (venda, cobrança) vão para B; os de
 * resolução (suporte, pós-venda) para A.
 */
export const TRACK_BY_CONVERSATION_PROFILE: Record<string, DecisionTrack> = {
  support: "A",
  aftercare: "A",
  sales: "B",
  collections: "B",
};

export const DECISION_OPERATIONS = [...CONVERSATION_PROFILES, "unresolved"] as const;
/**
 * - `explicit_profile`: a configuração declara o perfil.
 * - `missing_profile_defaulted`: sem perfil; o motor trata como suporte. População própria.
 * - `unresolved`: não deu para ler a configuração.
 */
export const DECISION_OPERATION_BASES = ["explicit_profile", "missing_profile_defaulted", "unresolved"] as const;
/** Perfil personalizado: `custom:<id>`, com o id livre da configuração (já limitado a PROFILE_ID_PATTERN). */
export type DecisionOperationKey = (typeof DECISION_OPERATIONS)[number] | `custom:${string}`;
const CUSTOM_OPERATION_RE = /^custom:[a-z][a-z0-9_-]{1,39}$/;
export type DecisionOperation = { key: DecisionOperationKey; basis: (typeof DECISION_OPERATION_BASES)[number] };

export function decisionOperationOf(config: Pick<V2AgentConfig, "conversationProfile" | "profileGuide" | "profileLabel"> | null | undefined): DecisionOperation {
  if (!config) return { key: "unresolved", basis: "unresolved" };
  const p = config.conversationProfile;
  if (p && (CONVERSATION_PROFILES as readonly string[]).includes(p)) return { key: p as DecisionOperation["key"], basis: "explicit_profile" };
  // Perfil personalizado (id livre com guia): população própria, não "suporte".
  const custom = customProfileOf(config);
  if (custom && PROFILE_ID_PATTERN.test(custom.id)) return { key: `custom:${custom.id}`, basis: "explicit_profile" };
  return { key: "support", basis: "missing_profile_defaulted" };
}

export const DECISION_LAYERS = ["config_policy", "engine_policy", "guard", "system"] as const;
export type DecisionLayer = (typeof DECISION_LAYERS)[number];

/** Motivos de descarte (catálogo fechado; o que não estiver aqui vira `unclassified`). */
export const DECISION_DISCARD_REASONS = [
  // Política de ações da configuração e do assunto
  "tool_not_allowed",
  "value_not_allowed",
  "message_model_not_allowed",
  "flow_not_allowed",
  "product_not_allowed",
  // Texto escrito pelo modelo que chegaria ao cliente sem a guarda de saída (aviso de transferência, valores de mensagem pronta, parâmetros de modelo WhatsApp, rótulos de opção)
  "model_notice_not_allowed",
  "model_text_not_allowed",
  // Sobreposições determinísticas do motor sobre a transferência pedida
  "confusion_rephrase",
  "conditional_handoff_wait",
  "human_request_offer",
  // Sobreposições que trocam a resposta proposta por transferência
  "sentiment_handoff",
  "guard_handoff",
  // Motivos de não responder já gravados pelo motor
  "already_replied",
  "queued",
  "human_assigned",
  "human_owner",
  "answered_meanwhile",
  "conversation_moved_on",
  "post_close_no_reply",
  "automated_business_reply",
  "human_took_over",
  // Posse não conferida (erro de leitura): não é pessoa que assumiu
  "ownership_unverified",
  "unclassified",
] as const;
export type DecisionDiscardReason = (typeof DECISION_DISCARD_REASONS)[number];

/** Motivo em texto que o motor já grava em `discardedActions` → código. */
const SYSTEM_REASON_CODE: Record<string, DecisionDiscardReason> = {
  "already replied in a previous attempt": "already_replied",
  queued: "queued",
  "human assigned": "human_assigned",
  "human owner": "human_owner",
  "answered meanwhile": "answered_meanwhile",
  "conversation moved on": "conversation_moved_on",
  "post-close no_reply": "post_close_no_reply",
  "automated business reply": "automated_business_reply",
  "human took over": "human_took_over",
  unverified: "ownership_unverified",
};

/** Desfecho (registro governado: `wait`, `no_action` e `supervise` entram depois, com versão de esquema). */
export const DECISION_STRATEGIES = ["reply", "handoff", "close", "no_reply", "error"] as const;
export type DecisionStrategy = (typeof DECISION_STRATEGIES)[number];

/** Camada que fixou o desfecho por último. */
export const DECISION_DECIDED_BY = ["system", "rule", "model", "guard", "engine_policy"] as const;
export type DecisionDecidedBy = (typeof DECISION_DECIDED_BY)[number];

/**
 * Causas de transferência que não dependem da saída do modelo: com elas o
 * desfecho é determinístico mesmo num turno que chamou o modelo.
 * - `sentiment`: palavras-chave na mensagem do cliente.
 * - `error`: o provedor falhou; a transferência é a regra fixa de falha.
 */
const MODEL_INDEPENDENT_CAUSES = new Set<string>(["sentiment", "error"]);
/** Causas fixadas por guarda que lê a resposta do modelo. */
const GUARD_CAUSES = new Set<string>(["guard", "verification"]);

export const DECISION_ORIGINS = ["fact", "inference", "hypothesis"] as const;
export type DecisionOrigin = (typeof DECISION_ORIGINS)[number];

/** Observações conhecidas: chave → fonte permitida e se aceita referência. */
export const DECISION_OBSERVATION_KEYS = [
  "crm_contact",
  "crm_deal",
  "option_click",
  "theme",
  "sentiment",
  "knowledge_retrieval",
  "claim_check",
  "human_request",
  "model_assessment",
] as const;
export const DECISION_OBSERVATION_SOURCES = [
  "crm",
  "client_input",
  "rule",
  "keywords",
  "embedding_similarity",
  "conversation_state",
  "model",
  "auxiliary_model",
  "knowledge_base",
  "unknown",
] as const;
const SENTIMENT_CODES = ["neutral", "dissatisfied", "angry"];

export type DecisionObservation = {
  key: (typeof DECISION_OBSERVATION_KEYS)[number];
  origin: DecisionOrigin;
  source: (typeof DECISION_OBSERVATION_SOURCES)[number];
  /** A observação não deriva da resposta deste turno. */
  independentOfReply: boolean;
  /** Só em `theme` (id do assunto na configuração) e `sentiment` (código). */
  ref?: string;
};

export type DecisionPropensity =
  /** Nenhuma saída do modelo influenciou o desfecho. */
  | { kind: "deterministic"; value: 1 }
  /** Probabilidade do desfecho escolhido sob a política que sorteou, com a referência dela. */
  | { kind: "known_probability"; value: number; policyRef: string }
  /** O desfecho dependeu de comportamento probabilístico desconhecido (o modelo). */
  | { kind: "unknown"; value: null };

export type DecisionDiscard = { kind: "action" | "strategy"; type: string; reason: DecisionDiscardReason; layer: DecisionLayer };

export type V2DecisionRecord = {
  schemaVersion: number;
  /** `complete`, ou `build_failed` quando a montagem falhou (o turno não é afetado). */
  status: "complete" | "build_failed";
  /** Instante em que o desfecho foi fixado. */
  decidedAt: string;
  /** `decision_point`: anotado onde o desfecho foi fixado; `log_write`: aproximado pela gravação. */
  decidedAtBasis: "decision_point" | "log_write";
  track: DecisionTrack | null;
  operation: DecisionOperationKey;
  operationBasis: DecisionOperation["basis"];
  decidedBy: DecisionDecidedBy;
  /** A saída do modelo influenciou o desfecho (mesmo que outra camada o tenha fixado por último). */
  modelInfluenced: boolean;
  appliedRuleId: string | null;
  handoffCause: DecisionHandoffCause | null;
  /** Nulo: o turno não chegou à política de ações (saída antecipada ou regra). */
  eligible: { actions: DecisionActionType[]; strategies: DecisionStrategy[] } | null;
  discarded: DecisionDiscard[];
  /** Escolha depois da política e das guardas (não depende de a execução dar certo). */
  chosen: { strategy: DecisionStrategy; actions: DecisionActionType[] };
  /** Execução das ações escolhidas: só os tipos que falharam. */
  execution: { failedActions: DecisionActionType[] };
  propensity: DecisionPropensity;
  observations: DecisionObservation[];
};

// --- anotações do motor (só fatos do turno; sem efeito) -----------------------

export function noteDecisionOperation(config: Pick<V2AgentConfig, "conversationProfile" | "profileGuide" | "profileLabel">): void {
  noteV2Fact("decisionOperation", decisionOperationOf(config));
}

/** Ação ou desfecho descartado, com código e camada. */
export function noteDecisionDiscard(d: { kind: "action" | "strategy"; type: string; reason: DecisionDiscardReason; layer: DecisionLayer }): void {
  const list = (peekV2Fact("decisionDiscards") as DecisionDiscard[] | undefined) ?? [];
  noteV2Fact("decisionDiscards", [...list, { kind: d.kind, type: d.kind === "strategy" ? inCatalog(DECISION_STRATEGIES, d.type, "error") : actionType(d.type), reason: d.reason, layer: d.layer }]);
}

/** O que a política permitia neste turno (só no caminho do modelo). */
export function noteDecisionEligible(actions: Iterable<string>, strategies: DecisionStrategy[]): void {
  noteV2Fact("decisionEligible", { actions: [...new Set([...actions].map(actionType))].sort(), strategies: [...new Set(strategies)] });
}

export function noteDecisionObservation(o: DecisionObservation): void {
  const list = (peekV2Fact("decisionObservations") as DecisionObservation[] | undefined) ?? [];
  if (list.some((x) => x.key === o.key)) return;
  noteV2Fact("decisionObservations", [...list, o]);
}

/** Desfecho do caminho do modelo fixado: instante e ações escolhidas depois da política e das guardas. */
export function noteDecisionMoment(chosenActionTypes: Iterable<string>, at: Date = new Date()): void {
  noteV2Fact("decisionAt", at.toISOString());
  noteV2Fact("decisionChosenActions", [...new Set([...chosenActionTypes].map(actionType))].sort());
}

/**
 * Sorteio com probabilidade conhecida que escolheu o desfecho: a
 * probabilidade é a do desfecho escolhido sob a política (não o número
 * sorteado) e a política precisa de referência. Nenhum caminho do motor
 * sorteia hoje; fica pronto para exploração e canário.
 */
export function noteDecisionDraw(probabilityOfChosen: number, policyRef: string): void {
  if (Number.isFinite(probabilityOfChosen) && probabilityOfChosen > 0 && probabilityOfChosen < 1 && configId(policyRef)) {
    noteV2Fact("decisionDraw", { probabilityOfChosen, policyRef });
  }
}

/** Chaves de anotação que só servem para montar o registro: não ficam soltas no log. */
export const DECISION_NOTE_KEYS = ["decisionOperation", "decisionDiscards", "decisionEligible", "decisionObservations", "decisionAt", "decisionChosenActions", "decisionDraw"] as const;

// --- montagem ----------------------------------------------------------------

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Origem do assunto por método de seleção. Método desconhecido: hipótese (o menos confiável). */
const THEME_ORIGIN: Record<string, Pick<DecisionObservation, "origin" | "source" | "independentOfReply">> = {
  rule: { origin: "inference", source: "rule", independentOfReply: true },
  trigger: { origin: "inference", source: "keywords", independentOfReply: true },
  semantic: { origin: "inference", source: "embedding_similarity", independentOfReply: true },
  kept: { origin: "fact", source: "conversation_state", independentOfReply: true },
  model: { origin: "hypothesis", source: "model", independentOfReply: false },
};

export type DecisionInput = {
  facts: Record<string, unknown>;
  handoff: boolean;
  closed?: boolean;
  reply?: string;
  error?: string;
  executedActions: Array<{ action?: { type?: unknown }; ok?: unknown }>;
  discardedActions: Array<{ type?: unknown; reason?: unknown }>;
  appliedRuleId?: string;
  llmOutput?: unknown;
  inputTokens: number;
  crmContext?: { contact?: unknown; selectedDeal?: unknown } | null;
  now?: Date;
};

function strategyOf(input: Pick<DecisionInput, "handoff" | "closed" | "reply" | "error">): DecisionStrategy {
  if (input.handoff) return "handoff";
  if (input.closed) return "close";
  if (typeof input.reply === "string" && input.reply.trim().length > 0) return "reply";
  if (input.error) return "error";
  return "no_reply";
}

function sanitizeObservation(o: unknown): DecisionObservation | null {
  const r = asRecord(o);
  const key = inCatalog(DECISION_OBSERVATION_KEYS, r.key, "crm_contact");
  if (key !== r.key) return null;
  const origin = inCatalog(DECISION_ORIGINS, r.origin, "hypothesis");
  if (origin !== r.origin) return null;
  const source = inCatalog(DECISION_OBSERVATION_SOURCES, r.source, "unknown");
  let ref: string | null = null;
  if (key === "theme") ref = configId(r.ref);
  if (key === "sentiment" && typeof r.ref === "string" && SENTIMENT_CODES.includes(r.ref)) ref = r.ref;
  return { key, origin, source, independentOfReply: r.independentOfReply === true, ...(ref ? { ref } : {}) };
}

/** Montagem pura. Pode lançar com entrada malformada: use `buildV2DecisionRecordSafe`. */
export function buildV2DecisionRecord(input: DecisionInput): V2DecisionRecord {
  const f = input.facts;
  const handoffCause = input.handoff ? inCatalog(DECISION_HANDOFF_CAUSES, f.handoffCause, "other") : null;
  const llmCalled = input.llmOutput != null || input.inputTokens > 0 || typeof f.model === "string";

  // Quem fixou o desfecho por último.
  let decidedBy: DecisionDecidedBy;
  if (!llmCalled) decidedBy = input.appliedRuleId ? "rule" : "system";
  else if (handoffCause && MODEL_INDEPENDENT_CAUSES.has(handoffCause)) decidedBy = "engine_policy";
  else if (handoffCause && GUARD_CAUSES.has(handoffCause)) decidedBy = "guard";
  else decidedBy = "model";
  // A saída do modelo influenciou: o modelo fixou, ou uma guarda ou
  // sobreposição reagiu ao que ele propôs. Falha do provedor e sentimento por
  // palavras-chave não dependem da saída.
  const modelInfluenced = llmCalled && decidedBy !== "engine_policy" && input.llmOutput != null;

  // Propensão: 1 só quando nenhuma saída do modelo influenciou o desfecho.
  const draw = asRecord(f.decisionDraw);
  let propensity: DecisionPropensity;
  if (typeof draw.probabilityOfChosen === "number" && draw.probabilityOfChosen > 0 && draw.probabilityOfChosen < 1 && configId(draw.policyRef) && !modelInfluenced) {
    propensity = { kind: "known_probability", value: draw.probabilityOfChosen, policyRef: configId(draw.policyRef)! };
  } else if (!modelInfluenced && (decidedBy === "system" || decidedBy === "rule" || decidedBy === "engine_policy")) {
    propensity = { kind: "deterministic", value: 1 };
  } else {
    propensity = { kind: "unknown", value: null };
  }

  // Escolha: no caminho do modelo, o que sobrou da política e das guardas;
  // nos demais, o que o motor tentou executar. A execução vem separada.
  const executed = asArray(input.executedActions).map(asRecord);
  const attempted = executed.map((r) => actionType(asRecord(r.action).type));
  const notedChosen = Array.isArray(f.decisionChosenActions) ? (f.decisionChosenActions as unknown[]).map(actionType) : null;
  const chosenActions = [...new Set([...(notedChosen ?? attempted), ...(input.handoff ? (["handoff"] as const) : [])])].sort();
  const failedActions = [...new Set(executed.filter((r) => r.ok === false).map((r) => actionType(asRecord(r.action).type)))].sort();

  // Descartes: o que o motor anotou com código; o motivo em texto que o motor
  // já grava vira código pelo catálogo; o resto, `unclassified`.
  const noted = asArray(f.decisionDiscards).map(asRecord);
  const pendingActions = noted.filter((d) => d.kind === "action");
  const discarded: DecisionDiscard[] = [];
  for (const raw of asArray(input.discardedActions)) {
    const a = asRecord(raw);
    const type = actionType(a.type);
    if (typeof a.reason === "string") {
      discarded.push({ kind: "action", type, reason: SYSTEM_REASON_CODE[a.reason] ?? "unclassified", layer: "system" });
      continue;
    }
    const i = pendingActions.findIndex((d) => actionType(d.type) === type);
    if (i >= 0) {
      const [d] = pendingActions.splice(i, 1);
      discarded.push({ kind: "action", type, reason: inCatalog(DECISION_DISCARD_REASONS, d.reason, "unclassified"), layer: inCatalog(DECISION_LAYERS, d.layer, "system") });
    } else {
      discarded.push({ kind: "action", type, reason: "unclassified", layer: "system" });
    }
  }
  for (const d of [...pendingActions, ...noted.filter((x) => x.kind === "strategy")]) {
    const kind = d.kind === "strategy" ? "strategy" : "action";
    discarded.push({
      kind,
      type: kind === "strategy" ? inCatalog(DECISION_STRATEGIES, d.type, "error") : actionType(d.type),
      reason: inCatalog(DECISION_DISCARD_REASONS, d.reason, "unclassified"),
      layer: inCatalog(DECISION_LAYERS, d.layer, "system"),
    });
  }

  // Elegíveis: só quando o turno chegou à política de ações.
  const el = asRecord(f.decisionEligible);
  const eligible = Array.isArray(el.actions)
    ? {
        actions: [...new Set((el.actions as unknown[]).map(actionType))].sort(),
        strategies: [...new Set(asArray(el.strategies).filter((s): s is DecisionStrategy => (DECISION_STRATEGIES as readonly unknown[]).includes(s)))],
      }
    : null;

  // Observações: anotadas pelo motor e derivadas dos fatos já gravados.
  const observations: DecisionObservation[] = [];
  const add = (o: unknown) => {
    const s = sanitizeObservation(o);
    if (s && !observations.some((x) => x.key === s.key)) observations.push(s);
  };
  if (input.crmContext?.contact) add({ key: "crm_contact", origin: "fact", source: "crm", independentOfReply: true });
  if (input.crmContext?.selectedDeal) add({ key: "crm_deal", origin: "fact", source: "crm", independentOfReply: true });
  for (const o of asArray(f.decisionObservations)) add(o);
  const theme = asRecord(f.theme);
  if (typeof theme.method === "string" && theme.method !== "none") {
    const t = THEME_ORIGIN[theme.method] ?? { origin: "hypothesis", source: "unknown", independentOfReply: false };
    add({ key: "theme", ...t, ref: theme.themeId });
  }
  if (asRecord(f.prefetch).searched === true) add({ key: "knowledge_retrieval", origin: "inference", source: "knowledge_base", independentOfReply: true });
  if (f.verification && typeof f.verification === "object") add({ key: "claim_check", origin: "hypothesis", source: "auxiliary_model", independentOfReply: false });
  if (handoffCause === "human_request") add({ key: "human_request", origin: "inference", source: "keywords", independentOfReply: true });
  if (input.llmOutput != null) add({ key: "model_assessment", origin: "hypothesis", source: "model", independentOfReply: false });

  const op = asRecord(f.decisionOperation);
  const operation: DecisionOperationKey =
    typeof op.key === "string" && CUSTOM_OPERATION_RE.test(op.key) ? (op.key as DecisionOperationKey) : inCatalog(DECISION_OPERATIONS, op.key, "unresolved");
  const operationBasis = operation === "unresolved" ? "unresolved" : inCatalog(DECISION_OPERATION_BASES, op.basis, "unresolved");
  const notedAt = typeof f.decisionAt === "string" && !Number.isNaN(Date.parse(f.decisionAt)) ? new Date(f.decisionAt).toISOString() : null;

  return {
    schemaVersion: DECISION_SCHEMA_VERSION,
    status: "complete",
    decidedAt: notedAt ?? (input.now ?? new Date()).toISOString(),
    decidedAtBasis: notedAt ? "decision_point" : "log_write",
    track: operationBasis === "unresolved" ? null : (TRACK_BY_CONVERSATION_PROFILE[operation] ?? null),
    operation,
    operationBasis,
    decidedBy,
    modelInfluenced,
    appliedRuleId: configId(input.appliedRuleId),
    handoffCause,
    eligible,
    discarded,
    chosen: { strategy: strategyOf(input), actions: chosenActions },
    execution: { failedActions },
    propensity,
    observations,
  };
}

/**
 * Nunca lança: com entrada malformada, grava um registro mínimo marcado
 * `build_failed` (o relatório conta), sem afetar o turno.
 */
export function buildV2DecisionRecordSafe(input: DecisionInput): V2DecisionRecord {
  try {
    return buildV2DecisionRecord(input);
  } catch {
    let strategy: DecisionStrategy = "error";
    try {
      strategy = strategyOf(input);
    } catch {
      strategy = "error";
    }
    return {
      schemaVersion: DECISION_SCHEMA_VERSION,
      status: "build_failed",
      decidedAt: (input?.now ?? new Date()).toISOString(),
      decidedAtBasis: "log_write",
      track: null,
      operation: "unresolved",
      operationBasis: "unresolved",
      decidedBy: "system",
      modelInfluenced: true,
      appliedRuleId: null,
      handoffCause: null,
      eligible: null,
      discarded: [],
      chosen: { strategy, actions: [] },
      execution: { failedActions: [] },
      propensity: { kind: "unknown", value: null },
      observations: [],
    };
  }
}
