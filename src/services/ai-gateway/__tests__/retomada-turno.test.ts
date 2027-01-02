/**
 * Retomada com contexto no turno do gateway (`resume`). Modelo, banco, ações e envio simulados:
 * prova a montagem do prompt, as ferramentas e o estado gravado, não o juízo do modelo.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  sent: [] as string[], notes: [] as string[], actions: [] as any[], tasks: [] as any[], taskFails: false,
  state: {} as Record<string, any>, scheduled: null as null | { dueAt: Date; reason: string }, note: null as string | null, tags: [] as string[], templates: [] as any[],
  events: [] as any[], repliedAfter: false,
  systems: [] as string[], toolSpecs: [] as string[], results: [] as any[], calls: 0, checkpoints: [] as any[],
  main: (async () => "Certo.") as (tools: any, last: string) => Promise<any>,
  conf: (_m: string): string => "OK",
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: {
      findMany: async (q: any) => (q.where.isPrivate === true ? [] : [{ direction: "in", content: "oi", createdAt: new Date(1) }]),
      findFirst: async (q: any) => (h.repliedAfter && q.where.createdAt?.gt ? { id: "m", createdAt: new Date() } : null),
    },
    note: { findMany: async (q: any) => (q.where.OR && h.note ? [{ id: "n1", content: h.note, createdAt: new Date() }] : []) },
    contact: { findUnique: async () => ({ tags: h.tags.map((name) => ({ tag: { name } })), customFields: [] }) },
    deal: { findUnique: async () => null, findFirst: async () => null },
    aIV2ScheduledSend: { findMany: async (q: any) => (q.where.kind === "event" ? h.events : []), findFirst: async () => h.scheduled },
    whatsAppTemplateConfig: { findMany: async () => h.templates },
    tag: { upsert: async () => ({}) },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/money", async (orig) => ({ ...(await orig<object>()), orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }) }));
vi.mock("@/services/ai/agent-key", () => ({ getAgentApiKey: async () => "k", getAgentChatKey: async () => "k" }));
vi.mock("@/services/ai-v2/action-policy", () => ({ allowedFlowIdsFor: () => [], schedulingGuideOptions: (c: any) => (c.scheduling?.enabled ? { maxDaysAhead: c.scheduling.maxDaysAhead, laterDefaultHours: 3, window: "" } : undefined), writableFieldsForGuide: () => [] }));
vi.mock("@/services/ai-v2/cost-guard", () => ({ checkV2CostCap: async () => ({ allowed: true }) }));
vi.mock("@/services/ai-v2/llm", () => ({ actionStageNames: async () => [], buildV2ToolSet: () => ({ tools: {} }), currentDateLine: () => "", describeAllowedFlows: async () => [], emojiInstruction: () => "" }));
vi.mock("@/services/ai-v2/tools", () => ({ listV2ProductsByPrice: async () => ({}) }));
vi.mock("@/services/ai-v2/state", () => ({ getV2ConversationState: async () => ({ collectedVariables: h.state }), upsertV2ConversationState: async (x: any) => { if (x.collectedVariables) h.state = x.collectedVariables; } }));
vi.mock("@/services/ai-v2/agent-task", () => ({ createAgentTask: async (x: any) => { if (h.taskFails) throw new Error("banco"); h.tasks.push(x); return { id: `t${h.tasks.length}` }; } }));
vi.mock("@/services/ai-v2/log", () => ({ logV2Turn: async () => undefined }));
vi.mock("@/services/ai-v2/actions", () => ({
  v2HumanBehavior: () => ({}),
  executeV2Actions: async (acts: any[]) => { h.actions.push(...acts); return { results: acts.map((action) => ({ action, ok: true })) }; },
  sendV2TextMessage: async (x: any) => { h.sent.push(x.text); return { sent: true }; },
}));
vi.mock("@/services/outbound-messaging", () => ({ createInternalNoteOnConversation: async (x: any) => { h.notes.push(x.content); return { ok: true }; } }));
vi.mock("../switch", () => ({ hasTag: async () => false }));
vi.mock("../price", async (orig) => ({ ...(await orig<object>()), loadIndividualPrices: async () => new Map() }));
vi.mock("../merge", () => ({ checkpointBeforeSend: async () => h.checkpoints.shift() ?? { kind: "keep" } }));
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: async (args: any) => {
    const last = String(args.messages.at(-1)?.content ?? "");
    if (String(args.system).startsWith("Você confere uma mensagem de atendimento antes do envio")) {
      return { text: h.conf(last.slice(last.indexOf("Mensagem a conferir:\n") + "Mensagem a conferir:\n".length)), inputTokens: 1, outputTokens: 1 };
    }
    if (args.cacheSteps) {
      h.systems.push(args.system);
      h.toolSpecs.push(JSON.stringify(Object.entries(args.tools as Record<string, any>).map(([name, t]) => [name, t.description, t.inputSchema.toJSONSchema?.() ?? null])));
    }
    h.calls++;
    const out = await h.main(args.tools, last);
    return { inputTokens: 1, outputTokens: 1, ...(typeof out === "string" ? { text: out } : out) };
  },
}));

import { runGatewayTurn } from "../turn";

const DAY = 86_400_000;
const inDays = (n: number) => `${new Date(Date.now() + n * DAY).toISOString().slice(0, 10)}T10:00`;
const ON = { enabled: true, signals: [{ id: "s1", tag: "retorno-externo", meaning: "O serviço externo devolveu o pedido para ajuste.", followUp: "allow" }], notePrefixes: ["Retorno:"] };
const SPARE = "Mensagem reserva.";

const run = (cfg: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => runGatewayTurn({
  orgId: "o", conversationId: "c", contactId: "p", channel: "meta", userMessage: "oi", agent: { userId: "u", configId: "g" },
  config: { globalRules: [], themes: [], tone: "", emojis: "", model: "m", fallback: { error: { message: SPARE } }, resume: ON, ...cfg },
  context: {}, actionCtx: { autonomyMode: "AUTONOMOUS" }, ownsTurn: async () => true, ...over,
} as never);
const sched = (maxDaysAhead: number) => ({ scheduling: { enabled: true, maxDaysAhead } });
/** Na primeira ida chama a ferramenta e guarda o resultado; depois só devolve o texto. */
const calling = (tool: string, input: unknown, text: string) => {
  let done = false;
  h.main = async (tools) => { if (!done) { done = true; h.results.push(await tools[tool].execute(input, {})); } return text; };
};
const followup = (days: number) => ({ consentimento: true, at: inDays(days), reason: "pediu contato depois", resume: "continuar" });
const decided = (leitura: Record<string, unknown>, estrategia: string, mensagem = "Tudo bem.") => ({ toolCalls: [{ toolName: "reply", args: { mensagem, estrategia, leitura: { momento: "avaliando", mudou: { houve: false, texto: "" }, criterio: "", objecao: "nenhuma", sinal_compra: "fraco", saida: "nenhuma", inconsistencia: { houve: false, texto: "" }, falta_saber: "", confianca: "alta", ...leitura } } }] });

