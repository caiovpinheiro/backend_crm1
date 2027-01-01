/**
 * Política quando não há consultor humano elegível.
 *
 * Fonte de verdade: configuração do agente — `inboxPolicy`
 * (`humanAttendanceHours`, `queueMessage`, …) e, na falta dela, o
 * `businessHours` da Pilotagem. Sem nada configurado, cai no default do
 * código (seg–sex 8h–19h, sáb 9h–16h, pausa 30 min antes do fim,
 * America/Sao_Paulo) — o texto e o horário que já estavam em produção.
 */

import {
  isWithinBusinessHours,
  normalizeBusinessHours,
  type BusinessHoursConfig,
} from "@/lib/business-hours";

/** Campos de política de fila que este módulo lê (configuração por agente). */
/**
 * Fonte do expediente que decide a FILA humana (distribuição). Opt-in:
 * ausente/inválido = 'legacy' (horário fixo de sempre).
 */
export const QUEUE_WINDOW_SOURCES = [
  "legacy",
  "inbox_policy",
  "agent_business_hours",
] as const;
export type QueueWindowSource = (typeof QUEUE_WINDOW_SOURCES)[number];

/** Validação da chave: qualquer valor fora da lista vira 'legacy'. */
export function normalizeQueueWindowSource(v: unknown): QueueWindowSource {
  return typeof v === "string" &&
    (QUEUE_WINDOW_SOURCES as readonly string[]).includes(v)
    ? (v as QueueWindowSource)
    : "legacy";
}

export type InboxPolicy = {
  /// Opt-in da fonte do expediente na decisão de fila. Ausente = 'legacy'.
  queueWindowSource?: QueueWindowSource | null;
  handoffMessage?: string | null;
  humanAttendanceHours?: BusinessHoursConfig | null;
  humanAttendancePreEndMinutes?: number | null;
  queueMessage?: string | null;
  assignedConsultantMessage?: string | null;
  queueFollowUpMessage?: string | null;
  audioHandoffMessage?: string | null;
  humanRequestKeywords?: string[];
};

export const DEFAULT_HUMAN_REQUEST_KEYWORDS: string[] = [
  "atendente",
  "equipe",
  "humano",
  "consultor",
  "humana",
  "operador",
  "suporte",
];

export type HumanQueueContext = {
  businessHours?: BusinessHoursConfig | null;
  /// Texto fixo de fila (Pilotagem). Se preenchido, vale em qualquer horário.
  handoffMessage?: string | null;
  /// Texto só quando o expediente humano está fechado.
  offHoursMessage?: string | null;
  /// Horário em que há atendente humano (tem prioridade sobre `businessHours`).
  humanHours?: BusinessHoursConfig | null;
  /// Minutos antes do fim em que a fila para de oferecer consultor.
  preEndMinutes?: number | null;
  /// Texto de "você está na fila". `null` = padrão.
  queueMessage?: string | null;
  /// Texto de "já tem consultor responsável". `null` = padrão.
  assignedConsultantMessage?: string | null;
  /// Texto para quando a pessoa insiste e o aviso de fila já saiu.
  /// `null` = padrão.
  queueFollowUpMessage?: string | null;
  /// Texto do aviso de áudio que dispara transferência. `null` = padrão.
  audioHandoffMessage?: string | null;
  /// Termos extras que contam como pedido de atendente humano.
  humanRequestKeywords?: string[];
};

/** Monta o contexto de fila a partir da configuração do agente. */
export function humanQueueContextFromAgent(input: {
  inboxPolicy?: InboxPolicy | null;
  businessHours?: unknown;
}): HumanQueueContext {
  const p = input.inboxPolicy ?? null;
  return {
    businessHours: normalizeBusinessHours(input.businessHours ?? null),
    handoffMessage: p?.handoffMessage ?? null,
    humanHours: p?.humanAttendanceHours ?? null,
    preEndMinutes: p?.humanAttendancePreEndMinutes ?? null,
    queueMessage: p?.queueMessage ?? null,
    assignedConsultantMessage: p?.assignedConsultantMessage ?? null,
    queueFollowUpMessage: p?.queueFollowUpMessage ?? null,
    audioHandoffMessage: p?.audioHandoffMessage ?? null,
    humanRequestKeywords: p?.humanRequestKeywords ?? [],
  };
}

