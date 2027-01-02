/**
 * Ponto de parada da conversa, para a retomada (agenda) e para o turno do
 * agente. `loadResumeFacts` só lê; `buildStopPoint`, `renderStopPoint` e
 * `matchSignal` são puras. Campo sem dado é omitido, nunca inventado.
 * Nenhum domínio de cliente: significados e prefixos vêm da configuração.
 */

import { Prisma } from "@prisma/client";
import type { V2AgentConfig, V2ResumeSignal } from "@/lib/ai-v2/types";
import { prisma } from "@/lib/prisma";
import { exitMarkActive, readGatewayState, type GatewayConvState } from "@/services/ai-gateway/conv-state";
import { agendaTimezone, formatWhen, withinWhatsAppWindow } from "./agenda";
import { isCardButtonDocument } from "./card-button-reply";
import { loadV2Context } from "./context";
import { maskSensitive } from "./sensitive";

const MINUTE = 60_000;
/** Mensagens recentes lidas da conversa. */
const MESSAGE_LOOKBACK = 60;
export const STOP_POINT_MAX_CHARS = 3000;
/** Título da tarefa de dúvida decisiva: `<prefixo><pergunta>`. Quem cria a tarefa usa este texto. */
export const OPEN_QUESTION_TITLE_PREFIX = "Dúvida sem resposta: ";

// ───────────────────────── sinais e notas ─────────────────────────

export type ResumeSignalData = {
  /** Etiquetas do contato e do negócio. */
  tags: string[];
  /** Campos personalizados preenchidos: chave = id, nome e rótulo (minúsculos). */
  fields: Record<string, string>;
};

const fold = (s: string) => s.trim().toLowerCase();

/** Primeiro sinal configurado que casa (a ordem é do negócio), ou null. */
export function matchSignal(signals: V2ResumeSignal[] | undefined, data: ResumeSignalData): V2ResumeSignal | null {
  const tags = new Set(data.tags.map(fold));
  for (const s of signals ?? []) {
    if (s.tag) {
      if (tags.has(fold(s.tag))) return s;
      continue;
    }
    if (!s.field) continue;
    const value = (data.fields[fold(s.field)] ?? "").trim();
    if (value && (s.equals === undefined || fold(value) === fold(s.equals))) return s;
  }
  return null;
}

type RecordWithSignals = {
  tags?: Array<{ tag?: { name?: string | null } | null }>;
  customFields?: Array<{ customFieldId: string; value: string | null; customField?: { name?: string | null; label?: string | null } | null }>;
};

const SIGNAL_SELECT = {
  tags: { select: { tag: { select: { name: true } } } },
  customFields: { select: { customFieldId: true, value: true, customField: { select: { name: true, label: true } } } },
} as const;

/** Negócio vem depois do contato e prevalece no campo de mesmo nome. */
function signalData(records: Array<RecordWithSignals | null>): ResumeSignalData {
  const tags: string[] = [];
  const fields: Record<string, string> = {};
  for (const r of records) {
    for (const t of r?.tags ?? []) if (t.tag?.name) tags.push(t.tag.name);
    for (const f of r?.customFields ?? []) {
      const value = String(f.value ?? "").trim();
      if (!value) continue;
      for (const key of [f.customFieldId, f.customField?.name, f.customField?.label]) if (key) fields[fold(key)] = value;
    }
  }
  return { tags, fields };
}

async function loadSignalRecords(contactId: string, dealId: string | null | undefined) {
  const [contact, deal] = await Promise.all([
    prisma.contact.findUnique({ where: { id: contactId }, select: SIGNAL_SELECT }),
    dealId ? prisma.deal.findUnique({ where: { id: dealId }, select: { ...SIGNAL_SELECT, stage: { select: { name: true } } } }) : Promise.resolve(null),
  ]);
  return {
    stageName: (deal as { stage?: { name?: string | null } | null } | null)?.stage?.name ?? null,
    data: signalData([contact as RecordWithSignals | null, deal as RecordWithSignals | null]),
  };
}

/** Sinal atual do contato/negócio (leitura leve, para o planejamento). Roda no contexto da org. */
export async function loadResumeSignal(args: {
  config: Pick<V2AgentConfig, "resume">;
  contactId: string;
  dealId?: string | null;
}): Promise<V2ResumeSignal | null> {
  const signals = args.config.resume?.signals ?? [];
  if (signals.length === 0) return null;
  return matchSignal(signals, (await loadSignalRecords(args.contactId, args.dealId)).data);
}

