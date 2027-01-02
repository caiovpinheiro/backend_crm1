/**
 * Turno do gateway de ponta a ponta com MODELO ROTEIRIZADO (dublê). Prova a mecânica e a combinação dos componentes:
 * contrato de decisão, negociação progressiva, ponto de conferência, ação durável, reprocessamento, despedida, notas.
 * NÃO prova que a IA real lê bem o cliente nem que negocia bem. Nomes e valores sintéticos.
 *
 * Usa de verdade: price.ts, tools.ts (consulta e próxima alternativa), product-card.ts (cartão), once.ts (registro durável, em memória).
 * Dublês: banco, modelo, envio, ações, notas, estado da conversa e o ponto de conferência (o real tem teste próprio em merge.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  type Msg = { id: string; direction: "in" | "out"; content: string; createdAt: Date; isPrivate: boolean; aiAgentUserId?: string | null };
  const w = {
    clock: 1_000_000, seq: 0, history: [] as Msg[], sent: [] as string[], notes: [] as string[], tasks: [] as string[], actions: [] as any[], logs: [] as any[], trips: { main: 0, redo: 0, replyOnly: 0, check: 0 },
    dead: false, crashAt: "" as string, ledger: new Map<string, { organizationId: string; key: string; value: string; updatedAt: Date }>(),
    state: null as null | { collectedVariables: Record<string, unknown>; owner?: string },
    script: [] as Array<(c: { tools: any; kind: string; messages: any[] }) => Promise<any>>, seen: [] as Array<{ kind: string; toolNames: string[]; lastUser: string; system: string }>,
    individual: new Map<string, any>(), checkpoints: [] as any[], stopTagged: false, scheduling: false,
    products: [] as any[], stateFail: { skip: 0, n: 0 }, lost: false, cardMsgs: 1, cardFails: false, realMerge: false, governed: false, toolResults: [] as any[], waitingTurn: null as string | null, rewriteSend: false, quoteVerdict: "NAO", noticeVerdict: "SIM", claimVerdict: "OK", asks: [] as string[],
  };
  class Uniq extends Error { code = "P2002"; }
  const idk = (o: string, k: string) => `${o}|${k}`;
  const organizationSetting = {
    create: async ({ data }: any) => { const k = idk(data.organizationId, data.key); if (w.ledger.has(k)) throw new Uniq("dup"); w.ledger.set(k, { ...data, updatedAt: new Date() }); return data; },
    findUnique: async ({ where }: any) => { const r = w.ledger.get(idk(where.organizationId_key.organizationId, where.organizationId_key.key)); return r ? { ...r } : null; },
    findMany: async ({ where }: any) => [...w.ledger.values()].filter((r) => r.organizationId === where.organizationId && r.key.startsWith(where.key.startsWith)).map((r) => ({ ...r })),
    updateMany: async ({ where, data }: any) => { const r = w.ledger.get(idk(where.organizationId, where.key)); if (!r || r.value !== where.value) return { count: 0 }; r.value = data.value; return { count: 1 }; },
    deleteMany: async ({ where }: any) => { if (w.dead) throw new Error("processo morto"); let n = 0; for (const [k, r] of [...w.ledger]) if (r.organizationId === where.organizationId && r.key.startsWith(where.key.startsWith)) { w.ledger.delete(k); n++; } return { count: n }; },
  };
  return { w, organizationSetting };
});
const w = h.w;
class Crash extends Error {}
const COTAS = [{ channel: "Alfa", price: 1000, discountPercent: 30 }, { channel: "Beta", price: 1000, discountPercent: 20 }, { channel: "Gama", price: 1000, discountPercent: 10 }, { channel: "Delta", price: 1000, discountPercent: 0 }];
const ROW = (id: string, name: string, cotas: unknown = COTAS) => ({ id, name, sku: null, type: "SERVICE", unit: null, price: 1000, description: null, imageUrl: null, imageMime: null, imageName: null, customValues: [], courseConfig: { level: null, grau: null, mode: null, semester: null, pricingOptions: cotas } });

vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: {
      findMany: async (q: any) => {
        if (q.where?.id?.in) return w.history.filter((m) => q.where.id.in.includes(m.id)).map((m) => ({ createdAt: m.createdAt }));
        if (q.where?.direction === "out" && (q.where?.createdAt?.gt || q.where?.createdAt?.gte)) return w.history.filter((m) => m.direction === "out" && !m.isPrivate && m.aiAgentUserId === q.where.aiAgentUserId && (q.where.createdAt.gt ? m.createdAt > q.where.createdAt.gt : m.createdAt >= q.where.createdAt.gte)).map((m) => ({ id: m.id, content: m.content })).reverse();
        if (q.where?.isPrivate === true) return w.history.filter((m) => m.isPrivate).slice(-8).map((m) => ({ content: m.content, createdAt: m.createdAt }));
        return w.history.filter((m) => !m.isPrivate).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, 30).map((m) => ({ direction: m.direction, content: m.content, createdAt: m.createdAt }));
      },
      findFirst: async (q: any) => {
        const gt = q.where?.createdAt?.gt as Date | undefined;
        if (q.where?.direction === "out" && gt) return w.history.find((m) => m.direction === "out" && !m.isPrivate && m.aiAgentUserId === q.where.aiAgentUserId && m.createdAt > gt && (q.where.content === undefined || m.content === q.where.content)) ?? null;
        if (q.where?.isPrivate === true) return w.history.find((m) => m.isPrivate && m.content === q.where.content) ?? null;
        return w.history.filter((m) => m.direction === "out" && !m.isPrivate).at(-1) ?? null;
      },
    },
    note: { findMany: async () => [] },
    aIV2ScheduledSend: { findMany: async () => [] },
    deal: { findFirst: async () => ({ ownerId: "pessoa-1" }) },
    tag: { upsert: async () => ({}) },
    product: {
      findMany: async () => w.products,
      findFirst: async (q: any) => w.products.find((p) => p.id === q.where.id) ?? null,
      findUnique: async (q: any) => w.products.find((p) => p.id === q.where.id) ?? null,
    },
    productMessageTemplate: { findMany: async () => [{ id: "t", name: "T", courseLevel: null, content: "{{nome}}\nDe R$ {{preco}} por R$ {{preco_promocional}}\nDesconto: {{desconto}}%" }] },
    dealProduct: { findMany: async () => [] },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { organizationSetting: h.organizationSetting } }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org-1", getOrgIdOrNull: () => "org-1" }));
vi.mock("@/services/ai/retrieval", () => ({ retrieveAgentKnowledge: vi.fn() }));
vi.mock("@/services/ai/message-models-retrieval", () => ({ retrieveRelevantMessageModels: vi.fn() }));
vi.mock("@/lib/money", async (orig) => ({ ...(await orig<object>()), orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }), moneyFormat: () => ({ format: (n: number) => `R$ ${n.toFixed(2).replace(".", ",")}` }) }));
vi.mock("@/services/ai/agent-key", () => ({ getAgentApiKey: async () => "k", getAgentChatKey: async (_id: string, model: string, openaiKey?: string) => (model.startsWith("claude-") ? "k-anthropic" : openaiKey ?? "k") }));
vi.mock("@/services/ai-v2/action-policy", () => ({ allowedFlowIdsFor: () => [], schedulingGuideOptions: () => (w.scheduling ? { laterDefaultHours: 2, maxDaysAhead: 7, window: "" } : null), writableFieldsForGuide: () => [] }));
vi.mock("@/services/ai-v2/cost-guard", () => ({ checkV2CostCap: async () => ({ allowed: true }) }));
vi.mock("@/services/ai-v2/loss-reason", () => ({ configuredLossReasons: async () => (((w as any).lossReasons ?? []) as string[]).map((label, i) => ({ id: `r${i}`, label })) }));
vi.mock("@/services/ai-v2/llm", async () => {
  const { tool } = await import("ai"); const { z } = await import("zod"); const t = await import("@/services/ai-v2/tools");
  const { ToolCallGovernor, replayPayload } = await import("@/services/ai/tool-governor");
  return {
    actionStageNames: async () => (w as any).stages ?? [{ id: "st-1", name: "Fechamento" }], describeAllowedFlows: async () => [], currentDateLine: () => "", emojiInstruction: () => "",
    // `w.governed`: a consulta passa pelo governador de verdade, como no motor: a repetição na mesma resposta volta embrulhada.
    buildV2ToolSet: ({ config, apiKey }: any) => {
      (w as any).toolKey = apiKey;
      const governor = new ToolCallGovernor({ maxToolCallsPerRun: 10, maxRepeatsPerTool: 5 });
      return { tools: { search_products: tool({ description: "busca", inputSchema: z.object({ query: z.string() }), execute: async ({ query }: any) => {
        const d = w.governed ? governor.decide("search_products", { query }) : null;
        const result = d?.action === "replay" ? replayPayload("search_products", d.previousResult) : await t.searchV2Products({ query, allowedIds: config.productPolicy?.allowedProductIds, priceChannel: config.productPolicy?.priceChannel });
        if (d?.action === "run") governor.record("search_products", { query }, result);
        w.toolResults.push(result);
        return result;
      } }) } };
    },
  };
});
vi.mock("@/services/ai-v2/state", () => ({
  getV2ConversationState: async () => (w.state ? { ...w.state, collectedVariables: JSON.parse(JSON.stringify(w.state.collectedVariables)) } : null),
  upsertV2ConversationState: async (x: any) => { if (w.dead) throw new Crash("morto"); if (w.stateFail.skip > 0) w.stateFail.skip--; else if (w.stateFail.n > 0) { w.stateFail.n--; throw new Crash("falha ao gravar o estado"); } if (w.crashAt === "state") { w.crashAt = ""; w.dead = true; throw new Crash("estado"); } w.state = { collectedVariables: x.collectedVariables ?? w.state?.collectedVariables ?? {}, owner: x.owner ?? w.state?.owner }; return w.state; },
}));
vi.mock("@/services/ai-v2/agent-task", () => ({ createAgentTask: async (x: any) => { if (w.dead) throw new Crash("morto"); w.tasks.push(x.content); return {}; } }));
vi.mock("@/services/ai-v2/log", () => ({ logV2Turn: async (x: any) => { w.logs.push(x); } }));
vi.mock("../switch", () => ({ hasTag: async () => w.stopTagged }));
// `w.realMerge`: usa o `merge.ts` de verdade (a classificação clean/executed_unsent/sent e a absorção vêm dele); só o turn-manager (banco) é dublê.
vi.mock("../merge", async (orig) => { const real = await orig<typeof import("../merge")>(); return { ...real, checkpointBeforeSend: async (x: any) => { if (w.realMerge) return real.checkpointBeforeSend(x); const c = w.checkpoints.shift(); return c ? c(x) : { kind: "keep", reason: "none_waiting", situation: "clean" }; } }; });
vi.mock("@/services/ai/turn-manager", async (orig) => ({
  ...(await orig<object>()),
  peekNewerWaitingTurn: async () => (w.waitingTurn ? { waiting: true, waitingTurnIds: ["t-novo"], alreadyAbsorbed: false } : { waiting: false, waitingTurnIds: [], alreadyAbsorbed: false }),
  absorbNewerTurn: async () => { const t = w.waitingTurn; if (!t) return { absorbed: false, reason: "none_waiting" }; w.waitingTurn = null; return { absorbed: true, absorbedTurnIds: ["t-novo"], messageIds: ["i-novo"], text: t }; },
}));
vi.mock("../price", async (orig) => ({ ...(await orig<object>()), loadIndividualPrices: async () => h.w.individual }));
vi.mock("@/services/ai-v2/agenda", async (orig) => ({ ...(await orig<object>()), agendaTimezone: () => "UTC", isOptOut: () => false }));
vi.mock("@/services/outbound-messaging", () => ({ createInternalNoteOnConversation: async (x: any) => { if (w.dead) throw new Crash("morto"); w.notes.push(x.content); w.history.push({ id: `n${++w.seq}`, direction: "out", content: x.content, createdAt: new Date(w.clock++), isPrivate: true }); return { ok: true }; } }));
vi.mock("@/services/ai-v2/actions", async () => {
  const { buildV2ProductCard } = await import("@/services/ai-v2/product-card");
  const push = (text: string) => w.history.push({ id: `m${++w.seq}`, direction: "out", content: text, createdAt: new Date(++w.clock), isPrivate: false, aiAgentUserId: "agente-1" });
  return {
    v2HumanBehavior: () => ({}),
    executeV2Actions: async (acts: any[]) => {
      const out: any[] = [];
      for (const action of acts) {
        if (w.dead) throw new Crash("morto");
        w.actions.push(action);
        if (action.type === "send_product") {
          const card = w.cardFails ? null : await buildV2ProductCard({ organizationId: "org-1", productId: action.productId, priceChannel: "Delta" });
          if (!card) { out.push({ action, ok: false, error: "no_card" }); continue; }
          w.sent.push(card.text ?? ""); const before = w.history.length; push(card.text ?? ""); if (w.cardMsgs === 2) push(`legenda ${card.text ?? ""}`.slice(0, 40));
          const ids = w.history.slice(before).map((m) => m.id);
          if (w.crashAt === "afterAction") { w.crashAt = ""; w.dead = true; throw new Crash("depois da ação"); }
          out.push({ action, ok: true, sentMessageIds: ids });
          continue;
        }
        out.push({ action, ok: true });
      }
      return { results: out };
    },
    sendV2TextMessage: async (x: any) => {
      if (w.dead) throw new Crash("morto");
      if (w.crashAt === "beforeSend") { w.crashAt = ""; w.dead = true; throw new Crash("antes do envio"); }
      if (w.crashAt === "deadBeforeSend") { w.crashAt = ""; w.dead = true; throw new Crash("morreu antes da resposta"); }
      if (w.crashAt === "throwSend") { w.crashAt = ""; throw new Error("provedor fora"); }
      if (w.history.some((m) => m.direction === "out" && !m.isPrivate && m.content === x.text)) return { sent: false, reason: "near_duplicate" };
      w.sent.push(x.text); push(w.rewriteSend ? x.text.replace(/boa noite/gi, "Bom dia") : x.text); // o envio real corrige a saudação pelo relógio
      if (w.crashAt === "afterSend") { w.crashAt = ""; w.dead = true; throw new Crash("depois do envio"); }
      return { sent: true };
    },
  };
});
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: async (args: any) => {
    if (w.dead) throw new Crash("morto");
    ((w as any).modelKeys ??= []).push(args.apiKey);
    const sys = String(args.system);
    if (sys.startsWith("Você confere uma mensagem de atendimento antes do envio")) { w.trips.check++; return { text: w.claimVerdict, inputTokens: 1, outputTokens: 1, toolCalls: [] }; }
    if (sys.startsWith("Você confere uma mensagem de atendimento.")) { const q = String(args.messages[0].content); w.asks.push(q); return { text: q.startsWith("Aviso em vigor") ? w.noticeVerdict : w.quoteVerdict, inputTokens: 1, outputTokens: 1, toolCalls: [] }; }
    const kind = args.toolChoice === "none" ? "redo" : args.toolChoice === "required" ? "replyOnly" : "main";
    w.trips[kind as "main"]++;
    w.seen.push({ kind, toolNames: Object.keys(args.tools ?? {}), lastUser: String(args.messages.at(-1)?.content ?? ""), system: sys });
    const step = w.script.shift();
    if (!step) throw new Error(`roteiro acabou (${kind})`);
    if (kind === "main") (w as any).timeouts = [...((w as any).timeouts ?? []), args.timeoutMs];
    if ((w as any).slowAfterTools && kind === "main") {
      // Simula o prazo estourando no meio do laço: as ferramentas já rodaram e o retry chamaria onAttempt de novo.
      (w as any).slowAfterTools = false;
      args.onAttempt?.();
      await step({ tools: args.tools, kind, messages: args.messages });
      args.onAttempt?.();
      throw new Error("não deveria recomeçar");
    }
    return step({ tools: args.tools, kind, messages: args.messages });
  },
}));

import { PROFILE_PRECEDENCE, runGatewayTurn } from "../turn";
import { runWithV2Trace, takeV2Facts } from "@/services/ai-v2/trace";
import { profilePromptSection } from "@/services/ai-v2/conversation-profile";
import { engineInstructions } from "../decision";
import { exitMarkActive, readGatewayState } from "../conv-state";
import { noticesForTurn, noticesPromptSection } from "@/services/ai-v2/notices";
import { loadActionLedger, runOnce } from "../once";
import { textKey } from "../commitments";

// ───────── roteiro do modelo ─────────
const LEIT = { momento: "avaliando", mudou: { houve: false, texto: "" }, criterio: "", objecao: "nenhuma", sinal_compra: "nenhum", saida: "nenhuma", inconsistencia: { houve: false, texto: "" }, falta_saber: "", confianca: "alta" };
type Say = { calls?: Array<[string, any]>; leitura?: Record<string, any>; estrategia?: string; mensagem?: string; raw?: any; text?: string; finishReason?: string; loose?: string };
/** Um passo do modelo: executa as ferramentas pedidas (como o laço real) e devolve a ferramenta final (ou texto). */
const say = (s: Say) => async ({ tools }: { tools: any }) => {
  for (const [name, targs] of s.calls ?? []) await tools[name].execute(targs, {});
  if (s.text !== undefined) return { text: s.text, finishReason: s.finishReason, inputTokens: 1, outputTokens: 1, toolCalls: [] };
  const args = s.raw ?? { leitura: { ...LEIT, ...(s.leitura ?? {}) }, estrategia: s.estrategia ?? "informar", mensagem: s.mensagem ?? "ok" };
  return { text: s.loose ?? "", finishReason: s.finishReason, inputTokens: 1, outputTokens: 1, toolCalls: [{ toolName: "reply", args, result: undefined }] };
};
const script = (...s: Say[]) => { w.script.push(...s.map(say)); };

