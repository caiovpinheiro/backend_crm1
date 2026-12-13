import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  message: { findMany: vi.fn(), findFirst: vi.fn() },
  whatsAppTemplateConfig: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  messageTemplate: { findFirst: vi.fn() },
  campaignRecipient: { findFirst: vi.fn() },
  tagOnContact: { findMany: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import { v2AgentConfigSchema } from "@/lib/ai-v2/config";
import type { V2AgentConfig } from "@/lib/ai-v2/types";
import { formatCampaignDispatchBlock, loadLastCampaignDispatchContext } from "@/services/ai/campaign-context";
import { dispatchTrackingEnabled, resolveTurnDispatch } from "../dispatch";
import { evaluateV2Rules, replyToTemplateMatches } from "../rules";

const CONV = "conv-1";
const T0 = new Date("2026-12-10T12:00:00Z");

type Row = {
  id: string; content: string; messageType: string; templateConfigId: string | null; senderName: string | null;
  createdAt: Date; authorType: string | null; aiAgentUserId: string | null;
};
const row = (over: Partial<Row> & { id: string }): Row => ({
  content: "Modelo de mensagem enviado ao cliente pelo WhatsApp.\n\nNome: modelo_a",
  messageType: "template", templateConfigId: null, senderName: "Campanha: Teste", createdAt: T0, authorType: "bot", aiAgentUserId: null,
  ...over,
});

const cfg = (extra: Record<string, unknown> = {}) => ({ useDispatchText: true, rules: [], ...extra }) as unknown as V2AgentConfig;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Modelo B (mais novo) e modelo A (o que o cliente respondeu); só A tem texto salvo. */
function seed(opts: { inbound?: Array<{ replyToId: string | null; messageType: string }> } = {}) {
  const a = row({ id: "msg-a", templateConfigId: "cfg-a", createdAt: new Date(T0.getTime() - 3_600_000) });
  const b = row({ id: "msg-b", templateConfigId: "cfg-b", content: "Modelo de mensagem enviado ao cliente pelo WhatsApp.\n\nNome: modelo_b", createdAt: T0 });
  db.message.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) => {
    if ((args.where as { direction?: string }).direction === "in") return opts.inbound ?? [];
    return [b, a];
  });
  db.message.findFirst.mockImplementation(async (args: { where: { id: string } }) => [a, b].find((m) => m.id === args.where.id) ?? null);
  db.whatsAppTemplateConfig.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
    args.where.id === "cfg-a" ? { bodyPreview: "Corpo do modelo A", metaTemplateName: "modelo_a", label: "A" }
      : args.where.id === "cfg-b" ? { bodyPreview: "Corpo do modelo B", metaTemplateName: "modelo_b", label: "B" } : null);
  db.whatsAppTemplateConfig.findFirst.mockResolvedValue(null);
  db.messageTemplate.findFirst.mockResolvedValue(null);
  return { a, b };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sem configuração = comportamento atual", () => {
  it("o schema não inventa valores nos campos novos", () => {
    const parsed = v2AgentConfigSchema.safeParse({ name: "A", model: "m", tone: "Objetivo" });
    expect(parsed.success).toBe(true);
    const data = (parsed.success ? parsed.data : {}) as Record<string, unknown>;
    expect(data.dispatch).toBeUndefined();
    expect(data.unsupportedClaimPolicy).toBeUndefined();
    expect(data.unsupportedClaimFallbackMessage).toBeUndefined();
    expect(data.unsupportedClaimFallbackAction).toBeUndefined();
    const on = v2AgentConfigSchema.safeParse({
      name: "A", model: "m", tone: "Objetivo",
      dispatch: { resolveBy: "reply_to_first", allowContentBody: true }, unsupportedClaimPolicy: "regenerate_once",
    });
    expect(on.success && on.data.dispatch?.resolveBy).toBe("reply_to_first");
    expect(on.success && on.data.unsupportedClaimPolicy).toBe("regenerate_once");
    expect(v2AgentConfigSchema.safeParse({ name: "A", model: "m", tone: "x", unsupportedClaimPolicy: "outra" }).success).toBe(false);
  });

  it("agente sem a opção não resolve disparo nenhum", () => {
    expect(dispatchTrackingEnabled({ useDispatchText: false, rules: [] } as never)).toBe(false);
    expect(dispatchTrackingEnabled({ useDispatchText: true, rules: [] } as never)).toBe(true);
    expect(dispatchTrackingEnabled({ useDispatchText: false, dispatch: { resolveBy: "reply_to_first" }, rules: [] } as never)).toBe(true);
    expect(dispatchTrackingEnabled({ useDispatchText: false, dispatch: { recordFact: true }, rules: [] } as never)).toBe(true);
    expect(dispatchTrackingEnabled({ useDispatchText: false, rules: [{ id: "r", name: "r", enabled: true, order: 0, actions: [], conditions: [{ type: "reply_to_template", values: [] }] }] } as never)).toBe(true);
  });

  it("busca padrão devolve o último modelo, sem meta, e o bloco do prompt tem o mesmo hash com 'last_template' explícito", async () => {
    seed();
    const legacy = await loadLastCampaignDispatchContext(CONV, null, { chatOnly: true });
    expect(legacy).toEqual({ templateName: "modelo_b", campaignLabel: "Teste", body: "Corpo do modelo B" });
    expect(legacy && "meta" in legacy).toBe(false);

    const viaTurn = await resolveTurnDispatch(cfg({ dispatch: { resolveBy: "last_template" } }), { conversationId: CONV, messageIds: [] });
    expect(sha(formatCampaignDispatchBlock(viaTurn.context))).toBe(sha(formatCampaignDispatchBlock(legacy)));
  });

  it("a mesma consulta, com a opção desligada, não pede a mensagem respondida", async () => {
    seed({ inbound: [{ replyToId: "msg-a", messageType: "interactive" }] });
    const ctx = await loadLastCampaignDispatchContext(CONV, null, { chatOnly: true });
    expect(ctx?.templateName).toBe("modelo_b");
    expect(db.message.findFirst).not.toHaveBeenCalled();
  });
});

