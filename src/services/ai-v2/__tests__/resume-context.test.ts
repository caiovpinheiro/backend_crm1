import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  conversation: { findUnique: vi.fn() },
  contact: { findUnique: vi.fn() },
  deal: { findUnique: vi.fn() },
  note: { findMany: vi.fn() },
  message: { findMany: vi.fn(), findFirst: vi.fn() },
  aISimpleConversationState: { findUnique: vi.fn() },
  aIV2ScheduledSend: { findFirst: vi.fn(), findMany: vi.fn() },
  activity: { findMany: vi.fn() },
}));
const loadV2Context = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("../context", () => ({ loadV2Context }));
vi.mock("../card-button-reply", () => ({
  isCardButtonDocument: (m: { messageType?: string; senderName?: string | null }) => m.messageType === "document" && m.senderName === "Sistema",
}));

import { normalizeV2Config, receptionPreset } from "@/lib/ai-v2/config";
import type { V2ResumeSignal } from "@/lib/ai-v2/types";
import {
  OPEN_QUESTION_TITLE_PREFIX,
  STOP_POINT_MAX_CHARS,
  buildStopPoint,
  loadResumeFacts,
  loadSignalNote,
  matchSignal,
  renderStopPoint,
  stopMark,
  type ResumeFacts,
  type ResumeMessage,
} from "../resume-context";

const NOW = new Date("2027-01-05T15:00:00.000Z");
const before = (min: number) => new Date(NOW.getTime() - min * 60_000);
let seq = 0;

function msg(direction: "in" | "out", min: number, content: string, extra: Partial<ResumeMessage> = {}): ResumeMessage {
  return {
    id: `m${++seq}`,
    direction,
    content,
    messageType: "text",
    authorType: direction === "out" ? "bot" : "human",
    aiAgentUserId: direction === "out" ? "ai-1" : null,
    senderName: null,
    productId: null,
    flowToken: null,
    replyToId: null,
    createdAt: before(min),
    ...extra,
  };
}
const person = (min: number, content: string, extra?: Partial<ResumeMessage>) => msg("in", min, content, extra);
const agent = (min: number, content: string, extra?: Partial<ResumeMessage>) => msg("out", min, content, extra);
const card = (min: number) => agent(min, "Oferta A\ndetalhes", { productId: "p1" });
const automationDoc = (min: number) =>
  agent(min, "arquivo.pdf", { messageType: "document", aiAgentUserId: null, senderName: "Sistema" });

const SIGNALS: V2ResumeSignal[] = [
  { id: "done", tag: "Etapa ok", meaning: "etapa externa concluída", followUp: "hold" },
  { id: "started", field: "Andamento", equals: "aberto", meaning: "iniciou e não concluiu", followUp: "allow" },
  { id: "free", tag: "Liberado", meaning: "liberado e não iniciado", followUp: "allow" },
];

function facts(messages: ResumeMessage[], extra: Partial<ResumeFacts> = {}): ResumeFacts {
  const inbound = messages.filter((m) => m.direction === "in");
  return {
    timeZone: "America/Sao_Paulo",
    stageName: "Etapa 2",
    signals: SIGNALS,
    signalData: { tags: [], fields: {} },
    note: null,
    messages,
    firstInboundAt: inbound[0]?.createdAt ?? null,
    firstAgentAt: messages.find((m) => m.direction === "out" && m.aiAgentUserId)?.createdAt ?? null,
    lastInboundAt: inbound.at(-1)?.createdAt ?? null,
    channelKind: "meta",
    attempts: [],
    scheduled: null,
    gateway: {},
    openQuestions: [],
    interest: {},
    origin: null,
    ...extra,
  };
}

const point = (messages: ResumeMessage[], extra?: Partial<ResumeFacts>) => buildStopPoint(facts(messages, extra), NOW);
const base = () => [person(200, "quero saber"), agent(199, "Qual opção você prefere?")];

