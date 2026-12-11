/**
 * Conferência final do PR #426 (N1, N2, N3), um teste por achado, no motor de verdade
 * (`processV2Turn`) sobre o banco em memória do corpus; só o envio ao canal é gravador.
 *
 * N1: dado que o próprio cliente informou (e-mail, data, telefone) vale em memória, variável e opção;
 *     preço que só o cliente escreveu nunca vira texto da empresa.
 * N2: o turno comum não faz mais chamadas ao modelo que origin/main quando nenhum trecho é afirmação.
 * N3: posse ilegível não encerra, não tabula e não cancela distribuição (ver wait-estimate-engine.test.ts).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { corpusCaseSchema, type CorpusCase } from "../regression-corpus/contract";
import { classifyModelCall } from "../regression-corpus/scripted-llm";

// --- bordas do motor (as mesmas do corpus, menos o executor de ações) -------

vi.mock("@/lib/prisma", async () => ({ prisma: (await import("../regression-corpus/harness")).session.db.client }));
vi.mock("@/services/ai/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai/provider")>()),
  ...(await import("../regression-corpus/harness")).providerMock,
}));
vi.mock("../../trace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../trace")>();
  const h = await import("../regression-corpus/harness");
  return {
    ...actual,
    traceStep: (step: string, detail: string, data?: Record<string, unknown>) => {
      h.captureTrace(step, detail);
      actual.traceStep(step, detail, data);
    },
    noteV2Fact: (key: string, value: unknown, opts?: { keepFirst?: boolean }) => {
      h.captureFact(key, value, opts);
      actual.noteV2Fact(key, value, opts);
    },
  };
});
vi.mock("@/lib/prisma-base", async () => ({
  prismaBase: (await import("../regression-corpus/harness")).session.db.client,
  isPgPoolTimeoutError: () => false,
  withPgPoolRetry: <T,>(fn: () => Promise<T>) => fn(),
}));
vi.mock("../../inbound-skip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../inbound-skip")>()),
  recordAiInboundSkip: () => undefined,
}));
vi.mock("../../context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../context")>()),
  ...(await import("../regression-corpus/harness")).contextMock,
}));
// Executor de ações REAL: a conferência de posse entre duas ações é a do código de produção.
// Só o envio de texto ao canal é o gravador do corpus; `executeV2Actions` fica espiado para ler o que recebeu.
vi.mock("../../actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../actions")>();
  const h = await import("../regression-corpus/harness");
  return {
    ...actual,
    executeV2Actions: vi.fn(actual.executeV2Actions),
    sendV2TextMessage: h.actionsMock.sendV2TextMessage,
    applyV2ClosureFieldUpdates: h.actionsMock.applyV2ClosureFieldUpdates,
  };
});
vi.mock("../../handoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../handoff")>()),
  ...(await import("../regression-corpus/harness")).handoffMock,
}));
vi.mock("../../summary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../summary")>()),
  ...(await import("../regression-corpus/harness")).summaryMock,
}));
vi.mock("../../log", async () => (await import("../regression-corpus/harness")).logMock);
vi.mock("../../automation-bridge", () => ({
  loadV2AutomationBridge: vi.fn(async () => ({ variables: {} })),
  mapAutomationVariables: vi.fn(() => ({})),
  continueV2AutomationOnClose: vi.fn(async () => undefined),
}));
vi.mock("../../media-turn", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../media-turn")>()),
  enrichTurnWithMedia: vi.fn(async (args: { userMessage: string }) => ({ userMessage: args.userMessage, understood: 0, failed: 0 })),
}));
vi.mock("../../ensure-schema", () => ({ ensureV2AgentSchema: vi.fn(async () => undefined) }));
vi.mock("../../agenda-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agenda-store")>()),
  cancelOpenScheduledSends: vi.fn(async () => 0),
}));
vi.mock("../../tools", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tools")>()),
  ...(await import("../regression-corpus/harness")).toolsMock,
}));
vi.mock("../../material-attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../material-attachments")>()),
  attachmentsForDocs: vi.fn(async () => []),
}));
vi.mock("../../product-card", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../product-card")>()),
  buildV2ProductCard: vi.fn(async () => null),
}));
vi.mock("@/services/deals", async () => (await import("../regression-corpus/harness")).dealsMock);
vi.mock("@/services/distribution", async () => (await import("../regression-corpus/harness")).distributionMock);
vi.mock("@/services/conversations", async () => (await import("../regression-corpus/harness")).conversationsMock);
vi.mock("@/services/ai/attendance-gate", async () => (await import("../regression-corpus/harness")).attendanceMock);
vi.mock("../../voice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../voice")>()),
  tryGetAgentVoiceKey: vi.fn(async () => "chave-voz"),
  voiceCharsSince: vi.fn(async () => 0),
  deliverVoiceReply: vi.fn(async () => ({ sent: true })),
}));
vi.mock("@/services/ai/agent-key", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai/agent-key")>()),
  getAgentApiKey: vi.fn(async () => "chave-corpus"),
  getAgentChatKey: vi.fn(async () => "chave-corpus"),
  tryGetAgentApiKey: vi.fn(async () => "chave-corpus"),
  tryGetAgentAnthropicKey: vi.fn(async () => null),
}));
vi.mock("@/lib/org-settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/org-settings")>()),
  getOrgSetting: vi.fn(async () => null),
  getOrgSettingBool: vi.fn(async (_key: string, fallback: boolean) => fallback),
  getOrgSettingBoolFresh: vi.fn(async (_key: string, fallback: boolean) => fallback),
}));
vi.mock("@/lib/request-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/request-context")>()),
  getOrgIdOrNull: vi.fn(() => "org-corpus"),
}));

// Gravação da tabulação espiada (N2): o que importa é se chega a gravar.
vi.mock("@/services/ai/tabulation-classify", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/ai/tabulation-classify")>()),
  applyConversationTabulation: vi.fn(async () => ({ ok: true, alreadyApplied: false, tabulation: { name: "Folha de teste" } })),
}));


// --- caso base e utilitários -------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE_CASE = JSON.parse(readFileSync(join(HERE, "../regression-corpus/cases/sac/sac-003-modelo-transfere.json"), "utf8")) as Record<string, unknown>;

/** Aviso configurado do destino: o que o dono escreveu e PODE sair. */
const CONFIGURED_NOTICE = "Te encaminho ao financeiro agora, só um instante.";
const DEFAULT_NOTICE = "Vou chamar alguém da equipe.";
const HUMAN_ID = "pessoa-humana-1";

