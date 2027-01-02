import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Worker da agenda com `resume` ligado: banco, modelo e envio simulados.
 * Nada vai para o WhatsApp e nenhum modelo é chamado de verdade.
 */

type Row = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
  db: {} as Record<string, unknown>,
  claims: new Set<string>(),
  exec: [] as Array<{ sql: string; params: unknown[] }>,
  sendText: vi.fn(async (_a: Record<string, unknown>) => ({ sent: true } as { sent: boolean; reason?: string })),
  sendTemplate: vi.fn(async (_a: Record<string, unknown>) => ({ ok: true, messageId: "msg-tpl" } as Record<string, unknown>)),
  logTurn: vi.fn(async (_a: Record<string, unknown>) => undefined),
  task: vi.fn(async (_a: Record<string, unknown>) => ({ id: "act-1" })),
  generate: vi.fn(async (_a: Record<string, unknown>) => ({ text: "" })),
  facts: vi.fn(async (_a: Record<string, unknown>) => ({}) as unknown),
  signal: vi.fn(async (_a: Record<string, unknown>) => null as { followUp: string } | null),
  createEvent: vi.fn(async (_a: Record<string, unknown>) => ({ ok: true, id: "evt-1" })),
  stop: vi.fn(async () => "free" as "free" | "stopped" | "unknown"),
  close: vi.fn(async (..._a: unknown[]) => undefined),
  handoff: vi.fn(async (_a: Record<string, unknown>) => ({ ok: true })),
  info: vi.fn((..._a: unknown[]) => undefined),
}));

/** O que cada consulta devolve; a chave é um trecho que a identifica (marcas antes dos trechos genéricos). */
const ROUTES: Array<[string, string]> = [
  ["/* resume_agents */", "resumeAgents"],
  ["/* resume_anchor */", "anchorCandidates"],
  ["/* resume_state */", "resumeState"],
  ["/* resume_noise */", "noise"],
  ["/* resume_turn */", "turns"],
  ["/* resume_automation */", "automationAt"],
  ["/* resume_stage */", "stageNow"],
  ["/* resume_stale_stage */", "staleStage"],
  ["/* resume_team_rows */", "teamRows"],
  ["/* resume_questions */", "questions"],
  ["/* resume_template */", "templatesSent"],
  ["/* stale_events */", "staleEvents"],
  ["/* resume_off_anchor */", "offAnchor"],
  ["to_regclass", "ready"],
  [`SELECT "userId", "organizationId", md5(`, "planAgents"],
  ["jsonb_typeof", "candidates"],
  [`WHERE "status" = 'PENDING' AND "dueAt" <= $1`, "due"],
  [`SELECT "active", "simpleConfig", "userId"`, "agent"],
  [`SELECT "simpleConfig" FROM "ai_agent_configs"`, "agent"],
  [`LEFT JOIN "channels" ch`, "conv"],
  [`FROM "ai_simple_conversation_states"`, "state"],
  [`m."direction" = 'in'`, "inbound"],
  [`"authorType" = 'human'`, "human"],
  [`"aiAgentUserId" IS NULL`, "automationCount"],
  [`FROM "deals" WHERE "id"`, "deal"],
  [`COUNT(*)::int AS n FROM "ai_v2_scheduled_sends"`, "sent24h"],
  [`FROM "whatsapp_template_configs"`, "templates"],
  [`SELECT "id" FROM "messages"`, "lastMessage"],
];

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: { findFirst: async () => null },
    $queryRawUnsafe: vi.fn(async (sql: string) => {
      const key = ROUTES.find(([part]) => sql.includes(part))?.[1];
      const v = key ? mocks.db[key] : undefined;
      return typeof v === "function" ? (v as () => unknown[])() : (v ?? []);
    }),
    $executeRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => {
      mocks.exec.push({ sql, params });
      if (sql.includes(`SET "status" = 'SENDING'`)) {
        const id = String(params[0]);
        if (mocks.claims.has(id)) return 0;
        mocks.claims.add(id);
      }
      return 1;
    }),
  },
}));
vi.mock("@/services/ai-gateway/switch", async (orig) => ({ ...(await orig<object>()), contactStopState: mocks.stop }));
vi.mock("../engine", () => ({ closeState: mocks.close }));
vi.mock("../handoff", () => ({ simpleHandoff: mocks.handoff }));
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { updateMany: async () => ({ count: 1 }) } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: mocks.info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "chave-de-teste" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: mocks.generate }));
vi.mock("../agent-task", () => ({ createAgentTask: mocks.task }));
vi.mock("../actions", () => ({ sendV2TextMessage: mocks.sendText, sendV2WhatsappTemplate: mocks.sendTemplate, v2HumanBehavior: () => ({ simulateTyping: false }) }));
vi.mock("../log", () => ({ logV2Turn: mocks.logTurn }));
vi.mock("../state", () => ({ upsertV2ConversationState: async () => ({}) }));
vi.mock("../resume-context", async (orig) => ({ ...(await orig<object>()), loadResumeFacts: mocks.facts, loadResumeSignal: mocks.signal }));
vi.mock("../agenda-event", async (orig) => ({ ...(await orig<object>()), createEventSend: mocks.createEvent }));

import { planFollowUpsV2, processAgendaV2, resetAgendaPlanStateForTest, resetAgendaTableCheckForTest } from "../agenda-worker";

