/**
 * Agenda de envios automáticos do agente v2 — regras puras (sem banco).
 *
 * Duas origens, um caminho de envio:
 * - retomada agendada ("me manda amanhã"): o modelo devolve
 *   `schedule_message` e o motor grava uma linha `kind = scheduled`;
 * - follow-up por etapa: régua configurada para as etapas do negócio; cada
 *   passo vira uma linha `kind = followup`.
 *
 * O que sai da agenda é reconhecido pelo id da mensagem gravado na linha,
 * nunca pelo texto (o loop de lembrete de 10–12/11 veio de reconhecer pelo
 * texto). Cada passo tem chave única por âncora, e há teto de envios desde
 * a última mensagem do cliente que não depende de reconhecer nada.
 * Nenhum domínio de cliente.
 */

import type {
  V2AgentConfig,
  V2AutoSendTemplate,
  V2BusinessHoursSlot,
  V2FollowUpSequence,
  V2FollowUpSequenceStep,
} from "@/lib/ai-v2/types";
import { noticeInstant } from "./notices";
import { dealStageMatches } from "./rules";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Janela de atendimento do WhatsApp (Meta), com folga para não errar na borda. */
export const WHATSAPP_WINDOW_MS = 24 * HOUR;
export const WHATSAPP_WINDOW_MARGIN_MS = 5 * MINUTE;
/** Passo de régua vencido há mais que isto não sai (régua recém-ligada, worker parado). */
export const AGENDA_LATE_GRACE_MS = 6 * HOUR;
/** Antecedência mínima de uma retomada. */
export const SCHEDULE_MIN_LEAD_MS = 10 * MINUTE;
/** "No fim" da régua: padrão 1 dia depois do último passo. */
export const ON_END_DEFAULT_AFTER_MIN = 24 * 60;
/** Teto absoluto de follow-ups desde a última mensagem do cliente. */
export const MAX_FOLLOWUPS_SINCE_INBOUND = 5;
/** SENDING parado além disto vira FAILED (nunca volta a PENDING). */
export const AGENDA_SENDING_LEASE_MS = 10 * MINUTE;
/** Encerramentos feitos pelo próprio agente: a retomada pode reabrir o ticket. */
export const AGENT_CLOSE_REASONS = ["inactivity", "resolved", "rule", "deferred"] as const;

export const DEFAULT_OPT_OUT_TERMS = [
  "pare de mandar",
  "para de mandar",
  "parem de mandar",
  "não quero mais",
  "não me mande",
  "não mande mais",
  "não tenho interesse",
  "sair da lista",
  "me tira da lista",
  "descadastrar",
];

export const SCHEDULE_FALLBACK_MESSAGE = "Oi! Combinamos de retomar a nossa conversa agora. Podemos continuar?";
export const FOLLOWUP_STEP_FALLBACK_MESSAGE = "Oi! Passando para saber se posso te ajudar a continuar. É só me responder por aqui.";

// Retomada com contexto (`resume`): nada abaixo vale sem a chave ligada.
/** Turno em andamento: a linha espera isto. */
export const RESUME_TURN_DEFER_MS = 2 * MINUTE;
/** Pessoa que escreveu há até isto ainda está na conversa (retorno combinado não sai por cima). */
export const RESUME_ACTIVE_CONVERSATION_MS = 30 * MINUTE;
/** Espaço mínimo quando `autoSend.minGapMinutes` não está configurado. */
export const RESUME_DEFAULT_GAP_MIN = 10;
/** Teto do espaço do envio por evento quando `resume.eventGapMinutes` não está configurado. */
export const RESUME_EVENT_GAP_CAP_MIN = 10;
/** Teto do texto escrito pelo redator. */
export const RESUME_TEXT_MAX = 400;
/** Cancelamentos por suspensão: consomem o passo, mas não encerram a régua da âncora. */
const SUSPENSION_OUTCOMES = new Set(["signal_hold", "question_open", "scheduled_pending", "with_team", "stage_changed"]);

/**
 * Endereço no meio do texto, sem lista de sufixos de país: com esquema; ou
 * domínio seguido de caminho; ou com três partes; ou com duas partes em que a
 * primeira tem 3 letras ou mais ("ab.cd", sem espaço depois do ponto, é frase).
 * O sufixo só vale todo minúsculo ou todo maiúsculo ("fim.Depois" é frase).
 */