/**
 * PADRÃO LEGADO do expediente humano — o único lugar do código onde o
 * horário fixo mora. Vale SÓ quando nada está configurado (nem
 * `inboxPolicy.humanAttendanceHours`, nem `businessHours` do agente). Foi o
 * horário que já estava em produção; não remover sem decisão do dono.
 * Horário configurado só substitui este padrão quando o agente tem
 * `inboxPolicy.queueWindowSource` explícito (opt-in); sem a chave, vale
 * este padrão mesmo que haja horários preenchidos.
 */
export const LEGACY_HUMAN_ATTENDANCE_DEFAULT = {
  timezone: "America/Sao_Paulo",
  /** Segunda a sexta (hora cheia). */
  weekdayStartHour: 8,
  weekdayEndHour: 19,
  /** Sábado (hora cheia). */
  saturdayStartHour: 9,
  saturdayEndHour: 16,
  /** Minutos de pausa na fila antes da saída (não oferece lead perto do fim). */
  preEndMinutes: 30,
} as const;

/** Fuso default quando o agente não configura horário. */
export const HUMAN_ATTENDANCE_DEFAULT_TZ =
  LEGACY_HUMAN_ATTENDANCE_DEFAULT.timezone;

/** Fim oficial do expediente em dias úteis (hora cheia). */
export const HUMAN_ATTENDANCE_END_HOUR =
  LEGACY_HUMAN_ATTENDANCE_DEFAULT.weekdayEndHour;
/** Fim oficial do expediente no sábado (hora cheia). */
export const HUMAN_ATTENDANCE_SATURDAY_END_HOUR =
  LEGACY_HUMAN_ATTENDANCE_DEFAULT.saturdayEndHour;
/** Minutos de pausa na fila antes da saída (não oferece lead perto do fim). */
export const HUMAN_ATTENDANCE_PRE_END_MINUTES =
  LEGACY_HUMAN_ATTENDANCE_DEFAULT.preEndMinutes;

const HOURS_FOOTER_TEXT =
  `segunda a sexta das ${LEGACY_HUMAN_ATTENDANCE_DEFAULT.weekdayStartHour}h ` +
  `às ${LEGACY_HUMAN_ATTENDANCE_DEFAULT.weekdayEndHour}h e sábado das ` +
  `${LEGACY_HUMAN_ATTENDANCE_DEFAULT.saturdayStartHour}h às ` +
  `${LEGACY_HUMAN_ATTENDANCE_DEFAULT.saturdayEndHour}h`;

/** Aceita o `businessHours` cru (compatibilidade) ou o contexto completo. */
type HoursArg = BusinessHoursConfig | HumanQueueContext | null | undefined;

function asContext(arg: HoursArg): HumanQueueContext {
  if (!arg) return {};
  // `BusinessHoursConfig` tem `enabled`; o contexto de fila, não.
  if ("enabled" in arg) return { businessHours: arg };
  return arg;
}

type DaySlot = { startMin: number; endMin: number };

type Schedule = {
  timezone: string;
  /// Índice = dia da semana (0=Dom). Dia sem slot = fechado.
  days: DaySlot[][];
  preEndMinutes: number;
  /// `true` quando ninguém configurou nada e vale o texto legado.
  isDefault: boolean;
};

function hhmmToMin(v: string): number {
  const [h, m] = v.split(":");
  return Number(h) * 60 + Number(m);
}