const NOW = new Date("2026-11-25T18:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const SEQ = { id: "seq-1", name: "Sem resposta", dealStages: ["st-1"], steps: [{ after: 10, mode: "generated" }, { after: 120, mode: "generated" }] };
const CONFIG = {
  name: "Agente",
  tone: "Objetivo",
  autonomyMode: "auto",
  scheduling: { enabled: true, fallbackMessage: "Combinamos de retomar agora. Podemos continuar?" },
  autoSend: { templates: [{ name: "retomada_atendimento", variables: [] }] },
  followUpSequences: [SEQ],
  resume: { enabled: true },
};

const message = (over: Row) => ({ id: "m", direction: "out", content: "", messageType: "text", authorType: "bot", aiAgentUserId: "ai-1", senderName: null, productId: null, flowToken: null, replyToId: null, createdAt: ago(2 * HOUR), ...over });
const facts = (over: Row = {}) => ({
  timeZone: "America/Sao_Paulo",
  stageName: "Etapa um",
  signals: [],
  signalData: { tags: [], fields: {} },
  note: null,
  messages: [
    message({ id: "in-1", direction: "in", content: "quero saber da oferta", authorType: "contact", aiAgentUserId: null, createdAt: ago(3 * HOUR) }),
    message({ id: "out-1", content: "Aqui está a oferta.", productId: "p-1" }),
  ],
  firstInboundAt: ago(3 * HOUR),
  firstAgentAt: ago(2 * HOUR),
  lastInboundAt: ago(3 * HOUR),
  channelKind: "meta",
  attempts: [],
  scheduled: null,
  gateway: {},
  openQuestions: [],
  interest: {},
  origin: null,
  ...over,
});

const row = (over: Row = {}) => ({
  id: "row-1", organizationId: "org-1", conversationId: "conv-1", contactId: "ct-1", agentId: "agent-1", agentUserId: "ai-1",
  kind: "followup", sequenceId: "seq-1", stepIndex: 0, anchorMessageId: "out-1", anchorAt: ago(2 * HOUR), dealId: "deal-1", dealStageIdAtCreate: "st-1",
  dueAt: NOW, reason: null, resumeContext: null, createdAt: ago(HOUR), ...over,
});
const conv = (over: Row = {}) => ({ status: "OPEN", assigned_to_id: "ai-1", assigned_to_type: "AI", last_inbound_at: ago(3 * HOUR), channel: "whatsapp", provider: "META_CLOUD_API", contact_name: "Ana", contact_phone: "5511999990000", ...over });
const state = (over: Row = {}) => ({ assigned_to_id: "ai-1", assigned_to_type: "AI", owner: "agente", vars: {}, last_inbound_at: ago(3 * HOUR), queued: false, scheduled: false, open_question: false, ...over });

function setDb(over: Record<string, unknown> = {}, config: Row = CONFIG) {
  mocks.db = {
    ready: [{ ok: true }],
    resumeAgents: [{ userId: "ai-1", organizationId: "org-1" }],
    agent: [{ active: true, simpleConfig: config, userId: "ai-1" }],
    due: [row()],
    conv: [conv()],
    resumeState: [state()],
    deal: [{ status: "OPEN", stageId: "st-1" }],
    sent24h: [{ n: 0 }],
    lastMessage: [{ id: "msg-new" }],
    ...over,
  };
}
const writer = (mensagem: string, enviar = true) => mocks.generate.mockImplementation(async (a: Row) =>
  ({ text: String(a.system).startsWith("Você confere") ? "OK" : JSON.stringify({ enviar, motivo: "há algo novo", mensagem }) }));

const finished = () => {
  const f = mocks.exec.filter((e) => e.sql.includes(`WHERE "id" = $1 AND "status" = 'SENDING'`) && e.sql.includes(`"outcome" = $3`)).at(-1);
  return f ? { status: f.params[1], outcome: f.params[2], sentVia: f.params[3] } : null;
};
const logged = () => (mocks.logTurn.mock.calls.at(-1)![0] as { executedActions: Array<{ action: { resume?: Row } }> }).executedActions[0].action.resume;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.exec.length = 0;
  mocks.claims.clear();
  resetAgendaTableCheckForTest();
  resetAgendaPlanStateForTest();
  mocks.facts.mockImplementation(async () => facts());
  mocks.signal.mockImplementation(async () => null);
  mocks.stop.mockImplementation(async () => "free");
  mocks.sendText.mockImplementation(async () => ({ sent: true }));
  writer("Posso te explicar como seguir daqui?");
  setDb();
});

describe("redator", () => {
  it("L/G sai o texto do redator, com o ponto de parada entregue ao modelo e o registro sem texto da pessoa", async () => {
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: "Posso te explicar como seguir daqui?" }));
    const prompt = String((mocks.generate.mock.calls[0][0] as { messages: Array<{ content: string }> }).messages[0].content);
    expect(prompt).toContain("Onde a conversa parou");
    expect(prompt).toContain("Atendente: Aqui está a oferta.");
    expect(prompt).toContain("Cliente: quero saber da oferta");
    expect(finished()).toMatchObject({ status: "SENT", sentVia: "text" });
    expect(mocks.exec.find((e) => e.sql.includes(`SET "reason" = $2`))?.params).toEqual(["row-1", "offer_seen"]);
    expect(logged()).toEqual({ rowId: "row-1", code: "offer_seen", attempt: 1, repliedToAgent: false, windowOpen: true, outcome: "sent" });
    expect(JSON.stringify(mocks.logTurn.mock.calls)).not.toContain("quero saber");
  });

  it("1.2/F no_news: nada sai, SKIPPED e registrado", async () => {
    writer("", false);
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "no_news" });
    expect(logged()).toMatchObject({ outcome: "no_news" });
    expect(mocks.task).not.toHaveBeenCalled();
  });

  it("1.2/F repeat: texto parecido com tentativa anterior não sai", async () => {
    const text = "Posso te explicar como seguir daqui para concluir o seu pedido?";
    mocks.facts.mockImplementation(async () => facts({
      messages: [...(facts().messages as Row[]), message({ id: "try-1", content: text })],
      attempts: [{ sentAt: ago(HOUR), sentMessageId: "try-1" }],
    }));
    writer(text);
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "repeat" });
  });

  it("1.8/L unproven_claim: promessa que os fatos não mostram não sai", async () => {
    mocks.generate.mockImplementation(async (a: Row) => ({ text: String(a.system).startsWith("Você confere") ? "A equipe vai te retornar." : JSON.stringify({ enviar: true, motivo: "x", mensagem: "A equipe vai te retornar." }) }));
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "unproven_claim" });
  });

  it("1.8/L writer_failed: número sem registro duas vezes; a régua não cai no texto fixo", async () => {
    writer("Fica por 90 se fechar hoje");
    await processAgendaV2(NOW);
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "writer_failed" });
  });

  it("1.7/C retorno combinado cai no texto configurado quando o redator falha", async () => {
    setDb({ due: [row({ kind: "scheduled", sequenceId: null, stepIndex: null, reason: "combinado" })] });
    writer("Veja em exemplo.com");
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: "Combinamos de retomar agora. Podemos continuar?" }));
    expect(logged()).toMatchObject({ outcome: "sent", writer: "writer_failed" });
  });
});

