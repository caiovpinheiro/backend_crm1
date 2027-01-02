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
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { updateMany: async () => ({ count: 1 }) } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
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
    expect(logged()).toEqual({ rowId: "row-1", code: "offer_seen", attempt: 1, repliedToAgent: false, windowOpen: true, motivo: "há algo novo", outcome: "sent" });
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
