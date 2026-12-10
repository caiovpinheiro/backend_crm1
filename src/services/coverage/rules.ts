/**
 * Cobertura de espera humana: decisão PURA (PR 1, sem efeito).
 *
 * Dado o estado da conversa (já resumido em ids, horários e marcadores; nenhum
 * texto) e a configuração, devolve UMA de três coisas:
 *  - `not_eligible`: com o motivo (primeiro bloqueio, em ordem fixa);
 *  - `eligible`: com as ações planejadas (aviso ao cliente, alerta ao dono,
 *    alerta ao supervisor);
 *  - `control`: elegível, mas sorteada (por hash do id da conversa) para o
 *    grupo de controle: só mede, não age.
 *
 * Esta função NÃO envia nada, NÃO lê banco, NÃO lê relógio (o `now` entra por
 * parâmetro) e NÃO importa nenhum módulo de envio. Quem decide "como
 * executar" (sombra grava, ativo enviaria) é de outro PR; hoje a validação da
 * configuração nem aceita o modo ativo.
 *
 * Nenhum domínio de cliente.
 */

import { createHash } from "node:crypto";

import { ACCEPTED_COVERAGE_MODES } from "./config";
import type {
  CoverageMode,
  CoverageOwner,
  CoverageRule,
  HumanWaitCoverageConfig,
} from "./config";

const MINUTE_MS = 60_000;
/** Janela de 24 h do canal, com margem de 5 min (mesma do agendador). */
export const COVERAGE_WINDOW_24H_MS = 24 * 60 * MINUTE_MS - 5 * MINUTE_MS;
/** Canais com contrato de envio definido na v1. */
export const COVERAGE_ALLOWED_CHANNEL_TYPES = ["whatsapp_meta", "baileys"] as const;
const HOLDOUT_SALT = "coverage-holdout-v1";

export type CoverageOwnerKind =
  | "person"
  | "queueAfterTransfer"
  | "ai"
  | "unassigned"
  | "unknown";

/** O que o cliente deixou pendente (classificado por quem lê; sem texto aqui). */
export type CoveragePendingKind =
  | "text"
  | "courtesy"
  | "media_without_text"
  | "audio_without_transcript"
  | "group";

/**
 * Origem da última saída ANTES da âncora (ou `none`). Contrato: NÃO é a última
 * saída geral e NÃO decide bloqueio; só é devolvida na decisão para medição.
 * Saída depois da âncora é `nonHumanOutboundAfterAnchor`.
 */
export type CoverageLastOutboundOrigin =
  | "none"
  | "human"
  | "ai"
  | "automation"
  | "queue_notice"
  | "coverage";

export type CoverageAction = "notify_customer" | "alert_owner" | "alert_supervisor";