export type ResumeNote = { id: string; content: string; createdAt: Date };

/**
 * Nota mais recente do negócio ou do contato que começa por um dos prefixos
 * liberados. Sem prefixo, nenhuma nota é lida. `content` vem cru: mascarar
 * antes de entregar ao modelo. Roda no contexto da org.
 */
export async function loadSignalNote(args: { contactId: string; dealId?: string | null; prefixes: string[] | undefined }): Promise<ResumeNote | null> {
  const prefixes = (args.prefixes ?? []).map(fold).filter(Boolean);
  if (prefixes.length === 0) return null;
  const rows = await prisma.note.findMany({
    where: { OR: [{ contactId: args.contactId }, ...(args.dealId ? [{ dealId: args.dealId }] : [])] },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: { id: true, content: true, createdAt: true },
  });
  return rows.find((n) => prefixes.some((p) => fold(n.content).startsWith(p))) ?? null;
}

// ───────────────────────── leitura dos fatos ─────────────────────────

export type ResumeMessage = {
  id: string;
  direction: string;
  content: string | null;
  messageType: string | null;
  authorType: string | null;
  aiAgentUserId: string | null;
  senderName: string | null;
  productId: string | null;
  flowToken: string | null;
  replyToId: string | null;
  createdAt: Date;
};

export type ResumeFacts = {
  timeZone: string;
  stageName: string | null;
  signals: V2ResumeSignal[];
  signalData: ResumeSignalData;
  note: ResumeNote | null;
  /** Públicas, sem nota interna, em ordem cronológica. */
  messages: ResumeMessage[];
  firstInboundAt: Date | null;
  firstAgentAt: Date | null;
  lastInboundAt: Date | null;
  channelKind: "meta" | "baileys" | "other";
  /** Envios da agenda desde a última mensagem da pessoa, do mais novo ao mais antigo. */
  attempts: Array<{ sentAt: Date; sentMessageId: string | null; sequenceId?: string | null; dealStageIdAtCreate?: string | null; reason?: string | null }>;
  scheduled: { dueAt: Date; reason: string | null } | null;
  gateway: GatewayConvState;
  /** Tarefas de dúvida ainda abertas. */
  openQuestions: Array<{ id: string; title: string }>;
  interest: Record<string, unknown>;
  /** Anúncio ou modelo de entrada. */
  origin: string | null;
};

/** Identidade e etapa não são "interesse": a etapa já é campo próprio. */
const NOT_INTEREST = { contact: new Set(["name", "phone", "email"]), deal: new Set(["stage", "stageName", "stageId", "status"]) };

async function loadInterest(args: { organizationId: string; conversationId: string; contactId: string; dealId?: string | null; config: V2AgentConfig }): Promise<Record<string, unknown>> {
  const fields = args.config.contextFields;
  if (!fields) return {};
  const config = {
    ...args.config,
    contextFields: {
      contact: fields.contact.filter((f) => !NOT_INTEREST.contact.has(f.key)),
      deal: fields.deal.filter((f) => !NOT_INTEREST.deal.has(f.key)),
    },
  };
  if (config.contextFields.contact.length + config.contextFields.deal.length === 0) return {};
  try {
    const ctx = await loadV2Context({
      organizationId: args.organizationId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      config,
      ...(args.dealId ? { selectedDealId: args.dealId } : {}),
    });
    return { ...(ctx.citableContact ?? {}), ...(ctx.citableDeal ?? {}) };
  } catch {
    return {};
  }
}

async function loadOrigin(conversationId: string, first: { direction: string; messageType: string | null; content: string | null } | null): Promise<string | null> {
  const ad = await prisma.message.findFirst({
    where: { conversationId, direction: "in", referral: { not: Prisma.AnyNull } },
    orderBy: { createdAt: "desc" },
    select: { referral: true },
  }).catch(() => null);
  if (ad?.referral) {
    // Import tardio: o turno do gateway também usa este arquivo.
    const { adArrivalNote } = await import("@/services/ai-gateway/turn");
    const note = adArrivalNote(ad.referral);
    if (note) return note;
  }
  if (first?.direction === "out" && first.messageType === "template" && first.content?.trim()) {
    return `A conversa começou por um modelo enviado pelo negócio: «${first.content.split("\n")[0].trim()}»`;
  }
  return null;
}

/**
 * Lê os fatos da conversa. Roda dentro do contexto da org (`prisma` escopado:
 * no worker, `withSystemContext`). `dealId` é o negócio aberto que o chamador
 * já escolheu; `excludeRowId` é a própria linha da agenda em despacho.
 */