describe("disparo pela mensagem respondida (reply_to_first)", () => {
  it("usa o modelo respondido, mesmo havendo um mais novo, e registra o fato sem texto", async () => {
    seed({ inbound: [{ replyToId: "msg-a", messageType: "interactive" }] });
    const r = await resolveTurnDispatch(cfg({ dispatch: { resolveBy: "reply_to_first" } }), { conversationId: CONV, messageIds: ["in-1"] });
    expect(r.context?.templateName).toBe("modelo_a");
    expect(r.context?.body).toBe("Corpo do modelo A");
    expect(r.fact).toMatchObject({
      resolveBy: "reply_to_first", isReply: true, replyToDispatch: true, found: true, source: "reply_to", origin: "campaign",
      dispatchId: "msg-a", templateConfigId: "cfg-a", templateName: "modelo_a", bodyResolved: true, inboundKind: "button",
    });
    expect(r.fact.minutesSinceDispatch).toBeGreaterThanOrEqual(0);
    // Nenhum texto de mensagem no fato.
    expect(JSON.stringify(r.fact)).not.toContain("Corpo do modelo");
    expect(r.replyToTemplate).toEqual({ configId: "cfg-a", name: "modelo_a" });
  });

  it("padrão (last_template) com a resposta ao modelo A: prompt segue no modelo B, mas o fato e a regra sabem do A", async () => {
    seed({ inbound: [{ replyToId: "msg-a", messageType: "interactive" }] });
    const r = await resolveTurnDispatch(cfg(), { conversationId: CONV, messageIds: ["in-1"] });
    expect(r.context?.templateName).toBe("modelo_b");
    expect(r.fact).toMatchObject({ source: "last_template", isReply: true, replyToDispatch: true, dispatchId: "msg-b" });
    expect(r.replyToTemplate?.name).toBe("modelo_a");
  });

  it("resposta a mensagem que não é modelo, de outra conversa ou inexistente: cai no último modelo", async () => {
    const { a } = seed({ inbound: [{ replyToId: "msg-x", messageType: "text" }] });
    db.message.findFirst.mockResolvedValueOnce(null); // outra conversa/inexistente
    let r = await resolveTurnDispatch(cfg({ dispatch: { resolveBy: "reply_to_first" } }), { conversationId: CONV, messageIds: ["in-1"] });
    expect(r.fact).toMatchObject({ isReply: true, replyToDispatch: false, source: "last_template", dispatchId: "msg-b", inboundKind: "text" });
    expect(r.replyToTemplate).toBeNull();

    db.message.findFirst.mockResolvedValueOnce({ ...a, id: "msg-plain", messageType: "text", content: "uma mensagem comum", senderName: "Pessoa", templateConfigId: null });
    r = await resolveTurnDispatch(cfg({ dispatch: { resolveBy: "reply_to_first" } }), { conversationId: CONV, messageIds: ["in-2"] });
    expect(r.fact.replyToDispatch).toBe(false);
    expect(r.fact.source).toBe("last_template");
  });

  it("texto livre da IA citado com linha de rótulo não vira disparo nem guarda nome de pessoa", async () => {
    seed({ inbound: [{ replyToId: "msg-txt", messageType: "text" }] });
    db.message.findFirst.mockResolvedValueOnce({
      id: "msg-txt", content: "Confere seus dados?\nNome: Fulano de Tal", messageType: "text", templateConfigId: null,
      senderName: "Assistente", createdAt: T0, authorType: "bot", aiAgentUserId: "ag-1",
    });
    const r = await resolveTurnDispatch(cfg({ dispatch: { resolveBy: "reply_to_first" } }), { conversationId: CONV, messageIds: ["in-1"] });
    expect(r.fact.replyToDispatch).toBe(false);
    expect(r.replyToTemplate).toBeNull();
    expect(JSON.stringify(r.fact)).not.toContain("Fulano");
  });

  it("última busca com texto livre de rótulo não grava o nome da linha no fato", async () => {
    const txt = row({ id: "msg-t", messageType: "text", senderName: "Assistente", templateConfigId: null, content: "Nome: Fulano de Tal" });
    db.message.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      (args.where as { direction?: string }).direction === "in" ? [] : [txt]);
    db.whatsAppTemplateConfig.findUnique.mockResolvedValue(null);
    db.whatsAppTemplateConfig.findFirst.mockResolvedValue(null);
    db.messageTemplate.findFirst.mockResolvedValue(null);
    const r = await resolveTurnDispatch(cfg(), { conversationId: CONV, messageIds: ["in-1"] });
    expect(JSON.stringify(r.fact)).not.toContain("Fulano");
  });

  it("o modelo respondido sem corpo achado: cai na busca de sempre; o fato diz que o corpo do respondido não foi achado quando nada serve", async () => {
    const a = row({ id: "msg-a" });
    db.message.findMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
      (args.where as { direction?: string }).direction === "in" ? [{ replyToId: "msg-a", messageType: "interactive" }] : [a]);
    db.message.findFirst.mockResolvedValue(a);
    db.whatsAppTemplateConfig.findFirst.mockResolvedValue(null);
    db.messageTemplate.findFirst.mockResolvedValue(null);
    const r = await resolveTurnDispatch(cfg({ dispatch: { resolveBy: "reply_to_first" } }), { conversationId: CONV, messageIds: ["in-1"] });
    expect(r.context).toBeNull();
    expect(r.fact).toMatchObject({ found: true, source: "reply_to", bodyResolved: false, dispatchId: "msg-a", templateConfigId: null, templateName: "modelo_a", origin: "campaign" });
    expect(formatCampaignDispatchBlock(r.context)).toBe("");
  });

  it("nenhum modelo na conversa: found=false, source none", async () => {
    db.message.findMany.mockResolvedValue([]);
    const r = await resolveTurnDispatch(cfg({ dispatch: { recordFact: true }, useDispatchText: false }), { conversationId: CONV, messageIds: [] });
    expect(r.fact).toMatchObject({ found: false, source: "none", dispatchId: null, bodyResolved: false, isReply: false });
  });

  it("uma resolução por turno (mesmo objeto de entrada)", async () => {
    seed();
    const input = { conversationId: CONV, messageIds: [] as string[] };
    await resolveTurnDispatch(cfg(), input);
    const calls = db.message.findMany.mock.calls.length;
    await resolveTurnDispatch(cfg(), input);
    expect(db.message.findMany.mock.calls.length).toBe(calls);
  });

  it("falha na consulta não derruba o turno", async () => {
    db.message.findMany.mockRejectedValue(new Error("banco fora"));
    const r = await resolveTurnDispatch(cfg(), { conversationId: CONV, messageIds: ["x"] });
    expect(r.context).toBeNull();
    expect(r.fact.lookupFailed).toBe(true);
  });
});

