import { describe, expect, it } from "vitest";

/** Regras puras da retomada com contexto (`resume`): passos, decisão do disparo e conferência do texto. */

import {
  decideAgendaSend,
  isNoiseInbound,
  planFollowUp,
  resumeTextProblem,
  type AgendaRowLite,
  type AgendaSnapshot,
} from "../agenda";
import { isAutomatedBusinessReply } from "../conversation-profile";

const TZ = "America/Sao_Paulo";
const MIN = 60_000;
const HOUR = 60 * MIN;
const WINDOW = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: "09:00", end: "20:00" }));
const SEQ = { id: "seq-1", name: "Sem resposta", dealStages: ["st-1"], steps: [{ after: 10 }, { after: 120 }, { after: 240 }] };
const at = (iso: string) => new Date(iso);
const sent = (stepIndex: number, when: Date, anchor = "m-a"): AgendaRowLite => ({ stepIndex, status: "SENT", sentVia: "text", anchorMessageId: anchor, sequenceId: "seq-1", sentAt: when, dueAt: when });
const plan = (anchorAt: Date, now: Date, rows: AgendaRowLite[], extra: Partial<Parameters<typeof planFollowUp>[0]> = {}) =>
  planFollowUp({ sequence: SEQ, anchorMessageId: "m-a", anchorAt, rows, now, window: WINDOW, timeZone: TZ, resume: { minGapMinutes: 10 }, ...extra });

describe("passos da régua com resume", () => {
  // 22h no fuso do agente.
  const anchor = at("2026-11-25T22:00:00-03:00");

  it("T10/I parou às 22h: 9h, 10h50 e 12h50, sem perder nem acumular passo", () => {
    const first = plan(anchor, anchor, []);
    expect(first).toMatchObject({ action: "plan", stepIndex: 0, dueAt: at("2026-11-26T09:00:00-03:00") });
    const nine = at("2026-11-26T09:00:00-03:00");
    const second = plan(anchor, nine, [sent(0, nine)]);
    expect(second).toMatchObject({ action: "plan", stepIndex: 1, dueAt: at("2026-11-26T10:50:00-03:00") });
    const tenFifty = at("2026-11-26T10:50:00-03:00");
    const third = plan(anchor, tenFifty, [sent(0, nine), sent(1, tenFifty)]);
    expect(third).toMatchObject({ action: "plan", stepIndex: 2, dueAt: at("2026-11-26T12:50:00-03:00") });
  });

  it("T10/I atraso de 6 h conta da janela: passo visto às 14h da manhã seguinte ainda sai; às 16h é pulado", () => {
    expect(plan(anchor, at("2026-11-26T14:00:00-03:00"), []).action).toBe("plan");
    expect(plan(anchor, at("2026-11-26T16:00:00-03:00"), [])).toMatchObject({ action: "skip", dueAt: at("2026-11-26T09:00:00-03:00") });
  });

  it("1.3/H automação no meio não reinicia a régua: conta o passo de outra âncora e mantém o espaço", () => {
    const first = at("2026-11-25T10:10:00-03:00");
    const newAnchor = at("2026-11-25T12:00:00-03:00");
    const p = plan(newAnchor, newAnchor, [sent(0, first, "m-old")]);
    // 110 min depois do último passo (12h00), nunca antes de âncora + espaço mínimo.
    expect(p).toMatchObject({ action: "plan", stepIndex: 1, dueAt: at("2026-11-25T12:10:00-03:00") });
  });

  it("1.6/C pediu tempo: uma tentativa no prazo configurado e nada depois, sem \"no fim\"", () => {
    const now = at("2026-11-25T10:00:00-03:00");
    const opts = { resume: { minGapMinutes: 10, askedTimeAfterMin: 3 * 24 * 60 }, sequence: { ...SEQ, onEnd: { action: "close" as const } } };
    expect(plan(now, now, [], opts)).toMatchObject({ action: "plan", stepIndex: 0, dueAt: at("2026-11-28T10:00:00-03:00"), end: false });
    expect(plan(now, at("2026-11-28T10:00:00-03:00"), [sent(0, at("2026-11-28T10:00:00-03:00"))], opts)).toEqual({ action: "none", why: "asked_time" });
  });

  it("2.4/I depois de no_template não tenta os passos seguintes e segue para o \"no fim\"", () => {
    const now = at("2026-11-26T10:00:00-03:00");
    const rows: AgendaRowLite[] = [{ stepIndex: 0, status: "SKIPPED", outcome: "no_template", anchorMessageId: "m-a", sequenceId: "seq-1", dueAt: now }];
    expect(plan(anchor, now, rows)).toEqual({ action: "none", why: "finished" });
    expect(plan(anchor, now, rows, { sequence: { ...SEQ, onEnd: { action: "close" } } })).toMatchObject({ action: "plan", stepIndex: 3, end: true });
  });

  it("1.2/F no_news consome o passo, não conta como envio e vale para o \"no fim\"", () => {
    const now = at("2026-11-26T11:00:00-03:00");
    const none = (stepIndex: number): AgendaRowLite => ({ stepIndex, status: "SKIPPED", outcome: "no_news", anchorMessageId: "m-a", sequenceId: "seq-1", dueAt: at("2026-11-26T09:00:00-03:00") });
    expect(plan(anchor, now, [none(0)])).toMatchObject({ action: "plan", stepIndex: 1 });
    expect(plan(anchor, now, [none(0), none(1), none(2)], { sequence: { ...SEQ, onEnd: { action: "close" } } })).toMatchObject({ action: "plan", stepIndex: 3, end: true });
  });

  it("enviado + no_news chega ao \"no fim\", contado do último avaliado", () => {
    const start = at("2026-11-26T09:00:00-03:00");
    const none = (stepIndex: number, when: string): AgendaRowLite => ({ stepIndex, status: "SKIPPED", outcome: "no_news", anchorMessageId: "m-a", sequenceId: "seq-1", dueAt: at(when) });
    const rows = [sent(0, at("2026-11-26T09:10:00-03:00")), none(1, "2026-11-26T11:00:00-03:00"), none(2, "2026-11-26T14:00:00-03:00")];
    expect(plan(start, at("2026-11-26T14:00:00-03:00"), rows, { sequence: { ...SEQ, onEnd: { action: "close", after: 60 } } }))
      .toMatchObject({ action: "plan", stepIndex: 3, end: true, dueAt: at("2026-11-26T15:00:00-03:00") });
  });

  it("5.1/B passo cancelado por suspensão não encerra a régua; cancelado por outro motivo encerra", () => {
    const now = at("2026-11-26T09:00:00-03:00");
    const row = (outcome: string): AgendaRowLite => ({ stepIndex: 0, status: "CANCELLED", outcome, anchorMessageId: "m-a", sequenceId: "seq-1", dueAt: now });
    expect(plan(anchor, now, [row("signal_hold")])).toMatchObject({ action: "plan", stepIndex: 1 });
    expect(plan(anchor, now, [row("opt_out")])).toEqual({ action: "none", why: "stopped" });
  });

  it("regressão: sem resume o atraso conta do prazo original", () => {
    expect(planFollowUp({ sequence: SEQ, anchorMessageId: "m-a", anchorAt: anchor, rows: [], now: at("2026-11-26T09:00:00-03:00"), window: WINDOW, timeZone: TZ })).toEqual({ action: "skip", stepIndex: 0, end: false });
  });
});