const CFG = () => ({ globalRules: [], themes: [], tone: "", emojis: "", model: "m", fallback: { error: { message: "Recebi sua mensagem e a equipe vai ver." } }, objective: "ajudar a pessoa a decidir", productPolicy: { enabled: true, sendCard: true, priceChannel: "Delta", priceAlternatives: ["Gama", "Beta", "Alfa"], priceMaxDiscountPercent: 25, allowedProductIds: undefined } });
let turnSeq = 0;
/** Mensagem nova do cliente na conversa + argumentos do turno. */
const inbound = (text: string, over: Record<string, unknown> = {}) => {
  const id = `i${++w.seq}`;
  w.history.push({ id, direction: "in", content: text, createdAt: new Date(w.clock += 1000), isPrivate: false });
  turnSeq += 1;
  return { orgId: "org-1", conversationId: "c1", contactId: "p1", turnId: `turn-${turnSeq}`, channel: (w as any).channel ?? "whatsapp", userMessage: text, messageIds: [id], attempt: 0, claimedAt: new Date(1),
    agent: { userId: "agente-1", configId: "cfg-1" }, config: CFG(), context: {}, actionCtx: { autonomyMode: "AUTONOMOUS", dealId: "d1" }, stopTag: "parar", ownsTurn: async () => !w.lost, ...over } as never;
};
const reset = () => {
  Object.assign(w, { stateFail: { skip: 0, n: 0 }, lost: false, cardMsgs: 1, cardFails: false, realMerge: false, governed: false, toolResults: [], waitingTurn: null, rewriteSend: false, quoteVerdict: "NAO", noticeVerdict: "SIM", claimVerdict: "OK", asks: [], clock: 1_000_000, seq: 0, history: [], sent: [], notes: [], tasks: [], actions: [], logs: [], trips: { main: 0, redo: 0, replyOnly: 0, check: 0 }, dead: false, crashAt: "", state: { collectedVariables: {} }, script: [], seen: [], individual: new Map(), checkpoints: [], stopTagged: false, scheduling: false, products: [ROW("a", "Item a"), ROW("z", "Item z", [{ channel: "Zeta", price: 1000, discountPercent: 5 }, { channel: "Eta", price: 1000, discountPercent: 8 }])] });
  w.ledger.clear(); turnSeq = 0;
};
/** `presented` do estado, reduzido ao nome da opção de cada compromisso (o valor está em `gwv`). */
const gw = () => { const p = readGatewayState(w.state?.collectedVariables).presented; return p && Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.map((c) => (typeof c === "string" ? c : c.option ?? `#${c.finalPrice}`))])); };
const gwv = () => readGatewayState(w.state?.collectedVariables).presented;
const lastLog = () => w.logs.at(-1);
const cardsWithFalsePromo = () => w.sent.filter((t) => /De R\$ ([\d.,]+) por R\$ \1\b/.test(t));
const merged = (text: string, kind: "redo_all" | "rewrite") => (x: any) => ({ kind, situation: kind === "redo_all" ? "clean" : "executed_unsent", absorbedTurnIds: ["t-novo"], absorbedMessageIds: ["i-novo"], absorbedText: text, mergedUserMessage: `${x.userMessage}\n${text}` });
const attempt = (a: any) => ({ ...a, attempt: 1 });
beforeEach(reset);

describe("contrato de decisão: formato", () => {
  it("só a mensagem vai ao cliente; leitura e estratégia ficam no registro do turno; a ferramenta final existe", async () => {
    script({ leitura: { momento: "comparando", objecao: "preco", criterio: "o que pesa é o valor" }, estrategia: "dar_espaco", mensagem: "Entendo. Posso ajudar a comparar." });
    const out = await runGatewayTurn(inbound("só estou pesquisando"));
    expect(w.sent).toEqual(["Entendo. Posso ajudar a comparar."]);
    expect(out.sentReply).toBe("Entendo. Posso ajudar a comparar.");
    expect(w.sent.join(" ")).not.toMatch(/comparando|dar_espaco|momento|o que pesa/);
    expect(lastLog().llmOutput.gateway).toMatchObject({ contrato: "ok", estrategia: "dar_espaco", leitura: { momento: "comparando", objecao: "preco", criterio: "o que pesa é o valor" } });
    expect(w.seen[0].toolNames).toContain("reply");
    expect(w.seen[0].system).toContain("Objetivo deste atendimento: ajudar a pessoa a decidir");
    expect(w.seen[0].system).not.toContain("proponha um próximo passo");
  });
  it("mesmo número de idas ao modelo que o formato antigo (texto simples): 1 principal; sem afirmação de ação, sem conferência", async () => {
    script({ mensagem: "Olá! Como posso ajudar?" });
    await runGatewayTurn(inbound("oi"));
    const withContract = { ...w.trips };
    reset();
    script({ text: "Olá! Como posso ajudar?" });
    await runGatewayTurn(inbound("oi"));
    expect(w.trips).toEqual(withContract);
    expect(withContract).toEqual({ main: 1, redo: 0, replyOnly: 0, check: 0 });
  });
  it("mensagem que afirma ação continua passando pela conferência", async () => {
    script({ mensagem: "Anotei seu pedido e avisei a equipe." });
    await runGatewayTurn(inbound("quero falar com alguém"));
    expect(w.trips.check).toBeGreaterThanOrEqual(1);
  });
  it("formato quebrado (valor fora da lista): envia só a mensagem, registra a falha, nada vaza", async () => {
    script({ raw: { leitura: { momento: "empolgado", saida: "despedida" }, estrategia: "inventada", mensagem: "Tudo bem, até logo." } });
    await runGatewayTurn(inbound("tchau"));
    expect(w.sent).toEqual(["Tudo bem, até logo."]);
    const g = lastLog().llmOutput.gateway;
    expect(g.contrato).toBe("broken");
    expect(g.problemas.join(" ")).toMatch(/momento|estrategia/);
    expect(JSON.stringify(w.sent)).not.toMatch(/empolgado|inventada/);
  });
  it("modelo escreve texto em vez de chamar a ferramenta: o texto é a mensagem (contrato ausente, registrado)", async () => {
    script({ text: "Claro, posso ajudar." });
    await runGatewayTurn(inbound("oi"));
    expect(w.sent).toEqual(["Claro, posso ajudar."]);
    expect(lastLog().llmOutput.gateway.contrato).toBe("missing");
  });
  it("contrato escrito como JSON no texto: só `mensagem` sai; JSON sem `mensagem` nunca vai ao cliente", async () => {
    script({ text: JSON.stringify({ leitura: LEIT, estrategia: "informar", mensagem: "Resposta limpa." }) });
    await runGatewayTurn(inbound("oi"));
    expect(w.sent).toEqual(["Resposta limpa."]);
    reset();
    script({ text: JSON.stringify({ leitura: LEIT, estrategia: "informar" }) }, { text: "Posso ajudar com algo?" });
    await runGatewayTurn(inbound("oi"));
    expect(w.sent.join(" ")).not.toMatch(/momento|leitura|estrategia/);
  });
  it("o turno NÃO apaga o registro durável (quem apaga é o motor, só quando não haverá nova tentativa) e o registro não guarda texto", async () => {
    script({ calls: [["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." });
    await runGatewayTurn(inbound("manda o cartão do Item a"));
    expect(w.ledger.size).toBeGreaterThan(0);
    expect([...w.ledger.values()].some((r) => /Enviei o cart|manda o cart/.test(r.value))).toBe(false);
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
  });
});

describe("chave do modelo que responde", () => {
  it("modelo Claude: a resposta e a conferência usam a chave da Anthropic; as ferramentas seguem com a da OpenAI", async () => {
    (w as any).modelKeys = [];
    script({ mensagem: "Anotei seu pedido e avisei a equipe." });
    await runGatewayTurn(inbound("quero falar com alguém", { config: { ...CFG(), model: "claude-opus-5" } }));
    expect(w.trips.check).toBeGreaterThanOrEqual(1);
    expect((w as any).modelKeys.length).toBeGreaterThanOrEqual(2);
    expect(new Set((w as any).modelKeys)).toEqual(new Set(["k-anthropic"]));
    expect((w as any).toolKey).toBe("k");
  });
  it("modelo da OpenAI: tudo segue com a chave da OpenAI", async () => {
    (w as any).modelKeys = [];
    script({ mensagem: "Anotei seu pedido e avisei a equipe." });
    await runGatewayTurn(inbound("quero falar com alguém"));
    expect(new Set((w as any).modelKeys)).toEqual(new Set(["k"]));
    expect((w as any).toolKey).toBe("k");
  });
});

describe("prazo do laço com ferramentas", () => {
  it("o laço tem prazo próprio e não recomeça depois de consultar ou agir: a resposta sai pela redação final", async () => {
    (w as any).slowAfterTools = true;
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "nunca enviada" }, { text: "O Item a sai por R$ 1000,00." });
    await runGatewayTurn(inbound("quanto custa o Item a?"));
    expect((w as any).timeouts[0]).toBe(150_000);
    expect(w.trips.main).toBe(1);
    expect(w.trips.redo).toBe(1);
    expect(w.sent.at(-1)).toBe("O Item a sai por R$ 1000,00.");
  });
});

describe("valor máximo que a pessoa disse", () => {
  it("valor acima do máximo: uma reescrita; o máximo fica guardado e volta como contexto no turno seguinte", async () => {
    script({ calls: [["search_products", { query: "Item a" }]], leitura: { valor_maximo: "R$ 500", objecao: "preco" }, mensagem: "O Item a sai por R$ 1000,00. Cabe pra você?" },
      { mensagem: "O Item a sai por R$ 1000,00, acima do que você pode pagar. O que ajudaria a decidir?" });
    await runGatewayTurn(inbound("quanto é o Item a? meu máximo é 500"));
    expect(w.trips.replyOnly).toBe(1);
    expect(w.sent.at(-1)).toBe("O Item a sai por R$ 1000,00, acima do que você pode pagar. O que ajudaria a decidir?");
    expect(readGatewayState(w.state!.collectedVariables).read?.limite).toBe(500);
    script({ mensagem: "Pra quando você pensa em começar?" });
    await runGatewayTurn(inbound("vou pensar"));
    expect(w.seen.at(-1)!.system).toContain('"valor_maximo_dito_pela_pessoa":500');
    expect(w.trips.replyOnly).toBe(1);
  });
  it("valor dentro do máximo: nenhuma ida a mais ao modelo", async () => {
    script({ calls: [["search_products", { query: "Item a" }]], leitura: { valor_maximo: "2000" }, mensagem: "O Item a sai por R$ 1000,00. Quer seguir?" });
    await runGatewayTurn(inbound("quanto é o Item a? posso até 2000"));
    expect(w.trips.replyOnly).toBe(0);
    expect(w.sent.at(-1)).toBe("O Item a sai por R$ 1000,00. Quer seguir?");
  });
});