describe("corpo gravado na bolha (allowContentBody)", () => {
  const sent = row({ id: "msg-c", content: "Texto completo que o cliente viu no modelo.", templateConfigId: null });
  beforeEach(() => {
    db.message.findMany.mockResolvedValue([sent]);
    db.whatsAppTemplateConfig.findFirst.mockResolvedValue(null);
    db.messageTemplate.findFirst.mockResolvedValue(null);
  });

  it("desligado (padrão): modelo sem registro não tem corpo, como hoje", async () => {
    expect(await loadLastCampaignDispatchContext(CONV, null, { chatOnly: true })).toBeNull();
  });

  it("ligado: o texto salvo na bolha vira o corpo; rótulo puro continua sem corpo", async () => {
    const ctx = await loadLastCampaignDispatchContext(CONV, null, { chatOnly: true, allowContentBody: true, withMeta: true });
    expect(ctx?.body).toBe("Texto completo que o cliente viu no modelo.");
    expect(ctx?.meta).toMatchObject({ source: "last_template", messageId: "msg-c", templateConfigId: null, origin: "campaign" });
    db.message.findMany.mockResolvedValue([row({ id: "msg-d" })]);
    expect(await loadLastCampaignDispatchContext(CONV, null, { chatOnly: true, allowContentBody: true })).toBeNull();
  });
});

