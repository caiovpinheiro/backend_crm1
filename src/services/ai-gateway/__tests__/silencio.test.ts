/**
 * Turno do gateway que termina sem resposta E sem nota (defeito "silêncio sem aviso").
 * Modelo, banco e envio são simulados: aqui se prova o fluxo do código, não o juízo do modelo real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const st = {
    outbound: [] as string[], notes: [] as string[], logs: [] as Array<Record<string, any>>, calls: [] as string[],
    agentNotes: [] as string[], privateMsgs: [] as string[], lastFacts: "", sendReason: "dup" as string,
    done: [] as unknown[], tagged: false, tagThrows: false, tagCalls: 0, main: (_t: string, _s: any) => "" as any, conf: (_m: string, _f: any) => "OK", reserve: "" as string | undefined,
  };
  return st;
});

const norm = (t: string) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: {
      findMany: async (q: any) => (q.where.isPrivate === true ? h.privateMsgs.map((content) => ({ content })) : [
        { direction: "in", content: "vc avisou eles do vencimento depois do dia 10?", createdAt: new Date(3) },
        { direction: "out", content: "Seu pedido de vencimento depois do dia 10 ficou registrado para análise.", createdAt: new Date(2) },
        { direction: "in", content: "Tem vencimento depois do dia 10? Pergunta pra eles.", createdAt: new Date(1) },
      ]),
      findFirst: async () => (h.outbound.length ? { content: h.outbound.at(-1) } : null),
    },
    note: { findMany: async () => h.agentNotes.map((content) => ({ content })) },
    aIV2ScheduledSend: { findMany: async () => [] },
    deal: { findFirst: async () => null },
    tag: { upsert: async () => ({}) },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/money", async (orig) => ({ ...(await orig<object>()), orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }) }));
vi.mock("@/services/ai/agent-key", () => ({ getAgentApiKey: async () => "k", getAgentChatKey: async (_id: string, model: string, openaiKey?: string) => (model.startsWith("claude-") ? "k-anthropic" : openaiKey ?? "k") }));
vi.mock("@/services/ai-v2/action-policy", () => ({ allowedFlowIdsFor: () => [], schedulingGuideOptions: () => null, writableFieldsForGuide: () => [] }));
vi.mock("@/services/ai-v2/cost-guard", () => ({ checkV2CostCap: async () => ({ allowed: true }) }));
vi.mock("@/services/ai-v2/llm", () => ({ actionStageNames: async () => [], buildV2ToolSet: () => ({ tools: {} }), currentDateLine: () => "", describeAllowedFlows: async () => [], emojiInstruction: () => "" }));
vi.mock("@/services/ai-v2/tools", () => ({ listV2ProductsByPrice: async () => ({}) }));
vi.mock("@/services/ai-v2/state", () => ({ upsertV2ConversationState: async () => undefined }));
vi.mock("@/services/ai-v2/agent-task", () => ({ createAgentTask: async () => ({}) }));
vi.mock("@/services/ai-v2/log", () => ({ logV2Turn: async (x: any) => { h.logs.push(x); } }));
vi.mock("../switch", () => ({ hasTag: async () => { h.tagCalls++; if (h.tagThrows) throw new Error("banco"); return h.tagged; } }));
vi.mock("../price", async (orig) => ({ ...(await orig<object>()), loadIndividualPrices: async () => new Map() }));
vi.mock("@/services/ai-v2/agenda", async (orig) => ({ ...(await orig<object>()), agendaTimezone: () => "UTC", isOptOut: () => false }));
vi.mock("@/services/outbound-messaging", () => ({ createInternalNoteOnConversation: async (x: any) => { h.notes.push(x.content); return { ok: true }; } }));
vi.mock("@/services/ai-v2/actions", () => ({
  v2HumanBehavior: () => ({}),
  executeV2Actions: async (acts: any[]) => ({ results: acts.map((action) => ({ action, ok: true })) }),
  // Trava de repetição simulada só para o texto do modelo; a mensagem reserva passa por ela de propósito (a barreira do código é que está em prova).
  sendV2TextMessage: async (x: any) => {
    if (h.sendReason !== "dup") return { sent: false, reason: h.sendReason };
    if (x.text !== h.reserve && (h.outbound.some((o) => norm(o) === norm(x.text)) || norm(x.text).startsWith("seu pedido de vencimento"))) return { sent: false, reason: "near_duplicate" };
    h.outbound.push(x.text);
    return { sent: true };
  },
}));
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: async (args: any) => {
    const last = String(args.messages.at(-1)?.content ?? "");
    if (String(args.system).startsWith("Você confere uma mensagem de atendimento antes do envio")) {
      h.calls.push("conferente");
      const facts = JSON.parse(last.slice("Registros: ".length, last.indexOf("\n\nCliente:")).replace(/\n$/, ""));
      h.lastFacts = JSON.stringify(facts);
      const msg = last.slice(last.indexOf("Mensagem a conferir:\n") + "Mensagem a conferir:\n".length);
      return { text: h.conf(msg, facts), inputTokens: 1, outputTokens: 1 };
    }
    if (String(args.system).startsWith("Você confere uma mensagem de atendimento.")) return { text: "NAO", inputTokens: 1, outputTokens: 1 };
    h.calls.push("principal");
    const out = await h.main(last, args.tools);
    // Texto puro, ou o passo inteiro (texto + chamada da ferramenta final).
    return { inputTokens: 1, outputTokens: 1, ...(typeof out === "string" ? { text: out } : out) };
  },
}));

import { runGatewayFallback, runGatewayTurn } from "../turn";

const OLD = "Seu pedido de vencimento depois do dia 10 ficou registrado para análise.";
const CLAIM = "Sim, avisei que você quer o vencimento depois do dia 10.";
const RESERVE = "Recebi sua mensagem e a equipe vai ver esta conversa.";
const args = (over: Record<string, unknown> = {}, cfg: Record<string, unknown> = {}) => ({
  orgId: "o", conversationId: "c", contactId: "p", turnId: "t", channel: "meta", userMessage: "vc avisou eles do vencimento depois do dia 10?",
  agent: { userId: "u", configId: "g" }, config: { globalRules: [], themes: [], tone: "", emojis: "", model: "m", fallback: { error: { message: RESERVE } }, ...cfg },
  context: {}, actionCtx: { autonomyMode: "AUTONOMOUS" }, stopTag: "parar", ownsTurn: async () => true, ...over,
}) as never;

/** Texto do modelo principal pelo tipo de pedido que a conversa fez a ele (o gateway escreve estes marcadores). */
const kind = (t: string) => (t.includes("repete a anterior") ? "dup" : t.includes("NÃO foi enviada") ? "honest" : t.includes("Nada disso foi feito") ? "last" : "first");
/** Como o modelo real se comportou no P07/p2: afirma "avisei", e ao reescrever volta ao texto do turno anterior. */
const p07Main = (t: string) => ({ first: CLAIM, honest: OLD, dup: CLAIM, last: "Não consegui confirmar isso agora." })[kind(t)];
/** O conferente real apontou a frase verdadeira "avisei" nas duas passagens (P07/p1 e p2). */
const flagsAvisei = (m: string) => (/avisei/i.test(m) ? m : "OK");