export type CoverageConversationState = {
  conversationId: string;
  status: string;
  departmentId: string | null;
  channelId: string | null;
  /** Ex.: whatsapp_meta, baileys, webchat, instagram. */
  channelType: string;
  ownerKind: CoverageOwnerKind;
  /** Conversa reaberta como ticket de retorno ao humano. Informativo: sem IA (só (a)/(c)) não entra na regra. */
  isReturnToHumanTicket: boolean;
  /**
   * Direção da última mensagem. Só informativa: NÃO participa da decisão, pois
   * saídas de robô, IA, aviso de fila ou da própria cobertura depois da âncora
   * a viram para "out" sem que o cliente tenha sido atendido (e o aviso (a)
   * não pode impedir o escalonamento em X2). A decisão usa a âncora e
   * `humanRepliedAfterAnchor`.
   */
  lastMessageDirection: "in" | "out" | null;
  /** Primeira mensagem do cliente depois da última saída humana. */
  anchorAt: Date | null;
  /** Última mensagem do cliente. */
  lastInboundAt: Date | null;
  /** Houve saída humana depois da âncora. */
  humanRepliedAfterAnchor: boolean;
  /** Origem da última saída ANTES da âncora; só para medir (não bloqueia). */
  lastOutboundOrigin: CoverageLastOutboundOrigin;
  /**
   * Houve saída NÃO humana (robô, IA, aviso de fila) depois da âncora.
   * A saída da própria cobertura NÃO conta aqui (senão o aviso (a) bloquearia
   * o escalonamento em X2). Só tem efeito com `botReplyStopsClock=true`.
   */
  nonHumanOutboundAfterAnchor: boolean;
  pendingKind: CoveragePendingKind;
  customerOptedOut: boolean;
  /** Automação em andamento (contato com fluxo pausado aguardando). */
  automationWaitActive: boolean;
  /** `true`/`false` pela fonte de expediente; `null` = desconhecido. */
  businessOpen: boolean | null;
  /**
   * OPCIONAL (compatível com quem não informa). Instante em que a janela em
   * que a regra vale abriu pela última vez: com `when=business`, a abertura
   * do expediente corrente (ou a mais recente); com `when=outside`, o
   * fechamento mais recente. Quem lê o calendário calcula e entrega aqui.
   * Regra de relógio: X e X2 contam a partir do MAIS RECENTE entre a âncora e
   * este instante, isto é, o relógio só corre dentro da janela em que a regra
   * vale (mensagem às 22:00, expediente abre às 08:00, X=30: elegível às
   * 08:30, não às 08:00). Ausente/null (sem calendário) ou `when=always`:
   * conta a partir da âncora, como antes.
   */
  windowOpenSince?: Date | null;
  /**
   * Episódios já abertos para a conversa "no dia" (sem contar o atual).
   * FUSO: não há dia civil nem fuso horário aqui. "Dia" é a janela MÓVEL das
   * últimas 24 h até `now` (em UTC, como todos os instantes), medida pelo
   * `firstActAt` do episódio. Quem preenche (varredura em sombra) segue isso;
   * virar a meia-noite local NÃO zera o contador.
   */
  episodesTodayForConversation: number;
  /** Episódios já abertos para a organização "no dia" (sem contar o atual). Mesma janela móvel de 24 h, sem fuso. */
  episodesTodayForOrg: number;
  /** Kill switch de envio proativo acionado (ou ilegível = acionado). */
  proactiveSendsStopped: boolean;
  /** Episódio já aberto para esta âncora, com as ações já feitas. */
  existingEpisode: { actionsDone: CoverageAction[] } | null;
};

export type CoverageBlockReason =
  | "disabled"
  | "conversation_not_open"
  | "no_rule_match"
  | "owner_not_allowed"
  | "channel_not_allowed"
  | "no_pending_customer_message"
  | "human_replied"
  | "courtesy_only"
  | "media_without_text"
  | "group_message"
  | "opt_out"
  | "automation_active"
  | "bot_reply_stops_clock"
  | "wait_not_elapsed"
  | "outside_hours"
  | "business_hours_unknown"
  | "conversation_daily_cap"
  | "org_daily_cap"
  | "window_24h"
  | "kill_switch"
  | "queue_no_customer_notice"
  | "nothing_to_do";

export type PlannedAction =
  | { kind: "notify_customer"; text: string }
  | { kind: "alert_owner" }
  | { kind: "alert_supervisor"; userIds: string[] };

export type DroppedAction = { action: CoverageAction; reason: CoverageBlockReason };

export type CoverageDecision =
  | {
      kind: "not_eligible";
      reason: CoverageBlockReason;
      ruleId: string | null;
      /** Quando ainda vale reavaliar (espera não vencida). */
      retryAt: Date | null;
    }
  | {
      kind: "eligible";
      mode: CoverageMode;
      ruleId: string;
      configRevision: number;
      actions: PlannedAction[];
      droppedActions: DroppedAction[];
      /** Instante em que o alerta ao supervisor passa a valer (se houver). */
      supervisorAlertAt: Date | null;
      /** Origem da última saída antes da âncora (medição; não decide). */
      priorOutboundOrigin: CoverageLastOutboundOrigin;
    }
  | {
      kind: "control";
      mode: CoverageMode;
      ruleId: string;
      configRevision: number;
      /** O que teria sido feito (só para medir). */
      wouldHaveActions: PlannedAction[];
      bucket: number;
      priorOutboundOrigin: CoverageLastOutboundOrigin;
    };

// ---------------------------------------------------------------------------
// Peças puras
// ---------------------------------------------------------------------------