describe("negociação progressiva no turno (oferta inicial → alternativas, uma por vez, até esgotar)", () => {
  it("ponta a ponta com compromisso preservado entre turnos", async () => {
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "O Item a sai por R$ 1000,00.", estrategia: "informar" });
    await runGatewayTurn(inbound("quanto custa o Item a?"));
    expect(w.seen[0].toolNames).toContain("request_next_price_option");
    expect(gw()).toEqual({ a: ["Delta"] });
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], leitura: { objecao: "preco", momento: "negociando" }, estrategia: "apresentar_alternativa", mensagem: "Consigo por R$ 900,00." });
    await runGatewayTurn(inbound("tá caro, tem como melhorar?"));
    expect(w.sent.at(-1)).toBe("Consigo por R$ 900,00.");
    expect(gw()).toEqual({ a: ["Delta", "Gama"] });
    let facts3: any;
    w.script.push(async ({ tools }) => {
      facts3 = ((await tools.search_products.execute({ query: "Item a" }, {})) as any).products[0].priceFacts;
      const n: any = await tools.request_next_price_option.execute({ productId: "a" }, {});
      expect(n.priceFacts.next.option).toBe("Beta");
      return say({ mensagem: "Chego a R$ 800,00.", estrategia: "apresentar_alternativa" })({ tools });
    });
    await runGatewayTurn(inbound("ainda está caro"));
    expect(facts3).toMatchObject({ finalPrice: 900, source: "presented", hasMore: true });
    expect(facts3).not.toHaveProperty("next");
    expect(gw()).toEqual({ a: ["Delta", "Gama", "Beta"] });
    w.script.push(async ({ tools }) => {
      await tools.search_products.execute({ query: "Item a" }, {});
      const n: any = await tools.request_next_price_option.execute({ productId: "a" }, {});
      expect(n.priceFacts.next).toBeUndefined();
      expect(n.priceFacts).toMatchObject({ finalPrice: 800, source: "presented", needsTeam: true, hasMore: false });
      expect(n.note).toMatch(/não prometa/i);
      return say({ mensagem: "Registrei seu pedido para a equipe analisar. Por ora fica R$ 800,00.", estrategia: "registrar_pedido" })({ tools });
    });
    await runGatewayTurn(inbound("e se for à vista, dá mais desconto?"));
    expect(w.tasks).toHaveLength(1);
    expect(w.tasks[0]).toMatch(/Pedido de condição/);
    expect(w.notes.filter((n) => /Pedido de condição/.test(n))).toHaveLength(1);
    expect(gw()).toEqual({ a: ["Delta", "Gama", "Beta"] });
    expect(readGatewayState(w.state!.collectedVariables).requests).toHaveLength(1);
    let facts5: any;
    w.script.push(async ({ tools }) => { facts5 = ((await tools.search_products.execute({ query: "Item a" }, {})) as any).products[0].priceFacts; return say({ mensagem: "Fica em R$ 800,00." })({ tools }); });
    await runGatewayTurn(inbound("fechado então"));
    expect(facts5).toMatchObject({ finalPrice: 800 });
  });

  it("condição do negócio prevalece: alternativa pior que a vigente é pulada", async () => {
    w.individual = new Map([["a", { unitPrice: 1000, discount: 15, source: "adjusted" }]]);
    let facts: any, next: any;
    w.script.push(async ({ tools }) => {
      facts = ((await tools.search_products.execute({ query: "Item a" }, {})) as any).products[0].priceFacts;
      next = ((await tools.request_next_price_option.execute({ productId: "a" }, {})) as any).priceFacts;
      return say({ mensagem: "Fica R$ 800,00." })({ tools });
    });
    await runGatewayTurn(inbound("qual o valor do Item a?"));
    expect(facts).toMatchObject({ finalPrice: 850, source: "adjusted" });
    expect(next.next.option).toBe("Beta");
  });

  it("valor que o modelo cita e a consulta não trouxe é cortado antes de ir ao cliente", async () => {
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "O Item a sai por R$ 777,00." }, { text: "O Item a sai por R$ 1000,00." });
    await runGatewayTurn(inbound("quanto custa o Item a?"));
    expect(w.sent.join(" ")).not.toContain("777");
  });

  it("reescrita por valor sem fonte: consulta longa não esconde a alternativa liberada nem o pedido registrado neste turno", async () => {
    w.products[0].description = "x".repeat(9000);
    let asked = "", asSaid = true;
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }], ["request_better_terms", { request: "fecho por R$ 700,00" }]], estrategia: "registrar_pedido", mensagem: "R$ 750,00 eu não consigo. Registrei seu pedido; consigo R$ 900,00." });
    w.script.push(async ({ messages }) => { asked = String(messages.at(-1).content); asSaid = messages.some((m: any) => m.role === "assistant" && String(m.content).includes("750,00")); return { text: "Esse valor eu não consigo. Registrei seu pedido; consigo R$ 900,00.", toolCalls: [], inputTokens: 1, outputTokens: 1 }; });
    await runGatewayTurn(inbound("se fizer por R$ 700,00 eu fecho"));
    // O rascunho barrado nunca aparece como fala do atendimento: o cliente não o leu.
    expect(asSaid).toBe(false);
    expect(asked).toContain("NÃO foi enviado");
    expect(asked).toContain("Já consultado e feito neste turno");
    expect(asked).toContain("Pedido registrado para a equipe");
    expect(asked).toContain("900");
    expect(w.sent.at(-1)).toBe("Esse valor eu não consigo. Registrei seu pedido; consigo R$ 900,00.");
  });

  it("reescrita que perde o valor autorizado: vale a resposta original sem a frase barrada", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "R$ 750,00 eu não consigo. Consigo R$ 900,00. Quer seguir?" }, { text: "Preciso confirmar a condição. Posso verificar?" });
    await runGatewayTurn(inbound("se fizer por R$ 700,00 eu fecho"));
    expect(w.sent.at(-1)).toBe("Consigo R$ 900,00. Quer seguir?");
    expect(w.seen.find((x) => x.kind === "main")!.system).toContain("Número que só a pessoa disse");
  });

  const QUOTE = { calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]] as Array<[string, any]>, estrategia: "apresentar_alternativa" };

  it("valor que a pessoa citou pode ser escrito como citação, depois da conferência que diz que não é aceite", async () => {
    script({ ...QUOTE, mensagem: "Você falou em R$ 700,00; a diferença para cá é de R$ 200,00. Consigo R$ 900,00." });
    await runGatewayTurn(inbound("vi por 700 em outro lugar"));
    expect(w.sent).toEqual(["Você falou em R$ 700,00; a diferença para cá é de R$ 200,00. Consigo R$ 900,00."]);
    expect(w.trips.redo).toBe(0);
  });

  it("valor que a pessoa citou oferecido como condição nossa não sai", async () => {
    w.quoteVerdict = "SIM";
    script({ ...QUOTE, mensagem: "Faço por R$ 700,00 pra você. Consigo R$ 900,00." }, { text: "Faço por R$ 700,00 pra você. Consigo R$ 900,00." });
    await runGatewayTurn(inbound("vi por 700 em outro lugar"));
    expect(w.sent).toEqual(["Consigo R$ 900,00."]);
  });

  it("valor do cliente aceito segundo o conferente: o valor autorizado fica, mesmo com a reescrita sem ele ou vazia", async () => {
    w.quoteVerdict = "SIM";
    script({ ...QUOTE, mensagem: "R$ 700,00 eu não consigo. Consigo R$ 900,00. Quer seguir?" }, { text: "Preciso confirmar a condição. Posso verificar?" });
    await runGatewayTurn(inbound("se fizer por R$ 700,00 eu fecho"));
    expect(w.sent.at(-1)).toBe("Consigo R$ 900,00. Quer seguir?");
    reset();
    w.quoteVerdict = "SIM";
    script({ ...QUOTE, mensagem: "Faço por R$ 700,00. Consigo R$ 900,00. Quer seguir?" }, { text: "" });
    const out = await runGatewayTurn(inbound("se fizer por R$ 700,00 eu fecho"));
    expect(w.sent).toEqual(["Consigo R$ 900,00. Quer seguir?"]);
    expect(out.handoff).toBe(false);
  });

  it("valor do cliente recusado e reescrita vazia ou reprovada: sai o resto do texto, sem reserva nem equipe", async () => {
    for (const rewrite of ["", "Já avisei a equipe."]) {
      reset();
      w.quoteVerdict = "SIM";
      w.claimVerdict = "Já avisei a equipe.";
      script({ mensagem: "Faço por R$ 700,00. Posso ajudar em algo mais?" }, { text: rewrite });
      const out = await runGatewayTurn(inbound("se fizer por R$ 700,00 eu fecho"));
      expect(w.sent).toEqual(["Posso ajudar em algo mais?"]);
      expect(out.handoff).toBe(false);
    }
  });

  // Rascunhos vistos na bancada (dados sintéticos): busca com vários preços cheios, alternativa liberada e valor de outro lugar citado.
  const bench = () => {
    const row = (id: string, name: string, list: number) => ({ ...ROW(id, name, [{ channel: "Delta", price: list, discountPercent: 15 }, { channel: "Gama", price: list, discountPercent: 20 }]), price: list });
    w.products = [row("a", "Logística", 193.93), row("b", "Logística Reversa", 250), row("c", "Logística Portuária", 310)];
    w.state = { collectedVariables: { gateway: { presented: { a: [{ option: "Delta", finalPrice: 164.84, listPrice: 193.93, discountPercent: 15, at: "2026-01-01T00:00:00.000Z" }] } } } };
    return { ...CFG(), notices: [{ id: "n", title: "Condição", message: "15% no primeiro período, 10% do segundo em diante; reajuste entre 5,6% e 15%.", startsAt: "2000-01-01T00:00:00Z", endsAt: "2999-01-01T00:00:00Z" }] };
  };
  const SEARCH: [string, any] = ["search_products", { query: "Logística" }];
  const NEXT: [string, any] = ["request_next_price_option", { productId: "a" }];

  it("valor de aviso do produto já apresentado sai mesmo com a busca trazendo vários preços cheios", async () => {
    const config = bench();
    const draft = "A partir do segundo semestre, fica em R$ 174,54 por mês, com 10% de desconto sobre a mensalidade cheia. Quer seguir com a inscrição? 😊";
    script({ calls: [SEARCH], mensagem: draft });
    await runGatewayTurn(inbound("mas vai pra quanto?", { config }));
    expect(w.sent).toEqual([draft]);
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toContain("Conta: R$ 174,54, calculado sobre o preço cheio R$ 193,93 de Logística.");
  });

  const DRAFT = "Você viu por R$ 159 na Uninove; a condição que te passei aqui ficava R$ 5,84 a mais por mês. Consigo te oferecer Logística por R$ 155,14 ao mês, R$ 3,86 a menos que o valor que você viu 😊 Quer seguir com a inscrição?";
  const REDO = "Na Uninove você viu por R$ 159, né? Aqui consigo uma condição de R$ 155,14 por mês, R$ 3,86 a menos 😊\n\nQuer seguir com a inscrição?";

  it("citação mais alternativa autorizada, conferente NAO: sai a mensagem inteira, com o contexto entregue ao conferente", async () => {
    const config = bench();
    script({ calls: [SEARCH, NEXT], mensagem: DRAFT });
    await runGatewayTurn(inbound("vi na uninove por 159", { config }));
    expect(w.sent).toEqual([DRAFT]);
    expect(w.asks[0]).toContain("Preço nosso com fonte: R$ 155,14.");
    expect(w.asks[0]).toContain("aceita, confirma ou oferece");
    expect(w.asks[0]).toContain("é comparação, não desconto, desde que no mesmo sentido da conta conferida.");
    expect(w.asks[0]).toContain("Valor citado pela pessoa: R$ 159,00.");
    expect(w.asks[0]).toContain("Conta conferida: o nosso preço R$ 164,84 fica R$ 5,84 acima de R$ 159,00; o nosso preço R$ 155,14 fica R$ 3,86 abaixo de R$ 159,00.");
    expect(w.asks[0]).toContain("Se a mensagem troca o sentido da conta");
  });

  it("conferente SIM: a alternativa liberada chega à pessoa e o valor citado não (redação dirigida ou o mínimo)", async () => {
    for (const directed of ["Consigo Logística por R$ 155,14 ao mês. Quer seguir?", REDO, ""]) {
      reset();
      const config = bench();
      w.quoteVerdict = "SIM";
      script({ calls: [SEARCH, NEXT], mensagem: DRAFT }, { text: REDO }, { text: directed });
      const out = await runGatewayTurn(inbound("vi na uninove por 159", { config }));
      expect(w.sent).toHaveLength(1);
      expect(w.sent[0]).toContain("155,14");
      expect(w.sent[0]).not.toContain("159");
      expect(out.handoff).toBe(false);
    }
    expect(w.sent[0].replace(/\u00a0/g, " ")).toBe("Logística: R$ 155,14\n\nQuer seguir com a inscrição?");
  });

  it("diferença calculada é apresentada ao conferente como conta, não como fala do cliente", async () => {
    script({ ...QUOTE, mensagem: "A diferença é de R$ 200,00. Consigo R$ 900,00." });
    await runGatewayTurn(inbound("vi por 700 em outro lugar"));
    const ask = w.asks.find((q) => q.includes("R$ 200,00"))!;
    expect(ask).toContain("Conta conferida: o nosso preço R$ 900,00 fica R$ 200,00 acima de R$ 700,00.");
    expect(ask).not.toContain("Valor citado pela pessoa: R$ 200,00");
  });

  it("só valor citado, sem conta: a pergunta não fala de conta nem de sentido", async () => {
    script({ ...QUOTE, mensagem: "Você viu por R$ 700,00. Consigo R$ 900,00." });
    await runGatewayTurn(inbound("vi por 700 em outro lugar"));
    const ask = w.asks.find((q) => q.includes("Valor citado pela pessoa"))!;
    expect(ask).toContain("não é oferecê-lo.\n\n");
    expect(ask).not.toContain("Conta conferida");
    expect(ask).not.toContain("sentido da conta");
  });

  it("conta sobre percentual de aviso: só sai se o conferente disser SIM; abaixo do preço vigente nem chega a ele", async () => {
    const config = { ...CFG(), notices: [{ id: "n", title: "Segundo período", message: "10% sobre o preço cheio. Ex-clientes: 20%.", startsAt: "2000-01-01T00:00:00Z", endsAt: "2999-01-01T00:00:00Z" }] };
    w.individual = new Map([["a", { unitPrice: 1000, discount: 15, source: "adjusted" }]]);
    const msg = { calls: [["search_products", { query: "Item a" }]] as Array<[string, any]>, mensagem: "Depois fica R$ 900,00. Posso ajudar?" };
    script(msg);
    await runGatewayTurn(inbound("e depois?", { config }));
    expect(w.sent.at(-1)).toBe("Depois fica R$ 900,00. Posso ajudar?");
    expect(w.asks.at(-1)).toContain("Ex-clientes");
    w.noticeVerdict = "talvez";
    script({ ...msg, mensagem: "Faço por R$ 900,00 agora. Posso ajudar?" }, { text: "Posso ajudar?" });
    await runGatewayTurn(inbound("fecha?", { config }));
    expect(w.sent.at(-1)).toBe("Posso ajudar?");
    const asked = w.asks.length;
    script({ ...msg, mensagem: "Fica R$ 800,00. Quer ver?" }, { text: "Quer ver as condições?" });
    await runGatewayTurn(inbound("e agora?", { config }));
    expect(w.sent.at(-1)).toBe("Quer ver as condições?");
    expect(w.asks).toHaveLength(asked);
  });

  it("redação sem valores com promessa sem registro, ou sem conferência: vale a mensagem reserva", async () => {
    for (const verdict of ["Já avisei a equipe e ela vai aprovar seu desconto.", ""]) {
      reset();
      w.claimVerdict = verdict;
      script({ mensagem: "Fica R$ 555,00." }, { text: "Fica R$ 555,00." }, { text: "Já avisei a equipe e ela vai aprovar seu desconto." });
      await runGatewayTurn(inbound("quanto fica?"));
      expect(w.sent).toEqual(["Recebi sua mensagem e a equipe vai ver."]);
    }
  });

  it("primeira reescrita com promessa sem registro é descartada: fica a original sem a frase barrada", async () => {
    w.claimVerdict = "Já avisei a equipe.";
    script({ mensagem: "Fica R$ 555,00. Posso ajudar?" }, { text: "Já avisei a equipe." });
    await runGatewayTurn(inbound("quanto fica?"));
    expect(w.sent).toEqual(["Posso ajudar?"]);
  });

  it("resposta que o verificador esvazia ganha uma redação sem valores, sem mensagem reserva nem equipe", async () => {
    script({ mensagem: "Fica R$ 555,00." }, { text: "Fica R$ 555,00." }, { text: "Posso te mostrar as condições deste item?" });
    const out = await runGatewayTurn(inbound("quanto fica?"));
    expect(w.sent).toEqual(["Posso te mostrar as condições deste item?"]);
    expect(out.handoff).toBe(false);
    expect(w.notes).toEqual([]);
  });

  it("preço já apresentado segue como fonte sem nova consulta", async () => {
    script({ ...QUOTE, mensagem: "Consigo R$ 900,00." });
    await runGatewayTurn(inbound("tá caro"));
    script({ mensagem: "Continua R$ 900,00 para você." });
    await runGatewayTurn(inbound("qual era mesmo?"));
    expect(w.sent.at(-1)).toBe("Continua R$ 900,00 para você.");
    expect(w.trips.redo).toBe(0);
  });
});

describe("ponto de conferência antes de enviar (três casos) e uma só resposta", () => {
  it("nada executado, nada enviado: descarta o rascunho e responde tudo junto, em UMA mensagem", async () => {
    w.checkpoints.push(merged("Obrigado", "redo_all"));
    script({ leitura: { momento: "comparando" }, estrategia: "dar_espaco", mensagem: "RASCUNHO que não deve sair." });
    w.script.push(async ({ tools, messages }) => { expect(String(messages.at(-1).content)).toBe("Não, só pesquisei\nObrigado"); return say({ leitura: { momento: "saindo", saida: "despedida" }, estrategia: "encerrar", mensagem: "De nada! Boa pesquisa." })({ tools }); });
    await runGatewayTurn(inbound("Não, só pesquisei"));
    expect(w.sent).toEqual(["De nada! Boa pesquisa."]);
    expect(w.actions).toEqual([]);
    expect(lastLog().llmOutput.gateway.leitura.saida).toBe("despedida");
    expect(lastLog().llmOutput.gateway.reescritas).toBe(1);
  });

  it("ação já executada, mensagem não enviada: mantém o que foi feito, nada repete, só a mensagem é reescrita (só a ferramenta final)", async () => {
    w.checkpoints.push(merged("e manda o cartão do Item a também", "rewrite"));
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Enviei o cartão e consigo R$ 900,00." });
    w.script.push(async ({ tools, kind }) => { expect(kind).toBe("replyOnly"); expect(Object.keys(tools).filter((k) => !["search_products", "offers_by_price", "knowledge_search"].includes(k))).toEqual(["reply"]); return say({ estrategia: "apresentar_alternativa", mensagem: "Enviei o cartão do Item a e consigo R$ 900,00." })({ tools }); });
    await runGatewayTurn(inbound("tem desconto no Item a?"));
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
    expect(w.sent.filter((t) => t === "Enviei o cartão do Item a e consigo R$ 900,00.")).toHaveLength(1);
    expect(w.sent.some((t) => t === "Enviei o cartão e consigo R$ 900,00.")).toBe(false);
    expect(gw()).toEqual({ a: ["Gama"] });
    expect(cardsWithFalsePromo()).toEqual([]);
  });

  it("combinação rewrite + verificador de valores: valor sem fonte na reescrita não chega ao cliente", async () => {
    w.checkpoints.push(merged("e o valor?", "rewrite"));
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." }, { mensagem: "Enviei o cartão; o valor é R$ 555,00." }, { text: "Enviei o cartão; o valor está nele." });
    await runGatewayTurn(inbound("manda o cartão do Item a"));
    expect(w.sent.join(" ")).not.toContain("555");
    expect(w.sent.at(-1)).toBe("Enviei o cartão; o valor está nele.");
  });

  it("combinação: transferência pedida pelo agente no mesmo turno de uma absorção — uma nota, uma transferência, uma resposta; estado passa a 'pessoa'", async () => {
    w.checkpoints.push(merged("é urgente", "rewrite"));
    script({ calls: [["call_team", { cause: "customer_asked", evidence: "pediu para falar com alguém", summary: "Cliente quer falar com uma pessoa." }]], estrategia: "chamar_equipe", mensagem: "Avisei a equipe." }, { estrategia: "chamar_equipe", mensagem: "Avisei a equipe; é urgente e eu continuo aqui." });
    const out = await runGatewayTurn(inbound("quero falar com uma pessoa"));
    expect(w.notes.filter((n) => n === "Cliente quer falar com uma pessoa.")).toHaveLength(1);
    expect(w.actions.filter((x) => x.type === "handoff")).toHaveLength(1);
    expect(w.sent).toEqual(["Avisei a equipe; é urgente e eu continuo aqui."]);
    expect(out.handoff).toBe(true);
    expect(w.state!.owner).toBe("pessoa");
  });

  it("combinação: absorção + próxima alternativa já pedida — a alternativa é apresentada uma única vez", async () => {
    w.checkpoints.push(merged("e se eu pagar à vista?", "rewrite"));
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." }, { estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00, inclusive à vista." });
    await runGatewayTurn(inbound("tá caro"));
    expect(gw()).toEqual({ a: ["Gama"] });
    expect(w.sent).toEqual(["Consigo R$ 900,00, inclusive à vista."]);
  });

  it("mensagem já enviada (turno seguinte): não absorve; o turno novo roda sozinho", async () => {
    script({ mensagem: "Primeira resposta." }, { mensagem: "Segunda resposta." });
    await runGatewayTurn(inbound("primeira"));
    await runGatewayTurn(inbound("segunda"));
    expect(w.sent).toEqual(["Primeira resposta.", "Segunda resposta."]);
  });
});

describe("consulta repetida na mesma resposta (mensagem nova no meio do turno)", () => {
  const ask = async (second: string) => {
    w.governed = true;
    w.checkpoints.push(merged("e como funciona?", "redo_all"));
    const search: [string, any] = ["search_products", { query: "Item a" }];
    script({ calls: [search], mensagem: "O Item a sai por R$ 1.000,00." }, { calls: [search], mensagem: second });
    // Reescrita pedida pelo motor quando barra um valor: sem valores.
    script({ text: "Funciona assim." });
    await runGatewayTurn(inbound("esse valor vale até quando?"));
    expect(w.toolResults[1]).toMatchObject({ alreadyAttempted: true });
  };
  it("o preço da consulta continua com fonte quando o resultado volta embrulhado", async () => {
    await ask("O Item a sai por R$ 1.000,00. Funciona assim.");
    expect(w.sent).toEqual(["O Item a sai por R$ 1.000,00. Funciona assim."]);
  });
  it("valor que a consulta não devolveu continua barrado", async () => {
    await ask("O Item a sai por R$ 640,00.");
    expect(w.sent.join(" ")).not.toContain("640");
  });
});

describe("a condição gravada é a do cartão, mesmo com a consulta repetida depois da próxima alternativa", () => {
  const search: [string, any] = ["search_products", { query: "Item a" }];
  const next: [string, any] = ["request_next_price_option", { productId: "a" }];
  const offer: [string, any] = ["send_offer", { productId: "a" }];
  // Vigente 950; a próxima alternativa autorizada é 850.
  const bench = () => {
    w.governed = true;
    w.products = [ROW("a", "Item a", [{ channel: "Delta", price: 1000, discountPercent: 5 }, { channel: "Gama", price: 1000, discountPercent: 15 }])];
  };
  /** O cartão saiu com 850, é isso que fica gravado, e a consulta do turno seguinte devolve 850. */
  const expectCardPrice = async () => {
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
    expect(w.sent.filter((t) => t.includes("850,00"))).toHaveLength(1);
    expect(w.sent.join(" ")).not.toContain("950,00");
    expect(gwv()?.a?.map((c: any) => c.finalPrice)).toEqual([850]);
    w.toolResults.length = 0;
    script({ calls: [search], mensagem: "Certo." });
    await runGatewayTurn(inbound("quanto era mesmo?"));
    expect(w.toolResults.at(-1).products[0].priceFacts).toMatchObject({ finalPrice: 850, source: "presented" });
  };

  it("consulta, próxima alternativa, consulta repetida e cartão na mesma ida", async () => {
    bench();
    script({ calls: [search, next, search, offer], mensagem: "Enviei a proposta. Quer seguir?" });
    await runGatewayTurn(inbound("tem condição melhor?"));
    expect(w.toolResults[1]).toMatchObject({ alreadyAttempted: true });
    await expectCardPrice();
  });

  it("a conferência devolve o rascunho: a nova ida repete a consulta e envia o cartão", async () => {
    bench();
    w.claimVerdict = "Enviei o cartão do Item a.";
    script({ calls: [search, next], mensagem: "Enviei o cartão do Item a." });
    w.script.push(async (c: any) => { w.claimVerdict = "OK"; return say({ calls: [search, offer], mensagem: "Enviei o cartão do Item a. Quer seguir?" })(c); });
    await runGatewayTurn(inbound("tem condição melhor?"));
    expect(w.toolResults[1]).toMatchObject({ alreadyAttempted: true });
    await expectCardPrice();
  });

  // Refazer do zero depois de liberar a alternativa não acontece: a alternativa liberada conta como efeito.
  it("com o ponto de conferência real, a alternativa já liberada leva a reescrita, não a refazer do zero", async () => {
    bench();
    w.realMerge = true;
    w.waitingTurn = "e como funciona?";
    script({ calls: [search, next], mensagem: "Vou te enviar." }, { mensagem: "Funciona assim." });
    await runGatewayTurn(inbound("tem condição melhor?"));
    expect(w.seen.at(-1)!.lastUser).toContain("A pessoa escreveu mais enquanto você respondia");
  });

  // Refazer do zero ANTES da alternativa: a consulta original já não está na lista do turno e a repetição entra depois da alternativa.
  it.each<[string, [string, any]]>([
    ["outra busca", ["search_products", { query: "Item" }]],
    ["ordem de preço", ["offers_by_price", { order: "lowest" }]],
  ])("turno refeito, %s, alternativa, consulta original repetida e cartão: grava o valor do cartão", async (_, other) => {
    bench();
    w.realMerge = true;
    w.waitingTurn = "e como funciona?";
    script({ calls: [search], mensagem: "Vou ver." }, { calls: [other, next, search, offer], mensagem: "Enviei a proposta. Quer seguir?" });
    await runGatewayTurn(inbound("tem condição melhor?"));
    expect(w.seen.at(-1)!.lastUser).toContain("e como funciona?");
    expect(w.toolResults.at(-1)).toMatchObject({ alreadyAttempted: true });
    await expectCardPrice();
  });

  it("turno refeito, alternativa, outra busca, consulta original repetida e pedido à equipe: a repetição não ressuscita alternativa já usada", async () => {
    bench();
    w.realMerge = true;
    w.waitingTurn = "e como funciona?";
    let res: any;
    script({ calls: [search], mensagem: "Vou ver." });
    w.script.push(async ({ tools }: { tools: any }) => {
      await tools.request_next_price_option.execute({ productId: "a" }, {});
      await tools.search_products.execute({ query: "Item" }, {});
      await tools.search_products.execute(search[1], {});
      res = await tools.request_better_terms.execute({ request: "pediu um valor menor" }, {});
      return say({ mensagem: "Registrei seu pedido com a equipe." })({ tools });
    });
    await runGatewayTurn(inbound("tem condição melhor?"));
    expect(w.toolResults.at(-1)).toMatchObject({ alreadyAttempted: true });
    expect(res).toMatchObject({ ok: true, alternativaAutorizadaDisponivel: false, porProduto: { a: false } });
  });

  it("cartão de condição já apresentada em turno anterior não duplica o compromisso", async () => {
    bench();
    w.state = { collectedVariables: { gateway: { presented: { a: [{ option: "Gama", finalPrice: 850, listPrice: 1000, discountPercent: 15, at: "2026-01-01T00:00:00.000Z" }] } } } };
    script({ calls: [search, offer], mensagem: "Enviei a proposta. Quer seguir?" });
    await runGatewayTurn(inbound("manda o cartão"));
    await expectCardPrice();
  });
});