const NOW = at("2026-11-25T15:00:00-03:00");
const snap = (over: Partial<AgendaSnapshot> = {}): AgendaSnapshot => ({
  kind: "followup",
  now: NOW,
  createdAt: new Date(NOW.getTime() - HOUR),
  conversation: { status: "OPEN", assignedToId: "ai-1", channelKind: "meta", lastInboundAt: new Date(NOW.getTime() - 3 * HOUR) },
  agentUserId: "ai-1",
  agentActive: true,
  configured: true,
  state: null,
  inboundSinceCreated: [],
  humanOutboundAfterAgent: false,
  deal: { status: "OPEN", stageId: "st-1" },
  dealStageIdAtCreate: "st-1",
  stopOnStageChange: true,
  phoneAllowed: true,
  optedOut: false,
  sentLast24h: 0,
  maxPerDay: 2,
  window: WINDOW,
  timeZone: TZ,
  resume: { block: null, turnInProgress: false },
  ...over,
});

describe("decisão do disparo com resume", () => {
  it.each(["scheduled_pending", "question_open", "signal_hold", "with_team"] as const)("1.5/1.7/5.3/T3 bloqueio %s cancela", (block) => {
    expect(decideAgendaSend(snap({ resume: { block, turnInProgress: false } }))).toEqual({ action: "cancel", outcome: block });
  });

  it("1.10/D pedido de parar vale antes de qualquer coisa", () => {
    expect(decideAgendaSend(snap({ kind: "scheduled", optedOut: true }))).toEqual({ action: "cancel", outcome: "opt_out" });
  });

  it("1.7/J retorno combinado: pessoa escreveu há pouco cancela; escreveu há horas, o redator decide", () => {
    const base = { kind: "scheduled" as const, inboundSinceCreated: ["quero saber outra coisa"] };
    const live = snap({ ...base, conversation: { status: "OPEN", assignedToId: "ai-1", channelKind: "meta", lastInboundAt: new Date(NOW.getTime() - 5 * MIN) } });
    expect(decideAgendaSend(live)).toEqual({ action: "cancel", outcome: "client_replied" });
    expect(decideAgendaSend(snap(base))).toMatchObject({ action: "send" });
    expect(decideAgendaSend(snap({ ...base, resume: undefined }))).toEqual({ action: "cancel", outcome: "client_replied" });
  });

  it("C o teto do dia não derruba retorno combinado nem evento", () => {
    for (const kind of ["scheduled", "event"] as const) expect(decideAgendaSend(snap({ kind, sentLast24h: 5 })).action).toBe("send");
    expect(decideAgendaSend(snap({ sentLast24h: 5 }))).toEqual({ action: "cancel", outcome: "daily_cap" });
  });

  it("T5/F turno em andamento adia 2 min", () => {
    expect(decideAgendaSend(snap({ resume: { block: null, turnInProgress: true } }))).toEqual({ action: "reschedule", at: new Date(NOW.getTime() + 2 * MIN) });
  });

  it("T6/F espaço mínimo contado da automação que falou e da que já está marcada", () => {
    const last = new Date(NOW.getTime() - 4 * MIN);
    expect(decideAgendaSend(snap({ minGapMinutes: 10, resume: { block: null, turnInProgress: false, lastAutomationAt: last } })))
      .toEqual({ action: "reschedule", at: new Date(last.getTime() + 10 * MIN), why: "automation_gap" });
    const next = new Date(NOW.getTime() + 3 * MIN);
    expect(decideAgendaSend(snap({ minGapMinutes: 10, resume: { block: null, turnInProgress: false, nextAutomationAt: next } })))
      .toEqual({ action: "reschedule", at: new Date(next.getTime() + 10 * MIN), why: "automation_gap" });
  });

  it("A evento com a pessoa na conversa sai mesmo fora da janela; sem ela, espera a janela", () => {
    const night = at("2026-11-25T23:00:00-03:00");
    const ev = (minutes: number) => snap({ kind: "event", now: night, createdAt: night, conversation: { status: "OPEN", assignedToId: "ai-1", channelKind: "meta", lastInboundAt: new Date(night.getTime() - minutes * MIN) } });
    expect(decideAgendaSend(ev(10)).action).toBe("send");
    expect(decideAgendaSend(ev(120))).toEqual({ action: "reschedule", at: at("2026-11-26T09:00:00-03:00") });
  });
});