describe("buildStopPoint", () => {
  it("1.1 recebeu a oferta e não reagiu", () => {
    const p = point([person(130, "quero saber"), agent(129, "Segue."), card(128)]);
    expect(p.code).toBe("offer_seen");
    expect(p.offers).toEqual([{ text: "Oferta A", ago: "há 2 h" }]);
    expect(p.repliedToAgent).toBe(false);
    expect(p.attempts).toEqual([]);
    expect(renderStopPoint(p)).toContain("Tentativas de retomada desde a última mensagem da pessoa: nenhuma.");
  });

  it("1.2 abriu o material; perguntas já feitas vão no contexto", () => {
    const p = point([
      card(140),
      person(135, "Ver detalhes", { messageType: "interactive" }),
      automationDoc(134),
      agent(133, "Enviei. O que achou?"),
    ]);
    expect(p.code).toBe("material_opened");
    expect(p.materialOpened).toEqual(["arquivo.pdf"]);
    expect(p.askedQuestions).toEqual(["O que achou?"]);
  });

  it("1.3 última saída é o documento da automação", () => {
    const p = point([
      card(140),
      person(135, "Ver detalhes", { messageType: "interactive" }),
      agent(134, "tabela.pdf", { messageType: "document", aiAgentUserId: null }),
    ]);
    expect(p.code).toBe("material_opened");
    expect(p.materialOpened).toEqual(["tabela.pdf"]);
  });

  it("1.4 sinal claro de avanço", () => {
    const p = point([...base(), card(150), person(140, "quero fechar")], { gateway: { read: { sinal: "claro", momento: "decidido" } } });
    expect(p.code).toBe("clear_intent");
    expect(p.repliedToAgent).toBe(true);
    expect(p.lastInbound).toEqual({ text: "quero fechar", type: "text", ago: "há 2 h" });
  });

  it("1.5 dúvida aberta", () => {
    const p = point(base(), { openQuestions: [{ id: "t1", title: `${OPEN_QUESTION_TITLE_PREFIX}atende aos sábados?` }] });
    expect(p.code).toBe("question_open");
    expect(p.openQuestions).toEqual(["atende aos sábados?"]);
  });

  it("1.6 pediu tempo (adiamento e marca de espaço ativa)", () => {
    expect(point(base(), { gateway: { postponed: true, read: { saida: "adiamento" } } }).code).toBe("asked_time");
    const inboundAt = before(200).toISOString();
    const p = point(base(), { gateway: { exit: { kind: "space", at: before(199).toISOString(), inboundAt } } });
    expect(p.code).toBe("asked_time");
    expect(p.askedTime).toBe(true);
    // Marca velha (a pessoa escreveu depois) não conta.
    const old = point(base(), { gateway: { exit: { kind: "space", at: inboundAt, inboundAt: before(5000).toISOString() } } });
    expect(old.askedTime).toBe(false);
  });

  it("adiou antes, mas o último turno não foi adiamento: não conta como pediu tempo", () => {
    const p = point(base(), { gateway: { postponed: true, read: { saida: "nenhuma" } } });
    expect(p.askedTime).toBe(false);
    expect(p.code).not.toBe("asked_time");
  });

  it("1.7 retorno combinado", () => {
    const p = point(base(), { scheduled: { dueAt: new Date("2027-01-06T12:00:00.000Z"), reason: "decidir" } });
    expect(p.code).toBe("return_agreed");
    expect(p.scheduled).toEqual({ when: "amanhã às 9h", reason: "decidir" });
  });

  it("1.8 objeção sem recusa", () => {
    const p = point([...base(), card(150)], { gateway: { read: { objecao: "preco" } } });
    expect(p.code).toBe("objection");
    expect(p.reading).toEqual({ objecao: "preco" });
    expect(point(base(), { gateway: { read: { objecao: "nenhuma", sinal: "nenhum" } } }).reading).toBeUndefined();
  });

  it("2.1 modelo de entrada e toque em botão, sem resposta ao atendimento", () => {
    const p = point(
      [person(190, "Quero", { messageType: "interactive" }), agent(189, "Como posso ajudar?")],
      { origin: "A conversa começou por um modelo enviado pelo negócio: «Olá»" },
    );
    expect(p.code).toBe("no_engagement");
    expect(p.origin).toContain("modelo");
  });

  it("2.2 anúncio e oferta vista", () => {
    const p = point([person(130, "vi o anúncio"), card(129)], { origin: "anúncio", interest: { Interesse: "Oferta A" } });
    expect(p.code).toBe("offer_seen");
    expect(p.interest).toBe("Interesse: Oferta A");
  });

  it("2.3 primeira resposta demorada", () => {
    expect(point([person(300, "oi"), agent(100, "Olá!")]).firstReplyDelayMin).toBe(200);
    expect(point([person(300, "oi"), agent(260, "Olá!")]).firstReplyDelayMin).toBeUndefined();
  });

  it("3.1 formulário enviado e não respondido", () => {
    const p = point([person(100, "sim"), agent(99, "Preencha", { flowToken: "f1" })]);
    expect(p.code).toBe("form_pending");
    expect(p.form).toEqual({ sentAgo: "há 1 h", answered: false, repliesAfter: 0 });
  });

  it("3.3 pediu ajuda depois do formulário: sem vínculo, não afirma se respondeu", () => {
    const p = point([
      person(100, "sim"),
      agent(99, "Preencha", { flowToken: "f1" }),
      person(90, "como faço?"),
      agent(89, "Toque no botão."),
    ]);
    expect(p.code).toBe("form_pending");
    expect(p.form?.answered).toBeUndefined();
    expect(p.form?.repliesAfter).toBe(1);
    expect(renderStopPoint(p)).not.toContain("sem resposta.");
  });

  it("formulário com resposta vinculada sai da pendência", () => {
    const form = agent(99, "Preencha", { flowToken: "f1" });
    const p = point([person(100, "sim"), form, person(90, "enviado", { replyToId: form.id })]);
    expect(p.form?.answered).toBe(true);
    expect(p.code).not.toBe("form_pending");
  });

  it("4.1 interesse declarado, sem oferta", () => {
    const p = point(base(), { gateway: { read: { criterio: "horário à noite" } } });
    expect(p.code).toBe("interest_no_offer");
    expect(p.offers).toEqual([]);
  });

  it("5.1 e 5.2 chegam com contextos diferentes", () => {
    const a = point(base(), { signalData: { tags: ["liberado"], fields: {} } });
    const b = point(base(), { signalData: { tags: ["Liberado"], fields: { andamento: "Aberto" } } });
    expect([a.code, b.code]).toEqual(["external_signal", "external_signal"]);
    expect(a.signal?.id).toBe("free");
    expect(b.signal?.id).toBe("started");
    expect(renderStopPoint(a)).not.toBe(renderStopPoint(b));
    expect(renderStopPoint(b)).toContain("iniciou e não concluiu");
  });

  it("mascara a nota e informa canal fora do prazo", () => {
    const p = point([person(3000, "oi"), agent(2999, "Olá")], { note: { id: "n1", content: "[externo] doc 529.982.247-25", createdAt: NOW } });
    expect(p.signalNote).not.toContain("529.982.247-25");
    expect(p.windowOpen).toBe(false);
  });

  it("corte em 3.000 caracteres preserva sinal, nota e tentativas", () => {
    const long = (c: string, n: number) => c.repeat(n);
    const attempts = [1, 2, 3, 4, 5].map((i) => agent(50 - i, `T${i} ${long("t", 300)}`));
    const p = point(
      [
        person(500, long("a", 500)),
        agent(499, `${long("p", 300)}?`),
        agent(498, `${long("r", 300)}?`),
        agent(497, `${long("s", 300)}?`),
        card(496), card(495), card(494),
        ...attempts,
      ],
      {
        signalData: { tags: ["Liberado"], fields: {} },
        note: { id: "n1", content: long("n ", 400), createdAt: NOW },
        attempts: attempts.map((m) => ({ sentAt: m.createdAt, sentMessageId: m.id })),
        openQuestions: [1, 2, 3].map((i) => ({ id: `q${i}`, title: long("d", 300) })),
        interest: { Interesse: long("i", 400) },
        origin: long("o", 400),
        gateway: { read: { criterio: long("c", 400) } },
      },
    );
    const text = renderStopPoint(p);
    expect(text.length).toBeLessThanOrEqual(STOP_POINT_MAX_CHARS);
    expect(text).toContain("liberado e não iniciado");
    expect(text).toContain(p.signalNote!);
    for (const i of [1, 2, 3, 4, 5]) expect(text).toContain(`«T${i} `);
    expect(text).not.toContain("Origem:");
    expect(text).not.toContain("Interesse no cadastro:");
  });
});