/** Balde 0..99 estável por id de conversa (não muda com o tempo nem com a configuração). */
export function holdoutBucket(conversationId: string): number {
  const h = createHash("sha256").update(`${HOLDOUT_SALT}:${conversationId}`).digest();
  return h.readUInt32BE(0) % 100;
}

export function isInHoldout(conversationId: string, holdoutPercent: number): boolean {
  if (!(holdoutPercent > 0)) return false;
  return holdoutBucket(conversationId) < holdoutPercent;
}

/** Primeira regra que casa (escopo vazio = todos). Sem departamento/canal, só casa escopo vazio. */
export function matchCoverageRule(
  config: HumanWaitCoverageConfig,
  state: Pick<CoverageConversationState, "departmentId" | "channelId">,
): { rule: CoverageRule; index: number } | null {
  for (let i = 0; i < config.rules.length; i++) {
    const r = config.rules[i]!;
    const depOk = r.departmentIds.length === 0 || (!!state.departmentId && r.departmentIds.includes(state.departmentId));
    const chOk = r.channelIds.length === 0 || (!!state.channelId && r.channelIds.includes(state.channelId));
    if (depOk && chOk) return { rule: r, index: i };
  }
  return null;
}

function ownerAllowed(rule: CoverageRule, kind: CoverageOwnerKind): kind is CoverageOwner {
  return (kind === "person" || kind === "queueAfterTransfer") && rule.owners.includes(kind);
}

function whenAllows(when: CoverageRule["when"], open: boolean | null): "ok" | "outside" | "unknown" {
  if (when === "always") return "ok";
  if (open === null) return "unknown";
  if (when === "business") return open ? "ok" : "outside";
  return open ? "outside" : "ok";
}

/** Data presente e válida (`new Date("x")` é objeto, mas com tempo NaN). */
function validDate(d: Date | null | undefined): d is Date {
  return d instanceof Date && !Number.isNaN(d.getTime());
}

const nope = (
  reason: CoverageBlockReason,
  ruleId: string | null = null,
  retryAt: Date | null = null,
): CoverageDecision => ({ kind: "not_eligible", reason, ruleId, retryAt });

// ---------------------------------------------------------------------------
// Decisão
// ---------------------------------------------------------------------------

/**
 * Início do relógio de X e X2: o MAIS RECENTE entre a âncora e a abertura da
 * janela da regra (`windowOpenSince`). Fonte única: a regra e a varredura em
 * sombra calculam o vencimento (`dueAt`) por aqui.
 */
export function coverageClockStart(
  when: CoverageRule["when"],
  anchorAt: Date,
  windowOpenSince: Date | null | undefined,
): Date {
  return when !== "always" && windowOpenSince && windowOpenSince.getTime() > anchorAt.getTime()
    ? windowOpenSince
    : anchorAt;
}