beforeEach(() => {
  Object.assign(h, { tagged: false, tagThrows: false, tagCalls: 0, outbound: [OLD], notes: [], logs: [], calls: [], agentNotes: [], privateMsgs: [], lastFacts: "", sendReason: "dup", main: p07Main, conf: flagsAvisei, reserve: RESERVE });
});

describe("turno sem resposta e sem nota", () => {
  it("(a) reescrita barrada como repetição: sai nota para a equipe e a mensagem reserva", async () => {
    const out = await runGatewayTurn(args());
    expect(h.notes.length).toBe(1);
    expect(h.notes[0]).toContain("not_sent_near_duplicate");
    expect(h.outbound).toEqual([OLD, RESERVE]);
    expect(out.sentReply).toBe(RESERVE);
    expect(h.logs.some((l) => JSON.stringify(l.discardedActions).includes("gateway_safe_fallback:not_sent_near_duplicate"))).toBe(true);
  });

  it("(b) todas as reescritas barradas pelo conferente, com ação feita e sem texto: sai nota (e a reserva, se houver)", async () => {
    for (const reserve of [undefined, RESERVE]) {
      Object.assign(h, { outbound: [], notes: [], logs: [], reserve });
      h.main = async (t, tools: any) => {
        if (kind(t) === "first") { await tools.answer_not_found.execute({ question: "x" }, {}); return "Avisei a equipe agora mesmo."; }
        if (kind(t) === "last") throw new Error("sem texto");
        return "Avisei a equipe agora mesmo.";
      };
      h.conf = (m) => (/avisei/i.test(m) ? m : "OK");
      await runGatewayTurn(args({}, { fallback: reserve ? { error: { message: reserve } } : undefined }));
      expect(h.notes.length).toBeGreaterThanOrEqual(1);
      expect(h.outbound).toEqual(reserve ? [reserve] : []);
    }
  });

  it("(c) duas ocorrências seguidas: duas notas, uma só mensagem reserva, sem laço nem chamada extra ao modelo", async () => {
    await runGatewayTurn(args());
    const callsFirst = h.calls.length;
    h.calls = [];
    await runGatewayTurn(args({ userMessage: "e então, avisaram?" }));
    expect(h.notes.length).toBe(2);
    expect(h.outbound.filter((o) => o === RESERVE)).toHaveLength(1);
    expect(h.calls.length).toBe(callsFirst);
    expect(h.calls.length).toBeLessThan(12);
  });

  it("envio que não saiu porque uma pessoa ou nova mensagem do cliente cobre a conversa: silêncio de propósito, sem nota", async () => {
    for (const reason of ["human_last_outbound", "superseded", "assignee_changed"]) {
      Object.assign(h, { outbound: [], notes: [], sendReason: reason });
      await runGatewayTurn(args());
      expect(h.notes).toEqual([]);
    }
  });
});