const LINK_SCHEME_RE = /https?:|www\./i;
const DOMAIN_SUFFIX = "(?:\\p{Ll}{2,}|\\p{Lu}{2,})(?![\\p{L}\\p{N}])";
const LABEL = "[\\p{L}\\p{N}-]+";
const DOMAIN_RE = new RegExp(
  [
    `${LABEL}(?:\\.${LABEL})*\\.${DOMAIN_SUFFIX}/`,
    `${LABEL}(?:\\.${LABEL})+\\.${DOMAIN_SUFFIX}`,
    `(?=[\\p{N}-]*\\p{L})[\\p{L}\\p{N}-]{3,}\\.${DOMAIN_SUFFIX}`,
  ].map((p) => `(?<![\\p{L}\\p{N}.-])${p}`).join("|"),
  "u",
);

/** Por que o texto do redator não pode sair (null = pode). Número só se estiver nas fontes. */
export function resumeTextProblem(text: string, sources: Array<string | null | undefined>): "empty" | "too_long" | "link" | "address" | "number" | null {
  const t = text.trim();
  if (!t) return "empty";
  if (t.length > RESUME_TEXT_MAX) return "too_long";
  if (t.includes("@")) return "address";
  if (LINK_SCHEME_RE.test(t) || DOMAIN_RE.test(t)) return "link";
  const numbers = (s: string) => s.match(/\d+(?:[.,:]\d+)*/g) ?? [];
  const known = new Set(sources.flatMap((s) => numbers(s ?? "")));
  return numbers(t).some((n) => !known.has(n)) ? "number" : null;
}

const NOISE_URL_RE = /^(?:\s*(?:https?:\/\/|www\.)\S+)+\s*$/i;

/** Mensagem que não conta como resposta da pessoa: só link, figurinha ou resposta automática. */
export function isNoiseInbound(m: { content: string | null; messageType?: string | null }, automatedReply: (t: string | null) => boolean): boolean {
  const type = m.messageType ?? "text";
  if (type === "sticker") return true;
  if (type !== "text") return false;
  return NOISE_URL_RE.test(m.content ?? "") || automatedReply(m.content);
}

/** `event`: aconteceu algo no negócio, retome agora (`agenda-event.ts`). */
export type AgendaKind = "scheduled" | "followup" | "event";

export type AgendaOutcome =
  | "client_replied"
  /** Só o gateway: o cliente se despediu e não escreveu de novo; passo de régua não sai. */
  | "client_departed"
  | "human"
  | "other_agent"
  | "stage_changed"
  | "deal_closed"
  | "conversation_closed"
  | "conversation_missing"
  | "opt_out"
  | "no_template"
  | "daily_cap"
  | "superseded"
  | "agent_off"
  /** Retida pelo kill switch de envio proativo além da validade (E0.1): não enviada. */
  | "proactive_hold_expired"
  | "channel"
  | "not_allowed"
  | "late"
  | "interrupted"
  | "send_failed"
  | "model_cancelled"
  // Retomada com contexto (`resume`). SKIPPED:
  | "no_news"
  | "repeat"
  | "unproven_claim"
  | "writer_failed"
  | "template_already_sent"
  // CANCELLED:
  | "scheduled_pending"
  | "question_open"
  | "signal_hold"
  | "with_team";

export function agendaTimezone(config: Pick<V2AgentConfig, "businessHours">): string {
  return config.businessHours?.timezone || "America/Sao_Paulo";
}

type LocalParts = { isoDate: string; weekday: number; minutes: number };

const WEEKDAY: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localParts(date: Date, timeZone: string): LocalParts | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(date);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    const weekday = WEEKDAY[get("weekday")];
    if (weekday === undefined) return null;
    return { isoDate: `${get("year")}-${get("month")}-${get("day")}`, weekday, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
  } catch {
    return null;
  }
}