describe("conta do aviso no mesmo turno em que o cartão sai", () => {
  const row = (id: string, list: number) => ({ ...ROW(id, `Item ${id}`, [{ channel: "Delta", price: list, discountPercent: 15 }]), price: list });
  // Item a: cheio 163,47, vigente 138,95; com o percentual do aviso, 147,12. Item b: cheio 193,93, vigente 164,84; com o aviso, 174,54.
  const bench = (before = false, listB = 193.93) => {
    w.products = [row("a", 163.47), row("b", listB), row("c", 310)];
    if (before) w.state = { collectedVariables: { gateway: { presented: { b: [{ option: "Delta", finalPrice: listB === 163.47 ? 138.95 : 164.84, listPrice: listB, discountPercent: 15, at: "2026-01-01T00:00:00.000Z" }] } } } };
    return { ...CFG(), notices: [{ id: "n", title: "Condição", message: "15% no primeiro período, 10% do segundo em diante.", startsAt: "2000-01-01T00:00:00Z", endsAt: "2999-01-01T00:00:00Z" }] };
  };
  const turn = async (figure: string, before: boolean, o: { message?: string; cards?: string[]; listB?: number } = {}) => {
    const config = bench(before, o.listB), cards = o.cards ?? ["a"];
    const draft = o.message ?? `Do segundo período em diante fica ${figure}, com 10% sobre o preço cheio. Quer seguir?`;
    script({ calls: [["search_products", { query: "Item" }], ...cards.map((productId): [string, any] => ["send_offer", { productId }])], mensagem: draft }, { text: "Quer seguir?" });
    await runGatewayTurn(inbound("e depois?", { config }));
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(cards.length);
    return draft;
  };

  it("vários itens na busca, nenhum apresentado antes: a conta é do item do cartão", async () => {
    const draft = await turn("R$ 147,12", false);
    expect(w.sent.at(-1)).toBe(draft);
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toContain("Conta: R$ 147,12, calculado sobre o preço cheio R$ 163,47 de Item a.");
  });

  it("outro item já apresentado antes: o do cartão vale como base", async () => {
    const draft = await turn("R$ 147,12", true);
    expect(w.sent.at(-1)).toBe(draft);
    expect(w.asks[0]).toContain("Conta: R$ 147,12, calculado sobre o preço cheio R$ 163,47 de Item a.");
  });

  it("valor calculado sobre o preço cheio de outro item da busca, nunca apresentado, continua barrado", async () => {
    await turn("R$ 174,54", false);
    expect(w.sent.join(" ")).not.toContain("174,54");
    expect(w.asks).toEqual([]);
  });

  it("item apresentado antes continua valendo como base, e a conferência recebe o nome dele", async () => {
    const draft = await turn("R$ 174,54", true, { message: "No Item b, do segundo período em diante fica R$ 174,54, com 10% sobre o preço cheio. Quer seguir?" });
    expect(w.sent.at(-1)).toBe(draft);
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toContain("Conta: R$ 174,54, calculado sobre o preço cheio R$ 193,93 de Item b.");
  });

  it("valor de um item dito de outro, conferente NAO: barrado", async () => {
    w.noticeVerdict = "NAO";
    await turn("R$ 147,12", true, { message: "O Item b depois fica R$ 147,12. Quer seguir?" });
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toContain("Conta: R$ 147,12, calculado sobre o preço cheio R$ 163,47 de Item a.");
    expect(w.sent.join(" ")).not.toContain("147,12");
  });

  it("dois cartões no mesmo turno: a conta de cada item tem a sua base", async () => {
    const draft = await turn("", false, { cards: ["a", "b"], message: "Depois o Item a fica R$ 147,12 e o Item b R$ 174,54. Quer seguir?" });
    expect(w.sent.at(-1)).toBe(draft);
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toContain("R$ 147,12, calculado sobre o preço cheio R$ 163,47 de Item a.");
    expect(w.asks[0]).toContain("R$ 174,54, calculado sobre o preço cheio R$ 193,93 de Item b.");
    expect(gwv()?.a?.map((c: any) => c.finalPrice)).toEqual([138.95]);
    expect(gwv()?.b?.map((c: any) => c.finalPrice)).toEqual([164.84]);
  });

  it("valor que não é o cheio menos o percentual do aviso continua barrado", async () => {
    await turn("R$ 150,00", false);
    expect(w.sent.join(" ")).not.toContain("150,00");
    expect(w.asks).toEqual([]);
  });

  it("cartão que não saiu não identifica o item: continua barrado com preços cheios diferentes", async () => {
    w.cardFails = true;
    await turn("R$ 147,12", false);
    expect(w.sent.join(" ")).not.toContain("147,12");
    expect(w.asks).toEqual([]);
  });

  const CARD_A = "Itens com cartão enviado neste turno: Item a. Se a conta for de um item que não está nessa lista, só responda SIM se a mensagem deixar claro de qual item é o valor.";

  it("conta do item do cartão atribuída a outro item: a conferência sabe qual cartão saiu; NAO barra", async () => {
    w.noticeVerdict = "NAO";
    await turn("R$ 147,12", true, { message: "No Item b, do segundo período em diante fica R$ 147,12. Quer seguir?" });
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toContain(`\n\n${CARD_A}\n\nA mensagem abaixo apresenta`);
    expect(w.sent.join(" ")).not.toContain("147,12");
  });

  it("conta do item do cartão dita do próprio item, conferente SIM: sai", async () => {
    const draft = await turn("R$ 147,12", true, { message: "No Item a, do segundo período em diante fica R$ 147,12. Quer seguir?" });
    expect(w.sent.at(-1)).toBe(draft);
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toContain(CARD_A);
  });

  it("sem cartão no turno (não pedido ou com falha): a pergunta é exatamente a de sempre", async () => {
    const message = "No Item b, do segundo período em diante fica R$ 174,54. Quer seguir?";
    const expected = `Aviso em vigor:\n${noticesPromptSection(noticesForTurn(bench() as never, { message: "e depois?" }))}\n\nConta: R$ 174,54, calculado sobre o preço cheio R$ 193,93 de Item b.\n\nA mensagem abaixo apresenta R$ 174,54 de acordo com esse aviso, na situação que ele descreve e para o item da conta, e não como condição nova?\n\n${message}`;
    await turn("R$ 174,54", true, { message, cards: [] });
    expect(w.asks).toEqual([expected]);
    reset();
    w.cardFails = true;
    await turn("R$ 174,54", true, { message });
    expect(w.asks).toEqual([expected]);
  });

  it("mesmo preço cheio, cartão de um e fala sobre o outro já apresentado: a conta leva os dois itens", async () => {
    await turn("R$ 147,12", true, { listB: 163.47, message: "No Item b, do segundo período em diante fica R$ 147,12. Quer seguir?" });
    expect(w.asks).toHaveLength(1);
    expect(w.asks[0]).toContain("Conta: R$ 147,12, calculado sobre o preço cheio R$ 163,47 de Item a. R$ 147,12, calculado sobre o preço cheio R$ 163,47 de Item b.");
  });

  it("conferente NAO: a conta do item do cartão continua barrada", async () => {
    w.noticeVerdict = "NAO";
    await turn("R$ 147,12", false);
    expect(w.asks).toHaveLength(1);
    expect(w.sent.join(" ")).not.toContain("147,12");
  });
});