describe("retomada sem fato novo desde o último passo", () => {
  const FIRST = "Para seguir com a melhor opção, só preciso saber se você já terminou a etapa anterior.";
  const AGAIN = "Pra gente fechar certinho, só preciso confirmar se você já concluiu a etapa anterior.";
  const attempt = (over: Row = {}) => ({ sentAt: ago(HOUR), sentMessageId: "try-1", sequenceId: "seq-1", dealStageIdAtCreate: "st-1", reason: "offer_seen", ...over });
  const withAttempt = (over: Row = {}, extra: Row[] = []) => facts({
    messages: [...(facts().messages as Row[]), message({ id: "try-1", content: FIRST, createdAt: ago(HOUR) }), ...extra],
    attempts: [attempt()],
    ...over,
  });
  const second = (over: Row = {}) => row({ stepIndex: 1, ...over });
  beforeEach(() => {
    mocks.facts.mockImplementation(async () => withAttempt());
    writer(AGAIN);
    setDb({ due: [second()] });
  });

  it("segunda tentativa sem fato novo: não chama o redator e vira no_news", async () => {
    await processAgendaV2(NOW);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.sendTemplate).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "no_news" });
    expect(logged()).toMatchObject({ outcome: "no_news", writer: "not_called" });
    expect(mocks.task).not.toHaveBeenCalled();
  });

  it.each([
    ["nota posterior", { note: { id: "n1", content: "registro novo", createdAt: ago(HOUR / 2) } }],
    ["saída de automação posterior", { messages: [message({ id: "auto-1", content: "Aviso.", aiAgentUserId: null, createdAt: ago(HOUR / 2) })] }],
    ["outro sinal com o mesmo código", {
      signals: [{ id: "b", tag: "marca", meaning: "sinal de teste", followUp: "allow" }],
      signalData: { tags: ["marca"], fields: {} },
      attempts: [attempt({ reason: "external_signal:a" })],
    }],
    ["outra etapa", { attempts: [attempt({ dealStageIdAtCreate: "st-0" })] }],
    ["outra régua", { attempts: [attempt({ sequenceId: "seq-2" })] }],
    ["tentativa anterior de evento", { attempts: [attempt({ sequenceId: null, reason: "motivo do evento" })] }],
  ])("com fato novo o redator é chamado: %s", async (_n, over) => {
    mocks.facts.mockImplementation(async () => withAttempt(over as Row));
    await processAgendaV2(NOW);
    expect(mocks.generate).toHaveBeenCalled();
    expect(mocks.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: AGAIN }));
  });

  it.each(["event", "scheduled"])("%s não passa pela regra: chama o redator", async (kind) => {
    mocks.facts.mockImplementation(async () => withAttempt({ attempts: [attempt({ sequenceId: null })] }));
    setDb({ due: [row({ kind, sequenceId: null, stepIndex: null, anchorMessageId: null, reason: "motivo" })] });
    await processAgendaV2(NOW);
    expect(mocks.generate).toHaveBeenCalled();
    expect(mocks.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: AGAIN }));
  });

  it("passo com texto configurado sai mesmo sem fato novo", async () => {
    const steps = [SEQ.steps[0], { after: 120, message: "Texto configurado do passo." }];
    setDb({ due: [second()] }, { ...CONFIG, followUpSequences: [{ ...SEQ, steps }] });
    await processAgendaV2(NOW);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: "Texto configurado do passo." }));
  });

  it("sem resume, a segunda tentativa sai como hoje", async () => {
    mocks.generate.mockImplementation(async () => ({ text: AGAIN }));
    setDb({ due: [second()], resumeAgents: [], offAnchor: [] }, { ...CONFIG, resume: { enabled: false } });
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    expect(mocks.facts).not.toHaveBeenCalled();
  });
});

describe("bloqueios e reconferência", () => {
  it.each([
    ["1.7/C retorno pendente", { scheduled: true }, "scheduled_pending"],
    ["1.5/K dúvida aberta", { open_question: true }, "question_open"],
    ["T3/E pessoa responsável", { assigned_to_id: "u-9", assigned_to_type: "HUMAN" }, "with_team"],
    ["E conversa na fila", { assigned_to_id: null, assigned_to_type: null, owner: "pessoa" }, "with_team"],
  ])("%s: não envia", async (_n, over, outcome) => {
    setDb({ resumeState: [state(over)] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome });
    expect(logged()).toMatchObject({ rowId: "row-1", outcome });
  });

  it("5.3/B sinal com hold bloqueia; sinal allow não", async () => {
    mocks.signal.mockImplementation(async () => ({ followUp: "hold" }));
    await processAgendaV2(NOW);
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "signal_hold" });
    mocks.claims.clear();
    mocks.signal.mockImplementation(async () => ({ followUp: "allow" }));
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });

  it("T1/J pessoa escreve durante a redação: não envia", async () => {
    let wrote = false;
    setDb({ conv: () => [conv(wrote ? { last_inbound_at: ago(1000) } : {})] });
    mocks.generate.mockImplementation(async () => {
      wrote = true;
      return { text: JSON.stringify({ enviar: true, motivo: "x", mensagem: "Podemos seguir?" }) };
    });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "client_replied" });
  });

  it("T1/F envio abortado no último instante vira client_replied, não FAILED", async () => {
    mocks.sendText.mockResolvedValueOnce({ sent: false, reason: "superseded" });
    await processAgendaV2(NOW);
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "client_replied" });
    expect(mocks.sendText.mock.calls[0][0].humanBehavior).toHaveProperty("abortIf");
  });

  it("T5/F turno em andamento: adia, sem enviar nem cancelar", async () => {
    setDb({ turns: [{ n: 1 }] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toBeNull();
    expect(mocks.exec.some((e) => e.sql.includes(`"status" = 'PENDING', "dueAt" = $2`) && (e.params[1] as Date).getTime() === NOW.getTime() + 120_000)).toBe(true);
  });

  it("T7/F a mesma linha processada duas vezes sai uma vez", async () => {
    await processAgendaV2(NOW);
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });

  it("3.2/E pessoa da equipe assumiu: retorno combinado vira tarefa", async () => {
    setDb({ due: [row({ kind: "scheduled", sequenceId: null })], resumeState: [state({ assigned_to_id: "u-9", assigned_to_type: "HUMAN" })] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "with_team" });
    expect(mocks.task).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/^Retorno combinado para na /) }));
  });

  it("3.2/E linha ainda não vencida vira tarefa já na passada em que a pessoa assume", async () => {
    setDb({ due: [], teamRows: [{ ...row({ kind: "scheduled" }), simpleConfig: CONFIG }] });
    await processAgendaV2(NOW);
    expect(mocks.task).toHaveBeenCalledTimes(1);
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "with_team" });
  });
});