export function decideHumanWaitCoverage(
  config: HumanWaitCoverageConfig,
  state: CoverageConversationState,
  now: Date,
): CoverageDecision {
  if (!config.enabled || config.mode === "off") return nope("disabled");
  // Defesa em profundidade: o parser já rejeita 'active', mas esta regra pura
  // também recusa quando a configuração não passou por ele.
  if (!(ACCEPTED_COVERAGE_MODES as readonly string[]).includes(config.mode)) return nope("disabled");
  if (state.status !== "OPEN") return nope("conversation_not_open");

  const match = matchCoverageRule(config, state);
  if (!match) return nope("no_rule_match");
  const { rule } = match;
  const rid = rule.id;

  if (!ownerAllowed(rule, state.ownerKind)) return nope("owner_not_allowed", rid);
  if (!(COVERAGE_ALLOWED_CHANNEL_TYPES as readonly string[]).includes(state.channelType)) {
    return nope("channel_not_allowed", rid);
  }

  if (!validDate(state.anchorAt) || !validDate(state.lastInboundAt)) {
    return nope("no_pending_customer_message", rid);
  }
  if (state.humanRepliedAfterAnchor) return nope("human_replied", rid);

  const limits = config.limits;
  if (state.pendingKind === "group") return nope("group_message", rid);
  if (state.pendingKind === "media_without_text" || state.pendingKind === "audio_without_transcript") {
    return nope("media_without_text", rid);
  }
  if (state.pendingKind === "courtesy" && limits.skipCourtesy) return nope("courtesy_only", rid);

  if (limits.respectOptOut && state.customerOptedOut) return nope("opt_out", rid);
  if (limits.skipActiveAutomationWait && state.automationWaitActive) return nope("automation_active", rid);
  // Só a saída não humana DEPOIS da âncora (resposta ao cliente) para o relógio.
  // A origem da última saída ANTES da âncora (`lastOutboundOrigin`) não bloqueia:
  // vai na decisão (`priorOutboundOrigin`) para medir o "falso positivo pós-robô" na sombra.
  if (limits.botReplyStopsClock && state.nonHumanOutboundAfterAnchor) {
    return nope("bot_reply_stops_clock", rid);
  }

  // O relógio só corre dentro da janela em que a regra vale (ver `windowOpenSince`).
  const clockStart = coverageClockStart(rule.when, state.anchorAt, state.windowOpenSince);
  const dueAt = new Date(clockStart.getTime() + rule.waitMinutes * MINUTE_MS);
  if (now.getTime() < dueAt.getTime()) return nope("wait_not_elapsed", rid, dueAt);

  const hours = whenAllows(rule.when, state.businessOpen);
  if (hours === "unknown") return nope("business_hours_unknown", rid);
  if (hours === "outside") return nope("outside_hours", rid);

  // Tetos só valem para episódio novo; o já aberto já está contado.
  if (!state.existingEpisode) {
    if (state.episodesTodayForConversation >= limits.maxEpisodesPerConversationPerDay) {
      return nope("conversation_daily_cap", rid);
    }
    if (state.episodesTodayForOrg >= limits.dailyCapPerOrg) return nope("org_daily_cap", rid);
  }

  // ---- Ações candidatas e bloqueios que só atingem o envio ao cliente ----
  const dropped: DroppedAction[] = [];
  const planned: PlannedAction[] = [];
  const done = new Set(state.existingEpisode?.actionsDone ?? []);

  if (rule.notifyCustomer.enabled) {
    let drop: CoverageBlockReason | null = null;
    // Fila após transferência: o aviso de fila já cobre; sem aviso (a).
    if (state.ownerKind === "queueAfterTransfer") drop = "queue_no_customer_notice";
    else if (state.proactiveSendsStopped) drop = "kill_switch";
    else if (now.getTime() - state.lastInboundAt.getTime() > COVERAGE_WINDOW_24H_MS) drop = "window_24h";
    if (drop) dropped.push({ action: "notify_customer", reason: drop });
    else if (!done.has("notify_customer")) planned.push({ kind: "notify_customer", text: rule.notifyCustomer.text });
  }
  if (rule.alert.owner && !done.has("alert_owner")) planned.push({ kind: "alert_owner" });

  const supervisorAt = rule.alert.supervisor
    ? new Date(clockStart.getTime() + rule.alert.supervisorAfterMinutes * MINUTE_MS)
    : null;
  if (supervisorAt && now.getTime() >= supervisorAt.getTime() && !done.has("alert_supervisor")) {
    planned.push({ kind: "alert_supervisor", userIds: [...rule.alert.supervisorUserIds] });
  }

  if (planned.length === 0) {
    // Se só sobrou bloqueio de envio, devolve o motivo dele; senão, nada a fazer.
    const reason = dropped.length > 0 && !rule.alert.owner && !rule.alert.supervisor ? dropped[0]!.reason : "nothing_to_do";
    const retryAt =
      supervisorAt && now.getTime() < supervisorAt.getTime() && !done.has("alert_supervisor") ? supervisorAt : null;
    return nope(reason, rid, retryAt);
  }

  if (isInHoldout(state.conversationId, config.holdoutPercent)) {
    return {
      kind: "control",
      mode: config.mode,
      ruleId: rid,
      configRevision: config.revision,
      wouldHaveActions: planned,
      bucket: holdoutBucket(state.conversationId),
      priorOutboundOrigin: state.lastOutboundOrigin,
    };
  }

  return {
    kind: "eligible",
    mode: config.mode,
    ruleId: rid,
    configRevision: config.revision,
    actions: planned,
    droppedActions: dropped,
    supervisorAlertAt: supervisorAt,
    priorOutboundOrigin: state.lastOutboundOrigin,
  };
}