describe("stopMark", () => {
  it("sem sinal é o código; dois sinais dão marcas diferentes", () => {
    const plain = point(base());
    expect(stopMark(plain)).toBe(plain.code);
    const done = point(base(), { signalData: { tags: ["Etapa ok"], fields: {} } });
    const free = point(base(), { signalData: { tags: ["Liberado"], fields: {} } });
    expect(done.code).toBe(free.code);
    expect(stopMark(done)).toBe("external_signal:done");
    expect(stopMark(free)).toBe("external_signal:free");
  });
});

describe("matchSignal", () => {
  it("vale o primeiro da lista; campo com e sem equals", () => {
    const data = { tags: ["liberado", "ETAPA OK"], fields: { andamento: "aberto" } };
    expect(matchSignal(SIGNALS, data)?.id).toBe("done");
    expect(matchSignal(SIGNALS.slice(1), data)?.id).toBe("started");
    expect(matchSignal([{ id: "f", field: "andamento", meaning: "m", followUp: "allow" }], data)?.id).toBe("f");
    expect(matchSignal(SIGNALS, { tags: [], fields: { andamento: "fechado" } })).toBeNull();
    expect(matchSignal(undefined, data)).toBeNull();
  });
});

describe("leitura", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.conversation.findUnique.mockResolvedValue({ lastInboundAt: before(100), channel: "whatsapp", channelRef: null });
    db.contact.findUnique.mockResolvedValue({ tags: [{ tag: { name: "Liberado" } }], customFields: [] });
    db.deal.findUnique.mockResolvedValue({
      stage: { name: "Etapa 2" },
      tags: [],
      customFields: [{ customFieldId: "cf1", value: "aberto", customField: { name: "andamento", label: "Andamento" } }],
    });
    db.note.findMany.mockResolvedValue([
      { id: "n2", content: "anotação da equipe", createdAt: before(1) },
      { id: "n1", content: "[externo] devolvido", createdAt: before(2) },
    ]);
    db.message.findMany.mockResolvedValue([{ ...agent(99, "Olá"), id: "sent-1" }, person(100, "oi")]);
    db.message.findFirst.mockResolvedValue(null);
    db.aISimpleConversationState.findUnique.mockResolvedValue({ collectedVariables: { gateway: { openQuestions: ["t1"] } } });
    db.aIV2ScheduledSend.findFirst.mockResolvedValue(null);
    db.aIV2ScheduledSend.findMany.mockResolvedValue([{ sentAt: before(50), sentMessageId: "sent-1" }]);
    db.activity.findMany.mockResolvedValue([{ id: "t1", title: `${OPEN_QUESTION_TITLE_PREFIX}abre domingo?` }]);
    loadV2Context.mockResolvedValue({ citableContact: {}, citableDeal: { Interesse: "Oferta A" } });
  });

  const config = normalizeV2Config({
    ...receptionPreset(),
    resume: { enabled: true, signals: SIGNALS, notePrefixes: ["[externo]"] },
  });
  const args = { organizationId: "org-1", conversationId: "c1", contactId: "ct-1", dealId: "d1", agentUserId: "ai-1", config };

  it("monta os fatos e o ponto de parada", async () => {
    const f = await loadResumeFacts({ ...args, excludeRowId: "row-1" });
    const p = buildStopPoint(f, NOW);
    expect(p).toMatchObject({
      code: "external_signal",
      stage: "Etapa 2",
      signal: { id: "started" },
      signalNote: "[externo] devolvido",
      attempts: [{ ago: "há 50 min", text: "Olá" }],
      openQuestions: ["abre domingo?"],
      interest: "Interesse: Oferta A",
    });
    expect(db.aIV2ScheduledSend.findFirst.mock.calls[0][0].where.id).toEqual({ not: "row-1" });
    const passed = loadV2Context.mock.calls[0][0].config.contextFields.contact.map((c: { key: string }) => c.key);
    expect(passed).not.toContain("phone");
  });

  it("cada tentativa traz régua, etapa e marca do ponto de parada", async () => {
    const attempt = { sentAt: before(50), sentMessageId: "sent-1", sequenceId: "seq-1", dealStageIdAtCreate: "st-1", reason: "external_signal:started" };
    db.aIV2ScheduledSend.findMany.mockResolvedValue([attempt]);
    expect((await loadResumeFacts(args)).attempts).toEqual([attempt]);
    expect(db.aIV2ScheduledSend.findMany.mock.calls[0][0].select).toMatchObject({ sequenceId: true, dealStageIdAtCreate: true, reason: true });
  });

  it("sem prefixo liberado, nenhuma nota é lida", async () => {
    expect(await loadSignalNote({ contactId: "ct-1", prefixes: [] })).toBeNull();
    expect(db.note.findMany).not.toHaveBeenCalled();
  });

  it("nota só com o prefixo", async () => {
    expect((await loadSignalNote({ contactId: "ct-1", dealId: "d1", prefixes: ["[EXTERNO]"] }))?.id).toBe("n1");
    expect(await loadSignalNote({ contactId: "ct-1", prefixes: ["[outro]"] })).toBeNull();
  });
});