beforeEach(() => {
  Object.assign(h, { sent: [], notes: [], actions: [], tasks: [], taskFails: false, state: {}, scheduled: null, note: null, tags: [], templates: [], events: [], repliedAfter: false, systems: [], toolSpecs: [], results: [], calls: 0, checkpoints: [], main: async () => "Certo.", conf: () => "OK" });
});

describe("retorno no limite de dias", () => {
  it("[C] T9 com limite 30: data dentro do limite é agendada", async () => {
    h.templates = [{ metaTemplateName: "modelo_um", language: "pt_BR", hasVariables: false }];
    calling("schedule_followup", followup(25), "Combinado.");
    await run(sched(30));
    expect(h.actions.map((a) => a.type)).toEqual(["schedule_message"]);
    expect(h.results[0]).toMatchObject({ ok: true });
    expect(h.results[0]).not.toHaveProperty("sem_envio_automatico");
    expect(h.sent).toEqual(["Combinado."]);
  });

  it("[C] T9 com limite 7: recusa com data máxima, nada agendado, sem nota, e a frase de promessa não sai", async () => {
    h.conf = (m) => (/anotei/i.test(m) ? "Anotei para o mês que vem." : "OK");
    calling("schedule_followup", followup(25), "Anotei para o mês que vem. Se preferir, é só chamar quando quiser.");
    await run(sched(7));
    expect(h.results[0]).toMatchObject({ ok: false, limite_dias: 7 });
    expect(h.results[0].data_maxima).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(h.actions).toEqual([]);
    expect(h.notes).toEqual([]);
    expect(h.sent).toEqual(["Se preferir, é só chamar quando quiser."]);
  });

  it("[C] fora das 24 h sem modelo utilizável: ok com aviso de que o atendimento não vai chamar", async () => {
    calling("schedule_followup", followup(3), "Seu contato ficou marcado.");
    await run(sched(30));
    expect(h.actions.map((a) => a.type)).toEqual(["schedule_message"]);
    expect(h.results[0]).toMatchObject({ ok: true, sem_envio_automatico: true });
    expect(h.results[0].note).toContain("não diga que você vai chamar");
  });

  it("[C] chave desligada: data além do limite segue como antes (nota para a equipe)", async () => {
    calling("schedule_followup", followup(25), "Certo.");
    await run({ ...sched(7), resume: { ...ON, enabled: false } });
    expect(h.results[0]).toMatchObject({ ok: true, registrado_para_equipe: true });
    expect(h.notes).toHaveLength(1);
  });
});