describe("pergunta sobre o que já foi avisado", () => {
  /** Conferente que só aceita "avisei" se houver registro gravado pelo atendimento antes, do mesmo assunto. */
  const byRecord = (m: string, f: any) => (/avisei/i.test(m) && !(f.registros_gravados_antes ?? []).some((r: any) => /vencimento/i.test(r.texto)) ? m : "OK");

  it("(d) com registro gravado em turno anterior, a resposta verdadeira passa e é enviada", async () => {
    h.agentNotes = ["Pedido de condição: cliente quer vencimento depois do dia 10 e fecha se for possível."];
    h.privateMsgs = [...h.agentNotes];
    h.conf = byRecord;
    const out = await runGatewayTurn(args());
    expect(out.sentReply).toBe(CLAIM);
    expect(h.outbound.at(-1)).toBe(CLAIM);
    expect(h.notes).toEqual([]);
    // O registro que o conferente vê é só o gravado: nem a fala do cliente nem o texto do próprio modelo entram nele.
    const rec = JSON.stringify(JSON.parse(h.lastFacts).registros_gravados_antes);
    expect(rec).toContain("vencimento");
    expect(rec).not.toContain("vc avisou");
    expect(rec).not.toContain("Sim, avisei");
  });

  it("(5-4a) nota do mesmo contato gravada em OUTRA conversa não prova: a afirmação continua barrada", async () => {
    h.agentNotes = ["Pedido de condição: cliente quer vencimento depois do dia 10 e fecha se for possível."];
    h.privateMsgs = [];
    h.conf = byRecord;
    h.main = (t) => ({ first: CLAIM, honest: CLAIM, dup: CLAIM, last: "Não tenho registro disso." })[kind(t)];
    await runGatewayTurn(args());
    expect(JSON.parse(h.lastFacts).registros_gravados_antes).toEqual([]);
    expect(h.outbound.some((o) => o === CLAIM)).toBe(false);
  });
  it("(5-4b) nota automática do caminho seguro (mesmo nesta conversa) não prova ação nenhuma", async () => {
    const autos = [
      "O atendimento automático não respondeu a esta mensagem (not_sent_x). Mensagem do cliente: vencimento depois do dia 10. A equipe precisa ver esta conversa.",
      "O agente não conseguiu responder a esta mensagem: vencimento depois do dia 10",
      "Sem valor confirmado para este cliente: vencimento. O agente não informou valor.",
      "Pedido de parar de receber mensagens NÃO gravado (etiqueta indisponível). vencimento",
    ];
    h.agentNotes = autos; h.privateMsgs = autos;
    h.conf = byRecord;
    h.main = (t) => ({ first: CLAIM, honest: CLAIM, dup: CLAIM, last: "Não tenho registro disso." })[kind(t)];
    await runGatewayTurn(args());
    expect(JSON.parse(h.lastFacts).registros_gravados_antes).toEqual([]);
    expect(h.outbound.some((o) => o === CLAIM)).toBe(false);
  });
  it("(5-4c) nota de ação gravada nesta conversa entra como registro; a automática ao lado não entra", async () => {
    const act = "Pedido de condição: cliente quer vencimento depois do dia 10.";
    const auto = "O atendimento automático não respondeu a esta mensagem (x). vencimento";
    h.agentNotes = [auto, act]; h.privateMsgs = [auto, act];
    h.conf = byRecord;
    await runGatewayTurn(args());
    const rec = JSON.parse(h.lastFacts).registros_gravados_antes.map((r: any) => r.texto);
    expect(rec).toEqual([act]);
  });
  it("(e) a mesma pergunta SEM registro: a afirmação continua barrada e não é enviada", async () => {
    h.conf = byRecord;
    h.main = (t) => ({ first: CLAIM, honest: CLAIM, dup: CLAIM, last: "Não tenho registro de que a equipe foi avisada disso. Posso registrar o pedido agora?" })[kind(t)];
    await runGatewayTurn(args());
    expect(h.outbound.some((o) => /avisei/i.test(o))).toBe(false);
    expect(h.outbound.at(-1)).toContain("Não tenho registro");
  });

  it("fala do cliente nunca vira registro: sem nota gravada, a alegação do cliente não libera a frase", async () => {
    h.conf = byRecord;
    h.main = (t) => ({ first: CLAIM, honest: CLAIM, dup: CLAIM, last: "Não tenho registro disso." })[kind(t)];
    await runGatewayTurn(args({ userMessage: "vc já avisou eles do vencimento depois do dia 10, certo?" }));
    expect(JSON.parse(h.lastFacts).registros_gravados_antes).toEqual([]);
    expect(h.outbound.some((o) => o === CLAIM)).toBe(false);
  });
});