describe("reprocessamento do mesmo turno (falha, reinício, devolução à fila)", () => {
  it("antes de qualquer ação: a nova tentativa executa tudo uma vez só", async () => {
    const a = inbound("manda o cartão do Item a");
    w.script.push(async () => { w.dead = true; throw new Crash("caiu antes"); });
    await runGatewayTurn(a).catch(() => undefined);
    expect(w.sent).toEqual([]);
    w.dead = false;
    script({ calls: [["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." });
    await runGatewayTurn(attempt(a));
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
    expect(w.sent.filter((t) => t === "Enviei o cartão.")).toHaveLength(1);
  });

  it("depois da ação e antes de gravar/enviar: a ação não se repete e 'apresentadas' não duplica nem se perde", async () => {
    const a = inbound("tá caro, e manda o cartão");
    w.crashAt = "afterAction";
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }], ["send_offer", { productId: "a" }]], mensagem: "Consigo R$ 900,00 e enviei o cartão." });
    await runGatewayTurn(a).catch(() => undefined);
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
    expect(gw() ?? {}).toEqual({});
    w.dead = false;
    let facts: any;
    w.script.push(async ({ tools }) => {
      await tools.search_products.execute({ query: "Item a" }, {});
      const n: any = await tools.request_next_price_option.execute({ productId: "a" }, {});
      expect(n.priceFacts.next.option).toBe("Gama");
      const r: any = await tools.send_offer.execute({ productId: "a" }, {});
      expect(r.ok).toBe(true);
      facts = ((await tools.search_products.execute({ query: "Item a" }, {})) as any).products[0].priceFacts;
      return say({ mensagem: "Consigo R$ 900,00 e enviei o cartão." })({ tools });
    });
    await runGatewayTurn(attempt(a));
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
    expect(facts).toMatchObject({ finalPrice: 900, source: "presented" });
    expect(w.sent.filter((t) => t.startsWith("Consigo"))).toHaveLength(1);
    expect(gw()).toEqual({ a: ["Gama"] });
  });

  it("depois de enviar (queda no meio do envio): reprocessar não manda a mensagem de novo e a ação anterior não repete", async () => {
    const a = inbound("manda o cartão do Item a");
    w.crashAt = "afterSend";
    script({ calls: [["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." });
    await runGatewayTurn(a).catch(() => undefined);
    expect(w.sent.filter((t) => t === "Enviei o cartão.")).toHaveLength(1);
    w.dead = false;
    script({ calls: [["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão (de novo?)." });
    await runGatewayTurn(attempt(a));
    expect(w.sent.filter((t) => /^Enviei o cartão/.test(t))).toHaveLength(1);
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
  });

  it("depois de enviar e registrar a resposta: a nova tentativa devolve a resposta anterior sem chamar o modelo", async () => {
    const a = inbound("oi");
    script({ mensagem: "Olá!" });
    const { prismaBase } = await import("@/lib/prisma-base");
    const os = (prismaBase as any).organizationSetting, keep = os.deleteMany;
    os.deleteMany = async () => { throw new Error("db"); };
    await runGatewayTurn(a);
    os.deleteMany = keep;
    expect(w.ledger.size).toBeGreaterThan(0);
    const before = { ...w.trips };
    const out = await runGatewayTurn(attempt(a));
    expect(w.sent).toEqual(["Olá!"]);
    expect(out.sentReply).toBe("Olá!"); // o texto vem da mensagem que saiu (o registro não o guarda), sem reenviar
    expect(w.trips).toEqual(before);
  });

  it("duas ações iguais no mesmo turno (modelo repete a chamada): executa uma", async () => {
    script({ calls: [["send_offer", { productId: "a" }], ["send_offer", { productId: "a" }]], mensagem: "Enviei." });
    await runGatewayTurn(inbound("cartão do Item a"));
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
  });
});

describe("espaço dado pelo agente (autoSend.holdAfterGivingSpace)", () => {
  const ON = () => ({ config: { ...CFG(), autoSend: { holdAfterGivingSpace: true } } });
  const mark = () => readGatewayState(w.state!.collectedVariables).exit;
  const give = { estrategia: "dar_espaco", mensagem: "Fique à vontade." };

  it("opção ausente ou false: nada é gravado (estado igual ao de antes)", async () => {
    for (const over of [{}, { config: { ...CFG(), autoSend: { holdAfterGivingSpace: false } } }]) {
      reset(); script(give);
      await runGatewayTurn(inbound("calma", over));
      expect(mark()).toBeUndefined();
      expect((w.state!.collectedVariables as any).gateway.exit).toBeNull();
    }
  });
  it("ligada + dar_espaco: marca `space` vale até a pessoa escrever e cai no turno seguinte", async () => {
    script(give);
    await runGatewayTurn(inbound("calma", ON()));
    const exit = mark();
    expect(exit?.kind).toBe("space");
    const lastIn = w.history.filter((m) => m.direction === "in").at(-1)!.createdAt;
    expect(exitMarkActive(exit, lastIn)).toBe(true);
    expect(exitMarkActive(exit, new Date(lastIn.getTime() + 60_000))).toBe(false);
    script({ mensagem: "Claro, me diga." });
    await runGatewayTurn(inbound("tenho uma dúvida", ON()));
    expect(mark()).toBeUndefined();
  });
  it("posse perdida: a marca fica gravada", async () => {
    w.script.push(async ({ tools }) => { w.lost = true; return say(give)({ tools }); });
    await runGatewayTurn(inbound("calma", ON()));
    expect(w.sent).toEqual([]);
    expect(mark()?.kind).toBe("space");
  });
  it("com transferência: sem marca", async () => {
    script({ ...give, calls: [["call_team", { cause: "customer_asked", evidence: "pediu uma pessoa", summary: "Quer falar com uma pessoa." }]] });
    await runGatewayTurn(inbound("quero uma pessoa", ON()));
    expect(mark()).toBeUndefined();
  });
  it("com pedido de parar: sem marca; despedida continua `farewell`", async () => {
    script({ ...give, leitura: { saida: "pediu_parar" } });
    await runGatewayTurn(inbound("não mandem mais", ON()));
    expect(mark()).toBeUndefined();
    reset(); script({ ...give, leitura: { saida: "despedida" } });
    await runGatewayTurn(inbound("tchau", ON()));
    expect(mark()?.kind).toBe("farewell");
  });
  /** Decisão com campos ausentes: a validação a recusa, mas a estratégia continua legível na leitura parcial. */
  const partialRaw = (omit: string[], over: Record<string, unknown> = {}, estrategia: string | undefined = "dar_espaco") => ({
    leitura: Object.fromEntries(Object.entries({ ...LEIT, ...over }).filter(([k]) => !omit.includes(k))),
    ...(estrategia ? { estrategia } : {}), mensagem: give.mensagem,
  });
  const gwState = () => readGatewayState(w.state!.collectedVariables);

  it("decisão inválida (sem leitura) com dar_espaco: marca `space`, que cai quando a pessoa escreve", async () => {
    script({ raw: { estrategia: "dar_espaco", mensagem: "Fique à vontade." } });
    await runGatewayTurn(inbound("calma", ON()));
    expect(lastLog().llmOutput.gateway.contrato).toBe("broken");
    expect(mark()?.kind).toBe("space");
    script({ mensagem: "Claro, me diga." });
    await runGatewayTurn(inbound("tenho uma dúvida", ON()));
    expect(mark()).toBeUndefined();
  });
  it.each([{ omit: ["inconsistencia"] }, { omit: ["mudou"] }, { omit: ["saida"] }, { omit: ["inconsistencia", "mudou", "saida"] }])("contrato quebrado sem $omit: marca `space`", async ({ omit }) => {
    script({ raw: partialRaw(omit) });
    await runGatewayTurn(inbound("calma", ON()));
    expect(lastLog().llmOutput.gateway.contrato).toBe("broken");
    expect(mark()?.kind).toBe("space");
  });
  it("contrato quebrado com adiamento: marca `space` e `postponed`", async () => {
    script({ raw: partialRaw(["inconsistencia", "mudou"], { saida: "adiamento" }) });
    await runGatewayTurn(inbound("depois vejo", ON()));
    expect(mark()?.kind).toBe("space");
    expect(gwState().postponed).toBe(true);
  });
  it("contrato quebrado e posse perdida: a marca fica gravada", async () => {
    w.script.push(async ({ tools }) => { w.lost = true; return say({ raw: partialRaw(["mudou"]) })({ tools }); });
    await runGatewayTurn(inbound("calma", ON()));
    expect(w.sent).toEqual([]);
    expect(mark()?.kind).toBe("space");
  });
  it("contrato quebrado com a opção ausente ou false: sem marca", async () => {
    for (const over of [{}, { config: { ...CFG(), autoSend: { holdAfterGivingSpace: false } } }]) {
      reset(); script({ raw: partialRaw(["mudou"]) });
      await runGatewayTurn(inbound("calma", over));
      expect(mark()).toBeUndefined();
    }
  });
  it.each([["ausente", undefined], ["fora da lista", "inventada"], ["diferente", "informar"]])("contrato quebrado com estratégia %s: sem marca, mesmo com adiamento", async (_caso, estrategia) => {
    script({ raw: { ...partialRaw(["mudou"], { saida: "adiamento" }, ""), ...(estrategia ? { estrategia } : {}) } });
    await runGatewayTurn(inbound("depois vejo", ON()));
    expect(mark()).toBeUndefined();
  });
  it("contrato quebrado com pedido de parar ou transferência: sem marca", async () => {
    w.scheduling = true;
    script({ raw: partialRaw(["mudou"], { saida: "pediu_parar" }) });
    await runGatewayTurn(inbound("não mandem mais", ON()));
    expect(w.actions.some((x) => x.type === "cancel_scheduled")).toBe(true);
    expect(mark()).toBeUndefined();
    reset(); script({ raw: partialRaw(["mudou"]), calls: [["call_team", { cause: "customer_asked", evidence: "pediu uma pessoa", summary: "Quer falar com uma pessoa." }]] });
    await runGatewayTurn(inbound("quero uma pessoa", ON()));
    expect(mark()).toBeUndefined();
  });
  it("contrato quebrado com despedida: `farewell` prevalece", async () => {
    script({ raw: partialRaw(["mudou"], { saida: "despedida" }) });
    await runGatewayTurn(inbound("tchau", ON()));
    expect(mark()?.kind).toBe("farewell");
  });
  it("contrato quebrado: registro, idas ao modelo e mensagem enviada não mudam", async () => {
    script({ raw: partialRaw(["inconsistencia"]) });
    await runGatewayTurn(inbound("calma", ON()));
    expect(lastLog().llmOutput.gateway.contrato).toBe("broken");
    expect(lastLog().llmOutput.gateway.problemas.join(" ")).toMatch(/inconsistencia/);
    expect(w.trips).toEqual({ main: 1, redo: 0, replyOnly: 0, check: 0 });
    expect(w.sent).toEqual([give.mensagem]);
  });
  it("texto sem a ferramenta final: sem marca", async () => {
    script({ text: give.mensagem });
    await runGatewayTurn(inbound("calma", ON()));
    expect(lastLog().llmOutput.gateway.contrato).toBe("missing");
    expect(mark()).toBeUndefined();
  });
});

describe("saída do cliente: despedida, adiamento, consentimento, parar", () => {
  it("despedida grava a marca; ela vale até o cliente escrever de novo e cai no turno seguinte", async () => {
    script({ leitura: { momento: "saindo", saida: "despedida" }, estrategia: "encerrar", mensagem: "Boa pesquisa!" });
    await runGatewayTurn(inbound("obrigado, era só isso"));
    const exit = readGatewayState(w.state!.collectedVariables).exit;
    expect(exit?.kind).toBe("farewell");
    const lastIn = w.history.filter((m) => m.direction === "in").at(-1)!.createdAt;
    expect(exitMarkActive(exit, lastIn)).toBe(true);
    expect(exitMarkActive(exit, new Date(lastIn.getTime() + 60_000))).toBe(false);
    script({ leitura: { momento: "avaliando", saida: "nenhuma" }, mensagem: "Claro, me diga." });
    await runGatewayTurn(inbound("na verdade tenho uma dúvida"));
    expect(readGatewayState(w.state!.collectedVariables).exit).toBeUndefined();
  });
  it("só o gateway grava a marca: estado sem a chave (motor atual) nunca tem marca; marca corrompida é ignorada", () => {
    expect(readGatewayState({ outra: 1 }).exit).toBeUndefined();
    expect(readGatewayState(undefined).exit).toBeUndefined();
    expect(readGatewayState({ gateway: { exit: { kind: "farewell", at: "ruim", inboundAt: "ruim" } } }).exit).toBeUndefined();
  });
  it("adiamento SEM consentimento: nada é agendado, mesmo que o modelo tente", async () => {
    w.scheduling = true;
    script({ calls: [["schedule_followup", { consentimento: false, reason: "vai pensar", resume: "retomar" }]], leitura: { saida: "adiamento", momento: "adiando" }, estrategia: "dar_espaco", mensagem: "Sem problema, fico à disposição." });
    await runGatewayTurn(inbound("vou pensar e depois vejo"));
    expect(w.actions.filter((x) => x.type === "schedule_message")).toEqual([]);
  });
  it("consentiu_retorno: o agendamento existente é usado", async () => {
    w.scheduling = true;
    script({ calls: [["schedule_followup", { consentimento: true, reason: "pediu retorno", resume: "retomar", at: "2026-12-20T10:00" }]], leitura: { saida: "consentiu_retorno", momento: "adiando" }, estrategia: "combinar_retorno", mensagem: "Combinado, falo com você." });
    await runGatewayTurn(inbound("pode me chamar amanhã às 10"));
    expect(w.actions.filter((x) => x.type === "schedule_message")).toHaveLength(1);
    expect(w.actions.filter((x) => x.type === "cancel_scheduled")).toEqual([]);
  });
  it.each(["meta", "baileys"])("consentiu_retorno pelo WhatsApp como o turno real chega (canal %s): o retorno é agendado, não vira só nota para a equipe", async (canal) => {
    w.scheduling = true; (w as any).channel = canal;
    script({ calls: [["schedule_followup", { consentimento: true, reason: "pediu retorno", resume: "retomar", at: "2026-12-20T10:00" }]], leitura: { saida: "consentiu_retorno", momento: "adiando" }, estrategia: "combinar_retorno", mensagem: "Combinado, falo com você." });
    await runGatewayTurn(inbound("pode me chamar amanhã às 10"));
    (w as any).channel = undefined;
    expect(w.actions.filter((x) => x.type === "schedule_message")).toHaveLength(1);
    expect(w.notes.some((t) => t.includes("este canal não tem envio automático"))).toBe(false);
  });
  it("retorno autorizado além do agendamento automático: nada é agendado, o pedido fica registrado para a equipe", async () => {
    w.scheduling = true;
    script({ calls: [["schedule_followup", { consentimento: true, reason: "quer esperar arrumar emprego", resume: "retomar Item a", at: "2099-01-15T10:00" }]], leitura: { saida: "consentiu_retorno", momento: "adiando" }, estrategia: "combinar_retorno", mensagem: "Registrei seu pedido de contato para janeiro." });
    await runGatewayTurn(inbound("podem me chamar de novo em janeiro?"));
    expect(w.actions.filter((x) => x.type === "schedule_message")).toEqual([]);
    expect(w.notes.some((t) => t.includes("2099-01-15T10:00") && t.includes("Retomada autorizada"))).toBe(true);
    expect(w.sent.at(-1)).toBe("Registrei seu pedido de contato para janeiro.");
  });
  it("canal sem envio automático de retorno (site): nada é agendado, o pedido fica registrado para a equipe", async () => {
    w.scheduling = true; (w as any).channel = "webchat";
    script({ calls: [["schedule_followup", { consentimento: true, reason: "vai falar com o marido", resume: "retomar Item a", at: "2026-12-23T19:00" }]], leitura: { saida: "consentiu_retorno", momento: "adiando" }, estrategia: "combinar_retorno", mensagem: "Registrei seu pedido de contato para amanhã às 19h." });
    await runGatewayTurn(inbound("pode me chamar amanhã às 19h"));
    (w as any).channel = undefined;
    expect(w.actions.filter((x) => x.type === "schedule_message")).toEqual([]);
    expect(w.notes.some((t) => t.includes("este canal não tem envio automático"))).toBe(true);
  });
  it("A2: agendou com consentimento e a leitura diz despedida — o motor NÃO desfaz o retorno nem reescreve a mensagem", async () => {
    w.scheduling = true;
    script({ calls: [["schedule_followup", { consentimento: true, reason: "x", resume: "y" }]], leitura: { saida: "despedida" }, estrategia: "encerrar", mensagem: "Te chamo amanhã!" });
    await runGatewayTurn(inbound("tchau, me chama amanhã"));
    expect(w.actions.filter((x) => x.type === "schedule_message")).toHaveLength(1);
    expect(w.actions.filter((x) => x.type === "cancel_scheduled")).toEqual([]);
    expect(w.sent).toEqual(["Te chamo amanhã!"]);
    expect(w.trips.redo).toBe(0);
  });
  it("pediu_parar na leitura: o fluxo de parada existente roda (etiqueta e cancelamento), mesmo se o modelo não chamou a ferramenta", async () => {
    w.scheduling = true;
    script({ leitura: { saida: "pediu_parar", momento: "saindo" }, estrategia: "encerrar", mensagem: "Combinado, não envio mais mensagens." });
    await runGatewayTurn(inbound("não quero mais receber mensagens"));
    expect(w.actions.some((x) => x.type === "cancel_scheduled")).toBe(true);
  });
});

describe("inconsistência apontada e nota 'sem valor confirmado'", () => {
  it("inconsistência: aviso à equipe uma vez por conversa", async () => {
    const leit = { inconsistencia: { houve: true, texto: "o cartão mostra de X por X" } };
    script({ leitura: leit, mensagem: "Você tem razão, vou avisar a equipe para conferir." }, { leitura: leit, mensagem: "Já avisei a equipe." });
    await runGatewayTurn(inbound("tá de 1000 por 1000?"));
    await runGatewayTurn(inbound("e aí?"));
    expect(w.notes.filter((n) => /apontou incoerência/.test(n))).toHaveLength(1);
  });
  it("sem valor confirmado: só o item pedido, uma vez por conversa e por item", async () => {
    for (let i = 0; i < 3; i++) { script({ calls: [["search_products", { query: "Item" }]], mensagem: `Vou confirmar o valor com a equipe (${i}).` }); await runGatewayTurn(inbound("e o valor do Item z?")); }
    const notas = w.notes.filter((n) => n.startsWith("Sem valor confirmado"));
    expect(notas).toHaveLength(1);
    expect(notas[0]).toContain("Item z");
    expect(notas[0]).not.toContain("Item a");
    expect(readGatewayState(w.state!.collectedVariables).noPriceNoted).toEqual(["z"]);
  });
  it("homônimos, um com valor e outro sem: não gera nota de falta; só o sem valor, gera", async () => {
    w.products = [ROW("a", "Item z"), ROW("z", "Item Z", [{ channel: "Zeta", price: 1000, discountPercent: 5 }, { channel: "Eta", price: 1000, discountPercent: 8 }])];
    script({ calls: [["search_products", { query: "Item z" }], ["send_offer", { productId: "a" }]], mensagem: "Te mandei o cartão." });
    await runGatewayTurn(inbound("quanto é o Item z?"));
    expect(w.notes.filter((n) => n.startsWith("Sem valor confirmado"))).toEqual([]);
    w.products = [w.products[1]];
    script({ calls: [["search_products", { query: "Item z" }]], mensagem: "Preciso confirmar o valor." });
    await runGatewayTurn(inbound("quanto é o Item z?"));
    expect(w.notes.filter((n) => n.startsWith("Sem valor confirmado"))).toHaveLength(1);
  });
  it("aviso temporário: em vigor chega ao agente e vale como fonte do que ele diz; vencido e agendado não existem", async () => {
    const dia = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
    const com = (startsAt: string, endsAt: string) => { const i = inbound("e depois, quanto fica?") as unknown as { config: object }; return { ...i, config: { ...i.config, notices: [{ id: "n", title: "Condição do mês", message: "A partir do segundo período o desconto é de 37%.", startsAt, endsAt }] } } as never; };
    const diz = "A partir do segundo período o desconto é de 37%. Quer seguir?";
    for (const [ini, fim, vale] of [[-1, 1, true], [-3, -1, false], [1, 3, false]] as const) {
      w.seen.length = 0; w.sent.length = 0; w.history.length = 0;
      script({ mensagem: diz }); await runGatewayTurn(com(dia(ini), dia(fim)));
      expect(w.seen[0].system.includes("desconto é de 37%")).toBe(vale);
      expect(w.sent.some((x) => x.includes("37%"))).toBe(vale);
    }
  });
  it("item que o cliente não pediu não gera nota", async () => {
    script({ calls: [["search_products", { query: "Item" }]], mensagem: "Pode me dizer qual item você procura?" });
    await runGatewayTurn(inbound("o que vocês têm?"));
    expect(w.notes.filter((n) => n.startsWith("Sem valor confirmado"))).toEqual([]);
  });
});

describe("cenário de regressão da conversa de teste (nove mensagens; as duas últimas com 3 s de intervalo)", () => {
  it("uma resposta para as duas últimas, cartão sem promoção inexistente, nenhuma retomada depois da despedida, uma nota só", async () => {
    script({ mensagem: "Olá! Em que posso ajudar?" });
    await runGatewayTurn(inbound("Oi"));
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }]], leitura: { momento: "conhecendo" }, mensagem: "Te mandei o cartão do Item a." });
    await runGatewayTurn(inbound("Item a"));
    script({ calls: [["search_products", { query: "Item z" }]], mensagem: "Vou confirmar o valor do Item z." });
    await runGatewayTurn(inbound("e o Item z?"));
    script({ calls: [["search_products", { query: "Item z" }]], mensagem: "Ainda confirmando." });
    await runGatewayTurn(inbound("e o valor do Item z?"));
    script({ leitura: { inconsistencia: { houve: true, texto: "valores iguais" } }, mensagem: "Você tem razão; avisei a equipe." });
    await runGatewayTurn(inbound("tá de 1000 por 1000?"));
    script({ leitura: { momento: "comparando", sinal_compra: "nenhum", mudou: { houve: true, texto: "só pesquisando" } }, estrategia: "dar_espaco", mensagem: "Tranquilo, posso ajudar a comparar." });
    await runGatewayTurn(inbound("Não, só pesquisando"));
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], leitura: { objecao: "preco" }, estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    await runGatewayTurn(inbound("Os valores"));
    w.checkpoints.push(merged("Obrigado", "redo_all"));
    script({ leitura: { momento: "comparando" }, mensagem: "RASCUNHO" }, { leitura: { momento: "saindo", saida: "despedida" }, estrategia: "encerrar", mensagem: "De nada, boa pesquisa!" });
    const before = w.sent.length;
    await runGatewayTurn(inbound("Não, só pesquisei"));
    expect(w.sent.slice(before)).toEqual(["De nada, boa pesquisa!"]);
    expect(cardsWithFalsePromo()).toEqual([]);
    expect(w.sent.some((t) => t === "RASCUNHO")).toBe(false);
    expect(w.notes.filter((n) => n.startsWith("Sem valor confirmado"))).toHaveLength(1);
    expect(w.notes.filter((n) => /apontou incoerência/.test(n))).toHaveLength(1);
    expect(w.actions.filter((x) => x.type === "schedule_message")).toEqual([]);
    const st = readGatewayState(w.state!.collectedVariables);
    expect(st.exit?.kind).toBe("farewell");
    expect(gw()).toEqual({ a: ["Delta", "Gama"] });
  });

  it("o inverso: cliente decidido recebe convite direto; nada bloqueia o fechamento", async () => {
    script({ calls: [["search_products", { query: "Item a" }]], leitura: { momento: "decidido", sinal_compra: "claro" }, estrategia: "convidar_avancar", mensagem: "Perfeito! Vamos avançar com o Item a?" });
    await runGatewayTurn(inbound("quero fechar o Item a hoje"));
    script({ calls: [["move_stage", { stage: "Fechamento" }]], leitura: { momento: "decidido", sinal_compra: "claro" }, estrategia: "convidar_avancar", mensagem: "Pronto, avancei seu atendimento." });
    await runGatewayTurn(inbound("pode seguir"));
    expect(w.actions.filter((x) => x.type === "move_stage")).toHaveLength(1);
    expect(readGatewayState(w.state!.collectedVariables).exit).toBeUndefined();
    expect(w.sent).toHaveLength(2);
  });

  it("contraproposta com intenção de fechar nunca vira encerramento", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_better_terms", { request: "fecho se for R$ 700,00" }]], leitura: { momento: "negociando", sinal_compra: "claro", saida: "nenhuma" }, estrategia: "registrar_pedido", mensagem: "Registrei seu pedido para análise; por ora a condição vigente é a que te passei." });
    await runGatewayTurn(inbound("fecho agora se for 700"));
    expect(readGatewayState(w.state!.collectedVariables).exit).toBeUndefined();
    expect(w.tasks).toHaveLength(1);
    expect(w.sent.join(" ")).not.toContain("700");
  });
});

describe("registro durável: o que sobra e o que não sobra", () => {
  it("a ação com efeito fica registrada enquanto o turno roda (e depois, até o motor limpar)", async () => {
    let during = -1;
    w.script.push(async ({ tools }) => { await tools.send_offer.execute({ productId: "a" }, {}); during = (await loadActionLedger("org-1", "turn-1")).length; return say({ mensagem: "Enviei." })({ tools }); });
    await runGatewayTurn(inbound("cartão do Item a"));
    expect(during).toBe(1);
  });
});

// ───────────────────────── correções da contra-auditoria ─────────────────────────
const facts = async (tools: any) => ((await tools.search_products.execute({ query: "Item a" }, {})) as any).products[0].priceFacts;
const PEND = (turnId: string, at: string, textHash?: string) => ({ gateway: { pending: { turnId, at, ...(textHash ? { textHash } : {}), commitments: [{ productId: "a", commitment: { option: "Gama", finalPrice: 900, listPrice: 1000, discountPercent: 10, at } }] } } });