describe("conferência do texto e ruído", () => {
  it("L texto: tamanho, link, arroba e número sem registro", () => {
    expect(resumeTextProblem("Posso seguir com o próximo passo?", [])).toBeNull();
    expect(resumeTextProblem("x".repeat(401), [])).toBe("too_long");
    expect(resumeTextProblem("Veja em exemplo.com", [])).toBe("link");
    expect(resumeTextProblem("Escreva para a@b", [])).toBe("address");
    expect(resumeTextProblem("Fica por 90", [])).toBe("number");
    expect(resumeTextProblem("Pendência no item 7", ["falta o item 7"])).toBeNull();
  });

  it("2.6 link, figurinha e resposta automática são ruído; toque em botão não", () => {
    const noise = (content: string, messageType = "text") => isNoiseInbound({ content, messageType }, isAutomatedBusinessReply);
    expect(noise("https://exemplo.com/a")).toBe(true);
    expect(noise("", "sticker")).toBe(true);
    expect(noise("Agradecemos seu contato! Em breve retornaremos.")).toBe(true);
    expect(noise("Quero ver", "interactive")).toBe(false);
    expect(noise("oi")).toBe(false);
  });
});

describe("D10 endereço no texto do redator", () => {
  it.each(["veja loja.pt", "veja tienda.mx/oferta", "veja loja.com.br", "chame em wa.me/123", "veja LOJA.DE", "veja ab.co/x", "www.site"])("D10 barra «%s», sem lista de países", (text) => {
    expect(resumeTextProblem(text, [])).toBe("link");
  });
  it.each(["ok.me avise", "Combinado.Depois te explico", "Posso ajudar?"])("D10 não barra «%s»", (text) => {
    expect(resumeTextProblem(text, [])).toBeNull();
  });
});