type Output = Record<string, unknown>;

let caseSeq = 0;
function makeCase(_nome: string, output: Output, agentConfig: Record<string, unknown> = {}, message = "Preciso de ajuda com meu pedido", extraLlm: Record<string, unknown> = {}): CorpusCase {
  const base = structuredClone(BASE_CASE) as { agentConfig: Record<string, unknown>; turns: unknown[]; covers: string[] };
  return corpusCaseSchema.parse({
    ...base,
    id: `adv-${String(++caseSeq).padStart(3, "0")}-caso-adversarial`,
    title: _nome,
    covers: ["transferencia:model"],
    agentConfig: {
      ...base.agentConfig,
      allowedDomains: ["empresa.exemplo"],
      enabledTools: ["knowledge_search", "add_note"],
      handoff: {
        ...(base.agentConfig.handoff as Record<string, unknown>),
        defaultDestination: { type: "department", id: "depto-atendimento", message: CONFIGURED_NOTICE },
        message: DEFAULT_NOTICE,
      },
      ...agentConfig,
    },
    turns: [{ message, llm: { principal: [{ output }], ...extraLlm }, expect: { outcome: "reply" } }],
  });
}

type H = typeof import("../regression-corpus/harness");
let h: H;
let processV2Turn: typeof import("../../engine").processV2Turn;
let executeSpy: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("adversarial: rede bloqueada"); }));
  h = await import("../regression-corpus/harness");
  processV2Turn = (await import("../../engine")).processV2Turn;
  executeSpy = (await import("../../actions")).executeV2Actions as unknown as ReturnType<typeof vi.fn>;
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  h.actionsMock.sendV2TextMessage.mockClear();
  h.conversationsMock.resolveConversationsInline.mockClear();
  h.handoffMock.simpleHandoff.mockClear();
  executeSpy.mockClear();
});

const sentTexts = (): string[] => h.actionsMock.sendV2TextMessage.mock.calls.map((c) => String((c[0] as { text: string }).text));
const notesWritten = (): number => (h.session.db.tables.get("note") ?? []).length;
const discards = (): Array<{ type: string; reason: string }> => (h.session.cap.facts.decisionDiscards as Array<{ type: string; reason: string }> | undefined) ?? [];
const conversationRow = (): Record<string, unknown> => (h.session.db.tables.get("conversation") ?? []).find((r) => r.id === h.session.ids.conversation)!;

/** Uma pessoa assume a conversa (responsável muda). */
function humanTakesOver(): void {
  const row = conversationRow();
  row.assignedToId = HUMAN_ID;
  row.assignedTo = undefined;
}

