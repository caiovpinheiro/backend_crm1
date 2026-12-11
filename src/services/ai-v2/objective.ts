/**
 * Objetivo da missão (follow-up orientado a resultado): parte pura.
 *
 * O follow-up (régua da agenda, lembrete de inatividade, áudio) só sai
 * enquanto o objetivo está PENDENTE. Aqui ficam o resolvedor de fato (três
 * estados: pendente, concluído, desconhecido) e a porta de decisão
 * (enviar, cancelar, segurar). Nada aqui lê banco: `objective-facts.ts` monta
 * o retrato (`FactSnapshot`) e `objective-decisions.ts` grava o registro.
 *
 * Nenhum domínio de cliente: "prova", "chamado" e "proposta" só existem nas
 * configurações de exemplo.
 */

import type { V2FactCondition, V2FactRef, V2Objective } from "@/lib/ai-v2/types";
import { normalizeForMatch } from "./agenda";

export type FactState = "pending" | "concluded" | "unknown";
export type FactUnknownWhy =
  | "no_deal"
  | "missing_value"
  | "unparseable"
  | "read_error"
  | "conflict"
  | "no_signal"
  | "objective_missing";

export type FactResolution = {
  state: FactState;
  why?: FactUnknownWhy;
  /** Códigos das fontes que decidiram (ex.: ["deal_tag"]). Nunca valores. */
  sources: string[];
  /** Id do evento do negócio que comprovou a conclusão, quando houve. */
  completionEventId?: string | null;
};

/** O que `objective-facts.ts` leu. Cada campo é `undefined` quando ninguém pediu a fonte. */
export type FactSnapshot = {
  /** SEMPRE o negócio da linha/conversa, nunca "o mais recente". */
  dealId: string | null;
  deal?: { status: string | null; stageId: string | null; fields: Record<string, string | null> } | null;
  contact?: { fields: Record<string, string | null>; tags: string[] } | null;
  /** Nome e id de cada etiqueta do negócio. */
  dealTags?: string[];
  dealEvents?: Array<{ id: string; type: string; metaKeys: string[]; createdAt: Date }>;
  collected?: Record<string, unknown>;
  /** Fontes cuja leitura falhou (códigos de `V2FactRef.source`). */
  readErrors: string[];
};

export type FactContext = {
  anchorAt: Date | null;
  rowCreatedAt: Date | null;
  now: Date;
  timeZone: string;
};

type Tri = { v: true | false | "unknown"; why?: FactUnknownWhy; eventId?: string };

const TRUE: Tri = { v: true };
const FALSE: Tri = { v: false };
const unknown = (why: FactUnknownWhy): Tri => ({ v: "unknown", why });

/** Fontes que precisam de um negócio. */
const DEAL_SOURCES = new Set<string>(["deal_field", "deal_tag", "deal_stage", "deal_event"]);

function asList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function isFilled(v: unknown): boolean {
  if (v === null || v === undefined) return false;
  if (typeof v === "string") return v.trim() !== "";
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function toText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v instanceof Date) return v.toISOString();
  return "";
}

/** "1.234,56" e "1234.56" viram número; o resto, NaN. */
export function parseFactNumber(raw: string): number {
  const t = raw.trim().replace(/[^\d,.\-]/g, "");
  if (!t) return NaN;
  if (t.includes(",")) return Number(t.replace(/\./g, "").replace(",", "."));
  return Number(t);
}