export async function loadResumeFacts(args: {
  organizationId: string;
  conversationId: string;
  contactId: string;
  agentUserId: string;
  dealId?: string | null;
  config: V2AgentConfig;
  excludeRowId?: string;
}): Promise<ResumeFacts> {
  const { conversationId, contactId, dealId, config } = args;
  const publicRows = { conversationId, isPrivate: false, messageType: { not: "note" } };
  const [conv, records, note, rows, firstRow, firstInbound, firstAgent, stateRow, scheduled] = await Promise.all([
    prisma.conversation.findUnique({ where: { id: conversationId }, select: { lastInboundAt: true, channel: true, channelRef: { select: { provider: true } } } }),
    loadSignalRecords(contactId, dealId),
    loadSignalNote({ contactId, dealId, prefixes: config.resume?.notePrefixes }),
    prisma.message.findMany({
      where: { ...publicRows, sendStatus: { not: "failed" } },
      orderBy: { createdAt: "desc" },
      take: MESSAGE_LOOKBACK,
      select: { id: true, direction: true, content: true, messageType: true, authorType: true, aiAgentUserId: true, senderName: true, productId: true, flowToken: true, replyToId: true, createdAt: true },
    }),
    prisma.message.findFirst({ where: publicRows, orderBy: { createdAt: "asc" }, select: { direction: true, messageType: true, content: true } }),
    prisma.message.findFirst({ where: { ...publicRows, direction: "in" }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    prisma.message.findFirst({ where: { ...publicRows, direction: "out", aiAgentUserId: args.agentUserId }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    prisma.aISimpleConversationState.findUnique({ where: { conversationId }, select: { collectedVariables: true } }),
    prisma.aIV2ScheduledSend.findFirst({
      where: { conversationId, kind: "scheduled", status: { in: ["PENDING", "SENDING"] }, ...(args.excludeRowId ? { id: { not: args.excludeRowId } } : {}) },
      orderBy: { dueAt: "asc" },
      select: { dueAt: true, reason: true },
    }),
  ]);
  const messages = [...rows].reverse() as ResumeMessage[];
  const lastInboundAt = conv?.lastInboundAt ?? [...messages].reverse().find((m) => m.direction === "in")?.createdAt ?? null;
  const gateway = readGatewayState(stateRow?.collectedVariables);
  const questionIds = gateway.openQuestions ?? [];
  const [attempts, openQuestions, interest, origin] = await Promise.all([
    prisma.aIV2ScheduledSend.findMany({
      where: { conversationId, status: "SENT", sentVia: { in: ["text", "template"] }, sentAt: { gt: lastInboundAt ?? new Date(0) } },
      orderBy: { sentAt: "desc" },
      take: 5,
      select: { sentAt: true, sentMessageId: true, sequenceId: true, dealStageIdAtCreate: true, reason: true },
    }),
    questionIds.length ? prisma.activity.findMany({ where: { id: { in: questionIds }, completed: false }, select: { id: true, title: true } }) : Promise.resolve([]),
    loadInterest({ organizationId: args.organizationId, conversationId, contactId, dealId, config }),
    loadOrigin(conversationId, firstRow),
  ]);
  const provider = conv?.channelRef?.provider;
  return {
    timeZone: agendaTimezone(config),
    stageName: records.stageName,
    signals: config.resume?.signals ?? [],
    signalData: records.data,
    note,
    messages,
    firstInboundAt: firstInbound?.createdAt ?? null,
    firstAgentAt: firstAgent?.createdAt ?? null,
    lastInboundAt,
    channelKind: provider === "BAILEYS_MD" ? "baileys" : ["whatsapp", "whatsapp_meta", "meta_whatsapp"].includes((conv?.channel ?? "").toLowerCase()) ? "meta" : "other",
    attempts: attempts.flatMap((a) => (a.sentAt ? [{ ...a, sentAt: a.sentAt }] : [])),
    scheduled,
    gateway,
    openQuestions,
    interest,
    origin,
  };
}

// ───────────────────────── ponto de parada ─────────────────────────

export type StopCode =
  | "external_signal"
  | "return_agreed"
  | "question_open"
  | "form_pending"
  | "asked_time"
  | "objection"
  | "clear_intent"
  | "material_opened"
  | "offer_seen"
  | "interest_no_offer"
  | "no_engagement"
  | "other";

export type StopPoint = {
  code: StopCode;
  stage?: string;
  signal?: { id: string; meaning: string; followUp: "allow" | "hold" };
  signalNote?: string;
  lastInbound?: { text: string; type: string; ago: string };
  repliedToAgent: boolean;
  offers: Array<{ text: string; ago: string }>;
  materialOpened: string[];
  /** `answered` ausente = não dá para saber pelo vínculo das mensagens. */
  form?: { sentAgo: string; answered?: boolean; repliesAfter: number };
  reading?: { momento?: string; criterio?: string; objecao?: string; sinal?: string };
  askedTime: boolean;
  attempts: Array<{ ago: string; text: string }>;
  askedQuestions: string[];
  scheduled?: { when: string; reason?: string };
  openQuestions: string[];
  firstReplyDelayMin?: number;
  interest?: string;
  origin?: string;
  windowOpen: boolean;
};

const clip = (s: string | null | undefined, max: number): string => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};
const firstLine = (s: string | null | undefined, max: number) => clip((s ?? "").split("\n").find((l) => l.trim()), max);

function ago(at: Date, now: Date): string {
  const min = Math.max(0, Math.round((now.getTime() - new Date(at).getTime()) / MINUTE));
  if (min < 60) return `há ${min} min`;
  if (min < 48 * 60) return `há ${Math.floor(min / 60)} h`;
  return `há ${Math.floor(min / (24 * 60))} dias`;
}

export function buildStopPoint(facts: ResumeFacts, now: Date): StopPoint {
  const msgs = facts.messages;
  const inbound = msgs.filter((m) => m.direction === "in");
  const out = msgs.filter((m) => m.direction === "out");
  const last = inbound.at(-1);
  const matched = matchSignal(facts.signals, facts.signalData);

  const interactiveAt = inbound.find((m) => m.messageType === "interactive")?.createdAt;
  const material = out.filter((m) => isCardButtonDocument(m) || (
    !!interactiveAt && m.messageType === "document" && m.authorType === "bot" && !m.aiAgentUserId && m.createdAt >= interactiveAt
  ));

  const formMessage = out.filter((m) => m.flowToken).at(-1);
  let form: StopPoint["form"];
  if (formMessage) {
    const after = msgs.filter((m) => m.createdAt > formMessage.createdAt);
    const linked = inbound.some((m) => m.replyToId === formMessage.id);
    const answered = linked ? true : after.some((m) => m.direction === "in") ? undefined : false;
    form = {
      sentAgo: ago(formMessage.createdAt, now),
      ...(answered === undefined ? {} : { answered }),
      repliesAfter: after.filter((m) => m.direction === "out" && m.aiAgentUserId).length,
    };
  }

  const read = facts.gateway.read;
  const reading: StopPoint["reading"] = {
    ...(read?.momento ? { momento: clip(read.momento, 30) } : {}),
    ...(read?.criterio ? { criterio: clip(read.criterio, 200) } : {}),
    ...(read?.objecao && read.objecao !== "nenhuma" ? { objecao: clip(read.objecao, 30) } : {}),
    ...(read?.sinal && read.sinal !== "nenhum" ? { sinal: clip(read.sinal, 20) } : {}),
  };

  // Perguntas do agente desde a penúltima mensagem da pessoa.
  const since = inbound.at(-2)?.createdAt;
  const askedQuestions = [...new Set(
    out.filter((m) => m.aiAgentUserId && (!since || m.createdAt >= since))
      .flatMap((m) => (m.content ?? "").split(/(?<=[.!?])\s+|\n+/))
      .filter((s) => /[?？]/.test(s))
      .map((s) => clip(s, 160)),
  )].slice(-3);

  const byId = new Map(msgs.map((m) => [m.id, m]));
  // Só o último turno vale: `postponed` nunca é limpo e deixaria a pessoa "pedindo tempo" para sempre.
  const askedTime = facts.gateway.read?.saida === "adiamento"
    || (facts.gateway.exit?.kind === "space" && exitMarkActive(facts.gateway.exit, facts.lastInboundAt));
  const interest = clip(
    Object.entries(facts.interest)
      .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "")
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join("; "),
    300,
  );
  const delayMin = facts.firstInboundAt && facts.firstAgentAt
    ? Math.round((new Date(facts.firstAgentAt).getTime() - new Date(facts.firstInboundAt).getTime()) / MINUTE)
    : 0;

  const point: Omit<StopPoint, "code"> = {
    ...(facts.stageName ? { stage: clip(facts.stageName, 80) } : {}),
    ...(matched ? { signal: { id: matched.id, meaning: clip(matched.meaning, 300), followUp: matched.followUp } } : {}),
    ...(facts.note ? { signalNote: clip(maskSensitive(facts.note.content).text, 400) } : {}),
    ...(last ? { lastInbound: { text: clip(maskSensitive(last.content ?? "").text, 300), type: last.messageType ?? "text", ago: ago(last.createdAt, now) } } : {}),
    repliedToAgent: !!facts.firstAgentAt && !!facts.lastInboundAt && new Date(facts.lastInboundAt) > new Date(facts.firstAgentAt),
    offers: out.filter((m) => m.productId).slice(-3).map((m) => ({ text: firstLine(m.content, 120), ago: ago(m.createdAt, now) })),
    materialOpened: material.slice(-2).map((m) => firstLine(m.content, 120)),
    ...(form ? { form } : {}),
    ...(Object.keys(reading).length ? { reading } : {}),
    askedTime,
    attempts: facts.attempts.slice(0, 5).map((a) => ({ ago: ago(a.sentAt, now), text: clip(a.sentMessageId ? byId.get(a.sentMessageId)?.content : "", 200) })),
    askedQuestions,
    ...(facts.scheduled ? { scheduled: { when: formatWhen(new Date(facts.scheduled.dueAt), now, facts.timeZone), ...(facts.scheduled.reason ? { reason: clip(facts.scheduled.reason, 200) } : {}) } } : {}),
    openQuestions: facts.openQuestions.slice(0, 3).map((q) => clip(q.title.startsWith(OPEN_QUESTION_TITLE_PREFIX) ? q.title.slice(OPEN_QUESTION_TITLE_PREFIX.length) : q.title, 200)),
    ...(delayMin > 60 ? { firstReplyDelayMin: delayMin } : {}),
    ...(interest ? { interest } : {}),
    ...(facts.origin ? { origin: clip(facts.origin, 200) } : {}),
    windowOpen: facts.channelKind === "baileys" || withinWhatsAppWindow(facts.lastInboundAt, now),
  };

  const code: StopCode = point.signal ? "external_signal"
    : point.scheduled ? "return_agreed"
    : point.openQuestions.length ? "question_open"
    : point.form && point.form.answered !== true ? "form_pending"
    : point.askedTime ? "asked_time"
    : point.reading?.objecao ? "objection"
    : point.reading?.sinal === "claro" ? "clear_intent"
    : point.materialOpened.length ? "material_opened"
    : point.offers.length ? "offer_seen"
    : point.interest || point.reading?.criterio ? "interest_no_offer"
    : !point.repliedToAgent ? "no_engagement"
    : "other";
  return { code, ...point };
}

/** Marca do ponto de parada gravada na linha da régua: com sinal, distingue um sinal do outro. */
export function stopMark(point: Pick<StopPoint, "code" | "signal">): string {
  return point.signal ? `${point.code}:${point.signal.id}` : point.code;
}

/** Nada aconteceu desde o último passo enviado desta régua. Campo ausente conta como diferente. */
export function nothingNewSince(
  facts: Pick<ResumeFacts, "attempts" | "note" | "messages">,
  mark: string,
  current: { sequenceId: string | null; stageId: string | null },
): boolean {
  const last = facts.attempts[0];
  if (!last || !current.sequenceId) return false;
  const after = (at: Date) => new Date(at).getTime() > new Date(last.sentAt).getTime();
  return last.sequenceId === current.sequenceId
    && last.dealStageIdAtCreate === current.stageId
    && last.reason === mark
    && !(facts.note && after(facts.note.createdAt))
    // Saída sem agente de IA: automação, documento ou equipe.
    && !facts.messages.some((m) => m.direction === "out" && !m.aiAgentUserId && after(m.createdAt));
}

// ───────────────────────── texto entregue ao modelo ─────────────────────────

const CODE_TEXT: Record<StopCode, string> = {
  external_signal: "há um sinal do negócio sobre o andamento",
  return_agreed: "há um retorno combinado",
  question_open: "há dúvida aguardando a equipe",
  form_pending: "formulário enviado e pendente",
  asked_time: "a pessoa pediu tempo",
  objection: "há uma objeção sem recusa",
  clear_intent: "a pessoa deu sinal claro de que quer avançar",
  material_opened: "a pessoa abriu o material da oferta",
  offer_seen: "a pessoa recebeu uma oferta",
  interest_no_offer: "há interesse declarado e nenhuma oferta enviada",
  no_engagement: "a pessoa ainda não respondeu ao atendimento",
  other: "a conversa parou",
};

const q = (s: string) => `«${s}»`;

/**
 * Bloco de fatos para o modelo, com no máximo `STOP_POINT_MAX_CHARS`. Ao
 * cortar, saem primeiro origem, interesse e material; sinal, nota do sinal e
 * tentativas nunca saem.
 */
export function renderStopPoint(p: StopPoint): string {
  const list = (title: string, items: string[]) => (items.length ? `${title}:\n${items.map((i) => `- ${i}`).join("\n")}` : "");
  // `drop`: ordem de saída quando passa do teto (0 = nunca sai).
  const blocks: Array<{ drop: number; text: string }> = [
    { drop: 0, text: `Onde a conversa parou: ${CODE_TEXT[p.code]} (${p.code}).` },
    { drop: 12, text: p.stage ? `Etapa do negócio: ${p.stage}` : "" },
    { drop: 0, text: p.signal ? `Sinal atual do negócio: ${p.signal.meaning}` : "" },
    { drop: 0, text: p.signalNote ? `Registro sobre o sinal: ${p.signalNote}` : "" },
    {
      drop: 0,
      text: p.attempts.length
        ? list("Tentativas de retomada desde a última mensagem da pessoa (não repita)", p.attempts.map((a) => (a.text ? `${a.ago}: ${q(a.text)}` : a.ago)))
        : "Tentativas de retomada desde a última mensagem da pessoa: nenhuma.",
    },
    {
      drop: 11,
      text: p.lastInbound
        ? `Última mensagem da pessoa (${p.lastInbound.ago}${p.lastInbound.type === "text" ? "" : `, ${p.lastInbound.type}`}): ${q(p.lastInbound.text)}`
        : "A pessoa ainda não escreveu.",
    },
    { drop: 13, text: p.lastInbound && !p.repliedToAgent ? "A pessoa ainda não respondeu a nenhuma mensagem do atendimento." : "" },
    { drop: 10, text: p.scheduled ? `Retorno combinado pendente: ${p.scheduled.when}${p.scheduled.reason ? ` (${p.scheduled.reason})` : ""}` : "" },
    { drop: 9, text: list("Dúvidas aguardando a equipe (não responda por conta própria)", p.openQuestions) },
    {
      drop: 8,
      text: p.form
        ? `Formulário enviado ${p.form.sentAgo}${p.form.answered === true ? ", respondido" : p.form.answered === false ? ", sem resposta" : ""}.${p.form.repliesAfter ? ` Respostas do atendimento depois dele: ${p.form.repliesAfter}.` : ""}`
        : "",
    },
    { drop: 14, text: p.askedTime ? "A pessoa já pediu tempo para decidir." : "" },
    {
      drop: 7,
      text: p.reading
        ? `Leitura da conversa: ${[
            p.reading.momento ? `momento ${p.reading.momento}` : "",
            p.reading.criterio ? `critério dito pela pessoa ${q(p.reading.criterio)}` : "",
            p.reading.objecao ? `objeção ${p.reading.objecao}` : "",
            p.reading.sinal ? `sinal de avanço ${p.reading.sinal}` : "",
          ].filter(Boolean).join("; ")}`
        : "",
    },
    { drop: 6, text: list("Ofertas já enviadas", p.offers.map((o) => `${o.ago}: ${q(o.text)}`)) },
    { drop: 5, text: list("Perguntas que o atendimento já fez (não repita)", p.askedQuestions) },
    { drop: 4, text: p.firstReplyDelayMin ? `A primeira resposta saiu ${p.firstReplyDelayMin} min depois da primeira mensagem da pessoa.` : "" },
    { drop: 3, text: list("Material que a pessoa abriu", p.materialOpened) },
    { drop: 2, text: p.interest ? `Interesse no cadastro: ${p.interest}` : "" },
    { drop: 1, text: p.origin ? `Origem: ${p.origin}` : "" },
    { drop: 0, text: p.windowOpen ? "" : "O canal está fora do prazo para texto livre." },
  ];
  const kept = blocks.filter((b) => b.text);
  const render = () => kept.map((b) => b.text).join("\n");
  while (render().length > STOP_POINT_MAX_CHARS) {
    const droppable = kept.filter((b) => b.drop > 0);
    if (droppable.length === 0) break;
    const next = droppable.reduce((a, b) => (b.drop < a.drop ? b : a));
    kept.splice(kept.indexOf(next), 1);
  }
  return render().slice(0, STOP_POINT_MAX_CHARS);
}