describe("evento, dúvida respondida e desligamento", () => {
  const event = (over: Row = {}) => row({ kind: "event", sequenceId: null, stepIndex: null, anchorMessageId: null, reason: "etapa externa devolvida: falta um item", ...over });

  it("3.5/A evento vira mensagem, com o motivo entregue ao redator", async () => {
    setDb({ due: [event()] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    expect(String((mocks.generate.mock.calls[0][0] as { messages: Array<{ content: string }> }).messages[0].content)).toContain("falta um item");
    expect(mocks.logTurn).toHaveBeenCalledWith(expect.objectContaining({ prompt: "event_send" }));
  });

  it.each([
    ["writer_failed", () => writer("Veja em exemplo.com"), {}],
    ["send_failed", () => { mocks.sendText.mockResolvedValueOnce({ sent: false, reason: "x" }); }, {}],
    ["no_template", () => {}, { conv: [conv({ last_inbound_at: ago(30 * HOUR) })], config: { ...CONFIG, autoSend: { noTemplate: "skip" } } }],
  ])("A evento sem mensagem (%s) vira tarefa", async (outcome, arrange, over: Record<string, unknown>) => {
    const { config, ...db } = over;
    setDb({ due: [event()], ...db }, (config as Row) ?? CONFIG);
    arrange();
    await processAgendaV2(NOW);
    expect(mocks.task).toHaveBeenCalledTimes(1);
    expect(finished()).toMatchObject({ outcome });
  });

  it("1.5/K tarefa concluída com comentário cria um evento com pergunta e resposta; sem comentário só libera", async () => {
    const task = { task_id: "t-1", title: "Dúvida sem resposta: atende no fim de semana?", answer: "Sim, aos sábados.", deal_id: "deal-1", conversation_id: "conv-1", contact_id: "ct-1", organization_id: "org-1", agent_id: "agent-1", agent_user_id: "ai-1", simple_config: CONFIG, last_inbound_at: ago(2 * HOUR) };
    setDb({ due: [], questions: [task, { ...task, task_id: "t-2", answer: null }] });
    await processAgendaV2(NOW);
    expect(mocks.createEvent).toHaveBeenCalledTimes(1);
    expect(mocks.createEvent).toHaveBeenCalledWith(expect.objectContaining({
      key: "evt:question:t-1",
      reason: expect.stringContaining("atende no fim de semana?"),
      resumeContext: "Resposta da equipe: Sim, aos sábados.",
    }));
  });

  it("F desligar: com resume.enabled falso o evento pendente é cancelado como agent_off", async () => {
    setDb({ due: [event()], resumeAgents: [] }, { ...CONFIG, resume: { enabled: false } });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "agent_off" });
  });
});

describe("fora das 24 h", () => {
  const outside = { conv: [conv({ last_inbound_at: ago(30 * HOUR) })] };

  it("2.5/I com modelo aprovado: um envio; com modelo já enviado no silêncio: nada", async () => {
    setDb(outside);
    await processAgendaV2(NOW);
    expect(mocks.sendTemplate).toHaveBeenCalledTimes(1);
    expect(mocks.sendText).not.toHaveBeenCalled();
    mocks.claims.clear();
    mocks.sendTemplate.mockClear();
    setDb({ ...outside, templatesSent: [{ n: 1 }] });
    await processAgendaV2(NOW);
    expect(mocks.sendTemplate).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "template_already_sent" });
  });

  it("2.4/I sem modelo: uma tarefa", async () => {
    setDb(outside, { ...CONFIG, autoSend: {} });
    await processAgendaV2(NOW);
    expect(mocks.task).toHaveBeenCalledTimes(1);
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "no_template" });
  });
});

describe("planejamento e mudança de etapa", () => {
  const candidate = (over: Row = {}) => ({
    conversation_id: "conv-1", organization_id: "org-1", contact_id: "ct-1", agent_user_id: "ai-1", agent_config_id: "agent-1", simple_config: CONFIG,
    last_inbound_at: ago(HOUR), last_out_id: "auto-doc", last_out_at: ago(HOUR / 2), deal_id: "deal-1", deal_stage_id: "st-1", stage_name: null, pipeline_name: null, ...over,
  });
  const inserted = () => mocks.exec.filter((e) => e.sql.includes(`INSERT INTO "ai_v2_scheduled_sends"`));
  const planning = { planAgents: [{ userId: "ai-1", organizationId: "org-1", sequences: "a" }], anchorCandidates: [candidate()] };

  it("1.3/H âncora de automação abre a régua só para agente com resume", async () => {
    setDb(planning);
    expect(await planFollowUpsV2(NOW)).toBe(1);
    expect(inserted()[0].params).toContain("auto-doc");
    mocks.exec.length = 0;
    resetAgendaPlanStateForTest();
    setDb({ ...planning, resumeAgents: [] });
    expect(await planFollowUpsV2(NOW)).toBe(0);
    expect(inserted()).toHaveLength(0);
  });

  it.each([
    ["adiou antes e voltou a conversar: régua normal", "nenhuma", 10],
    ["adiou no último turno: uma tentativa no prazo maior", "adiamento", 3 * 24 * 60],
  ])("1.6 %s", async (_n, saida, afterMin) => {
    const config = { ...CONFIG, resume: { enabled: true, afterSpaceMinutes: 3 * 24 * 60 } };
    setDb({ ...planning, anchorCandidates: [candidate({ simple_config: config })], resumeState: [state({ vars: { gateway: { postponed: true, read: { saida } } } })] }, config);
    expect(await planFollowUpsV2(NOW)).toBe(1);
    const anchorAt = (candidate().last_out_at as Date).getTime();
    const dueAt = inserted()[0].params[12] as Date;
    // O planejamento pode empurrar o horário para frente (janela, agora); o que difere é o prazo.
    if (saida === "adiamento") expect(dueAt.getTime()).toBeGreaterThanOrEqual(anchorAt + afterMin * 60_000);
    else expect(dueAt.getTime()).toBeLessThan(anchorAt + DAY);
  });

  it.each([
    ["1.7/C retorno pendente", { resumeState: [state({ scheduled: true })] }],
    ["1.5/K dúvida aberta", { resumeState: [state({ open_question: true })] }],
    ["2.6 só ruído", { noise: [{ content: "https://exemplo.com", messageType: "text" }] }],
  ])("%s: não planeja", async (_n, over) => {
    setDb({ ...planning, ...over });
    expect(await planFollowUpsV2(NOW)).toBe(0);
    expect(inserted()).toHaveLength(0);
  });

  it("T2/G etapa mudou: o passo antigo é cancelado na passada, salvo se a régua cobre a etapa nova", async () => {
    const stale = (stage_id: string) => ({ id: "row-9", sequence_id: "seq-1", simple_config: CONFIG, stage_id, stage_name: null, pipeline_name: null });
    setDb({ due: [], staleStage: [stale("st-2")] });
    await processAgendaV2(NOW);
    expect(mocks.exec.filter((e) => e.sql.includes(`"outcome" = 'stage_changed'`)).map((e) => e.params[0])).toEqual(["row-9"]);
    mocks.exec.length = 0;
    setDb({ due: [], staleStage: [stale("st-1")] });
    await processAgendaV2(NOW);
    expect(mocks.exec.some((e) => e.sql.includes(`"outcome" = 'stage_changed'`))).toBe(false);
  });
});