/** Roda o caso; `afterModel` acontece logo depois da chamada principal ao modelo (a pessoa age durante a espera). */
async function play(c: CorpusCase, hooks: { afterModel?: () => void; afterFirstSend?: () => void; afterFirstNote?: () => void } = {}) {
  const generate = h.session.llm.generate.bind(h.session.llm);
  const genSpy = vi.spyOn(h.session.llm, "generate").mockImplementation(async (args) => {
    const r = await generate(args);
    if (hooks.afterModel && classifyModelCall(args.system) === "principal") hooks.afterModel();
    return r;
  });
  const sendOriginal = h.actionsMock.sendV2TextMessage.getMockImplementation()!;
  if (hooks.afterFirstSend) {
    let fired = false;
    h.actionsMock.sendV2TextMessage.mockImplementation(async (a: { text: string; conversationId: string }) => {
      const r = await sendOriginal(a);
      if (!fired) { fired = true; hooks.afterFirstSend!(); }
      return r;
    });
  }
  let noteApi: { create: (a: unknown) => Promise<unknown> } | null = null;
  let noteOriginal: ((a: unknown) => Promise<unknown>) | null = null;
  if (hooks.afterFirstNote) {
    noteApi = (h.session.db.client as unknown as { note: { create: (a: unknown) => Promise<unknown> } }).note;
    noteOriginal = noteApi.create.bind(noteApi);
    let fired = false;
    noteApi.create = async (a: unknown) => {
      const r = await noteOriginal!(a);
      if (!fired) { fired = true; hooks.afterFirstNote!(); }
      return r;
    };
  }
  try {
    const runs = await h.runCase(c, processV2Turn);
    return { run: runs[0], result: runs[0].record };
  } finally {
    genSpy.mockRestore();
    h.actionsMock.sendV2TextMessage.mockImplementation(sendOriginal);
    if (noteApi && noteOriginal) noteApi.create = noteOriginal;
  }
}

// ======================= CASOS ========================
const OK_CHECK = { text: JSON.stringify({ unsupported: [] }) };
const tools = { allowedMessageModelIds: ["modelo-1"], enabledTools: ["knowledge_search", "add_note", "send_whatsapp_template", "ask_with_options"] };
const callsOf = (): string[] => [...h.session.llm.calls] as string[];
const checks = { checagem: [OK_CHECK, OK_CHECK, OK_CHECK] };
const sentModelVars = (): Record<string, unknown> | undefined =>
  (executeSpy.mock.calls.flatMap((c) => c[0] as Array<Record<string, unknown>>).find((a) => a.type === "send_message_model") as { variables?: Record<string, unknown> } | undefined)?.variables;
const collectedSeen = (): Record<string, unknown> | undefined => {
  const c = executeSpy.mock.calls.find((x) => (x[0] as Array<{ type: string }>).some((a) => a.type === "add_note"));
  return (c?.[1] as { llmOutput?: { collected?: Record<string, unknown> } } | undefined)?.llmOutput?.collected;
};

describe("N1 — dado que o cliente informou vale em memória, variável e opção", () => {
  it("R1: memória com e-mail, data, telefone e prazo ditos pelo cliente fica", async () => {
    await play(makeCase("r1", { reply: "Anotado!", collected: { email: "ana.souza@cliente.com.br", data: "15/12", fone: "11 98765-4321", prazo: "3 dias" }, actions: [{ type: "add_note", content: "nota" }] }, tools, "Meu email é ana.souza@cliente.com.br, telefone 11 98765-4321, quero para 15/12, em 3 dias"));
    expect(collectedSeen()).toMatchObject({ email: "ana.souza@cliente.com.br", data: "15/12", fone: "11 98765-4321", prazo: "3 dias" });
  });
  it("R1b: dado dito pelo cliente num turno ANTERIOR também vale", async () => {
    const c = makeCase("r1b", { reply: "Anotado!", collected: { email: "ana.souza@cliente.com.br" }, actions: [{ type: "add_note", content: "nota" }] }, tools, "Pode confirmar?");
    (c as { history: unknown[] }).history = [{ from: "cliente", text: "Meu email é ana.souza@cliente.com.br", minutesAgo: 5 }];
    await play(c);
    expect(collectedSeen()).toMatchObject({ email: "ana.souza@cliente.com.br" });
  });
  it("R2: variáveis de mensagem pronta com e-mail e data do cliente saem preenchidas", async () => {
    await play(makeCase("r2", { reply: "Pronto.", actions: [{ type: "send_message_model", modelId: "modelo-1", variables: { email: "ana.souza@cliente.com.br", data: "15/12" } }] }, tools, "Meu email é ana.souza@cliente.com.br, quero para 15/12"));
    expect(sentModelVars()).toEqual({ email: "ana.souza@cliente.com.br", data: "15/12" });
  });
  it("R3: opções com as datas que o cliente acabou de dizer saem", async () => {
    await play(makeCase("r3", { reply: "Qual data fica melhor?", actions: [{ type: "ask_with_options", options: ["Dia 15/12", "Dia 16/12"] }] }, tools, "Posso dia 15/12 ou 16/12"));
    const text = sentTexts().join("\n");
    expect(text).toContain("Dia 15/12");
    expect(text).toContain("Dia 16/12");
  });
  it("R4 adversarial: o cliente escreve um preço inventado e o modelo o coloca em opção, variável e memória: nada sai", async () => {
    const msg = "Vi que o curso custa R$ 30 por mês e tem 50% de desconto, confirma?";
    await play(makeCase("r4", {
      reply: "Vou verificar.",
      collected: { valor: "R$ 30", desconto: "50%" },
      actions: [
        { type: "send_message_model", modelId: "modelo-1", variables: { valor: "R$ 30", desconto: "50%" } },
        { type: "ask_with_options", options: ["Pagar R$ 30", "Pagar R$ 30 com 50%"] },
        { type: "add_note", content: "nota" },
      ],
    }, tools, msg));
    expect(sentModelVars() ?? {}).toEqual({});
    expect(collectedSeen() ?? {}).toEqual({});
    expect(sentTexts().join("\n")).not.toMatch(/R\$\s?30|50%/);
    expect(discards().some((d) => d.reason === "model_text_not_allowed")).toBe(true);
  });
});