describe("C4: estrutura do contrato nunca vai ao cliente (todos os caminhos de reescrita)", () => {
  const J = (m: string) => JSON.stringify({ leitura: { momento: "negociando", objecao: "preco" }, estrategia: "mostrar_valor", mensagem: m });
  it("T3 reescrita por valor sem fonte devolve o contrato em texto: só a mensagem sai", async () => {
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "O Item a sai por R$ 777,00." }, { text: J("O Item a sai por R$ 1000,00.") });
    await runGatewayTurn(inbound("quanto é o Item a?"));
    expect(w.sent.at(-1)).toBe("O Item a sai por R$ 1000,00.");
    expect(w.sent.join(" ")).not.toMatch(/leitura|estrategia|negociando/);
  });
  it("a reescrita sem ferramentas não leva a instrução de chamar a ferramenta reply", async () => {
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "O Item a sai por R$ 777,00." }, { text: "O Item a sai por R$ 1000,00." });
    await runGatewayTurn(inbound("quanto é o Item a?"));
    const redo = w.seen.find((x) => x.kind === "redo")!;
    expect(redo.system).not.toContain("Termine SEMPRE chamando");
    expect(redo.system).toContain("Nesta etapa não há ferramentas");
    expect(w.seen.find((x) => x.kind === "main")!.system).toContain("Termine SEMPRE chamando a ferramenta reply");
  });
  it("resposta vazia refeita com estrutura sem mensagem: nada estruturado sai (descartada)", async () => {
    script({ text: "" }, { text: '{"leitura":{"momento":"avaliando"},"estrategia":"informar"}' });
    await runGatewayTurn(inbound("oi"));
    expect(w.sent.join(" ")).not.toMatch(/leitura|estrategia|momento/);
  });
  it("quase repetida: a nova redação em contrato escrito sai só como mensagem", async () => {
    script({ mensagem: "Olá, tudo bem?" });
    await runGatewayTurn(inbound("oi"));
    script({ mensagem: "Olá, tudo bem?" }, { text: J("Oi de novo! Em que posso ajudar?") });
    await runGatewayTurn(inbound("e aí"));
    expect(w.sent.at(-1)).toBe("Oi de novo! Em que posso ajudar?");
    expect(w.sent.join(" ")).not.toMatch(/leitura|estrategia/);
  });
  it("absorção (rewrite): o modelo escreve o contrato no texto em vez de chamar a ferramenta: só a mensagem sai", async () => {
    w.checkpoints.push(merged("e o cartão?", "rewrite"));
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." }, { text: `Segue:\n${J("Enviei o cartão do Item a.")}\nEspero ter ajudado.` });
    await runGatewayTurn(inbound("manda o Item a"));
    expect(w.sent.at(-1)).toBe("Enviei o cartão do Item a.");
  });
  it("ferramenta reply com a própria mensagem contendo o contrato: só a mensagem interna", async () => {
    script({ mensagem: J("Posso ajudar?") });
    await runGatewayTurn(inbound("oi"));
    expect(w.sent).toEqual(["Posso ajudar?"]);
  });
});

describe("A1 e C1: só vira compromisso o que foi dito ou enviado", () => {
  it("T5: pediu a próxima alternativa e respondeu sem mencioná-la: não é gravada; a próxima consulta oferece de novo", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "descobrir", mensagem: "O que pesa mais para você na decisão?" });
    await runGatewayTurn(inbound("tá caro"));
    expect(gw() ?? {}).toEqual({});
    let f: any, n: any;
    w.script.push(async ({ tools }) => { f = await facts(tools); n = await tools.request_next_price_option.execute({ productId: "a" }, {}); return say({ mensagem: "Consigo R$ 900,00." })({ tools }); });
    await runGatewayTurn(inbound("o preço"));
    expect(f.finalPrice).toBe(1000);
    expect(n.priceFacts.next.option).toBe("Gama");
    expect(gw()).toEqual({ a: ["Delta", "Gama"].filter((x) => x === "Gama") });
  });
  it("T1: a alternativa dita e o cartão enviado no mesmo turno mostram o MESMO valor", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }], ["send_offer", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00 e enviei o cartão." });
    await runGatewayTurn(inbound("tá caro, manda o cartão"));
    expect(w.sent.some((t) => t.includes("900,00"))).toBe(true);
    expect(w.sent.some((t) => t.includes("1000,00"))).toBe(false);
  });
  it("valor dito de uma alternativa e outra só consultada: grava só a dita (a de menor valor entre as ditas)", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], mensagem: "Consigo R$ 900,00." });
    await runGatewayTurn(inbound("melhora?"));
    const v = gwv()!.a.map((c: any) => c.finalPrice);
    expect(v).toContain(900);
    expect(gwv()!.a.every((c: any) => typeof c === "object" && c.listPrice === 1000)).toBe(true);
  });
});

describe("C3: compromisso pendente antes do envio, promovido depois; não se perde em falha", () => {
  it("T2 (3 turnos): ouve 900, o estado falha ao gravar depois do envio, o turno seguinte continua em 900 e o seguinte também", async () => {
    w.stateFail = { skip: 1, n: 2 }; // 1º upsert (pendente, antes do envio) passa; o final e o da exceção falham
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    const out = await runGatewayTurn(inbound("tá caro"));
    expect(out.sentReply).toBe("Consigo R$ 900,00.");
    expect(readGatewayState(w.state!.collectedVariables).pending?.commitments[0].commitment.finalPrice).toBe(900);
    let f2: any;
    w.script.push(async ({ tools }) => { f2 = await facts(tools); return say({ mensagem: "Continua R$ 900,00." })({ tools }); });
    await runGatewayTurn(inbound("fechado por 900?"));
    expect(f2).toMatchObject({ finalPrice: 900 });
    expect(readGatewayState(w.state!.collectedVariables).pending).toBeUndefined();
    let f3: any;
    w.script.push(async ({ tools }) => { f3 = await facts(tools); return say({ mensagem: "Sim, R$ 900,00." })({ tools }); });
    await runGatewayTurn(inbound("e continua 900?"));
    expect(f3).toMatchObject({ finalPrice: 900 });
    expect(gwv()!.a.some((c: any) => c.finalPrice === 900)).toBe(true);
  });
  it("pendente é gravado ANTES do envio (a falha do envio não o promove e o turno seguinte descarta sem prova de envio)", async () => {
    w.script.push(async ({ tools }) => { await tools.search_products.execute({ query: "Item a" }, {}); await tools.request_next_price_option.execute({ productId: "a" }, {}); w.crashAt = "beforeSend"; return say({ mensagem: "Consigo R$ 900,00." })({ tools }); });
    await runGatewayTurn(inbound("tá caro")).catch(() => undefined);
    expect(w.sent).toEqual([]);
    w.dead = false;
    const st = readGatewayState(w.state?.collectedVariables);
    // o turno em que a resposta não saiu não deixa compromisso promovido
    expect(st.presented?.a?.some((c) => typeof c === "object" && c.finalPrice === 900) ?? false).toBe(false);
    let f: any;
    w.script.push(async ({ tools }) => { f = await facts(tools); return say({ mensagem: "Tudo bem." })({ tools }); });
    await runGatewayTurn(inbound("oi?"));
    expect(f.finalPrice).toBe(1000);
  });
  it("N2/R5: o pendente de um turno anterior só vira compromisso com PROVA de que aquela mensagem saiu; sem prova a equipe é avisada e nada se concede", async () => {
    const at = new Date(w.clock).toISOString(), TXT = "Consigo R$ 900,00.";
    const f900 = async () => { let f: any; w.script.push(async ({ tools }) => { f = await facts(tools); return say({ mensagem: "ok" })({ tools }); }); await runGatewayTurn(inbound("e aí")); return f.finalPrice; };
    // a) mensagem do agente com a mesma impressão do texto (o envio reformata pontuação e caixa): promove
    w.state = { collectedVariables: PEND("turn-antigo", at, textKey(TXT)) };
    w.history.push({ id: "mx", direction: "out", content: "consigo r$ 900,00", createdAt: new Date(w.clock + 10), isPrivate: false, aiAgentUserId: "agente-1" });
    expect(await f900()).toBe(900);
    // b) o registro durável diz que a resposta final foi feita: promove
    reset();
    w.state = { collectedVariables: PEND("turn-antigo", at, textKey(TXT)) };
    await runOnce({ organizationId: "org-1", groupId: "turn-antigo", type: "final_reply", args: {} }, async () => ({ sent: true }));
    expect(await f900()).toBe(900);
    // c) o registro prova que não saiu: descarta, sem aviso
    reset();
    w.state = { collectedVariables: PEND("turn-antigo", at, textKey(TXT)) };
    await runOnce({ organizationId: "org-1", groupId: "turn-antigo", type: "final_reply", args: {}, ok: () => false }, async () => ({ sent: false }));
    expect(await f900()).toBe(1000);
    expect(readGatewayState(w.state!.collectedVariables).pending ?? null).toBeNull();
    expect(w.notes.filter((n) => /possivelmente dita/.test(n))).toHaveLength(0);
    // d) só há a mensagem reserva (ou outra qualquer do agente) depois: NÃO prova; não concede e avisa a equipe
    reset();
    w.state = { collectedVariables: PEND("turn-antigo", at, textKey(TXT)) };
    w.history.push({ id: "mf", direction: "out", content: "Recebi sua mensagem e a equipe vai ver.", createdAt: new Date(w.clock + 10), isPrivate: false, aiAgentUserId: "agente-1" });
    expect(await f900()).toBe(1000);
    expect(readGatewayState(w.state!.collectedVariables).pending ?? null).toBeNull();
    expect(readGatewayState(w.state!.collectedVariables).presented?.a?.some((c: any) => c.finalPrice === 900) ?? false).toBe(false);
    expect(w.notes.filter((n) => /possivelmente dita/.test(n))).toHaveLength(1);
    // e) pendente do formato sem impressão do texto: sem prova possível, mesmo caminho
    reset();
    w.state = { collectedVariables: PEND("turn-antigo", at) };
    w.history.push({ id: "mx", direction: "out", content: TXT, createdAt: new Date(w.clock + 10), isPrivate: false, aiAgentUserId: "agente-1" });
    expect(await f900()).toBe(1000);
  });
  it("formato antigo (só o nome da opção) é lido: compromisso resolvido pelo cadastro", async () => {
    w.state = { collectedVariables: { gateway: { presented: { a: ["Gama"] } } } };
    let f: any;
    w.script.push(async ({ tools }) => { f = await facts(tools); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("e aí"));
    expect(f.finalPrice).toBe(900);
  });
  it("caminho priorReply grava o estado: a resposta saiu na tentativa anterior e o pendente vira compromisso", async () => {
    const a = inbound("tá caro");
    w.stateFail = { skip: 1, n: 99 };
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], mensagem: "Consigo R$ 900,00." });
    await runGatewayTurn(a);
    w.stateFail = { skip: 0, n: 0 };
    expect(readGatewayState(w.state!.collectedVariables).pending).toBeDefined();
    await runGatewayTurn(attempt(a));
    const st = readGatewayState(w.state!.collectedVariables);
    expect(st.pending).toBeUndefined();
    expect(st.presented!.a.some((c: any) => c.finalPrice === 900)).toBe(true);
    expect(w.sent.filter((t) => t.startsWith("Consigo"))).toHaveLength(1);
  });
});

describe("M3 e M5", () => {
  it("falha ao gravar o estado final: nota 'sem valor confirmado' fica gravada e não se repete no turno seguinte", async () => {
    w.stateFail = { skip: 0, n: 2 };
    script({ calls: [["search_products", { query: "Item" }]], mensagem: "Vou confirmar o valor com a equipe." });
    await runGatewayTurn(inbound("e o valor do Item z?"));
    expect(readGatewayState(w.state!.collectedVariables).noPriceNoted).toEqual(["z"]);
    script({ calls: [["search_products", { query: "Item" }]], mensagem: "Ainda confirmando." });
    await runGatewayTurn(inbound("e o valor do Item z?"));
    expect(w.notes.filter((n) => n.startsWith("Sem valor confirmado"))).toHaveLength(1);
  });
  it("posse perdida (turn_lost): a marca de despedida e a leitura ficam gravadas", async () => {
    w.script.push(async ({ tools }) => { w.lost = true; return say({ leitura: { saida: "despedida", momento: "saindo" }, mensagem: "Até logo!" })({ tools }); });
    await runGatewayTurn(inbound("tchau"));
    expect(w.sent).toEqual([]);
    expect(readGatewayState(w.state!.collectedVariables).exit?.kind).toBe("farewell");
  });
  it("M5: sem alternativa autorizada, pedir a próxima em vários turnos gera UMA tarefa e UMA nota por conversa e produto", async () => {
    const cfg = () => ({ ...CFG(), productPolicy: { ...CFG().productPolicy, priceAlternatives: [] as string[] } });
    for (const t of ["tem desconto?", "e agora, tem desconto?", "e hoje?"]) {
      script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "registrar_pedido", mensagem: `Registrei o pedido (${t.length}).` });
      await runGatewayTurn(inbound(t, { config: cfg() }));
    }
    expect(w.tasks).toHaveLength(1);
    expect(w.notes.filter((n) => /Pedido de condição/.test(n))).toHaveLength(1);
    expect(readGatewayState(w.state!.collectedVariables).termsRequested).toEqual(["a"]);
  });
});

describe("conciliação da resposta final por ids das mensagens das ações", () => {
  it("cartão de 2 mensagens, queda antes da resposta final: a nova tentativa envia a resposta (a contagem a daria como enviada)", async () => {
    w.cardMsgs = 2;
    const a = inbound("manda o cartão do Item a");
    w.script.push(async ({ tools }) => { await tools.send_offer.execute({ productId: "a" }, {}); w.crashAt = "beforeSend"; return say({ mensagem: "Enviei o cartão." })({ tools }); });
    await runGatewayTurn(a).catch(() => undefined);
    expect(w.history.filter((m) => m.direction === "out" && !m.isPrivate)).toHaveLength(2);
    w.dead = false;
    script({ calls: [["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." });
    await runGatewayTurn(attempt(a));
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
    expect(w.sent.filter((t) => t === "Enviei o cartão.")).toHaveLength(1);
  });
  it("cartão de 2 mensagens, queda DEPOIS da resposta final: a nova tentativa não repete a resposta", async () => {
    w.cardMsgs = 2;
    const a = inbound("manda o cartão do Item a");
    w.crashAt = "afterSend";
    script({ calls: [["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." });
    await runGatewayTurn(a).catch(() => undefined);
    w.dead = false;
    script({ calls: [["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão (outra vez)." });
    await runGatewayTurn(attempt(a));
    expect(w.sent.filter((t) => /^Enviei o cartão/.test(t))).toHaveLength(1);
  });
});

describe("checkpoint REAL (merge.ts sem dublê) numa absorção depois de ação executada", () => {
  it("ação executada e mensagem não enviada, cliente escreve de novo: o merge real classifica 'executed_unsent', só a mensagem é reescrita, a ação não repete e o compromisso vem do que saiu", async () => {
    w.realMerge = true;
    w.waitingTurn = "e consegue melhorar?";
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão do Item a." },
      { text: `Aqui:\n${JSON.stringify({ leitura: { momento: "negociando" }, estrategia: "apresentar_alternativa", mensagem: "Enviei o cartão. Consigo R$ 1000,00 e posso ver outra condição." })}\nok` });
    await runGatewayTurn(inbound("manda o cartão do Item a"));
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
    expect(w.sent.filter((t) => /posso ver outra condição/.test(t))).toHaveLength(1);
    expect(w.sent.join(" ")).not.toMatch(/leitura|estrategia/);
    expect(w.sent.some((t) => t === "Enviei o cartão do Item a.")).toBe(false);
    expect(lastLog().llmOutput.gateway.reescritas).toBe(1);
  });
  it("nada executado: o merge real manda refazer tudo junto (uma resposta para as duas mensagens)", async () => {
    w.realMerge = true;
    w.waitingTurn = "e o prazo?";
    script({ mensagem: "RASCUNHO" });
    w.script.push(async ({ tools, messages }) => { expect(String(messages.at(-1).content)).toBe("oi\ne o prazo?"); return say({ mensagem: "Olá! Sobre o prazo, já te explico." })({ tools }); });
    await runGatewayTurn(inbound("oi"));
    expect(w.sent).toEqual(["Olá! Sobre o prazo, já te explico."]);
  });
});

// ───────────────── reauditoria: N1, N2, R5, R1 (casos D1, D2, D3 invertidos) ─────────────────
describe("N1: a resposta final já saiu — a nova tentativa não chama o modelo nem age", () => {
  it("D1: tentativa 1 diz 1000 e cai depois de enviar; a tentativa 2 NÃO chama o modelo, não envia nada e o compromisso é 1000 (nunca 900)", async () => {
    w.crashAt = "afterSend";
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "O Item a sai por R$ 1.000,00." });
    const t = inbound("quanto é o Item a?");
    await runGatewayTurn(t);
    w.dead = false;
    expect(w.sent).toEqual(["O Item a sai por R$ 1.000,00."]);
    // Se o modelo fosse chamado, diria 900: o roteiro prova que ele não é.
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    const mainBefore = w.trips.main;
    const out = await runGatewayTurn(attempt(t));
    expect(w.trips.main).toBe(mainBefore);
    expect(w.script).toHaveLength(1);                        // o passo não foi consumido
    expect(w.sent).toEqual(["O Item a sai por R$ 1.000,00."]); // nada novo ao cliente
    expect(out.sentReply).toBe("O Item a sai por R$ 1.000,00."); // o que de fato saiu
    expect(lastLog().reply).toBe("O Item a sai por R$ 1.000,00.");
    expect(gwv()!.a.map((c: any) => c.finalPrice)).toEqual([1000]);
    expect(readGatewayState(w.state!.collectedVariables).pending ?? null).toBeNull();
    // o turno seguinte continua em 1000 e a alternativa ainda é oferecível
    let f: any, n: any;
    w.script.length = 0;
    w.script.push(async ({ tools }) => { f = await facts(tools); n = await tools.request_next_price_option.execute({ productId: "a" }, {}); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("e agora?"));
    expect(f.finalPrice).toBe(1000);
    expect(n.priceFacts.next.option).toBe("Gama");
  });
  it("D3: a resposta final já saiu e a tentativa seguinte não executa ação de envio nova (o cartão não sai depois da resposta)", async () => {
    w.crashAt = "afterSend";
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "O Item a sai por R$ 1.000,00." });
    const t = inbound("quanto é o Item a?");
    await runGatewayTurn(t);
    w.dead = false;
    const before = w.sent.length;
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão do Item a." });
    await runGatewayTurn(attempt(t));
    expect(w.sent.length).toBe(before);
    expect(w.actions.filter((x) => x.type === "send_product")).toEqual([]);
    expect(w.trips.main).toBe(1);
  });
  it("a resposta NÃO saiu (queda antes do envio): a nova tentativa segue, descarta o pendente antigo e o novo valor dito é o que vale", async () => {
    w.crashAt = "beforeSend";
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    const t = inbound("tá caro");
    await runGatewayTurn(t).catch(() => undefined);
    expect(w.sent.filter((x) => x.includes("900"))).toEqual([]);
    // processo morto: nada pôde ser gravado; o pendente fica, mas não é compromisso
    expect(gwv()?.a?.some((c: any) => c.finalPrice === 900) ?? false).toBe(false);
    w.dead = false;
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "O Item a sai por R$ 1.000,00." });
    await runGatewayTurn(attempt(t));
    expect(w.sent.at(-1)).toBe("O Item a sai por R$ 1.000,00.");
    expect(gwv()!.a.map((c: any) => c.finalPrice)).toEqual([1000]);
    expect(readGatewayState(w.state!.collectedVariables).pending ?? null).toBeNull(); // o pendente antigo caiu antes do novo
  });
});