const LEGACY_WEEKDAY_SLOT: DaySlot = {
  startMin: LEGACY_HUMAN_ATTENDANCE_DEFAULT.weekdayStartHour * 60,
  endMin: LEGACY_HUMAN_ATTENDANCE_DEFAULT.weekdayEndHour * 60,
};
const LEGACY_SATURDAY_SLOT: DaySlot = {
  startMin: LEGACY_HUMAN_ATTENDANCE_DEFAULT.saturdayStartHour * 60,
  endMin: LEGACY_HUMAN_ATTENDANCE_DEFAULT.saturdayEndHour * 60,
};

const DEFAULT_DAYS: DaySlot[][] = [
  [],
  [LEGACY_WEEKDAY_SLOT],
  [LEGACY_WEEKDAY_SLOT],
  [LEGACY_WEEKDAY_SLOT],
  [LEGACY_WEEKDAY_SLOT],
  [LEGACY_WEEKDAY_SLOT],
  [LEGACY_SATURDAY_SLOT],
];

/**
 * Horário efetivo do atendente humano.
 *
 * Precedência: `inboxPolicy.humanAttendanceHours` → `businessHours` do
 * agente → default do código. A pausa pré-fim só se aplica por conta
 * própria no default (com horário configurado, o fim é o que o operador
 * escreveu) — configurar `preEndMinutes` liga a pausa em qualquer caso.
 */
function resolveSchedule(ctx: HumanQueueContext): Schedule {
  const configured =
    (ctx.humanHours?.enabled ? ctx.humanHours : null) ??
    (normalizeBusinessHours(ctx.businessHours ?? null)?.enabled
      ? normalizeBusinessHours(ctx.businessHours ?? null)
      : null);

  if (!configured) {
    return {
      timezone: HUMAN_ATTENDANCE_DEFAULT_TZ,
      days: DEFAULT_DAYS,
      preEndMinutes: ctx.preEndMinutes ?? HUMAN_ATTENDANCE_PRE_END_MINUTES,
      isDefault: true,
    };
  }

  const days: DaySlot[][] = [[], [], [], [], [], [], []];
  for (const slot of configured.weekdays) {
    days[slot.day]?.push({
      startMin: hhmmToMin(slot.start),
      endMin: hhmmToMin(slot.end),
    });
  }
  for (const list of days) list.sort((a, b) => a.startMin - b.startMin);
  return {
    timezone: configured.timezone || HUMAN_ATTENDANCE_DEFAULT_TZ,
    days,
    preEndMinutes: ctx.preEndMinutes ?? 0,
    isDefault: false,
  };
}

/**
 * Fuso efetivo do agente — mesma precedência do expediente humano
 * (`inboxPolicy.humanAttendanceHours` → `businessHours` → default).
 * Fonte única de fuso para quem precisa de relógio/data do agente.
 */
export function resolveAgentTimezone(hours?: HoursArg): string {
  return resolveSchedule(asContext(hours)).timezone;
}