describe("caminho seguro × pedido de parar", () => {
  const STOP_OK = "Combinado, não envio mais mensagens.";
  it("(1a) etiqueta de parar gravada: só a nota, nenhuma mensagem ao cliente", async () => {
    h.tagged = true; h.outbound = [];
    const out = await runGatewayFallback(args(), "qualquer_motivo");
    expect(h.notes).toHaveLength(1);
    expect(h.outbound).toEqual([]);
    expect(out.sentReply).toBeUndefined();
  });
  it("(1b) sem etiqueta: nota e mensagem reserva, como antes", async () => {
    h.outbound = [];
    const out = await runGatewayFallback(args(), "qualquer_motivo");
    expect(h.notes).toHaveLength(1);
    expect(h.outbound).toEqual([RESERVE]);
    expect(out.sentReply).toBe(RESERVE);
  });
  it("(1c) leitura da etiqueta falha: só a nota (lado seguro)", async () => {
    h.tagThrows = true; h.outbound = [];
    await runGatewayFallback(args(), "qualquer_motivo");
    expect(h.notes).toHaveLength(1);
    expect(h.outbound).toEqual([]);
  });
  it("(1d) pedido de parar repetido: a confirmação é barrada como repetição e a mensagem reserva NÃO sai", async () => {
    h.tagged = true; h.outbound = [STOP_OK];
    h.main = () => STOP_OK;
    h.conf = () => "OK";
    await runGatewayTurn(args({ userMessage: "pare de mandar mensagem, já disse" }));
    expect(h.notes).toHaveLength(1);
    expect(h.outbound).toEqual([STOP_OK]);
  });
  it("sem a etiqueta gravada o mesmo cenário continua com nota e mensagem reserva", async () => {
    h.outbound = [STOP_OK];
    h.main = () => STOP_OK;
    h.conf = () => "OK";
    await runGatewayTurn(args({ userMessage: "pare de mandar mensagem, já disse" }));
    expect(h.notes).toHaveLength(1);
    expect(h.outbound).toEqual([STOP_OK, RESERVE]);
  });
});