describe("N2: exceção no envio não concede condição", () => {
  it("D2: o envio lança antes de sair e o caminho seguro manda a mensagem reserva: o turno seguinte NÃO promove 900", async () => {
    w.clock = Date.now();
    w.crashAt = "throwSend";
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    const out1 = await runGatewayTurn(inbound("tá caro"));
    expect(out1.sentReply).toBe("Recebi sua mensagem e a equipe vai ver."); // a reserva saiu, a oferta de 900 não
    expect(w.sent.some((x) => x.includes("900"))).toBe(false);
    expect(readGatewayState(w.state!.collectedVariables).pending ?? null).toBeNull();
    w.ledger.clear(); // o motor limpa o registro ao fim do turno
    let facts1: any;
    w.script.push(async ({ tools }) => { facts1 = await facts(tools); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("e aí?"));
    expect(facts1.finalPrice).toBe(1000);
    expect(gwv()?.a?.some((c: any) => c.finalPrice === 900) ?? false).toBe(false);
  });
  it("o envio lança DEPOIS de a mensagem sair (a mensagem existe): é prova; o compromisso fica e a reserva não sai", async () => {
    w.crashAt = "afterSend";
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    w.dead = false;
    const out = await runGatewayTurn(inbound("tá caro"));
    w.dead = false;
    expect(out.sentReply).toBe("Consigo R$ 900,00.");
    expect(w.sent).toEqual(["Consigo R$ 900,00."]);
  });
  it("modo rascunho (sem envio autônomo): a mensagem não chegou ao cliente, então nada vira compromisso nem pendente", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    await runGatewayTurn(inbound("tá caro", { actionCtx: { autonomyMode: "DRAFT", dealId: "d1" } }));
    expect(gw() ?? {}).toEqual({});
    expect(readGatewayState(w.state!.collectedVariables).pending ?? null).toBeNull();
  });
  it("sem prova de envio no mesmo turno (a mensagem não aparece entre as enviadas): o pendente fica e NÃO vira compromisso", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    const { prisma } = await import("@/lib/prisma");
    const mf = (prisma as any).message.findMany, orig = mf;
    (prisma as any).message.findMany = async (q: any) => (q.where?.direction === "out" && q.take === 20 && q.orderBy?.createdAt === "desc" ? [] : orig(q));
    try { await runGatewayTurn(inbound("tá caro")); } finally { (prisma as any).message.findMany = orig; }
    const st = readGatewayState(w.state!.collectedVariables);
    expect(st.pending?.commitments[0].commitment.finalPrice).toBe(900);
    expect(st.presented?.a?.some((c: any) => typeof c !== "string" && c.finalPrice === 900) ?? false).toBe(false);
  });
});

describe("R5: send_in_progress não fecha o pendente", () => {
  it("outra tentativa está enviando: o pendente fica até haver prova (e depois é promovido pela mensagem que saiu)", async () => {
    w.clock = Date.now();
    const t = inbound("tá caro");
    void runOnce({ organizationId: "org-1", groupId: (t as any).turnId, type: "final_reply", args: {} }, () => new Promise(() => undefined));
    await new Promise((r) => setTimeout(r, 5));
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00." });
    await runGatewayTurn(attempt(t));
    expect(w.sent).toEqual([]);
    const st = readGatewayState(w.state!.collectedVariables);
    expect(st.pending?.commitments[0].commitment.finalPrice).toBe(900);
    expect(st.presented?.a?.some((c: any) => typeof c !== "string" && c.finalPrice === 900) ?? false).toBe(false);
    // a outra tentativa enviou a mesma mensagem: o turno seguinte tem prova pela impressão do texto
    w.history.push({ id: "mz", direction: "out", content: "Consigo R$ 900,00.", createdAt: new Date(w.clock + 5), isPrivate: false, aiAgentUserId: "agente-1" });
    let f: any;
    w.script.push(async ({ tools }) => { f = await facts(tools); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("e aí?"));
    expect(f.finalPrice).toBe(900);
  });
});

describe("R1: declaração das condições ditas, no turno", () => {
  const raw = (mensagem: string, condicoes_ditas?: any[]) => ({ leitura: { ...LEIT }, estrategia: "apresentar_alternativa", mensagem, ...(condicoes_ditas ? { condicoes_ditas } : {}) });
  it("F1: valor por extenso + declaração NÃO viram compromisso: gera UMA nota à equipe por conversa e produto", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], raw: raw("Consigo novecentos reais.", [{ produto: "a", opcao: "Gama" }]) });
    await runGatewayTurn(inbound("tá caro"));
    expect(gwv()?.a?.some((c: any) => c.finalPrice === 900) ?? false).toBe(false);
    expect(readGatewayState(w.state!.collectedVariables).pending ?? null).toBeNull();
    const notes = () => w.notes.filter((n) => /declarou ter informado a condição de Item a/.test(n));
    expect(notes()).toHaveLength(1);
    expect(readGatewayState(w.state!.collectedVariables).declaredNoted).toEqual(["a"]);
    // o turno seguinte continua em 1000 e o aviso não se repete
    let f: any;
    w.script.push(async ({ tools }) => { f = await facts(tools); return say({ raw: undefined as never, mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("e aí?"));
    expect(f.finalPrice).toBe(1000);
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], raw: raw("Consigo novecentos reais, de novo.", [{ produto: "a", opcao: "Gama" }]) });
    await runGatewayTurn(inbound("mais um desconto?"));
    expect(notes()).toHaveLength(1);
  });
  it("F1 (c-final): Gama revelada e declarada, mas a mensagem não traz valor: nada vira compromisso", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], raw: raw("O que pesa mais para você na decisão?", [{ produto: "a", opcao: "Gama" }]) });
    await runGatewayTurn(inbound("tá caro"));
    expect(gwv()?.a?.some((c: any) => c.finalPrice === 900) ?? false).toBe(false);
    let f: any;
    w.script.push(async ({ tools }) => { f = await facts(tools); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("e aí?"));
    expect(f.finalPrice).toBe(1000);
  });
  it("declaração de item que a consulta não revelou é ignorada e fica como problema do contrato; o valor nunca vem do modelo", async () => {
    script({ calls: [["search_products", { query: "Item a" }]], raw: raw("Posso ver outra condição para você.", [{ produto: "a", opcao: "Alfa" }]) });
    await runGatewayTurn(inbound("tá caro"));
    expect(gwv()?.a?.some((c: any) => c.option === "Alfa") ?? false).toBe(false);
    expect(JSON.stringify(lastLog().llmOutput.gateway.problemas)).toContain("a/Alfa");
  });
  it("mensagem reescrita depois da decisão: a declaração antiga não vale para o texto novo", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], raw: raw("Consigo R$ 777,00.", [{ produto: "a", opcao: "Gama" }]) }, { text: "Posso ver outra condição para você." });
    await runGatewayTurn(inbound("tá caro"));
    expect(w.sent.at(-1)).toBe("Posso ver outra condição para você.");
    expect(gwv()?.a?.some((c: any) => c.finalPrice === 900) ?? false).toBe(false);
  });
  it("percentual, ano e prazo na mensagem não concedem a alternativa pedida e não dita", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "informar", mensagem: "Em 2026 há 10% de desconto em até 12x por 900 dias." });
    await runGatewayTurn(inbound("tá caro"));
    expect(gwv()?.a?.some((c: any) => c.finalPrice === 900) ?? false).toBe(false);
  });
});

describe("F2: resposta que saiu só em parte (cartão com imagem = 2 mensagens)", () => {
  const CARD = "Item a";
  const run1 = async () => {
    w.cardMsgs = 2;
    const t = inbound("tá caro, manda o cartão");
    w.crashAt = "deadBeforeSend";
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }], ["send_offer", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00 e mandei o cartão." });
    return t;
  };
  it("saiu SÓ o cartão (2 mensagens) e o processo caiu antes da resposta: a nova tentativa NÃO encerra calada; responde, e o pendente antigo não é promovido (nota à equipe)", async () => {
    const t = await run1();
    await runGatewayTurn(t);
    w.dead = false;
    expect(w.history.filter((m) => m.direction === "out" && !m.isPrivate)).toHaveLength(2);
    expect(w.sent.some((x) => x.startsWith("Consigo"))).toBe(false);
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }], ["send_offer", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00 e mandei o cartão." });
    const out = await runGatewayTurn(attempt(t));
    expect(w.sent.filter((x) => x.startsWith("Consigo"))).toHaveLength(1);       // a resposta saiu
    expect(out.sentReply).toBe("Consigo R$ 900,00 e mandei o cartão.");          // nunca o texto do cartão
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);  // o cartão não repete
    expect(w.notes.filter((n) => /possivelmente dita ao cliente.*Item a a 900/.test(n))).toHaveLength(1); // em dúvida: a equipe confere, com o nome do produto
    void CARD;
  });
  it("saiu TUDO (cartão + resposta) e o processo caiu depois: a nova tentativa não envia nada, sentReply é a resposta (não o cartão) e o pendente é promovido", async () => {
    w.cardMsgs = 2;
    const t = inbound("tá caro, manda o cartão");
    w.crashAt = "afterSend";
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }], ["send_offer", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Consigo R$ 900,00 e mandei o cartão." });
    await runGatewayTurn(t);
    w.dead = false;
    const before = w.sent.length;
    script({ mensagem: "outra resposta que não deve sair" });
    const out = await runGatewayTurn(attempt(t));
    expect(w.sent.length).toBe(before);
    expect(out.sentReply).toBe("Consigo R$ 900,00 e mandei o cartão.");
    expect(w.script).toHaveLength(1);
    expect(gwv()!.a.some((c: any) => c.finalPrice === 900)).toBe(true);
  });
  it("NADA saiu (queda antes do cartão): a nova tentativa executa o cartão e responde", async () => {
    w.cardMsgs = 2;
    const t = inbound("tá caro, manda o cartão");
    w.crashAt = "afterAction"; // o cartão sai e o processo morre logo depois; antes disso nada tinha saído
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." });
    await runGatewayTurn(t);
    w.dead = false;
    w.history.length = 1; w.sent.length = 0; w.ledger.clear(); // nada saiu de fato
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." });
    const out = await runGatewayTurn(attempt(t));
    expect(out.sentReply).toBe("Enviei o cartão.");
    expect(w.sent.filter((x) => x === "Enviei o cartão.")).toHaveLength(1);
  });
});