function normalizeMsg(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const WEEKDAY_LABEL_PT = [
  "domingo",
  "segunda-feira",
  "terça-feira",
  "quarta-feira",
  "quinta-feira",
  "sexta-feira",
  "sábado",
];

// Criar um Intl.DateTimeFormat custa ~0,2 ms; formatar com um pronto, quase
// nada. Um par por fuso, reaproveitado (formatadores não guardam estado).
const clockFormatters = new Map<
  string,
  { weekday: Intl.DateTimeFormat; time: Intl.DateTimeFormat }
>();

function clockFormattersFor(timezone: string) {
  let f = clockFormatters.get(timezone);
  if (!f) {
    f = {
      weekday: new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short" }),
      time: new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
    };
    clockFormatters.set(timezone, f);
  }
  return f;
}

function clockIn(
  timezone: string,
  now = new Date(),
): { day: number; hour: number; minute: number } {
  const fmt = clockFormattersFor(timezone);
  const weekday = fmt.weekday.format(now);
  const parts = fmt.time.formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return {
    day: WEEKDAY_INDEX[weekday] ?? 0,
    hour: hour === 24 ? 0 : hour,
    minute,
  };
}

/** Minuto-do-dia em que a janela fecha (fim − pausa pré-fim). */
export function humanAttendanceEffectiveEndMinutes(
  now = new Date(),
  hours?: HoursArg,
): number {
  const schedule = resolveSchedule(asContext(hours));
  const { day } = clockIn(schedule.timezone, now);
  const slots = schedule.days[day] ?? [];
  if (slots.length === 0) return 0;
  const last = slots[slots.length - 1];
  return last.endMin - schedule.preEndMinutes;
}

function formatStartLabel(startMin: number): string {
  const h = Math.floor(startMin / 60);
  const m = startMin % 60;
  return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, "0")}`;
}

/**
 * Próximo horário de início do atendimento humano.
 * Considera manhã (ainda não abriu) e noite (já fechou / pausa pré-fim).
 */
export function humanAttendanceStartHint(
  now = new Date(),
  hours?: HoursArg,
): {
  startHour: number;
  startLabel: string;
  dayLabel: string;
} {
  const schedule = resolveSchedule(asContext(hours));
  const { day, hour, minute } = clockIn(schedule.timezone, now);
  const mins = hour * 60 + minute;
  const todaySlots = schedule.days[day] ?? [];
  const todayHasWindow = todaySlots.length > 0;

  const todayLabel = day === 6 ? "hoje (sábado)" : "hoje";

  // Sem horário configurado vale o texto legado, inclusive a sexta-feira
  // que aponta para segunda em vez de sábado. Trocar isso mudaria a frase
  // que o cliente lê hoje em produção sem ninguém ter pedido.
  if (schedule.isDefault) {
    const endMins = humanAttendanceEffectiveEndMinutes(now, hours);
    if (day === 0) {
      return { startHour: 8, startLabel: "8h", dayLabel: "segunda-feira" };
    }
    if (day === 6) {
      if (mins < 9 * 60 || mins < endMins) {
        return { startHour: 9, startLabel: "9h", dayLabel: "hoje (sábado)" };
      }
      return { startHour: 8, startLabel: "8h", dayLabel: "segunda-feira" };
    }
    if (mins < 8 * 60) {
      return { startHour: 8, startLabel: "8h", dayLabel: "hoje" };
    }
    if (mins >= endMins) {
      return {
        startHour: 8,
        startLabel: "8h",
        dayLabel: day === 5 ? "segunda-feira" : "amanhã",
      };
    }
    return { startHour: 8, startLabel: "8h", dayLabel: "hoje" };
  }

  if (todayHasWindow) {
    const first = todaySlots[0];
    const effectiveEnd =
      todaySlots[todaySlots.length - 1].endMin - schedule.preEndMinutes;
    if (mins < first.startMin || mins < effectiveEnd) {
      return {
        startHour: Math.floor(first.startMin / 60),
        startLabel: formatStartLabel(first.startMin),
        dayLabel: todayLabel,
      };
    }
  }

  for (let step = 1; step <= 7; step++) {
    const idx = (day + step) % 7;
    const slots = schedule.days[idx] ?? [];
    if (slots.length === 0) continue;
    // Domingo (dia sem expediente) sempre nomeia o dia — "amanhã" só vale
    // quando hoje é dia de atendimento e ele já terminou.
    const label =
      step === 1 && todayHasWindow ? "amanhã" : WEEKDAY_LABEL_PT[idx];
    return {
      startHour: Math.floor(slots[0].startMin / 60),
      startLabel: formatStartLabel(slots[0].startMin),
      dayLabel: label,
    };
  }

  // Horário configurado sem nenhum slot: não há retomada para prometer.
  return { startHour: 0, startLabel: "0h", dayLabel: todayLabel };
}

/**
 * True se o expediente humano está aberto.
 * Com horário configurado no agente, usa os slots dele.
 */
export function isHumanAttendanceWindowOpen(
  now = new Date(),
  hours?: HoursArg,
): boolean {
  const ctx = asContext(hours);
  const schedule = resolveSchedule(ctx);
  if (!schedule.isDefault && schedule.preEndMinutes === 0) {
    // Sem pausa pré-fim, `isWithinBusinessHours` é a fonte única (mesma
    // semântica que o wizard mostra ao operador).
    const configured =
      (ctx.humanHours?.enabled ? ctx.humanHours : null) ??
      normalizeBusinessHours(ctx.businessHours ?? null);
    return isWithinBusinessHours(configured ?? null, now);
  }
  const { day, hour, minute } = clockIn(schedule.timezone, now);
  const slots = schedule.days[day] ?? [];
  if (slots.length === 0) return false;
  const mins = hour * 60 + minute;
  return slots.some(
    (s) => mins >= s.startMin && mins < s.endMin - schedule.preEndMinutes,
  );
}

/** "segunda a sexta das 8h às 19h e sábado das 9h às 16h" (ou o configurado). */
function hoursText(ctx: HumanQueueContext): string {
  const schedule = resolveSchedule(ctx);
  if (schedule.isDefault) return HOURS_FOOTER_TEXT;
  const parts: string[] = [];
  schedule.days.forEach((slots, idx) => {
    for (const s of slots) {
      parts.push(
        `${WEEKDAY_LABEL_PT[idx]} das ${formatStartLabel(s.startMin)} às ${formatStartLabel(s.endMin)}`,
      );
    }
  });
  if (parts.length === 0) return HOURS_FOOTER_TEXT;
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(", ")} e ${parts[parts.length - 1]}`;
}