// ───────────────────────── correções da auditoria ─────────────────────────

const eventRow = (over: Row = {}) => row({ kind: "event", sequenceId: null, stepIndex: null, anchorMessageId: null, anchorAt: null, reason: "etapa externa devolvida", ...over });
const exit = (kind: "farewell" | "space", at: Date) => [{ owner: "agente", stage: "active", closeReason: null, gw_exit: { kind, at: at.toISOString(), inboundAt: at.toISOString() } }];
/** Escreve a mensagem e, no meio da redação, muda o que está no banco. */
const writerThen = (change: () => void) => mocks.generate.mockImplementation(async () => {
  change();
  return { text: JSON.stringify({ enviar: true, motivo: "x", mensagem: "Podemos seguir?" }) };
});
const promised = (over: Row = {}) => row({ kind: "scheduled", sequenceId: null, stepIndex: null, reason: "combinado", createdAt: ago(20 * HOUR), ...over });
const wroteAfter = { conv: [conv({ last_inbound_at: ago(2 * HOUR) })], inbound: [{ content: "já resolvi com outro", createdAt: ago(2 * HOUR) }] };

describe("D1 retorno combinado depois de recusa", () => {
  it.each([["redator aprovado", "Podemos seguir?"], ["redator reprovado", "Veja em exemplo.com"]])(
    "D1 retorno combinado não sai depois que a pessoa se despediu (%s)", async (_n, text) => {
      setDb({ due: [promised()], ...wroteAfter, state: exit("farewell", ago(2 * HOUR)) });
      writer(text);
      await processAgendaV2(NOW);
      expect(mocks.sendText).not.toHaveBeenCalled();
      expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "client_departed" });
    });

  it("D1 retorno combinado no mesmo turno da despedida continua de pé", async () => {
    setDb({ due: [promised()], conv: [conv({ last_inbound_at: ago(21 * HOUR) })], state: exit("farewell", ago(21 * HOUR)) });
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });

  it("D1 pessoa escreveu depois do agendamento: falha do redator não cai no texto fixo", async () => {
    setDb({ due: [promised()], ...wroteAfter });
    writer("Veja em exemplo.com");
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "writer_failed" });
  });
});

describe("D1b retorno combinado que não sai para quem voltou a escrever", () => {
  const failing = () => writer("Veja em exemplo.com");

  it.each([["writer_failed", failing], ["no_news", () => writer("", false)]])(
    "D1b %s: vira tarefa com o quando e o motivo", async (outcome, arrange) => {
      setDb({ due: [promised()], ...wroteAfter });
      arrange();
      await processAgendaV2(NOW);
      expect(mocks.sendText).not.toHaveBeenCalled();
      expect(finished()).toMatchObject({ status: "SKIPPED", outcome });
      expect(mocks.task).toHaveBeenCalledTimes(1);
      expect(mocks.task).toHaveBeenCalledWith(expect.objectContaining({
        title: expect.stringMatching(/^Retorno combinado para na /), content: expect.stringContaining("combinado"),
      }));
    });

  it.each([
    ["client_departed", () => setDb({ due: [promised()], ...wroteAfter, state: exit("farewell", ago(2 * HOUR)) })],
    ["opt_out", () => { setDb({ due: [promised()], ...wroteAfter }); mocks.stop.mockImplementation(async () => "stopped"); }],
    ["deal_closed", () => setDb({ due: [promised()], ...wroteAfter, deal: [{ status: "LOST", stageId: "st-1" }] })],
    ["client_replied", () => setDb({ due: [promised()], conv: [conv({ last_inbound_at: ago(HOUR / 6) })], inbound: [{ content: "ainda quero saber o valor", createdAt: ago(HOUR / 6) }] })],
  ])("D1b exceção %s: sem envio e sem tarefa", async (outcome, arrange) => {
    arrange();
    failing();
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome });
    expect(mocks.task).not.toHaveBeenCalled();
  });

  it("D1b pessoa volta a escrever durante a redação que falha: client_replied, sem tarefa", async () => {
    let wrote = false;
    setDb({ due: [promised()], conv: () => [conv({ last_inbound_at: ago(wrote ? 1000 : 2 * HOUR) })], inbound: wroteAfter.inbound });
    mocks.generate.mockImplementation(async () => { wrote = true; return { text: "fora do formato" }; });
    await processAgendaV2(NOW);
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "client_replied" });
    expect(mocks.task).not.toHaveBeenCalled();
  });
});