describe("condição de regra reply_to_template", () => {
  const rule = (values: string[], negate = false) => ({
    id: "r1", name: "r1", enabled: true, order: 0, actions: [{ type: "no_reply" }],
    conditions: [{ type: "reply_to_template", values, negate }],
  });
  const base = { userMessage: "ok", isFirstMessage: true, withinBusinessHours: true };
  const config = (r: unknown) => ({ rules: [r] }) as unknown as V2AgentConfig;
  const ctx = {} as never;

  it("sem resposta a modelo a regra não casa; com valores vazios casa com qualquer modelo", () => {
    expect(evaluateV2Rules(config(rule([])), base, ctx)).toBeNull();
    expect(evaluateV2Rules(config(rule([])), { ...base, replyToTemplate: null }, ctx)).toBeNull();
    expect(evaluateV2Rules(config(rule([])), { ...base, replyToTemplate: { configId: "cfg-a", name: "modelo_a" } }, ctx)?.id).toBe("r1");
  });

  it("casa por nome (sem diferenciar maiúscula) ou por id; outro modelo não casa", () => {
    const reply = { configId: "cfg-a", name: "Modelo_A" };
    expect(replyToTemplateMatches(["modelo_a"], reply)).toBe(true);
    expect(replyToTemplateMatches(["cfg-a"], reply)).toBe(true);
    expect(replyToTemplateMatches(["modelo_b", "cfg-b"], reply)).toBe(false);
    expect(replyToTemplateMatches(["modelo_a"], { configId: null, name: null })).toBe(false);
  });

  it("negate inverte; regra existente sem a condição segue igual", () => {
    expect(evaluateV2Rules(config(rule(["modelo_b"], true)), { ...base, replyToTemplate: { configId: "cfg-a", name: "modelo_a" } }, ctx)?.id).toBe("r1");
    const keywords = { id: "k", name: "k", enabled: true, order: 0, actions: [], conditions: [{ type: "keywords", values: ["ok"] }] };
    expect(evaluateV2Rules(config(keywords), base, ctx)?.id).toBe("k");
    expect(evaluateV2Rules(config(keywords), { ...base, replyToTemplate: { configId: "x", name: "y" } }, ctx)?.id).toBe("k");
  });
});