function hoursFooter(now = new Date(), ctx: HumanQueueContext = {}): string {
  const text = hoursText(ctx);
  if (isHumanAttendanceWindowOpen(now, ctx)) {
    return (
      `Assim que um(a) consultor(a) puder, te atendem ` +
      `(expediente: ${text}).`
    );
  }
  const { startLabel, dayLabel } = humanAttendanceStartHint(now, ctx);
  return (
    `O atendimento humano retoma às *${startLabel}* ${dayLabel} ` +
    `(${text}).`
  );
}

export function buildHumanUnavailableOfferMessage(
  now = new Date(),
  ctx?: HumanQueueContext,
): string {
  const custom = ctx?.handoffMessage?.trim();
  if (custom) return custom;

  const open = isHumanAttendanceWindowOpen(now, ctx);
  if (!open) {
    const off = ctx?.offHoursMessage?.trim();
    if (off) return off;
  }

  if (open) {
    return (
      `Combinado — já pedi para a equipe te atender. Assim que um(a) ` +
      `consultor(a) puder, continua com você por aqui, tá? ` +
      `Enquanto isso, se quiser tirar alguma dúvida, *estou aqui* contigo. ` +
      `Se preferir só esperar com calma, também tudo bem — me avisa 💛`
    );
  }
  if (!resolveSchedule(ctx ?? {}).isDefault) {
    return (
      `Combinado — já registrei seu pedido com a equipe. O atendimento ` +
      `humano retoma no próximo expediente. Enquanto isso, se quiser ` +
      `tirar alguma dúvida, *estou aqui* contigo. Se preferir só esperar, ` +
      `também tudo bem — me avisa 💛`
    );
  }
  const { startLabel, dayLabel } = humanAttendanceStartHint(now, ctx);
  return (
    `Combinado — já registrei seu pedido com a equipe. O atendimento humano ` +
    `retoma às *${startLabel}* ${dayLabel} ` +
    `(${HOURS_FOOTER_TEXT}). ` +
    `Enquanto isso, se quiser tirar alguma dúvida, *estou aqui* contigo. ` +
    `Se preferir só esperar, também tudo bem — me avisa 💛`
  );
}