describe("D2 evento com marca de saída ativa", () => {
  it.each(["farewell", "space"] as const)("D2 marca %s: nenhum envio e tarefa para a equipe", async (kind) => {
    setDb({ due: [eventRow()], state: exit(kind, ago(3 * HOUR)) });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.task).toHaveBeenCalledTimes(1);
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "client_departed" });
  });
});

describe("D4 e D5 evento que não vira mensagem", () => {
  const taskContent = () => mocks.task.mock.calls[0][0] as { content: string; appendIfOpen?: boolean };

  it("D4 o motivo vai para a tarefa, com pedido de acrescentar à que já está aberta (também na saída sem modelo)", async () => {
    setDb({ due: [eventRow({ reason: "motivo novo" })], conv: [conv({ last_inbound_at: ago(30 * HOUR) })] }, { ...CONFIG, autoSend: {} });
    await processAgendaV2(NOW);
    expect(taskContent()).toMatchObject({ appendIfOpen: true });
    expect(taskContent().content).toContain("motivo novo");
  });

  it.each([
    ["channel", { conv: [conv({ channel: "outro", provider: null })] }],
    ["conversation_closed", { conv: [conv({ status: "RESOLVED" })] }],
    ["other_agent", { conv: [conv({ assigned_to_id: "ai-9" })] }],
    ["not_allowed", { agent: [{ active: true, userId: "ai-1", simpleConfig: { ...CONFIG, allowedPhoneNumbers: ["5500000000000"] } }] }],
  ])("D5 %s: evento vira tarefa", async (outcome, over) => {
    setDb({ due: [eventRow()], ...over });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.task).toHaveBeenCalledTimes(1);
    expect(finished()).toMatchObject({ outcome });
  });

  it("D5 no_news: evento vira tarefa", async () => {
    setDb({ due: [eventRow()] });
    writer("", false);
    await processAgendaV2(NOW);
    expect(mocks.task).toHaveBeenCalledTimes(1);
    expect(finished()).toMatchObject({ status: "SKIPPED", outcome: "no_news" });
  });

  it("D5 exceção no despacho: FAILED e tarefa", async () => {
    setDb({ due: [eventRow()] });
    mocks.sendText.mockRejectedValueOnce(new Error("falha"));
    await processAgendaV2(NOW);
    expect(finished()).toMatchObject({ status: "FAILED", outcome: "send_failed" });
    expect(mocks.task).toHaveBeenCalledTimes(1);
  });

  it("D5 envio interrompido no meio: tarefa pedindo conferência", async () => {
    setDb({ due: [], staleEvents: [eventRow()] });
    await processAgendaV2(NOW);
    expect(mocks.task).toHaveBeenCalledTimes(1);
    expect(taskContent().content).toContain("interrompido");
  });

  it("D5 retido pelo bloqueio de envio além da validade: tarefa", async () => {
    setDb({ due: [eventRow({ lastError: `proactive_hold_since=${ago(60 * DAY).toISOString()}` })] });
    await processAgendaV2(NOW);
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "proactive_hold_expired" });
    expect(mocks.task).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["client_replied", { inbound: [{ content: "e aí", createdAt: ago(HOUR / 2) }] }],
    ["opt_out", { inbound: [{ content: "pare de me mandar mensagem", createdAt: ago(2 * HOUR) }] }],
    ["deal_closed", { deal: [{ status: "WON", stageId: "st-1" }] }],
  ])("[A] D5 evento cancelado (%s): sem envio e sem tarefa", async (outcome, over) => {
    if (outcome === "opt_out") mocks.stop.mockImplementation(async () => "stopped");
    setDb({ due: [eventRow()], ...over });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.task).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome });
  });
});

describe("D6 fim da régua com resposta no meio do envio", () => {
  it.each(["close", "handoff"])("D6 ação %s não executa e a linha fica client_replied", async (action) => {
    const config = { ...CONFIG, followUpSequences: [{ ...SEQ, onEnd: { action, message: "Até mais." } }] };
    let wrote = false;
    setDb({ due: [row({ stepIndex: 2 })], conv: () => [conv(wrote ? { last_inbound_at: ago(1000) } : {})] }, config);
    mocks.sendText.mockImplementation(async () => { wrote = true; return { sent: false, reason: "superseded" }; });
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    expect(mocks.close).not.toHaveBeenCalled();
    expect(mocks.handoff).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "client_replied" });
  });
});

describe("D8 dado pessoal no que vai para o modelo", () => {
  it("D8 documento e senha saem mascarados do redator e do conferente", async () => {
    const doc = "123.456.789-09";
    mocks.facts.mockImplementation(async () => facts({
      messages: [message({ id: "in-1", direction: "in", authorType: "contact", aiAgentUserId: null, content: `meu cpf ${doc} e senha: Abc12345`, createdAt: ago(3 * HOUR) })],
    }));
    setDb({ due: [eventRow({ reason: `conferir o documento ${doc}` })] });
    writer("A equipe vai te retornar.");
    await processAgendaV2(NOW);
    const prompts = mocks.generate.mock.calls.map((c) => String((c[0] as { messages: Array<{ content: string }> }).messages[0].content));
    expect(prompts).toHaveLength(2);
    for (const p of prompts) {
      expect(p).not.toContain(doc);
      expect(p).not.toContain("Abc12345");
    }
  });
});

describe("D11 registro do turno", () => {
  it("D11 o motivo livre do redator não é gravado", async () => {
    mocks.generate.mockImplementation(async () => ({ text: JSON.stringify({ enviar: false, motivo: "texto livre sobre a vida da pessoa", mensagem: "" }) }));
    await processAgendaV2(NOW);
    expect(logged()).toMatchObject({ outcome: "no_news", code: "offer_seen" });
    expect(JSON.stringify(mocks.logTurn.mock.calls)).not.toContain("texto livre");
  });
});

describe("D12 negócio muda durante a redação", () => {
  it.each([
    ["deal_closed", { status: "WON", stageId: "st-1" }],
    ["deal_closed", { status: "LOST", stageId: "st-1" }],
    ["stage_changed", { status: "OPEN", stageId: "st-9" }],
  ])("D12 %s na reconferência: não envia", async (outcome, after) => {
    let changed = false;
    setDb({ deal: () => [changed ? after : { status: "OPEN", stageId: "st-1" }], stageNow: [{ stage_id: after.stageId, stage_name: null, pipeline_name: null }] });
    writerThen(() => { changed = true; });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome });
  });
});