/** Datas ISO (com ou sem hora) e dd/mm/aaaa. Data sem hora vale até o fim do dia no fuso do agente. */
export function parseFactDate(raw: string, timeZone: string): Date | null {
  const t = raw.trim();
  const br = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  const dayOnly = br ? `${br[3]}-${br[2].padStart(2, "0")}-${br[1].padStart(2, "0")}` : /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
  if (dayOnly) {
    // Fim do dia no fuso: o prazo "10/12" vale durante o dia 10.
    const end = zonedInstant(`${dayOnly}T23:59:59`, timeZone);
    return end;
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Instante de um relógio local (aaaa-mm-ddThh:mm:ss) num fuso, sem biblioteca. */
function zonedInstant(local: string, timeZone: string): Date | null {
  const asUtc = new Date(`${local}Z`);
  if (Number.isNaN(asUtc.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(asUtc);
    const g = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
    const shown = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
    const offset = shown - asUtc.getTime();
    return new Date(asUtc.getTime() - offset);
  } catch {
    return asUtc;
  }
}

function compareValue(op: V2FactCondition["operator"], actual: string, expected: string[], ctx: FactContext): Tri {
  const a = normalizeForMatch(actual);
  const list = expected.map(normalizeForMatch);
  switch (op) {
    case "equals": return list.length > 0 && list[0] === a ? TRUE : FALSE;
    case "not_equals": return list.length > 0 && list[0] === a ? FALSE : TRUE;
    case "in": return list.includes(a) ? TRUE : FALSE;
    case "not_in": return list.includes(a) ? FALSE : TRUE;
    case "gte":
    case "lte": {
      const x = parseFactNumber(actual);
      const y = parseFactNumber(expected[0] ?? "");
      if (Number.isNaN(x) || Number.isNaN(y)) return unknown("unparseable");
      return (op === "gte" ? x >= y : x <= y) ? TRUE : FALSE;
    }
    case "date_passed":
    case "date_future": {
      const d = parseFactDate(actual, ctx.timeZone);
      if (!d) return unknown("unparseable");
      const passed = d.getTime() < ctx.now.getTime();
      return (op === "date_passed" ? passed : !passed) ? TRUE : FALSE;
    }
    default:
      return unknown("unparseable");
  }
}

/** Valor atual da fonte de campo (negócio, contato, variável) ou o motivo de não haver. */
function readScalar(ref: V2FactRef, s: FactSnapshot): { found: true; value: string | null } | { found: false; why: FactUnknownWhy } {
  if (s.readErrors.includes(ref.source)) return { found: false, why: "read_error" };
  if (DEAL_SOURCES.has(ref.source) && (!s.dealId || s.deal === null)) return { found: false, why: "no_deal" };
  switch (ref.source) {
    case "deal_field": {
      if (!s.deal) return { found: false, why: "no_deal" };
      const v = s.deal.fields[ref.key];
      return { found: true, value: v === undefined ? null : v };
    }
    case "contact_field": {
      if (!s.contact) return { found: false, why: "missing_value" };
      const v = s.contact.fields[ref.key];
      return { found: true, value: v === undefined ? null : v };
    }
    case "deal_stage": {
      if (!s.deal) return { found: false, why: "no_deal" };
      return { found: true, value: s.deal.stageId };
    }
    case "collected_variable": {
      const raw = s.collected?.[ref.key];
      return { found: true, value: isFilled(raw) ? toText(raw) || "x" : null };
    }
    default:
      return { found: false, why: "missing_value" };
  }
}

function evalCondition(c: V2FactCondition, s: FactSnapshot, ctx: FactContext): Tri {
  const ref = c.ref;
  const missing = (why: FactUnknownWhy): Tri => (c.missing === "no_match" ? FALSE : unknown(why));
  const values = asList(c.value);

  // Etiquetas: ausência é resposta ("não tem"), não dúvida.
  if (ref.source === "contact_tag" || ref.source === "deal_tag") {
    if (s.readErrors.includes(ref.source)) return unknown("read_error");
    let tags: string[] | undefined;
    if (ref.source === "contact_tag") {
      if (!s.contact) return missing("missing_value");
      tags = s.contact.tags;
    } else {
      if (!s.dealId || s.deal === null) return missing("no_deal");
      tags = s.dealTags;
      if (!tags) return missing("missing_value");
    }
    const want = normalizeForMatch(ref.tag);
    const has = tags.some((t) => normalizeForMatch(t) === want);
    if (c.operator === "present") return has ? TRUE : FALSE;
    if (c.operator === "absent") return has ? FALSE : TRUE;
    return unknown("unparseable");
  }

  if (ref.source === "deal_event") {
    if (s.readErrors.includes("deal_event")) return unknown("read_error");
    if (!s.dealId || s.deal === null) return missing("no_deal");
    if (!s.dealEvents) return missing("missing_value");
    const since = ref.since ?? "any";
    const from = since === "any" ? null : since === "row_created" ? ctx.rowCreatedAt : ctx.anchorAt;
    const hit = s.dealEvents.find(
      (e) => e.type === ref.eventType
        && (!ref.metaKey || e.metaKeys.includes(ref.metaKey))
        && (!from || new Date(e.createdAt).getTime() > from.getTime()),
    );
    if (c.operator === "occurred") return hit ? { v: true, eventId: hit.id } : FALSE;
    return unknown("unparseable");
  }

  const got = readScalar(ref, s);
  if (!got.found) return got.why === "read_error" ? unknown("read_error") : missing(got.why);
  const text = got.value;
  if (c.operator === "filled") return isFilled(text) ? TRUE : FALSE;
  if (c.operator === "empty") return isFilled(text) ? FALSE : TRUE;
  if (!isFilled(text)) return missing("missing_value");
  return compareValue(c.operator, text as string, values, ctx);
}

function evalAny(list: V2FactCondition[] | undefined, s: FactSnapshot, ctx: FactContext): { v: Tri["v"]; why?: FactUnknownWhy; sources: string[]; eventId?: string } {
  if (!list || list.length === 0) return { v: false, sources: [] };
  const results = list.map((c) => ({ c, r: evalCondition(c, s, ctx) }));
  const hit = results.filter((x) => x.r.v === true);
  if (hit.length > 0) {
    return { v: true, sources: uniq(hit.map((x) => x.c.ref.source)), eventId: hit.find((x) => x.r.eventId)?.r.eventId };
  }
  const unk = results.filter((x) => x.r.v === "unknown");
  if (unk.length > 0) return { v: "unknown", why: unk[0].r.why, sources: uniq(unk.map((x) => x.c.ref.source)) };
  return { v: false, sources: uniq(results.map((x) => x.c.ref.source)) };
}

const uniq = <T,>(a: T[]): T[] => [...new Set(a)];

/**
 * Regra dos três estados:
 * 1. conclusão e pendência verdadeiras juntas: conflito (desconhecido, com as
 *    duas fontes expostas) ou, com `onConflict: "completion"`, concluído;
 * 2. alguma conclusão verdadeira: concluído;
 * 3. alguma pendência verdadeira: pendente;
 * 4. sem `pendingFact`, conclusão legível e falsa: pendente;
 * 5. o resto: desconhecido (primeiro motivo).
 */
export function resolveObjective(objective: V2Objective, s: FactSnapshot, ctx: FactContext): FactResolution {
  const done = evalAny(objective.completionFact, s, ctx);
  const pend = objective.pendingFact ? evalAny(objective.pendingFact, s, ctx) : null;
  if (done.v === true && pend?.v === true) {
    if (objective.onConflict === "completion") {
      return { state: "concluded", sources: uniq([...done.sources, ...pend.sources]), completionEventId: done.eventId ?? null };
    }
    return { state: "unknown", why: "conflict", sources: uniq([...done.sources, ...pend.sources]) };
  }
  if (done.v === true) return { state: "concluded", sources: done.sources, completionEventId: done.eventId ?? null };
  // Leitura da conclusão falhou: não dá para afirmar pendência (evita lembrete desatualizado).
  if (done.v === "unknown" && done.why === "read_error") {
    return { state: "unknown", why: "read_error", sources: uniq([...done.sources, ...(pend?.sources ?? [])]) };
  }
  if (pend?.v === true) return { state: "pending", sources: pend.sources };
  if (!pend) {
    if (done.v === false) return { state: "pending", sources: done.sources };
    return { state: "unknown", why: done.why ?? "missing_value", sources: done.sources };
  }
  // Com pendência declarada: nem concluído nem pendente. Fonte que falhou ou não tem valor: desconhecido com o motivo.
  if (done.v === "unknown") return { state: "unknown", why: done.why ?? "missing_value", sources: uniq([...done.sources, ...pend.sources]) };
  if (pend.v === "unknown") return { state: "unknown", why: pend.why ?? "missing_value", sources: uniq([...done.sources, ...pend.sources]) };
  return { state: "unknown", why: "no_signal", sources: uniq([...done.sources, ...pend.sources]) };
}

/** Fontes que o objetivo lê (para a leitura pedir só o que precisa). */
export function objectiveSources(objective: V2Objective): Set<V2FactRef["source"]> {
  const out = new Set<V2FactRef["source"]>();
  for (const c of [...objective.completionFact, ...(objective.pendingFact ?? [])]) out.add(c.ref.source);
  if (objective.followupCondition.deadline) out.add(objective.followupCondition.deadline.source);
  return out;
}

export function objectiveRefs(objective: V2Objective): V2FactRef[] {
  return [
    ...[...objective.completionFact, ...(objective.pendingFact ?? [])].map((c) => c.ref),
    ...(objective.followupCondition.deadline ? [objective.followupCondition.deadline] : []),
  ];
}

/** `true` = a data-limite já passou; `null` = não há data-limite legível. */
export function deadlinePassed(objective: V2Objective, s: FactSnapshot, ctx: FactContext): boolean | null {
  const ref = objective.followupCondition.deadline;
  if (!ref) return null;
  const got = readScalar(ref, s);
  if (!got.found || !isFilled(got.value)) return null;
  const d = parseFactDate(got.value as string, ctx.timeZone);
  if (!d) return null;
  return d.getTime() < ctx.now.getTime();
}

// ───────────────────────── porta de decisão ─────────────────────────

export type ObjectiveCancelReason =
  | "objective_met"
  | "objective_unknown"
  | "objective_unknown_expired"
  | "window_closed"
  | "cap_reached";

export type ObjectiveGate =
  | { action: "send" }
  | { action: "cancel"; reason: ObjectiveCancelReason }
  | {
    action: "hold";
    reason: "objective_unknown" | "conflict" | "send_disabled";
    /** Quando reconferir (`send_disabled` não tem prazo: a linha é cancelada). */
    until: Date | null;
    /** `send_disabled`: o que teria saído (modo sombra). */
    shadow?: "send";
  };

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * Porta do objetivo. A primeira regra que se aplica decide:
 * 1. concluído: cancela;
 * 2. desconhecido, conforme `unknownPolicy` (cancela, segue, ou segura até
 *    `holdMaxMinutes` e depois cancela);
 * 3. janela fechada (dias desde o 1º passo ou data-limite): cancela;
 * 4. teto de envios do objetivo: cancela;
 * 5. envio desligado: segura sem prazo (modo sombra, registra o que sairia);
 * 6. senão: envia.
 */
export function decideObjectiveGate(a: {
  objective: V2Objective;
  fact: FactResolution;
  now: Date;
  /** Desde quando o objetivo está desconhecido (1ª vez que segurou). */
  heldSince: Date | null;
  /** 1º passo planejado para o objetivo nesta conversa. */
  firstPendingAt: Date | null;
  deadlinePassed: boolean | null;
  /** Envios já feitos para o objetivo (todas as réguas ligadas). */
  sentForObjective: number;
}): ObjectiveGate {
  const objective = a.objective;
  if (a.fact.state === "concluded") return { action: "cancel", reason: "objective_met" };
  if (a.fact.state === "unknown") {
    if (objective.unknownPolicy === "cancel") return { action: "cancel", reason: "objective_unknown" };
    if (objective.unknownPolicy === "hold") {
      const since = a.heldSince ?? a.now;
      if (a.now.getTime() - since.getTime() >= objective.holdMaxMinutes * MINUTE) return { action: "cancel", reason: "objective_unknown_expired" };
      return {
        action: "hold",
        reason: a.fact.why === "conflict" ? "conflict" : "objective_unknown",
        until: new Date(a.now.getTime() + objective.recheckMinutes * MINUTE),
      };
    }
    // "send": segue para as regras 3 a 5.
  }
  const windowDays = objective.followupCondition.windowDays;
  if (a.deadlinePassed === true) return { action: "cancel", reason: "window_closed" };
  if (windowDays && a.firstPendingAt && a.now.getTime() - a.firstPendingAt.getTime() > windowDays * DAY) {
    return { action: "cancel", reason: "window_closed" };
  }
  if (a.sentForObjective >= objective.followupCondition.maxFollowups) return { action: "cancel", reason: "cap_reached" };
  if (!objective.sendEnabled) return { action: "hold", reason: "send_disabled", until: null, shadow: "send" };
  return { action: "send" };
}