export function buildHumanQueueWithHoursMessage(
  now = new Date(),
  ctx?: HumanQueueContext,
): string {
  const custom = ctx?.queueMessage?.trim();
  if (custom) return custom;
  return (
    `Combinado! Você já está na *fila* do atendimento humano. ` +
    `${hoursFooter(now, ctx ?? {})}`
  );
}

/**
 * Hint devolvido ao modelo quando o lead entra na fila. Cita o horário
 * configurado no agente — o texto trazia "seg–sex 8h–19h, sáb 9h–16h"
 * escrito no código de tools.ts.
 */
export function buildQueuedWaitingHint(ctx?: HumanQueueContext): string {
  const schedule = resolveSchedule(ctx ?? {});
  const window = schedule.isDefault
    ? "antes das 8h/9h ou a partir das 18h30"
    : "fora do horário da equipe";
  return (
    "Lead na fila (sem consultor elegível agora). Avise UMA vez com empatia: " +
    `já registrou o pedido. Fora do expediente (${window}) diga que o ` +
    `atendimento humano retoma no horário (${hoursText(ctx ?? {})}). ` +
    "Dentro do expediente: NÃO diga 'ninguém disponível' nem 'em breve' — " +
    "diga que a equipe continua quando puder. Ofereça continuar ajudando. NÃO repita."
  );
}

/** Aviso quando a conversa já foi atribuída a um consultor (não depender da automação). */
export function buildAssignedConsultantNotice(
  ctx?: HumanQueueContext,
): string {
  const custom = ctx?.assignedConsultantMessage?.trim();
  if (custom) return custom;
  return (
    "Já te passei para um *consultor* da equipe. Ele continua daqui — " +
    "pode levar um pouquinho, mas seu pedido já está com alguém, tá? 💛"
  );
}

/**
 * Saída quando a resposta do turno foi barrada por repetição (aviso de fila
 * já dado ou near-duplicate). Sem ela o cliente escreve e não recebe nada.
 *
 * O texto não pode casar com `messageLooksLikeHumanQueueNotice`: dois avisos
 * de fila são near-duplicate entre si por definição, então um follow-up com
 * vocabulário de fila seria descartado pela mesma trava que ele existe para
 * cobrir.
 */
export function buildQueueFollowUpMessage(ctx?: HumanQueueContext): string {
  const custom = ctx?.queueFollowUpMessage?.trim();
  if (custom) return custom;
  return (
    "Seu pedido continua registrado com a equipe, viu? " +
    "Enquanto isso, me conta em uma frase o que você precisa " +
    "que eu já deixo anotado aqui 💛"
  );
}

/**
 * Fato de estado para o prompt: o agente já anunciou a transferência nesta
 * conversa. Sem isso ele reanuncia a cada turno, a trava de eco engole a
 * resposta e o cliente fica no vácuo.
 */
export function buildQueueAlreadyNoticedHint(): string {
  return (
    "Você JÁ avisou nesta conversa que o pedido foi encaminhado/está na fila. " +
    "NÃO repita esse aviso nem reformule: responda o que a pessoa perguntou " +
    "agora ou faça UMA pergunta objetiva que adiante o atendimento."
  );
}

/**
 * Vocabulário de recusa ("não quero atendente"). São os mesmos termos da
 * configuração: a negação precisa reconhecer o que a keyword reconhece,
 * senão quem diz que NÃO quer humano é distribuído por conter a palavra.
 */