function minutesOf(hhmm: string): number {
  const [h, m] = String(hhmm ?? "").split(":").map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * Primeiro instante permitido a partir de `at`. Sem janela (ou janela sem
 * nenhum horário válido) = qualquer hora: o próprio `at`.
 */
export function nextAllowedSlot(at: Date, window: V2BusinessHoursSlot[] | undefined, timeZone: string): Date {
  const slots = (window ?? []).filter((s) => minutesOf(s.end) > minutesOf(s.start));
  if (slots.length === 0) return at;
  for (let d = 0; d <= 8; d += 1) {
    const lp = localParts(new Date(at.getTime() + d * DAY), timeZone);
    if (!lp) return at;
    const today = slots.filter((s) => s.day === lp.weekday).sort((a, b) => minutesOf(a.start) - minutesOf(b.start));
    for (const s of today) {
      const start = minutesOf(s.start);
      const end = minutesOf(s.end);
      if (d === 0) {
        if (lp.minutes >= start && lp.minutes < end) return at;
        if (lp.minutes >= end) continue;
      }
      const instant = noticeInstant(`${lp.isoDate}T${hhmm(start)}`, timeZone);
      if (instant && instant.getTime() >= at.getTime()) return instant;
    }
  }
  return at;
}

export function withinWhatsAppWindow(lastInboundAt: Date | null | undefined, now: Date): boolean {
  if (!lastInboundAt) return false;
  return now.getTime() - new Date(lastInboundAt).getTime() < WHATSAPP_WINDOW_MS - WHATSAPP_WINDOW_MARGIN_MS;
}

/** "hoje às 15h", "amanhã às 9h30", "na segunda-feira, 30/11, às 9h". */
export function formatWhen(at: Date, now: Date, timeZone: string): string {
  const a = localParts(at, timeZone);
  const n = localParts(now, timeZone);
  if (!a || !n) return at.toISOString();
  const h = Math.floor(a.minutes / 60);
  const m = a.minutes % 60;
  const time = m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, "0")}`;
  const tomorrow = localParts(new Date(now.getTime() + DAY), timeZone);
  if (a.isoDate === n.isoDate) return `hoje às ${time}`;
  if (tomorrow && a.isoDate === tomorrow.isoDate) return `amanhã às ${time}`;
  const names = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
  const [, mo, d] = a.isoDate.split("-");
  return `${a.weekday === 0 || a.weekday === 6 ? "no" : "na"} ${names[a.weekday]}, ${d}/${mo}, às ${time}`;
}

export type ScheduleNormalization =
  | { ok: true; dueAt: Date; requestedAt: Date; adjusted: boolean }
  | { ok: false; why: "disabled" | "invalid_at" | "past" | "too_far" };

/**
 * Valida o pedido do modelo. `at` é data e hora no fuso do agente
 * ("2026-11-26T09:00") ou ISO com fuso. Sem `at` = "mais tarde": daqui a
 * `laterDefaultHours`. Hora que já passou há pouco (o modelo arredondou
 * "agora") vira a antecedência mínima; passada há mais de 1 h é erro.
 */
export function normalizeSchedule(args: {
  at?: unknown;
  now: Date;
  config: Pick<V2AgentConfig, "scheduling" | "autoSend" | "businessHours">;
}): ScheduleNormalization {
  const sch = args.config.scheduling;
  if (!sch?.enabled) return { ok: false, why: "disabled" };
  const tz = agendaTimezone(args.config);
  const raw = typeof args.at === "string" ? args.at.trim() : "";
  let requested: Date | null;
  if (!raw) requested = new Date(args.now.getTime() + (sch.laterDefaultHours ?? 3) * HOUR);
  else requested = noticeInstant(raw, tz);
  if (!requested || Number.isNaN(requested.getTime())) return { ok: false, why: "invalid_at" };
  const minAt = args.now.getTime() + SCHEDULE_MIN_LEAD_MS;
  if (requested.getTime() < args.now.getTime() - HOUR) return { ok: false, why: "past" };
  const base = requested.getTime() < minAt ? new Date(minAt) : requested;
  if (base.getTime() > args.now.getTime() + (sch.maxDaysAhead ?? 7) * DAY) return { ok: false, why: "too_far" };
  // Horário pedido pela pessoa vale como pedido (decisão do dono, 22/12): a
  // janela de envio só ajusta o "mais tarde" sem horário.
  const dueAt = raw ? base : nextAllowedSlot(base, args.config.autoSend?.sendWindow, tz);
  if (dueAt.getTime() > args.now.getTime() + ((sch.maxDaysAhead ?? 7) + 1) * DAY) return { ok: false, why: "too_far" };
  return { ok: true, dueAt, requestedAt: requested, adjusted: Math.abs(dueAt.getTime() - requested.getTime()) >= MINUTE };
}

export function normalizeForMatch(s: string | null | undefined): string {
  return (s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const COURTESY_WORDS = new Set([
  "ok", "okay", "okey", "blz", "beleza", "obrigado", "obrigada", "obg", "brigado", "brigada", "valeu", "vlw",
  "combinado", "certo", "ta", "bom", "otimo", "otima", "perfeito", "show", "top", "sim", "aguardo", "fico",
  "no", "aguardando", "ate", "amanha", "depois", "entao", "tudo", "bem", "joia", "isso", "pode", "ser",
  "fechado", "de", "nada", "muito", "mt", "mto", "ss", "s", "tmj", "grato", "grata", "agradeco", "otimo",
  "beleza", "e", "eu", "te", "espero", "esperando", "aguardarei", "certinho", "tranquilo", "tranquila", "massa",
]);

/** "ok", "obrigado!", "👍", "combinado, até amanhã": não muda o combinado. */
export function isCourtesyOnly(text: string | null | undefined): boolean {
  const n = normalizeForMatch(text);
  if (!n) return true;
  const words = n.split(" ");
  return words.length <= 8 && words.every((w) => COURTESY_WORDS.has(w));
}

export function isOptOut(text: string | null | undefined, terms: string[] | undefined): boolean {
  const n = normalizeForMatch(text);
  if (!n) return false;
  const list = (terms && terms.length > 0 ? terms : DEFAULT_OPT_OUT_TERMS).map(normalizeForMatch).filter(Boolean);
  return list.some((t) => ` ${n} `.includes(` ${t} `));
}

export function scheduledKey(conversationId: string, turnKey: string): string {
  return `sched:${conversationId}:${turnKey}`;
}

export function followUpKey(conversationId: string, sequenceId: string, anchorMessageId: string, stepIndex: number): string {
  return `fu:${conversationId}:${sequenceId}:${anchorMessageId}:${stepIndex}`;
}

export function sortedSteps(seq: Pick<V2FollowUpSequence, "steps">): V2FollowUpSequenceStep[] {
  return [...(seq.steps ?? [])].filter((s) => s && s.after > 0).sort((a, b) => a.after - b.after);
}

/** Régua que vale para o negócio: a primeira ligada cuja etapa casa. */
export function matchSequence(
  config: Pick<V2AgentConfig, "followUpSequences">,
  deal: { stageId?: string | null; stageName?: string | null; pipelineName?: string | null } | null,
): V2FollowUpSequence | null {
  if (!deal?.stageId && !deal?.stageName) return null;
  for (const seq of config.followUpSequences ?? []) {
    if (seq.enabled === false || sortedSteps(seq).length === 0) continue;
    const hit = (seq.dealStages ?? []).some((v) =>
      dealStageMatches(v, {
        dealStageId: deal.stageId ?? undefined,
        dealStageName: deal.stageName ?? undefined,
        dealPipelineName: deal.pipelineName ?? undefined,
      }),
    );
    if (hit) return seq;
  }
  return null;
}

export type AgendaRowLite = {
  stepIndex: number | null;
  status: string;
  outcome?: string | null;
  anchorMessageId: string | null;
  sequenceId?: string | null;
  /** text | template | action ("no fim"). */
  sentVia?: string | null;
  sentAt?: Date | null;
  dueAt?: Date | null;
};

export type FollowUpPlan =
  | { action: "plan"; stepIndex: number; dueAt: Date; end: boolean }
  /** `dueAt` (só com `resume`): o horário que o passo teria; o seguinte é contado dele. */
  | { action: "skip"; stepIndex: number; end: boolean; dueAt?: Date }
  | { action: "none"; why: string };

/**
 * Próximo passo da régua para a âncora (mensagem do agente sem resposta).
 * Passo cancelado encerra a régua nesta âncora; passo vencido há mais de
 * `AGENDA_LATE_GRACE_MS` é pulado (sem rajada ao ligar a régua ou depois de
 * o worker ficar parado). O "no fim" só roda depois de ao menos um passo
 * enviado.
 */
export function planFollowUp(args: {
  sequence: V2FollowUpSequence;
  anchorMessageId: string;
  anchorAt: Date;
  /** Linhas de follow-up da conversa desde a última mensagem do cliente. */
  rows: AgendaRowLite[];
  now: Date;
  window: V2BusinessHoursSlot[] | undefined;
  timeZone: string;
  /** Agente com `resume`: passos contados em qualquer âncora, espaçamento preservado e atraso contado da janela. */
  resume?: { minGapMinutes: number; askedTimeAfterMin?: number };
}): FollowUpPlan {
  const steps = sortedSteps(args.sequence);
  if (steps.length === 0) return { action: "none", why: "no_steps" };
  if (args.resume) return planResumeFollowUp(args, steps, args.resume);
  const mine = args.rows.filter((r) => r.anchorMessageId === args.anchorMessageId && (r.sequenceId ?? args.sequence.id) === args.sequence.id);
  if (mine.some((r) => r.status === "PENDING" || r.status === "SENDING")) return { action: "none", why: "open" };
  if (mine.some((r) => r.status === "CANCELLED" || r.status === "FAILED")) return { action: "none", why: "stopped" };
  // Teto que não depende de reconhecer nada: mensagens da régua desde a
  // última do cliente, de qualquer âncora ou régua.
  const sentSinceInbound = args.rows.filter((r) => r.status === "SENT" && r.sentVia !== "action").length;
  const done = new Set(mine.map((r) => r.stepIndex));
  const next = steps.findIndex((_, i) => !done.has(i));
  const capped = sentSinceInbound >= Math.min(steps.length, MAX_FOLLOWUPS_SINCE_INBOUND);
  if (next >= 0 && !capped) {
    const due = args.anchorAt.getTime() + steps[next].after * MINUTE;
    if (due + AGENDA_LATE_GRACE_MS < args.now.getTime()) return { action: "skip", stepIndex: next, end: false };
    return {
      action: "plan",
      stepIndex: next,
      dueAt: nextAllowedSlot(new Date(Math.max(due, args.now.getTime())), args.window, args.timeZone),
      end: false,
    };
  }
  const onEnd = args.sequence.onEnd;
  if (!onEnd || onEnd.action === "none") return { action: "none", why: "finished" };
  if (done.has(steps.length)) return { action: "none", why: "finished" };
  const sentMine = mine.filter((r) => r.status === "SENT" && r.sentVia !== "action" && (r.stepIndex ?? 0) < steps.length);
  if (sentMine.length === 0) return { action: "none", why: "nothing_sent" };
  const lastSent = Math.max(...sentMine.map((r) => (r.sentAt ? new Date(r.sentAt).getTime() : args.anchorAt.getTime())));
  const lastStepAt = args.anchorAt.getTime() + steps[steps.length - 1].after * MINUTE;
  const due = Math.max(lastSent, lastStepAt) + (onEnd.after ?? ON_END_DEFAULT_AFTER_MIN) * MINUTE;
  if (due + AGENDA_LATE_GRACE_MS < args.now.getTime()) return { action: "skip", stepIndex: steps.length, end: true };
  return {
    action: "plan",
    stepIndex: steps.length,
    dueAt: nextAllowedSlot(new Date(Math.max(due, args.now.getTime())), args.window, args.timeZone),
    end: true,
  };
}

function planResumeFollowUp(
  args: Parameters<typeof planFollowUp>[0],
  steps: V2FollowUpSequenceStep[],
  resume: { minGapMinutes: number; askedTimeAfterMin?: number },
): FollowUpPlan {
  const now = args.now.getTime();
  const anchorAt = args.anchorAt.getTime();
  const mine = args.rows.filter((r) => (r.sequenceId ?? args.sequence.id) === args.sequence.id);
  if (mine.some((r) => r.status === "PENDING" || r.status === "SENDING")) return { action: "none", why: "open" };
  if (mine.some((r) => r.anchorMessageId === args.anchorMessageId && (r.status === "FAILED" || (r.status === "CANCELLED" && !SUSPENSION_OUTCOMES.has(r.outcome ?? ""))))) {
    return { action: "none", why: "stopped" };
  }
  const at = (r: AgendaRowLite): number => {
    const d = r.sentAt ?? r.dueAt;
    return d ? new Date(d).getTime() : anchorAt;
  };
  const schedule = (due: number, stepIndex: number, end: boolean): FollowUpPlan => {
    const slot = nextAllowedSlot(new Date(due), args.window, args.timeZone);
    if (slot.getTime() + AGENDA_LATE_GRACE_MS < now) return { action: "skip", stepIndex, end, dueAt: slot };
    return { action: "plan", stepIndex, dueAt: nextAllowedSlot(new Date(Math.max(slot.getTime(), now)), args.window, args.timeZone), end };
  };
  // Pediu tempo: uma tentativa só, no prazo configurado, sem "no fim".
  if (resume.askedTimeAfterMin) {
    return mine.length > 0 ? { action: "none", why: "asked_time" } : schedule(anchorAt + resume.askedTimeAfterMin * MINUTE, 0, false);
  }
  const done = new Set(mine.map((r) => r.stepIndex));
  const sentSinceInbound = args.rows.filter((r) => r.status === "SENT" && r.sentVia !== "action").length;
  const noTemplate = mine.some((r) => r.outcome === "no_template");
  const next = steps.findIndex((_, i) => !done.has(i));
  const capped = sentSinceInbound >= Math.min(steps.length, MAX_FOLLOWUPS_SINCE_INBOUND);
  const evaluated = mine.filter((r) => (r.stepIndex ?? 0) < steps.length);
  const lastEvaluated = evaluated.length ? Math.max(...evaluated.map(at)) : null;
  if (next >= 0 && !capped && !noTemplate) {
    const due = next > 0 && lastEvaluated !== null
      ? Math.max(lastEvaluated + (steps[next].after - steps[next - 1].after) * MINUTE, anchorAt + resume.minGapMinutes * MINUTE)
      : anchorAt + steps[next].after * MINUTE;
    return schedule(due, next, false);
  }
  const onEnd = args.sequence.onEnd;
  if (!onEnd || onEnd.action === "none") return { action: "none", why: "finished" };
  if (done.has(steps.length)) return { action: "none", why: "finished" };
  const counted = evaluated.filter((r) => (r.status === "SENT" && r.sentVia !== "action") || r.outcome === "no_news");
  if (counted.length === 0 && !noTemplate) return { action: "none", why: "nothing_sent" };
  const lastStepAt = anchorAt + steps[steps.length - 1].after * MINUTE;
  const base = Math.max(...counted.map(at), noTemplate ? (lastEvaluated ?? anchorAt) : lastStepAt);
  return schedule(base + (onEnd.after ?? ON_END_DEFAULT_AFTER_MIN) * MINUTE, steps.length, true);
}

/** Até quando um passo adiado pelo teto (somando automações) espera, contado da criação. */
export const AUTOMATION_DEFER_MAX_DAYS = 10;

export type AgendaSnapshot = {
  kind: AgendaKind;
  now: Date;
  createdAt: Date;
  conversation: {
    status: string;
    assignedToId: string | null;
    channelKind: "meta" | "baileys" | "other";
    lastInboundAt: Date | null;
  } | null;
  agentUserId: string;
  /** Agente ligado e a régua/retomada ainda na configuração publicada. */
  agentActive: boolean;
  configured: boolean;
  state: { owner: string | null; stage: string | null; closeReason: string | null } | null;
  /** Mensagens do cliente (qualquer ticket do contato) depois da criação da linha. */
  inboundSinceCreated: string[];
  /**
   * Alguém da equipe escreveu ao cliente depois da última mensagem do agente
   * (sem mensagem do agente na conversa: depois da criação da linha).
   */
  humanOutboundAfterAgent: boolean;
  /** A conversa está com outro agente de IA. */
  assignedToOtherAi?: boolean;
  /** Só o gateway grava a marca: o cliente se despediu e não escreveu depois. Passo de régua que envia mensagem e evento não saem. Ausente = como sempre. */
  departed?: boolean;
  /** Despedida ou recusa dita DEPOIS que a linha foi criada (só com `resume`): o retorno combinado caiu. */
  refusedAfterCreated?: boolean;
  deal: { status: string | null; stageId: string | null } | null;
  dealStageIdAtCreate: string | null;
  stopOnStageChange: boolean;
  phoneAllowed: boolean;
  optedOut: boolean;
  sentLast24h: number;
  /** Mensagens de automação/campanha (robô que não é agente) nas últimas 24 h da conversa. */
  automationSentLast24h?: number;
  maxPerDay: number;
  /** Espaço mínimo entre envios da agenda na conversa (`autoSend.minGapMinutes`). Ausente = sem espaço mínimo. */
  minGapMinutes?: number;
  /** Último envio (texto ou modelo) da agenda nesta conversa nas últimas 24 h. */
  lastSentAt?: Date | null;
  window: V2BusinessHoursSlot[] | undefined;
  timeZone: string;
  /** Só com `resume` ligado. Ausente = comportamento de sempre. */
  resume?: {
    /** Bloqueio lido agora (retorno combinado, dúvida aberta, sinal, equipe). */
    block: AgendaOutcome | null;
    turnInProgress: boolean;
    /** Última mensagem de automação e a próxima que ela já tem marcada. */
    lastAutomationAt?: Date | null;
    nextAutomationAt?: Date | null;
    /** Espaço do evento depois da última automação. */
    automationGapMinutes?: number;
  };
};

export type AgendaDecision =
  | { action: "cancel"; outcome: AgendaOutcome }
  | { action: "reschedule"; at: Date; why?: "automation_gap" }
  | { action: "send"; via: "text" | "template"; reopen: boolean };

/** O que fazer com uma linha vencida. Ordem: parar > horário > canal. */
export function decideAgendaSend(s: AgendaSnapshot): AgendaDecision {
  const conv = s.conversation;
  if (!conv) return { action: "cancel", outcome: "conversation_missing" };
  if (!s.agentActive || !s.configured) return { action: "cancel", outcome: "agent_off" };
  if (s.optedOut) return { action: "cancel", outcome: "opt_out" };
  if (s.kind !== "scheduled" && s.departed === true) return { action: "cancel", outcome: "client_departed" };
  const resume = s.resume;
  if (resume && s.kind === "scheduled" && s.refusedAfterCreated) return { action: "cancel", outcome: "client_departed" };
  const lastInbound = conv.lastInboundAt ? new Date(conv.lastInboundAt).getTime() : null;
  const inboundAge = lastInbound === null ? Number.POSITIVE_INFINITY : s.now.getTime() - lastInbound;
  let replied = s.kind === "followup" || s.kind === "event"
    ? s.inboundSinceCreated.length > 0
    : s.inboundSinceCreated.some((t) => !isCourtesyOnly(t));
  // Retorno combinado com `resume`: só cai se a conversa está ativa agora; senão o redator decide com os fatos novos.
  if (resume && s.kind === "scheduled") replied = replied && inboundAge <= RESUME_ACTIVE_CONVERSATION_MS;
  if (replied) return { action: "cancel", outcome: "client_replied" };
  if (resume?.block) return { action: "cancel", outcome: resume.block };
  // Ter responsável humano (ou ter sido transferida) não para a régua: o
  // passo só cai se alguém da equipe falou com o cliente depois do agente.
  // Antes, toda conversa passada à equipe perdia os passos seguintes.
  if (s.humanOutboundAfterAgent) return { action: "cancel", outcome: "human" };
  if (s.assignedToOtherAi) return { action: "cancel", outcome: "other_agent" };
  const dealStatus = (s.deal?.status ?? "").toUpperCase();
  if (dealStatus === "WON" || dealStatus === "LOST") return { action: "cancel", outcome: "deal_closed" };
  if (s.stopOnStageChange && s.dealStageIdAtCreate && s.deal && s.deal.stageId !== s.dealStageIdAtCreate) {
    return { action: "cancel", outcome: "stage_changed" };
  }
  let reopen = false;
  if (conv.status === "RESOLVED") {
    const byAgent = s.state?.stage === "closed"
      && (AGENT_CLOSE_REASONS as readonly string[]).includes(s.state?.closeReason ?? "");
    if (!byAgent) return { action: "cancel", outcome: "conversation_closed" };
    reopen = true;
  }
  if (conv.channelKind === "other") return { action: "cancel", outcome: "channel" };
  if (!s.phoneAllowed) return { action: "cancel", outcome: "not_allowed" };
  // Com `resume`, o teto do dia não derruba retorno combinado nem evento.
  const capExempt = !!resume && s.kind !== "followup";
  if (!capExempt && s.sentLast24h >= s.maxPerDay) return { action: "cancel", outcome: "daily_cap" };
  // Automações e campanhas também falaram com o cliente hoje: somadas, batem
  // o teto. O passo não morre — fica para o dia seguinte.
  // Retorno combinado com a pessoa tem prioridade sobre automações e janela.
  if (!capExempt && s.kind !== "scheduled" && s.sentLast24h + (s.automationSentLast24h ?? 0) >= s.maxPerDay) {
    // Adiar tem prazo: passo criado há mais de AUTOMATION_DEFER_MAX_DAYS
    // desiste (automação que fala todo dia não segura o passo para sempre).
    if (s.now.getTime() - s.createdAt.getTime() > AUTOMATION_DEFER_MAX_DAYS * 24 * 60 * 60 * 1000) {
      return { action: "cancel", outcome: "daily_cap" };
    }
    return { action: "reschedule", at: nextAllowedSlot(new Date(s.now.getTime() + 24 * 60 * 60 * 1000), s.window, s.timeZone) };
  }
  if (resume?.turnInProgress) return { action: "reschedule", at: new Date(s.now.getTime() + RESUME_TURN_DEFER_MS) };
  // Passos acumulados (ex.: na abertura da janela): sai um, o seguinte espera o espaço mínimo.
  const notBefore = s.minGapMinutes && s.lastSentAt
    ? Math.max(s.now.getTime(), new Date(s.lastSentAt).getTime() + s.minGapMinutes * MINUTE)
    : s.now.getTime();
  // Régua × automação: o espaço mínimo conta também da última automação (e da que já está marcada).
  let earliest = notBefore;
  let automationFloor = 0;
  if (resume && s.kind === "followup" && s.minGapMinutes) {
    const gap = s.minGapMinutes * MINUTE;
    for (const at of [resume.lastAutomationAt, resume.nextAutomationAt]) {
      if (at) automationFloor = Math.max(automationFloor, new Date(at).getTime() + gap);
    }
  }
  // Evento × automação que acabou de falar: o mesmo espaço mínimo, também com a pessoa na conversa.
  const afterAutomation = resume && s.kind === "event" && resume.lastAutomationAt
    ? new Date(resume.lastAutomationAt).getTime() + (resume.automationGapMinutes ?? 0) * MINUTE
    : 0;
  automationFloor = Math.max(automationFloor, afterAutomation);
  earliest = Math.max(earliest, automationFloor);
  const live = s.kind === "event" && inboundAge <= 60 * MINUTE;
  const slot = s.kind === "scheduled" ? s.now
    : live ? new Date(Math.max(s.now.getTime(), afterAutomation))
    : nextAllowedSlot(new Date(earliest), s.window, s.timeZone);
  if (slot.getTime() > s.now.getTime()) {
    const byAutomation = automationFloor > s.now.getTime() && automationFloor >= notBefore;
    return { action: "reschedule", at: slot, ...(byAutomation ? { why: "automation_gap" as const } : {}) };
  }
  if (conv.channelKind === "baileys" || withinWhatsAppWindow(conv.lastInboundAt, s.now)) {
    return { action: "send", via: "text", reopen };
  }
  return { action: "send", via: "template", reopen };
}

export type TemplateCandidate = {
  name: string;
  language: string;
  variables: string[];
  purpose?: string;
  preview?: string;
};

export type AgentTemplateRow = {
  name: string;
  language: string;
  label?: string | null;
  bodyPreview?: string | null;
  hasVariables?: boolean | null;
};

/**
 * Modelos possíveis para um envio fora das 24 h: os do passo, senão os do
 * agente, senão (com a escolha automática ligada) os liberados para agente
 * sem variáveis — modelo com variável sem valor configurado não sai.
 */
export function templateCandidates(args: {
  step?: Pick<V2FollowUpSequenceStep, "templates"> | null;
  autoSend: V2AgentConfig["autoSend"];
  agentTemplates: AgentTemplateRow[];
}): TemplateCandidate[] {
  const byName = new Map(args.agentTemplates.map((t) => [t.name, t]));
  const fromConfig = (list: V2AutoSendTemplate[] | undefined) =>
    (list ?? []).filter((t) => t.name?.trim()).map((t) => {
      const known = byName.get(t.name);
      return {
        name: t.name,
        language: t.language || known?.language || "pt_BR",
        variables: t.variables ?? [],
        ...(t.purpose ? { purpose: t.purpose } : {}),
        ...(known?.bodyPreview ? { preview: known.bodyPreview } : {}),
      };
    }).filter((t) => !(byName.get(t.name)?.hasVariables && t.variables.length === 0));
  const own = fromConfig(args.step?.templates);
  if (own.length > 0) return own;
  const agent = fromConfig(args.autoSend?.templates);
  if (agent.length > 0) return agent;
  if (args.autoSend?.autoPickTemplates === false) return [];
  return args.agentTemplates
    .filter((t) => !t.hasVariables)
    .map((t) => ({
      name: t.name,
      language: t.language || "pt_BR",
      variables: [],
      ...(t.label ? { purpose: t.label } : {}),
      ...(t.bodyPreview ? { preview: t.bodyPreview } : {}),
    }));
}

/** Ordena pela afinidade de palavras com o propósito do envio (reserva da escolha pelo modelo). */
export function rankTemplates(candidates: TemplateCandidate[], purpose: string): TemplateCandidate[] {
  const words = new Set(normalizeForMatch(purpose).split(" ").filter((w) => w.length >= 4));
  const score = (t: TemplateCandidate) => {
    const hay = new Set(normalizeForMatch(`${t.name.replace(/_/g, " ")} ${t.purpose ?? ""} ${t.preview ?? ""}`).split(" "));
    let n = 0;
    for (const w of words) if (hay.has(w)) n += 1;
    return n;
  };
  return candidates
    .map((t, i) => ({ t, i, s: score(t) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.t);
}

/**
 * Guarda de efeito da retomada: hora ajustada → a resposta diz a hora
 * final; agendamento recusado → a resposta não fica prometendo retorno.
 */
export function scheduleReplyNote(
  reply: string,
  results: Array<{ action: { type: string }; ok: boolean; [k: string]: unknown }>,
): string {
  const r = results.find((x) => x.action.type === "schedule_message");
  if (!r) return reply;
  const base = (reply ?? "").trim();
  if (r.ok) {
    const when = typeof r.whenText === "string" ? r.whenText : "";
    if (!r.adjusted || !when || normalizeForMatch(base).includes(normalizeForMatch(when))) return reply;
    return base ? `${base}\n\nCombinado: te chamo ${when}.` : `Combinado: te chamo ${when}.`;
  }
  if (r.error === "schedule_sandbox") return reply;
  const note = "Não consegui deixar o retorno agendado por aqui; quando quiser continuar, é só me chamar.";
  return base ? `${base}\n\n${note}` : note;
}
