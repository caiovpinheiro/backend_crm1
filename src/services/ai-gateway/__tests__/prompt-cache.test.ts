/**
 * Cache de prompt no gateway: o que é igual em todo turno do agente vem antes do marcador; o que muda, depois.
 * Modelo e banco simulados: prova a montagem do prompt e o registro, não o juízo do modelo.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ systems: [] as string[], flags: [] as unknown[], logs: [] as Array<Record<string, any>>, history: "oi", ad: null as unknown, state: {} as Record<string, unknown>, cache: true }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    message: { findMany: async (q: any) => (q.where.isPrivate === true ? [] : [{ direction: "in", content: h.history, createdAt: new Date(1) }]), findFirst: async (q: any) => (q.select?.referral ? (h.ad ? { referral: h.ad } : null) : null) },
    note: { findMany: async () => [] },
    aIV2ScheduledSend: { findMany: async () => [] },
    deal: { findFirst: async () => null },
  },
}));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: {} }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (x: unknown) => x }));
vi.mock("@/lib/money", async (orig) => ({ ...(await orig<object>()), orgMoney: async () => ({ currency: "BRL", locale: "pt-BR" }) }));
vi.mock("@/services/ai/agent-key", () => ({ getAgentApiKey: async () => "k", getAgentChatKey: async () => "k" }));
vi.mock("@/services/ai-v2/action-policy", () => ({ allowedFlowIdsFor: () => [], schedulingGuideOptions: () => undefined, writableFieldsForGuide: () => [] }));
vi.mock("@/services/ai-v2/cost-guard", () => ({ checkV2CostCap: async () => ({ allowed: true }) }));
vi.mock("@/services/ai-v2/llm", () => ({ actionStageNames: async () => [], buildV2ToolSet: () => ({ tools: {} }), currentDateLine: () => `Agora é ${h.history}.`, describeAllowedFlows: async () => [], emojiInstruction: () => "EMOJI" }));
vi.mock("@/services/ai-v2/tools", () => ({ listV2ProductsByPrice: async () => ({}) }));
vi.mock("@/services/ai-v2/state", () => ({ getV2ConversationState: async () => ({ collectedVariables: h.state }), upsertV2ConversationState: async () => undefined }));
vi.mock("@/services/ai-v2/log", () => ({ logV2Turn: async (x: any) => { h.logs.push(x); } }));
vi.mock("@/services/ai-v2/actions", () => ({ v2HumanBehavior: () => ({}), executeV2Actions: async () => ({ results: [] }), sendV2TextMessage: async () => ({ sent: true }) }));
vi.mock("@/services/outbound-messaging", () => ({ createInternalNoteOnConversation: async () => ({ ok: true }) }));
vi.mock("../switch", () => ({ hasTag: async () => false }));
vi.mock("../price", async (orig) => ({ ...(await orig<object>()), loadIndividualPrices: async () => new Map() }));
vi.mock("@/services/ai/provider", () => ({
  generateWithTools: async (args: any) => {
    h.systems.push(args.system); h.flags.push(args.cacheSteps);
    return { text: "Certo.", inputTokens: 100, outputTokens: 1, ...(h.cache ? { cacheReadTokens: 70, cacheWriteTokens: 20 } : {}) };
  },
}));

import { SYSTEM_CACHE_BREAK } from "@/services/ai/prompt-cache";
import { engineInstructions } from "../decision";
import { runGatewayTurn } from "../turn";

const turn = (id: string, cadastro: string, over: Record<string, unknown> = {}) => runGatewayTurn({
  orgId: "o", conversationId: id, contactId: `p-${id}`, turnId: undefined, channel: "meta", userMessage: h.history,
  agent: { userId: "u", configId: "g" },
  config: { globalRules: ["REGRA-GLOBAL"], themes: [{ name: "ASSUNTO", instructions: "INSTRUCAO-DO-ASSUNTO" }], tone: "TOM", emojis: "light", model: "m", objective: "OBJETIVO", notices: [{ id: "n", message: "AVISO-EM-VIGOR", startsAt: "2020-01-01", endsAt: "2099-01-01" }] },
  context: { citableContact: { name: cadastro } }, actionCtx: { autonomyMode: "AUTONOMOUS" }, ownsTurn: async () => true, ...over,
} as never);
const split = (s: string) => s.split(SYSTEM_CACHE_BREAK);

beforeEach(() => { h.systems.length = h.flags.length = h.logs.length = 0; h.history = "oi"; h.state = {}; h.cache = true; h.ad = null; });

describe("cache de prompt no gateway", () => {
  it("dois turnos de conversas diferentes: mesmo começo byte a byte; o que muda fica depois do marcador", async () => {
    await turn("c1", "PESSOA-UM");
    h.history = "bom dia"; h.state = { gateway: { postponed: true } };
    await turn("c2", "PESSOA-DOIS", { queued: true });
    const [a, b] = [split(h.systems[0]), split(h.systems.at(-1)!)];
    expect(a).toHaveLength(2);
    expect(b[0]).toBe(a[0]);
    expect(b[1]).not.toBe(a[1]);
    for (const x of [...engineInstructions("OBJETIVO", { tools: true }), "Responda no idioma", "Valores, prazos e condições", "priceFacts", "Não prometa atendimento humano", "TOM", "Use poucos emojis|EMOJI", "REGRA-GLOBAL", "INSTRUCAO-DO-ASSUNTO"]) expect(a[0]).toContain(x.split("|").at(-1));
    for (const x of ["Agora é oi.", "AVISO-EM-VIGOR", "PESSOA-UM"]) { expect(a[1]).toContain(x); expect(a[0]).not.toContain(x); }
    expect(h.flags[0]).toBe(true);
  });
  it("com anúncio, a linha entra depois do marcador; sem anúncio, o prompt é o mesmo de antes", async () => {
    await turn("c1", "x");
    h.ad = { headline: "TITULO-DO-ANUNCIO" };
    await turn("c1", "x");
    h.ad = null;
    await turn("c1", "x");
    const mains = h.systems.filter((_, i) => h.flags[i] === true);
    const [sem, com, deNovo] = mains.map(split);
    expect(com[0]).toBe(sem[0]);
    expect(com[1]).toContain("TITULO-DO-ANUNCIO");
    expect(sem[1]).not.toContain("anúncio");
    expect(deNovo).toEqual(sem);
  });
  it("o registro do turno leva os tokens lidos e gravados no cache; sem cache, as chaves não aparecem", async () => {
    await turn("c1", "x");
    const calls = h.flags.filter((f) => f === true).length;
    expect(h.logs.at(-1)!.llmOutput.gateway).toMatchObject({ cacheReadTokens: 70 * calls, cacheWriteTokens: 20 * calls });
    h.cache = false; h.logs.length = 0;
    await turn("c1", "x");
    expect(h.logs.at(-1)!.llmOutput.gateway).not.toHaveProperty("cacheReadTokens");
  });
});