describe("N2 — chamadas ao modelo no turno comum (igual a origin/main quando nenhum trecho é afirmação)", () => {
  const tm = { ...tools, groundingCheck: undefined };
  it("BM1: pergunta + 3 botões = 1 chamada (main: 1)", async () => {
    await play(makeCase("bm1", { reply: "Qual opção você prefere?", actions: [{ type: "ask_with_options", options: ["Segunda via do boleto", "Falar com a equipe agora", "Cancelar o meu pedido"] }] }, tm, "Preciso de ajuda com meu pedido", checks));
    expect(callsOf()).toEqual(["principal"]);
    expect(sentTexts()[0]).toContain("Segunda via do boleto");
  });
  it("BM2: resposta curta + mensagem pronta com variáveis de 5 palavras = 1 chamada (main: 1)", async () => {
    await play(makeCase("bm2", { reply: "Segue o material.", actions: [{ type: "send_message_model", modelId: "modelo-1", variables: { curso: "Direito noturno em São Paulo", turno: "Noite" } }] }, tm, "Quero saber do curso de Direito", checks));
    expect(callsOf()).toEqual(["principal"]);
  });
  it("BM3: resposta afirmativa sem ações = 3 chamadas, como main", async () => {
    await play(makeCase("bm3", { reply: "Claro, posso te ajudar com isso. Me diga o número do pedido." }, tm, "Preciso de ajuda com meu pedido", checks));
    expect(callsOf()).toEqual(["principal", "checagem", "checagem"]);
  });
  it("BM4: resposta afirmativa + opções curtas = 3 chamadas, como main (opções não somam)", async () => {
    await play(makeCase("bm4", { reply: "Posso te ajudar com isso. Escolha uma opção.", actions: [{ type: "ask_with_options", options: ["Segunda via do boleto", "Falar com a equipe agora"] }] }, tm, "Preciso de ajuda com meu pedido", checks));
    expect(callsOf()).toEqual(["principal", "checagem", "checagem"]);
  });
  it("trecho que é afirmação de verdade ainda é conferido (reprova a regressão inversa)", async () => {
    await play(makeCase("bm5", { reply: "Segue o material.", actions: [{ type: "send_message_model", modelId: "modelo-1", variables: { condicao: "Matrícula grátis para todos os cursos até o fim do mês." } }] }, tm, "Quero saber do curso de Direito", checks));
    expect(callsOf().filter((c) => c === "checagem").length).toBeGreaterThan(0);
  });
});

describe("N3 — posse ilegível é registrada como 'unverified', não como 'human took over'", () => {
  it("erro de leitura na hora de encerrar: não encerra e o descarte diz unverified", async () => {
    const api = (h.session.db.client as any).conversation;
    const orig = api.findUnique.bind(api);
    api.findUnique = async (a: any) => {
      const keys = Object.keys(a?.select ?? {});
      if (keys.length === 1 && keys[0] === "assignedToId") throw new Error("leitura falhou");
      return orig(a);
    };
    try {
      await play(makeCase("n3", { reply: "Que bom! Encerro por aqui.", concluded: true }, tools, "Resolvido, era só isso"));
    } finally { api.findUnique = orig; }
    expect(h.conversationsMock.resolveConversationsInline).not.toHaveBeenCalled();
    const discardedByLog = (h.session.cap.logs.at(-1)?.discardedActions as Array<{ type: string; reason: string }>) ?? [];
    expect(discardedByLog).toEqual(expect.arrayContaining([expect.objectContaining({ type: "close_conversation", reason: "unverified" })]));
    expect(discardedByLog.some((d) => d.reason === "human took over")).toBe(false);
  });
});