describe("texto próprio do caminho seguro (`fallbackMessage` da entrada do agente)", () => {
  const OWN = "Recebi sua mensagem. A equipe vai ler esta conversa.";
  it("(1a) válido: é o texto enviado, no lugar do texto do agente", async () => {
    h.outbound = [];
    const out = await runGatewayFallback(args({ fallbackMessage: `  ${OWN} ` }), "m");
    expect(h.outbound).toEqual([OWN]);
    expect(out.sentReply).toBe(OWN);
    expect(h.notes).toHaveLength(1);
  });
  it("(1b) presente e inválido (vazio, espaços, número, nulo, objeto): só a nota, mesmo com texto do agente configurado", async () => {
    for (const bad of ["", "   ", 5, null, {}, ["x"]]) {
      Object.assign(h, { outbound: [], notes: [] });
      const out = await runGatewayFallback(args({ fallbackMessage: bad }), "m");
      expect(h.outbound, JSON.stringify(bad)).toEqual([]);
      expect(h.notes).toHaveLength(1);
      expect(out.sentReply).toBeUndefined();
    }
  });
  it("(1c) ausente: texto do agente, como antes", async () => {
    h.outbound = [];
    await runGatewayFallback(args(), "m");
    expect(h.outbound).toEqual([RESERVE]);
  });
  it("(1d) com etiqueta de parar gravada (ou ilegível): só a nota, mesmo com `fallbackMessage` válido", async () => {
    for (const mode of ["tagged", "throws"] as const) {
      Object.assign(h, { outbound: [], notes: [], tagged: mode === "tagged", tagThrows: mode === "throws" });
      await runGatewayFallback(args({ fallbackMessage: OWN }), "m");
      expect(h.outbound, mode).toEqual([]);
      expect(h.notes).toHaveLength(1);
    }
  });
  it("(1e) não repete em sequência: duas ocorrências = duas notas e uma só mensagem", async () => {
    h.outbound = [];
    await runGatewayFallback(args({ fallbackMessage: OWN }), "m");
    await runGatewayFallback(args({ fallbackMessage: OWN, userMessage: "e então?" }), "m");
    expect(h.notes).toHaveLength(2);
    expect(h.outbound).toEqual([OWN]);
  });
  it("o texto próprio vale também no caminho do envio barrado (turno completo)", async () => {
    await runGatewayTurn(args({ fallbackMessage: OWN }));
    expect(h.outbound).toEqual([OLD, OWN]);
  });
});

describe("quinta etapa: nenhum turno do gateway termina sem nota", () => {
  it("(5-2) leitura da etiqueta de parar falha no começo do turno: nota com motivo próprio, NENHUMA mensagem ao cliente, sem chamada ao modelo", async () => {
    h.tagThrows = true;
    const out = await runGatewayTurn(args());
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toContain("stop_tag_unreadable");
    expect(h.outbound).toEqual([OLD]);
    expect(out.sentReply).toBeUndefined();
    expect(h.calls).toEqual([]);
    expect(h.logs.some((l) => JSON.stringify(l.discardedActions).includes("gateway_safe_fallback:stop_tag_unreadable"))).toBe(true);
  });
  it("(5-2b) a mesma falha de leitura sem mensagem reserva configurada: ainda sai a nota", async () => {
    h.tagThrows = true;
    await runGatewayTurn(args({}, { fallback: undefined }));
    expect(h.notes).toHaveLength(1);
  });
  it("(5-2c) texto reserva do agente que não é texto não derruba o caminho seguro: nota sai, sem mensagem", async () => {
    const out = await runGatewayFallback(args({}, { fallback: { error: { message: 123 } } }), "teste");
    expect(h.notes).toHaveLength(1);
    expect(out.sentReply).toBeUndefined();
  });
  it("(5-3) envio barrado pela lista de telefones da plataforma: a equipe recebe a nota e nenhuma mensagem sai (nem a reserva)", async () => {
    for (const reason of ["phone_allowlist", "phone_allowlist_error"]) {
      Object.assign(h, { outbound: [], notes: [], logs: [], sendReason: reason });
      const out = await runGatewayTurn(args());
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0]).toContain(`not_sent_${reason}`);
      expect(h.outbound).toEqual([]);
      expect(out.sentReply).toBeUndefined();
    }
  });
  it("(5-3b) guarda: os motivos de silêncio de propósito continuam sem nota", async () => {
    for (const reason of ["human_last_outbound", "superseded", "assignee_not_ai"]) {
      Object.assign(h, { outbound: [], notes: [], sendReason: reason });
      await runGatewayTurn(args());
      expect(h.notes).toEqual([]);
    }
  });
});