describe("request_better_terms devolve o fato da alternativa autorizada (sem bloquear nem reescrever)", () => {
  const run = async (cfg: any) => {
    let res: any;
    w.script.push(async ({ tools }) => { await tools.search_products.execute({ query: "Item a" }, {}); res = await tools.request_better_terms.execute({ request: "pediu um valor menor" }, {}); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("tem como melhorar?", { config: cfg }));
    return res;
  };
  it("com alternativa autorizada ainda não apresentada: alternativaAutorizadaDisponivel true (e o pedido fica registrado)", async () => {
    const r = await run(CFG());
    expect(r).toMatchObject({ ok: true, alternativaAutorizadaDisponivel: true, porProduto: { a: true } });
    expect(JSON.stringify(r)).not.toMatch(/800|900|R\$/); // o fato não revela qual nem o valor
    expect(w.tasks.length).toBe(1);
  });
  it("sem alternativa autorizada: false", async () => {
    const r = await run({ ...CFG(), productPolicy: { ...CFG().productPolicy, priceAlternatives: [] as string[] } });
    expect(r).toMatchObject({ ok: true, alternativaAutorizadaDisponivel: false });
  });
  it("a instrução do motor deixa o caminho depender do fato (sem a frase rígida) e a descrição da ferramenta não manda dizer só isso", async () => {
    script({ mensagem: "ok" });
    await runGatewayTurn(inbound("oi"));
    const sys = w.seen[0].system;
    expect(sys).not.toMatch(/diga só que ficou registrado/);
    expect(sys).toMatch(/hasMore verdadeiro existe alternativa autorizada/);
  });
});

describe("call_team e request_better_terms dizem a consequência real", () => {
  const callTeam = async (over: Record<string, unknown> = {}) => {
    let r: any, td = "";
    w.script.push(async ({ tools }) => { td = String(tools.call_team.description); r = await tools.call_team.execute({ cause: "customer_asked", evidence: "", summary: "pediu para falar com alguém" }, {}); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("quero falar com alguém", over));
    return { r, td };
  };
  it("fora da fila: a nota diz que a conversa passa para a equipe e o agente deixa de conduzir (sem 'continuo aqui')", async () => {
    const { r, td } = await callTeam();
    expect(r).toMatchObject({ ok: true, transfereConversa: true });
    expect(r.note).toMatch(/passa para a equipe/);
    expect(r.note).not.toMatch(/diga que você continua aqui/);
    expect(td).toMatch(/deixa de conduzi-la/);
    expect(td).toMatch(/request_better_terms/);
  });
  it("conversa já na fila: não há transferência nova e o agente segue conduzindo", async () => {
    const { r } = await callTeam({ queued: true });
    expect(r).toMatchObject({ ok: true, transfereConversa: false });
    expect(r.note).toMatch(/continua conduzindo/);
  });
  it("request_better_terms informa que a equipe recebeu o pedido e a conversa continua com o agente", async () => {
    let r: any;
    w.script.push(async ({ tools }) => { r = await tools.request_better_terms.execute({ request: "pediu um valor menor" }, {}); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("tem como melhorar?"));
    expect(r).toMatchObject({ ok: true, equipeRecebeu: true, conversaContinuaComVoce: true });
  });
});

describe("o envio ajusta o texto depois do gateway (saudação do período, formatação): a prova de envio continua valendo", () => {
  it("resposta com saudação que o envio corrige + valor: o compromisso entra e NENHUMA nota 'possivelmente dita' sai no turno seguinte", async () => {
    w.rewriteSend = true;
    script({ calls: [["search_products", { query: "Item a" }]], mensagem: "Olá, boa noite! O Item a sai por R$ 1.000,00." });
    await runGatewayTurn(inbound("oi, boa noite, quanto é o Item a?"));
    expect(w.history.filter((m) => m.direction === "out" && !m.isPrivate)[0].content).toMatch(/^Olá, Bom dia!/); // o que de fato foi enviado
    expect(gwv()!.a.map((c: any) => c.finalPrice)).toEqual([1000]);
    expect(readGatewayState(w.state!.collectedVariables).pending ?? null).toBeNull();
    w.ledger.clear(); // o motor limpa o registro ao fim do turno
    script({ mensagem: "ok" });
    await runGatewayTurn(inbound("e aí?"));
    expect(w.notes.filter((n) => /possivelmente dita/.test(n))).toEqual([]);
  });
  it("mesmo quando o estado final não pôde ser gravado depois do envio: o turno seguinte acha a prova pela impressão (com a saudação corrigida)", async () => {
    w.rewriteSend = true;
    w.clock = Date.now();
    w.stateFail = { skip: 1, n: 2 };
    script({ calls: [["search_products", { query: "Item a" }], ["request_next_price_option", { productId: "a" }]], estrategia: "apresentar_alternativa", mensagem: "Boa noite! Consigo R$ 900,00." });
    await runGatewayTurn(inbound("tá caro"));
    w.ledger.clear();
    let f: any;
    w.script.push(async ({ tools }) => { f = await facts(tools); return say({ mensagem: "ok" })({ tools }); });
    await runGatewayTurn(inbound("e aí?"));
    expect(f.finalPrice).toBe(900);
    expect(w.notes.filter((n) => /possivelmente dita/.test(n))).toEqual([]);
  });
  it("o leitor de valores lê o mesmo valor no texto final: os ajustes do envio não mexem em números", async () => {
    const { rewriteMismatchedDaypartWish } = await import("@/lib/daypart-wish");
    const { toWhatsAppText } = await import("@/services/ai-v2/reply-format");
    const { amountsIn } = await import("../commitments");
    const money = { currency: "BRL", locale: "pt-BR" } as never;
    const t = "**Boa noite!** O Item a sai por R$ 1.000,00, ou 10x de R$ 90,00. Tenha uma boa noite.";
    const final = rewriteMismatchedDaypartWish(toWhatsAppText(t), new Date("2026-12-19T13:00:00Z"));
    expect(final).not.toMatch(/boa noite/i);
    expect(amountsIn(final, money)).toEqual(amountsIn(t, money));
  });
});

describe("ordem do cartão e adiamento (conduta comercial)", () => {
  it("abertura sai ANTES do cartão; a mensagem final vem depois, como o modelo escreveu", async () => {
    script({ calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a", abertura: "Separei as informações do Item a para você." }]], mensagem: "O que pesa mais na sua escolha? Você prefere decidir hoje? Ou depois?" });
    await runGatewayTurn(inbound("quero saber do Item a"));
    const card = w.sent.findIndex((t) => /Item a|De R\$/.test(t) && t !== "Separei as informações do Item a para você.");
    const opening = w.sent.indexOf("Separei as informações do Item a para você.");
    expect(opening).toBe(0);
    expect(card).toBeGreaterThan(opening);
    expect(w.sent.at(-1)).toBe("O que pesa mais na sua escolha? Você prefere decidir hoje? Ou depois?");
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
  });
  it("abertura com pergunta ou número é recusada: nada é enviado e o cartão não sai", async () => {
    let r1: any, r2: any;
    w.script.push(async ({ tools }) => {
      await tools.search_products.execute({ query: "Item a" }, {});
      r1 = await tools.send_offer.execute({ productId: "a", abertura: "Quer ver o Item a?" }, {});
      r2 = await tools.send_offer.execute({ productId: "a", abertura: "O Item a sai por 100." }, {});
      return say({ mensagem: "Posso ajudar em mais algo." })({ tools });
    });
    await runGatewayTurn(inbound("Item a"));
    expect(r1).toMatchObject({ ok: false, error: "opening_invalid" });
    expect(r2).toMatchObject({ ok: false, error: "opening_invalid" });
    expect(w.actions.filter((x) => x.type === "send_product")).toEqual([]);
  });
  it("sem abertura o cartão continua saindo como antes", async () => {
    script({ calls: [["send_offer", { productId: "a" }]], mensagem: "Enviei o cartão." });
    await runGatewayTurn(inbound("manda o cartão do Item a"));
    expect(w.actions.filter((x) => x.type === "send_product")).toHaveLength(1);
  });
  const factsOf = (text: string) => runWithV2Trace(async () => { await runGatewayTurn(inbound(text)); return takeV2Facts(); });
  it("duas perguntas na mensagem final: sai como o modelo escreveu e a contagem fica no registro do turno", async () => {
    const mensagem = "Entendi. O que pesa mais para você? Quer seguir agora?";
    script({ mensagem });
    const facts = await factsOf("estou pesquisando");
    expect(w.sent).toEqual([mensagem]);
    expect(facts?.gatewayQuestions).toBe(2);
  });
  it("cumprimento com pergunta antes da apresentação: nada é apagado", async () => {
    const mensagem = "Olá, tudo bem? Sou a assistente do atendimento e posso ajudar com o seu pedido. Para qual dia você precisa?";
    script({ mensagem });
    const facts = await factsOf("oi");
    expect(w.sent).toEqual([mensagem]);
    expect(facts?.gatewayQuestions).toBe(2);
  });
  it("uma pergunta só: nada é anotado", async () => {
    script({ mensagem: "Entendi. Para qual dia você precisa?" });
    const facts = await factsOf("oi");
    expect(facts).not.toHaveProperty("gatewayQuestions");
  });
  it("adiamento: o motor não dita conduta de venda, mantém os trilhos, grava a marca e depois só informa o fato", async () => {
    w.scheduling = true;
    script({ leitura: { saida: "adiamento", momento: "adiando" }, estrategia: "combinar_retorno", mensagem: "Sem pressa. O que ficou pendente para decidir?" });
    await runGatewayTurn(inbound("agora não, vou pensar"));
    const first = w.seen[0].system;
    for (const conduta of ["Adiamento (vou pensar", "descubra o que pesa", "não convide em toda resposta", "diga que confirma"]) expect(first).not.toContain(conduta);
    for (const trilho of ["Outra condição de preço", "Benefício ou característica: só com fonte", "Valor, desconto, gratuidade, condição ou prazo: só com consulta deste turno ou aviso em vigor", "diga que não tem essa informação e registre (answer_not_found)", "Retorno combinado (schedule_followup, se houver)"]) expect(first).toContain(trilho);
    expect(first).not.toContain("já adiou a decisão antes");
    expect(readGatewayState(w.state?.collectedVariables).postponed).toBe(true);
    script({ leitura: { saida: "adiamento", momento: "adiando" }, estrategia: "encerrar", mensagem: "Combinado, fico à disposição." });
    await runGatewayTurn(inbound("vou pensar ainda"));
    expect(w.seen.at(-1)!.system).toContain("já adiou a decisão antes nesta conversa");
    expect(w.seen.at(-1)!.system).not.toContain("despeça-se");
  });
  it("aceitou o retorno: usa o agendamento existente e não conflita com o pedido de parar (sem ferramenta de agenda quando parou)", async () => {
    w.scheduling = true; w.stopTagged = true;
    script({ leitura: { saida: "adiamento", momento: "adiando" }, mensagem: "Tudo bem." });
    await runGatewayTurn(inbound("depois eu chamo"));
    expect(w.seen[0].toolNames).not.toContain("schedule_followup");
  });
});

describe("mensagem final vazia e resposta cortada", () => {
  const CARD: Say = { calls: [["search_products", { query: "Item a" }], ["send_offer", { productId: "a" }]], mensagem: "" };

  it("cartão enviado + mensagem vazia: não pede redação, nada sai depois do cartão e o cartão fica gravado como apresentado", async () => {
    script(CARD);
    const out = await runGatewayTurn(inbound("quero ver o item a"));
    expect(w.trips).toMatchObject({ main: 1, redo: 0, replyOnly: 0 });
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toContain("Item a");
    expect(out).toEqual({ handoff: false, closed: false });
    expect(gwv()?.a).toHaveLength(1);
    expect(w.notes).toEqual([]);
    expect(lastLog().reply).toBeUndefined();
    expect(lastLog().error).toBeUndefined();
    expect(lastLog().discardedActions).toContainEqual({ type: "no_reply", reason: "card_only" });
    expect(lastLog().llmOutput.gateway.contrato).toBe("ok");
    expect(lastLog().llmOutput.gateway.problemas).toBeUndefined();
  });

  it("mensagem vazia sem cartão: continua pedindo a redação", async () => {
    script({ mensagem: "" }, { text: "Posso ajudar com isso." });
    await runGatewayTurn(inbound("oi"));
    expect(w.trips).toMatchObject({ main: 1, redo: 1 });
    expect(w.seen[1].lastUser).toContain("Responda agora ao cliente.");
    expect(w.sent).toEqual(["Posso ajudar com isso."]);
  });

  it("cartão + vazio, mas a pessoa escreveu mais: a mensagem nova é respondida", async () => {
    w.checkpoints = [merged("tem outro?", "rewrite")];
    script(CARD, { mensagem: "" }, { text: "Há também o item z." });
    await runGatewayTurn(inbound("quero ver o item a"));
    expect(w.trips).toMatchObject({ main: 1, replyOnly: 1, redo: 1 });
    expect(w.sent.at(-1)).toBe("Há também o item z.");
  });

  it("cartão + vazio com pedido de parar ou de pessoa: segue pedindo a resposta, como antes", async () => {
    script({ ...CARD, leitura: { saida: "pediu_parar" } }, { text: "Certo, anotado." });
    await runGatewayTurn(inbound("não me chame mais"));
    expect(w.trips.redo).toBe(1);
    reset();
    script({ ...CARD, calls: [...CARD.calls!, ["call_team", { cause: "customer_asked", evidence: "", summary: "pediu uma pessoa" }]] }, { text: "Vou passar a conversa para alguém da equipe." });
    const out = await runGatewayTurn(inbound("quero falar com uma pessoa"));
    expect(w.trips.redo).toBe(1);
    expect(out.handoff).toBe(true);
  });

  it.each([["ferramenta final", { mensagem: "O valor dele fica em", finishReason: "length" }], ["texto solto", { text: "O valor dele fica em", finishReason: "length" }]] as Array<[string, Say]>)("resposta cortada pelo limite (%s): o trecho não sai e há nova redação", async (_n, first) => {
    script(first, { text: "Posso explicar como funciona." });
    await runGatewayTurn(inbound("como funciona?"));
    expect(w.trips).toMatchObject({ main: 1, redo: 1 });
    expect(w.seen[1].lastUser).not.toContain("O valor dele fica em");
    expect(w.seen[1].lastUser).toContain("mensagem mais curta");
    expect(w.sent).toEqual(["Posso explicar como funciona."]);
  });

  it("cartão + resposta cortada não conta como silêncio: pede a redação", async () => {
    script({ ...CARD, mensagem: "Esse aqui é", finishReason: "length" }, { text: "Qualquer dúvida, é só falar." });
    await runGatewayTurn(inbound("quero ver o item a"));
    expect(w.trips.redo).toBe(1);
    expect(w.sent.at(-1)).toBe("Qualquer dúvida, é só falar.");
  });

  it.each([
    ["passos esgotados sem a ferramenta final", { text: "", finishReason: "tool-calls" }],
    ["argumentos ilegíveis", { raw: '{"mensa' }],
    ["ferramenta final sem o campo mensagem", { raw: { leitura: LEIT, estrategia: "informar" } }],
    ["texto solto junto da mensagem vazia", { loose: "Atendemos nesse dia." }],
    ["filtro de conteúdo", { text: "", finishReason: "content-filter" }],
    ["vazio de uma ida cortada pelo limite", { mensagem: "", finishReason: "length" }],
    ["contrato quebrado escrito em texto", { text: '{"leitura": {"momento": ' }],
  ] as Array<[string, Say]>)("cartão + falha do modelo (%s) não é silêncio: pede a redação", async (_n, end) => {
    script({ ...CARD, ...end }, { text: "Sobre a sua pergunta: sim." });
    await runGatewayTurn(inbound("quero ver o item a. atende nesse dia?"));
    expect(w.trips.redo).toBe(1);
    expect(w.sent.at(-1)).toBe("Sobre a sua pergunta: sim.");
  });

  it.each([
    ["ação que falhou", ["send_offer", { productId: "inexistente" }]],
    ["pergunta sem fonte", ["answer_not_found", { question: "atende nesse dia?" }]],
    ["alternativa pedida depois do cartão", ["request_next_price_option", { productId: "a" }]],
  ] as Array<[string, [string, any]]>)("cartão + %s + mensagem vazia: a pessoa recebe texto", async (_n, extra) => {
    script({ ...CARD, calls: [...CARD.calls!, extra] }, { text: "Explico o que ficou pendente." });
    await runGatewayTurn(inbound("quero ver o item a"));
    expect(w.trips.redo).toBe(1);
    expect(w.sent.at(-1)).toBe("Explico o que ficou pendente.");
  });

  it("pedido de pessoa com a conversa já na fila + cartão + mensagem vazia: não silencia", async () => {
    script({ ...CARD, calls: [...CARD.calls!, ["call_team", { cause: "customer_asked", evidence: "", summary: "pediu uma pessoa" }]] }, { text: "A equipe já foi avisada." });
    await runGatewayTurn(inbound("quero falar com uma pessoa", { queued: true }));
    expect(w.trips.redo).toBe(1);
    expect(w.sent.at(-1)).toBe("A equipe já foi avisada.");
  });

  it("registro de parar pela ferramenta + cartão + mensagem vazia: não silencia", async () => {
    script({ ...CARD, calls: [...CARD.calls!, ["stop_messages", {}]] }, { text: "Certo, anotado." });
    w.stopTagged = true; // o pedido grava: o resultado da ferramenta é ok
    await runGatewayTurn(inbound("não quero mais mensagens"));
    expect(w.trips.redo).toBe(1);
    expect(w.sent.at(-1)).toBe("Certo, anotado.");
  });

  it("a frase de mensagem vazia não aparece na etapa sem ferramentas", () => {
    expect(engineInstructions("x").join(" ")).toContain("pode ficar vazia");
    expect(engineInstructions("x", { tools: false }).join(" ")).not.toContain("pode ficar vazia");
  });
});

describe("guia do perfil de conversa no texto de sistema", () => {
  const GUIDE = "Escute primeiro.\nFeche cada resposta com o próximo passo.";
  const systemWith = async (cfg: Record<string, unknown>) => {
    reset();
    script({ mensagem: "Certo." });
    await runGatewayTurn(inbound("oi", { config: { ...CFG(), tone: "Tom direto.", globalRules: ["Regra do negócio."], ...cfg } }));
    return w.seen[0].system;
  };
  it("perfil personalizado: o bloco entra depois das regras e o resto fica igual", async () => {
    const base = await systemWith({});
    const system = await systemWith({ conversationProfile: "proprio", profileLabel: "Meu jeito", profileGuide: GUIDE });
    const block = `# Jeito de conversar (Meu jeito)\n${GUIDE}\n${PROFILE_PRECEDENCE}`;
    expect(system).toBe(base.replace("- Regra do negócio.", `- Regra do negócio.\n\n${block}`));
    expect(system.indexOf(block)).toBeGreaterThan(system.indexOf("- Regra do negócio."));
  });
  it("sem perfil, perfil base ou personalizado sem guia: texto de sistema idêntico", async () => {
    const base = await systemWith({});
    expect(base).not.toContain("# Jeito de conversar");
    expect(await systemWith({ conversationProfile: "support" })).toBe(base);
    expect(await systemWith({ conversationProfile: "proprio", profileGuide: "   " })).toBe(base);
  });
  it("perfil embutido usa o mesmo bloco do motor atual", async () => {
    expect(await systemWith({ conversationProfile: "sales" })).toContain(profilePromptSection({ conversationProfile: "sales" } as never));
  });
  it("com guia, diz que no conflito valem as outras instruções; sem guia, não diz", async () => {
    for (const profile of ["sales", "collections", "aftercare"]) {
      expect(await systemWith({ conversationProfile: profile })).toContain(`${profilePromptSection({ conversationProfile: profile } as never)}\n${PROFILE_PRECEDENCE}`);
    }
    expect(await systemWith({})).not.toContain(PROFILE_PRECEDENCE);
    expect(await systemWith({ conversationProfile: "support" })).not.toContain(PROFILE_PRECEDENCE);
  });
});

describe("limite de cartões por turno (productPolicy.maxItems)", () => {
  const ids = ["a", "b", "c", "d", "e"];
  const withCatalog = (maxItems?: number) => {
    w.products = ids.map((id) => ROW(id, `Item ${id}`));
    return inbound("me mostra as opções", { config: { ...CFG(), productPolicy: { ...CFG().productPolicy, ...(maxItems ? { maxItems } : {}) } } });
  };
  const sentCards = () => w.actions.filter((x) => x.type === "send_product").map((x) => x.productId);
  const discarded = () => (lastLog().discardedActions as Array<{ type: string; productId?: string }>).filter((x) => x.type === "send_product").map((x) => x.productId);

  it("cartões além do limite não saem e ficam em discardedActions; a resposta em texto segue", async () => {
    script({ calls: ids.map((id) => ["send_offer", { productId: id }] as [string, unknown]), mensagem: "Veja estas opções." });
    await runGatewayTurn(withCatalog(3));
    expect(sentCards()).toEqual(["a", "b", "c"]);
    expect(discarded()).toEqual(["d", "e"]);
    expect(w.sent).toContain("Veja estas opções.");
  });

  it("chamadas simultâneas na mesma ida também respeitam o limite", async () => {
    w.script.push(async ({ tools }) => {
      await Promise.all(ids.map((id) => tools.send_offer.execute({ productId: id }, {})));
      return say({ mensagem: "Veja estas opções." })({ tools });
    });
    await runGatewayTurn(withCatalog(2));
    expect(sentCards()).toHaveLength(2);
    expect(discarded()).toHaveLength(3);
  });

  it("cartão que não saiu não ocupa vaga", async () => {
    w.cardFails = true;
    script({ calls: ids.slice(0, 2).map((id) => ["send_offer", { productId: id }] as [string, unknown]), mensagem: "Não consegui enviar o cartão." });
    await runGatewayTurn(withCatalog(1));
    expect(sentCards()).toEqual(["a", "b"]);
    expect(discarded()).toEqual([]);
  });

  it("sem maxItems na configuração: nada é limitado", async () => {
    script({ calls: ids.map((id) => ["send_offer", { productId: id }] as [string, unknown]), mensagem: "Veja estas opções." });
    await runGatewayTurn(withCatalog());
    expect(sentCards()).toEqual(ids);
    expect(discarded()).toEqual([]);
  });
});

describe("motivo de perda ao mover de etapa (closure.lossReasons do agente)", () => {
  const STAGES = [{ id: "st-1", name: "Fechamento" }, { id: "st-x", name: "Encerrado sem negócio", lost: true }];
  const REASONS = ["Motivo A", "Motivo B"];
  const setup = (stages: unknown, reasons: string[]) => { (w as any).stages = stages; (w as any).lossReasons = reasons; };
  const moves = () => w.actions.filter((x) => x.type === "move_stage");
  /** Um passo do modelo que guarda o esquema da ferramenta e chama `move_stage` com `args`. */
  const moving = (args: Record<string, unknown>, seen: { schema?: any; description?: string } = {}) => async ({ tools }: { tools: any }) => {
    seen.schema = tools.move_stage.inputSchema; seen.description = tools.move_stage.description;
    await tools.move_stage.execute(args, {});
    return { text: "", inputTokens: 1, outputTokens: 1, toolCalls: [{ toolName: "reply", args: { leitura: LEIT, estrategia: "encerrar", mensagem: "Combinado, fico à disposição." }, result: undefined }] };
  };
  beforeEach(() => { delete (w as any).stages; delete (w as any).lossReasons; });

  it("etapa de perda com motivos configurados: o motivo da lista vai na ação, e o esquema só aceita os da lista", async () => {
    setup(STAGES, REASONS);
    const seen: { schema?: any; description?: string } = {};
    w.script.push(moving({ stage: "Encerrado sem negócio", reason: "Motivo B" }, seen));
    await runGatewayTurn(inbound("não é o que procuro"));
    expect(moves()).toEqual([{ type: "move_stage", stageId: "st-x", lostReason: "Motivo B" }]);
    expect(seen.description).toContain("Encerrado sem negócio");
    expect(seen.schema.safeParse({ stage: "Encerrado sem negócio", reason: "Motivo A" }).success).toBe(true);
    expect(seen.schema.safeParse({ stage: "Encerrado sem negócio", reason: "inventado" }).success).toBe(false);
    expect(seen.schema.safeParse({ stage: "Encerrado sem negócio" }).success).toBe(true);
  });

  it.each([
    ["motivo fora da lista", "Encerrado sem negócio", "inventado"],
    ["motivo em etapa que não é de perda", "Fechamento", "Motivo A"],
  ])("%s: a etapa muda e nenhum motivo é gravado", async (_n, stage, reason) => {
    setup(STAGES, REASONS);
    w.script.push(moving({ stage, reason }));
    await runGatewayTurn(inbound("pode seguir"));
    expect(moves()).toEqual([{ type: "move_stage", stageId: stage === "Fechamento" ? "st-1" : "st-x" }]);
  });

  it.each([
    ["sem motivos configurados", STAGES, [] as string[]],
    ["sem etapa de perda na lista do agente", [{ id: "st-1", name: "Fechamento" }], REASONS],
  ])("%s: a ferramenta fica como antes, sem o campo do motivo", async (_n, stages, reasons) => {
    setup(stages, reasons);
    const seen: { schema?: any; description?: string } = {};
    w.script.push(moving({ stage: "Fechamento", reason: "Motivo A" }, seen));
    await runGatewayTurn(inbound("pode seguir"));
    expect(moves()).toEqual([{ type: "move_stage", stageId: "st-1" }]);
    expect(Object.keys(seen.schema.shape)).toEqual(["stage"]);
    expect(seen.description).not.toContain("Etapa de perda");
  });
});