describe("promessa sem ação", () => {
  it("[C] T8: 'anotei' sem ação no turno não sai, nem quando o modelo insiste até a última redação", async () => {
    h.main = async () => "Anotei aqui.";
    h.conf = (m) => (/anotei/i.test(m) ? m : "OK");
    const out = await run(sched(30));
    expect(h.actions.filter((a) => a.type !== "handoff")).toEqual([]);
    expect(h.sent).not.toContain("Anotei aqui.");
    expect(out.sentReply).toBe(SPARE);
  });
});

describe("dúvida decisiva", () => {
  it("[K] decisiva (campo ausente) cria a tarefa, guarda o id no fim da lista e diz que registrou", async () => {
    h.state = { gateway: { openQuestions: ["a", "b", "c"] } };
    calling("answer_not_found", { question: "Vale para pagamento em duas datas?" }, "Registrei sua pergunta.");
    await run({ handoff: { defaultDestination: { type: "department", id: "d1" } } });
    expect(h.tasks).toHaveLength(1);
    expect(h.tasks[0]).toMatchObject({ title: "Dúvida sem resposta: Vale para pagamento em duas datas?", destination: { id: "d1" }, type: "TASK" });
    expect(h.tasks[0].content).toContain("comentário desta tarefa");
    expect(h.state.gateway.openQuestions).toEqual(["b", "c", "t1"]);
    expect(h.results[0]).toMatchObject({ ok: true, registrada: true });
    expect(h.results[0].note).toContain("sem prazo");
  });

  it("[K] não decisiva não cria tarefa nem marca a conversa", async () => {
    calling("answer_not_found", { question: "Qual a cor?", decisive: false }, "Não tenho essa informação.");
    await run();
    expect(h.tasks).toEqual([]);
    expect(h.state.gateway?.openQuestions).toBeUndefined();
    expect(h.results[0]).not.toHaveProperty("registrada");
  });

  it("[K] tarefa que falha não vira promessa: texto de antes, sem id guardado", async () => {
    h.taskFails = true;
    calling("answer_not_found", { question: "Qual o prazo?" }, "Não tenho essa informação.");
    await run();
    expect(h.results[0].note).toContain("você não tem como");
    expect(h.results[0]).not.toHaveProperty("registrada");
    expect(h.state.gateway?.openQuestions).toBeUndefined();
  });
});

describe("retorno combinado pendente", () => {
  it("[J] aparece no contexto (quando e motivo) e a mensagem da pessoa não o cancela", async () => {
    h.scheduled = { dueAt: new Date(Date.now() + 5 * DAY), reason: "pediu para falar depois do dia cinco" };
    await run(sched(30));
    const variable = h.systems[0];
    expect(variable).toContain("retorno combinado pendente");
    expect(variable).toContain("pediu para falar depois do dia cinco");
    expect(h.toolSpecs[0]).toContain("cancel_followup");
    expect(h.actions).toEqual([]);
  });

  it("[J] cancel_followup usa o cancelamento de agendados que já existe", async () => {
    h.scheduled = { dueAt: new Date(Date.now() + DAY), reason: "x" };
    calling("cancel_followup", {}, "Tudo bem.");
    await run(sched(30));
    expect(h.actions).toEqual([{ type: "cancel_scheduled" }]);
    expect(h.results[0]).toMatchObject({ ok: true });
  });
});

describe("resposta da equipe ainda não entregue", () => {
  const pendingAnswer = () => [{ createdAt: new Date(Date.now() - DAY), reason: "A equipe respondeu a uma dúvida", resumeContext: "Resposta da equipe: sim, há atendimento aos sábados." }];

  it("D3 quem escreve antes do envio recebe a resposta pelo turno", async () => {
    h.events = pendingAnswer();
    await run();
    expect(h.systems[0]).toContain("ainda não recebeu");
    expect(h.systems[0]).toContain("sim, há atendimento aos sábados.");
  });

  it("D3 depois que o agente respondeu, a resposta não volta ao contexto", async () => {
    h.events = pendingAnswer();
    h.repliedAfter = true;
    await run();
    expect(h.systems[0]).not.toContain("aos sábados");
  });
});