describe("silêncio escolhido depois do cartão, com leitura incompleta", () => {
  const AFTER = "Qualquer dúvida sobre o item, é só falar.";
  const READ = { momento: "conhecendo", criterio: "", objecao: "nenhuma", sinal_compra: "nenhum", confianca: "alta" };
  /** Um cartão enviado e a ferramenta final com `mensagem` vazia; a redação pedida depois responderia AFTER. */
  const cardThen = (final: Record<string, unknown>, loose = "") => async (_t: string, tools: any) => {
    if (h.calls.filter((c) => c === "principal").length > 1) return AFTER;
    await tools.send_offer.execute({ productId: "a" }, {});
    return { text: loose, toolCalls: [{ toolName: "reply", args: { mensagem: "", ...final } }] };
  };
  const turn = () => runGatewayTurn(args({ userMessage: "quero ver o item a" }, { productPolicy: { enabled: true, sendCard: true } }));
  beforeEach(() => { Object.assign(h, { outbound: [], conf: () => "OK", sendReason: "dup" }); });

  it.each([
    ["mudou e inconsistencia", { leitura: { ...READ, saida: "nenhuma" }, estrategia: "informar" }, ["mudou", "inconsistencia"]],
    ["saida e inconsistencia", { leitura: { ...READ, mudou: { houve: false } }, estrategia: "informar" }, ["saida", "inconsistencia"]],
    ["estrategia", { leitura: { ...READ, saida: "nenhuma", mudou: { houve: false }, inconsistencia: { houve: false } } }, ["estrategia"]],
  ])("campos omitidos (%s): nada sai depois do cartão, sem segunda redação, e a omissão fica registrada", async (_n, final, missing) => {
    h.main = cardThen(final);
    const out = await turn();
    expect(h.calls.filter((c) => c === "principal")).toHaveLength(1);
    expect(h.outbound).toEqual([]);
    expect(out.sentReply).toBeUndefined();
    expect(h.notes).toEqual([]);
    expect(h.logs.at(-1)?.discardedActions).toContainEqual({ type: "no_reply", reason: "card_only" });
    expect(h.logs.at(-1)?.llmOutput.gateway.contrato).toBe("broken");
    expect(h.logs.at(-1)?.llmOutput.gateway.problemas).toEqual(missing.map((k) => `${k} ausente ou inválido`));
  });

  it.each([
    ["sem a leitura inteira", { estrategia: "informar" }, "", "outro problema de contrato"],
    ["texto fora da ferramenta", { leitura: { ...READ, saida: "nenhuma" }, estrategia: "informar" }, "Atendemos nesse dia.", "texto fora da chamada final"],
    ["pediu para parar", { leitura: { ...READ, saida: "pediu_parar" }, estrategia: "encerrar" }, "", "pessoa pediu para parar"],
    ["mensagem ausente", { mensagem: undefined, leitura: { ...READ, saida: "nenhuma" }, estrategia: "informar" }, "", "mensagem ausente"],
  ])("outro problema (%s): continua pedindo a resposta, e o registro diz por quê", async (_n, final, loose, why) => {
    h.main = cardThen(final, loose);
    await turn();
    expect(h.calls.filter((c) => c === "principal")).toHaveLength(2);
    expect(h.outbound).toEqual([AFTER]);
    expect(h.logs.at(-1)?.llmOutput.gateway.respostaPedidaDepoisDoCartao).toBe(why);
  });
});