function humanTokensPattern(ctx?: HumanQueueContext): string {
  return humanRequestKeywords(ctx)
    .map((k) => normalizeMsg(k).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .filter(Boolean)
    .join("|");
}

/**
 * Recusa explícita de fila humana.
 *
 * Roda ANTES de qualquer palavra-chave (inclusive as extras do operador):
 * "não quero atendente" contém "atendente", e sem esta checagem quem dizia
 * exatamente que NÃO queria ser transferido era distribuído por isso.
 */
function userRefusesHumanDistribution(
  n: string,
  ctx?: HumanQueueContext,
): boolean {
  const verb =
    "quero|queria|desejo|preciso|precisa|precisava|gostaria|pedi|quis|" +
    "falar|conversar";
  const tokens = humanTokensPattern(ctx);
  return (
    (!!tokens &&
      (new RegExp(
        `\\b(?:nao|n)\\s+(?:${verb})\\b[^.!?]{0,30}?(?:${tokens})`,
      ).test(n) ||
        new RegExp(`\\b(?:sem|nem|nada de)\\s+(?:${tokens})`).test(n))) ||
    /\bnao\s+(?:me\s+)?(?:transfer\w*|encaminh\w*)/.test(n) ||
    /\bnao\s+quero\s+(?:ser|falar)\b/.test(n)
  );
}

/**
 * Lista efetiva de termos de pedido de humano. Vem da configuração da org
 * (`inboxPolicy.humanRequestKeywords`, default do pack incluído). A lista
 * default do produto vive em `steering.ts`, junto do resto da config —
 * não há mais vocabulário de intenção escrito neste serviço.
 */
function humanRequestKeywords(ctx?: HumanQueueContext): string[] {
  // União: os termos da org somam com os do produto (era assim antes,
  // quando os do produto eram regex fixo aqui).
  return [
    ...DEFAULT_HUMAN_REQUEST_KEYWORDS,
    ...(ctx?.humanRequestKeywords ?? []),
  ];
}

/** Pedido explícito de fila / humano / consultor / distribuição. */
export function userWantsHumanDistribution(
  userMessage: string,
  ctx?: HumanQueueContext,
): boolean {
  const n = normalizeMsg(userMessage);
  if (!n) return false;
  if (userRefusesHumanDistribution(n, ctx)) return false;
  return humanRequestKeywords(ctx).some((kw) => {
    const needle = normalizeMsg(kw);
    return !!needle && n.includes(needle);
  });
}

/** contato pede para a IA continuar (após oferta de indisponibilidade). */
export function userWantsAiContinue(
  userMessage: string,
  ctx?: HumanQueueContext,
): boolean {
  const n = normalizeMsg(userMessage);
  if (!n) return false;
  if (userWantsHumanDistribution(userMessage, ctx)) return false;
  return (
    /pode continuar|continua(r)?( me)? (ajud|atend)|voce (pode )?ajud|quero (sua |a )?ajuda|pode me ajudar|consegue( me)? ajud|me ajuda|me ajudar|pode ajudar|segue( comigo)?|pode sim|quero (que )?voce/.test(
      n,
    ) ||
    /^(pode|quero|sim|continuar|continua)[\s!.]*$/.test(n)
  );
}

/** Mensagens já usadas neste fluxo (dedupe). */
export const HUMAN_QUEUE_MSG_PATTERNS = [
  "já pedi para a equipe",
  "ja pedi para a equipe",
  "já pedi para um(a) consultor",
  "ja pedi para um(a) consultor",
  "já registrei seu pedido",
  "ja registrei seu pedido",
  "estou aqui contigo",
  "em breve alguém da equipe",
  "o atendimento humano retoma",
  "já te encaminhei para a equipe",
  "ja te encaminhei para a equipe",
  "já te deixei na fila",
  "ja te deixei na fila",
  "assim que estiver livre",
  "atendimento humano está indisponível",
  "atendimento humano esta indisponivel",
  "nenhum consultor elegivel",
  "nenhum consultor elegível",
  "ninguém está disponível",
  "ninguem esta disponivel",
  "eu posso continuar",
  "já está na fila",
  "ja esta na fila",
  "expediente inicia",
  "atendimento humano inicia",
  "segunda a sexta às 8h",
  "segunda a sexta as 8h",
  "segunda a sexta das 8h",
  "a partir das 8h",
  "só mais um pouquinho",
  "so mais um pouquinho",
  "fala com você em breve",
  "fala com voce em breve",
  "vou te conectar",
  "já te passei para um consultor",
  "ja te passei para um consultor",
  "passei para um consultor",
  "seu pedido já está com alguém",
  "seu pedido ja esta com alguem",
] as const;

export function messageLooksLikeHumanQueueNotice(
  content: string | null | undefined,
): boolean {
  if (!content) return false;
  const n = normalizeMsg(content);
  return HUMAN_QUEUE_MSG_PATTERNS.some((p) => n.includes(normalizeMsg(p)));
}

/** Normaliza texto para comparação de near-duplicate. */
export function normalizeForDedupe(raw: string): string {
  return normalizeMsg(raw).replace(/[^\p{L}\p{N}\s]/gu, "");
}

function dedupeKey(raw: string): string {
  return normalizeForDedupe(raw).replace(/\s+/g, " ").trim();
}

/**
 * Igual a `isNearDuplicateBotText`, sem contar os trechos que se repetem de
 * propósito (o fecho configurado: "Posso ajudar em algo mais?…"). Com o
 * fecho dentro, duas respostas de conteúdo diferente passavam do limite só
 * por terminarem igual, e a segunda era barrada.
 */
export function isNearDuplicateBotTextIgnoring(
  candidate: string,
  existing: string,
  ignore: readonly string[],
): boolean {
  const keys = ignore.map(dedupeKey).filter((k) => k.length >= 12);
  if (keys.length === 0) return isNearDuplicateBotText(candidate, existing);
  const strip = (raw: string) => {
    let key = dedupeKey(raw);
    for (const k of keys) key = key.split(k).join(" ");
    return key.replace(/\s+/g, " ").trim();
  };
  const a = strip(candidate);
  const b = strip(existing);
  // Só o fecho dos dois lados: o mesmo fecho sozinho continua repetição.
  if (!a && !b) return isNearDuplicateBotText(candidate, existing);
  // Um dos lados era só o fecho: não é a mesma informação.
  if (!a || !b) return false;
  return isNearDuplicateBotText(a, b);
}

/**
 * True só quando os dois textos são o mesmo (sem contar pontuação, caixa e
 * espaços), ou um contém o outro quase inteiro (o mesmo texto gravado com a
 * lista de botões no fim). Não mede semelhança: números contam, e dois
 * textos que diferem em prazo ou valor não são o mesmo.
 */
export function isSameBotText(candidate: string, existing: string): boolean {
  const a = dedupeKey(candidate);
  const b = dedupeKey(existing);
  if (!a || !b) return false;
  if (a === b) return true;
  if (!a.includes(b) && !b.includes(a)) return false;
  const shorter = Math.min(a.length, b.length);
  return shorter >= 40 && shorter / Math.max(a.length, b.length) >= 0.7;
}

/**
 * True se `candidate` é praticamente a mesma informação de `existing`
 * (template de fila/conexão ou overlap alto de tokens).
 */
export function isNearDuplicateBotText(
  candidate: string,
  existing: string,
): boolean {
  const a = normalizeForDedupe(candidate);
  const b = normalizeForDedupe(existing);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) {
    const shorter = Math.min(a.length, b.length);
    const longer = Math.max(a.length, b.length);
    if (shorter >= 40 && shorter / longer >= 0.7) return true;
  }
  const queueA = messageLooksLikeHumanQueueNotice(candidate);
  const queueB = messageLooksLikeHumanQueueNotice(existing);
  if (queueA && queueB) return true;
  if (a.includes("vou te conectar") && b.includes("vou te conectar")) {
    return true;
  }
  const ta = new Set(a.split(" ").filter((w) => w.length > 2));
  const tb = new Set(b.split(" ").filter((w) => w.length > 2));
  if (ta.size === 0 || tb.size === 0) return false;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return union > 0 && inter / union >= 0.7;
}