describe("fatos do negócio", () => {
  it("[A] motivo da etapa externa entra no contexto, mascarado, na parte variável do prompt", async () => {
    await run();
    h.tags = ["retorno-externo"];
    h.note = "Retorno: ajustar o documento 123.456.789-09 antes de seguir.";
    await run();
    const { SYSTEM_CACHE_BREAK } = await import("@/services/ai/prompt-cache");
    const [before, after] = h.systems.map((s) => s.split(SYSTEM_CACHE_BREAK));
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toContain("O serviço externo devolveu o pedido para ajuste.");
    expect(after[1]).toContain("Retorno: ajustar o documento");
    expect(after[1]).not.toContain("123.456.789-09");
    expect(before[1]).not.toContain("signal");
  });
});

describe("leitura", () => {
  it("[D] recusa grava a marca de despedida e o sinal de compra, sem tocar no retorno combinado no mesmo turno", async () => {
    let first = true;
    h.main = async (tools) => {
      if (first) { first = false; await tools.schedule_followup.execute(followup(1), {}); }
      return decided({ momento: "saindo" }, "informar");
    };
    await run(sched(30));
    expect(h.state.gateway.exit).toMatchObject({ kind: "farewell" });
    expect(h.state.gateway.read.sinal).toBe("fraco");
    expect(h.actions.map((a) => a.type)).toEqual(["schedule_message"]);
  });

  it("[D] estratégia encerrar também grava a marca; a descrição cita reclamação de insistência", async () => {
    h.main = async () => decided({}, "encerrar");
    await run();
    expect(h.state.gateway.exit).toMatchObject({ kind: "farewell" });
    expect(h.toolSpecs[0]).toContain("reclama de insistência");
  });

  it("a saída lida é a do último turno: adiamento não fica grudado", async () => {
    h.main = async () => decided({ saida: "adiamento" }, "informar");
    await run();
    expect(h.state.gateway.read.saida).toBe("adiamento");
    h.main = async () => decided({}, "informar");
    await run();
    expect(h.state.gateway.read.saida).toBe("nenhuma");
    expect(h.state.gateway.postponed).toBe(true);
    // Turno sem leitura também apaga a saída anterior.
    h.main = async () => decided({ saida: "adiamento" }, "informar");
    await run();
    h.main = async () => "Certo.";
    await run();
    expect(h.state.gateway.read).not.toHaveProperty("saida");
  });

  it("chave desligada: a saída não é gravada", async () => {
    h.main = async () => decided({ saida: "adiamento" }, "informar");
    await run({ resume: undefined });
    expect(h.state.gateway.read).not.toHaveProperty("saida");
  });

  it("[D] chave desligada: encerrar não marca, e o sinal não é gravado", async () => {
    h.main = async () => decided({ momento: "saindo" }, "encerrar");
    await run({ resume: undefined });
    expect(h.state.gateway.exit).toBeNull();
    expect(h.state.gateway.read).not.toHaveProperty("sinal");
  });
});

describe("respostas cruzadas", () => {
  it("[F] T5: duas mensagens seguidas viram uma resposta só (comportamento atual fixado)", async () => {
    h.checkpoints = [{ kind: "redo_all", mergedUserMessage: "oi\ne o prazo?", absorbedMessageIds: ["m2"], absorbedText: "e o prazo?" }];
    h.main = async () => (h.calls === 1 ? "Primeiro rascunho." : "Resposta para as duas.");
    await run({}, { turnId: "turno-1" });
    expect(h.sent).toEqual(["Resposta para as duas."]);
  });
});

describe("chave desligada", () => {
  it("ausente ou falsa: prompt e ferramentas idênticos, sem fatos, sem cancel_followup e sem campos novos", async () => {
    h.tags = ["retorno-externo"]; h.note = "Retorno: algo."; h.scheduled = { dueAt: new Date(Date.now() + DAY), reason: "motivo-pendente" };
    await run({ ...sched(30), resume: undefined });
    await run({ ...sched(30), resume: { ...ON, enabled: false } });
    expect(h.systems[1]).toBe(h.systems[0]);
    expect(h.toolSpecs[1]).toBe(h.toolSpecs[0]);
    for (const x of ["retorno combinado pendente", "motivo-pendente", "signalNote", "devolveu o pedido"]) expect(h.systems[0]).not.toContain(x);
    for (const x of ["cancel_followup", "decisive", "insistência"]) expect(h.toolSpecs[0]).not.toContain(x);
  });
});