describe("D13 desligar a chave", () => {
  const off = { ...CONFIG, resume: { enabled: false } };

  it("D13 passo ancorado em mensagem automática é cancelado como agent_off", async () => {
    setDb({ resumeAgents: [], offAnchor: [{ hit: 1 }] }, off);
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "agent_off" });
  });

  it("D13 passo ancorado em mensagem do agente segue como antes", async () => {
    setDb({ resumeAgents: [], offAnchor: [] }, off);
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });
});

describe("N1 evento logo depois de uma automação", () => {
  it("N1 evento é adiado até o espaço mínimo contado da automação, não cancelado", async () => {
    setDb({ due: [eventRow()], conv: [conv({ last_inbound_at: ago(HOUR / 12) })], automationAt: [{ last_at: ago(60_000), next_at: null }] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toBeNull();
    expect(mocks.exec.some((e) => e.sql.includes(`"status" = 'PENDING', "dueAt" = $2`) && (e.params[1] as Date).getTime() === NOW.getTime() + 9 * 60_000)).toBe(true);
  });
});

describe("espaço do evento depois de automação", () => {
  const MIN = 60_000;
  const slow = (over: Row = {}) => ({ ...CONFIG, autoSend: { ...CONFIG.autoSend, minGapMinutes: 120 }, ...over });
  const rescheduledIn = () => {
    const e = mocks.exec.find((x) => x.sql.includes(`"status" = 'PENDING', "dueAt" = $2`));
    return e ? ((e.params[1] as Date).getTime() - NOW.getTime()) / MIN : null;
  };
  const after = (min: number) => ({ automationAt: [{ last_at: ago(min * MIN), next_at: null }] });

  it("sem o campo: o evento sai 10 min depois da automação, não 120, e o adiamento vai para o log", async () => {
    setDb({ due: [eventRow()], ...after(2) }, slow());
    await processAgendaV2(NOW);
    expect(rescheduledIn()).toBe(8);
    expect(mocks.info).toHaveBeenCalledWith(
      { kind: "event", conv: "conv-1", why: "automation_gap", at: new Date(NOW.getTime() + 8 * MIN).toISOString() },
      "[ai-v2 agenda] adiado",
    );
  });

  it("com resume.eventGapMinutes = 1: sai 1 min depois", async () => {
    setDb({ due: [eventRow()], ...after(0) }, slow({ resume: { enabled: true, eventGapMinutes: 1 } }));
    await processAgendaV2(NOW);
    expect(rescheduledIn()).toBe(1);
  });

  it("envio recente da própria agenda segura o evento só pelo espaço do evento", async () => {
    setDb({ due: [eventRow()], sent24h: [{ n: 1, last_at: ago(11 * MIN) }] }, slow());
    await processAgendaV2(NOW);
    expect(rescheduledIn()).toBeNull();
    expect(mocks.sendText).toHaveBeenCalled();
  });

  it("menor que 10 em autoSend.minGapMinutes continua valendo para o evento", async () => {
    setDb({ due: [eventRow()], ...after(1) }, { ...CONFIG, autoSend: { ...CONFIG.autoSend, minGapMinutes: 3 } });
    await processAgendaV2(NOW);
    expect(rescheduledIn()).toBe(2);
  });

  it("a régua continua respeitando os 120 min, mesmo com o campo do evento", async () => {
    setDb({ ...after(2) }, slow({ resume: { enabled: true, eventGapMinutes: 1 } }));
    await processAgendaV2(NOW);
    expect(rescheduledIn()).toBe(118);
  });
});

describe("lacunas de evidência", () => {
  const stopped = () => finished() as { status: string; outcome: string };

  it("[D] pedido de parar que chega durante a redação: não envia", async () => {
    writerThen(() => mocks.stop.mockImplementation(async () => "stopped"));
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(stopped()).toMatchObject({ status: "CANCELLED", outcome: "opt_out" });
  });

  it("[E] equipe fala durante a redação: não envia", async () => {
    let n = 0;
    setDb({ human: () => [{ n }] });
    writerThen(() => { n = 1; });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(stopped()).toMatchObject({ outcome: "human" });
  });

  it("[E] equipe assume durante a redação: não envia", async () => {
    let over: Row = {};
    setDb({ resumeState: () => [state(over)] });
    writerThen(() => { over = { assigned_to_id: "u-9", assigned_to_type: "HUMAN" }; });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(stopped()).toMatchObject({ outcome: "with_team" });
  });

  it("[F] turno que começa durante a redação: adia sem enviar", async () => {
    let n = 0;
    setDb({ turns: () => [{ n }] });
    writerThen(() => { n = 1; });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toBeNull();
  });

  it("[F] abortIf: falso sem mudança; verdadeiro com resposta, pedido de parar ou turno", async () => {
    let turns = 0;
    let wrote = false;
    setDb({ turns: () => [{ n: turns }], conv: () => [conv(wrote ? { last_inbound_at: ago(1000) } : {})] });
    const seen: boolean[] = [];
    mocks.sendText.mockImplementation(async (a: Row) => {
      const abortIf = (a.humanBehavior as { abortIf: () => Promise<boolean> }).abortIf;
      seen.push(await abortIf());
      wrote = true; seen.push(await abortIf()); wrote = false;
      mocks.stop.mockImplementation(async () => "stopped"); seen.push(await abortIf()); mocks.stop.mockImplementation(async () => "free");
      turns = 1; seen.push(await abortIf()); turns = 0;
      return { sent: true };
    });
    await processAgendaV2(NOW);
    expect(seen).toEqual([false, true, true, true]);
  });

  it.each([
    ["cobre a etapa nova: envia", ["st-1", "st-2"], 1],
    ["não cobre a etapa nova: não envia", ["st-1"], 0],
  ])("[G] régua que %s no disparo", async (_n, dealStages, sends) => {
    const config = { ...CONFIG, followUpSequences: [{ ...SEQ, dealStages }] };
    setDb({ deal: [{ status: "OPEN", stageId: "st-2" }], stageNow: [{ stage_id: "st-2", stage_name: null, pipeline_name: null }] }, config);
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(sends);
    if (!sends) expect(finished()).toMatchObject({ outcome: "stage_changed" });
  });

  it.each([
    ["a tentativa no prazo maior passa pela marca de espaço", 3 * HOUR, 1],
    ["passo comum com a marca não sai", HOUR, 0],
  ])("[C] pediu tempo: %s", async (_n, anchorAgo, sends) => {
    const config = { ...CONFIG, resume: { enabled: true, afterSpaceMinutes: 120 } };
    setDb({ due: [row({ anchorAt: ago(anchorAgo) })], state: exit("space", ago(3 * HOUR)), resumeState: [state({ vars: { gateway: { exit: exit("space", ago(3 * HOUR))[0].gw_exit } } })] }, config);
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(sends);
  });
});

describe("D7 âncora de automação com falha", () => {
  it("D7 falha só na consulta da âncora não derruba o planejamento dos demais", async () => {
    const own = {
      conversation_id: "conv-1", organization_id: "org-1", contact_id: "ct-1", agent_user_id: "ai-1", agent_config_id: "agent-1", simple_config: { ...CONFIG, resume: { enabled: false } },
      last_inbound_at: ago(HOUR), last_out_id: "out-1", last_out_at: ago(HOUR / 2), deal_id: "deal-1", deal_stage_id: "st-1", stage_name: null, pipeline_name: null,
    };
    setDb({ planAgents: [{ userId: "ai-1", organizationId: "org-1", sequences: "a" }], candidates: [own], anchorCandidates: () => { throw new Error("consulta"); } });
    expect(await planFollowUpsV2(NOW)).toBe(1);
  });
});

describe("fila de distribuição com a chave ligada", () => {
  const inQueue = { resumeState: [state({ assigned_to_id: null, assigned_to_type: null, queued: true })], conv: [conv({ assigned_to_id: null, assigned_to_type: null })] };

  it("lembrete não é planejado nem sai", async () => {
    const candidate = { conversation_id: "conv-1", organization_id: "org-1", contact_id: "ct-1", agent_user_id: "ai-1", agent_config_id: "agent-1", simple_config: CONFIG, last_inbound_at: ago(HOUR), last_out_id: "out-1", last_out_at: ago(HOUR / 2), deal_id: "deal-1", deal_stage_id: "st-1", stage_name: null, pipeline_name: null };
    setDb({ ...inQueue, planAgents: [{ userId: "ai-1", organizationId: "org-1", sequences: "a" }], candidates: [candidate] });
    expect(await planFollowUpsV2(NOW)).toBe(0);
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toMatchObject({ status: "CANCELLED", outcome: "with_team" });
    expect(mocks.task).not.toHaveBeenCalled();
  });

  // Decisão aprovada (B.vi): a fila bloqueia só a régua; evento e retorno são do agente e saem.
  it.each([["evento", "event"], ["retorno combinado", "scheduled"]])("%s sai mesmo na fila", async (_n, kind) => {
    setDb({ ...inQueue, due: [row({ kind, sequenceId: null, stepIndex: null, anchorMessageId: null, reason: "motivo" })] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });

  it("evento na fila que não vira mensagem gera tarefa", async () => {
    setDb({ ...inQueue, due: [row({ kind: "event", sequenceId: null, stepIndex: null, anchorMessageId: null, reason: "motivo" })] });
    writer("", false);
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.task).toHaveBeenCalledTimes(1);
  });
});

/** Erro de leitura na reconferência: nada sai, a linha volta a PENDING para a próxima tentativa. */
describe("reconferência com leitura que falha", () => {
  const retried = () => mocks.exec.filter((e) => e.sql.includes(`"status" = 'PENDING', "dueAt" = $2, "lastError" = $3`)).map((e) => (e.params[1] as Date).getTime());
  const boom = () => { throw new Error("banco indisponível"); };
  const breaks: Array<[string, () => void]> = [
    ["etiqueta de parar", () => mocks.stop.mockImplementation(async () => "unknown")],
    ["turno em andamento", () => { mocks.db.turns = boom; }],
    ["conversa", () => { mocks.db.conv = boom; }],
  ];

  it.each(breaks)("%s ilegível depois da redação: adia, sem enviar nem falhar", async (_n, brk) => {
    writerThen(brk);
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finished()).toBeNull();
    expect(retried()).toEqual([NOW.getTime() + 120_000]);
  });

  it.each(breaks)("%s ilegível no último instante (abortIf): o envio é abortado e a linha adiada", async (_n, brk) => {
    let aborted: boolean | null = null;
    // Como o envio real: `abortIf` verdadeiro devolve `superseded`.
    mocks.sendText.mockImplementation(async (a: Row) => {
      brk();
      aborted = await (a.humanBehavior as { abortIf: () => Promise<boolean> }).abortIf();
      return aborted ? { sent: false, reason: "superseded" } : { sent: true };
    });
    await processAgendaV2(NOW);
    expect(aborted).toBe(true);
    expect(finished()).toBeNull();
    expect(retried()).toEqual([NOW.getTime() + 120_000]);
  });

  it("falha passageira só no abortIf: adia em vez de cancelar como resposta da pessoa", async () => {
    mocks.sendText.mockImplementation(async (a: Row) => {
      mocks.stop.mockImplementationOnce(async () => "unknown");
      return (await (a.humanBehavior as { abortIf: () => Promise<boolean> }).abortIf()) ? { sent: false, reason: "superseded" } : { sent: true };
    });
    await processAgendaV2(NOW);
    expect(finished()).toBeNull();
    expect(retried()).toHaveLength(1);
  });

  it("fim da régua com leitura que falha: a ação não executa e a linha espera", async () => {
    setDb({ due: [row({ stepIndex: 2 })] }, { ...CONFIG, followUpSequences: [{ ...SEQ, onEnd: { action: "close", message: "Até mais." } }] });
    mocks.sendText.mockImplementation(async (a: Row) => {
      mocks.stop.mockImplementation(async () => "unknown");
      return (await (a.humanBehavior as { abortIf: () => Promise<boolean> }).abortIf()) ? { sent: false, reason: "superseded" } : { sent: true };
    });
    await processAgendaV2(NOW);
    expect(mocks.close).not.toHaveBeenCalled();
    expect(finished()).toBeNull();
    expect(retried()).toHaveLength(1);
  });
});
