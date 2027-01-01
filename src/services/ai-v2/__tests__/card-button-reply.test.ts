import { beforeEach, describe, expect, it, vi } from "vitest";

import { fullAgentPreset } from "@/lib/ai-v2/config";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), findMany: vi.fn() }));
// Só leituras existem no cliente simulado: qualquer gravação quebraria (e viraria false).
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { findUnique: mocks.findUnique }, message: { findMany: mocks.findMany } } }));

import { agentRepliesAfterProductButton, cardButtonDocuments, cardButtonDocumentsNote, isCardButtonDocument, loadCardButtonDocuments } from "../card-button-reply";

const published = (policy: Record<string, unknown>) => ({ ...JSON.parse(JSON.stringify(fullAgentPreset())), productPolicy: { enabled: true, ...policy } });
const conv = (over: Record<string, unknown> = {}, agent: Record<string, unknown> = {}) => ({
  status: "OPEN",
  assignedTo: { type: "AI", aiAgentConfig: { active: true, engine: "simple", simpleConfig: published({ replyAfterCardButton: true }), ...agent } },
  ...over,
});
const ask = (c: unknown) => { mocks.findUnique.mockResolvedValueOnce(c); return agentRepliesAfterProductButton("conv-1"); };

describe("agentRepliesAfterProductButton", () => {
  beforeEach(() => vi.clearAllMocks());

  it("ligada na configuração publicada, conversa aberta com o agente ativo", async () => {
    expect(await ask(conv())).toBe(true);
  });
  it("desligada ou ausente", async () => {
    expect(await ask(conv({}, { simpleConfig: published({ replyAfterCardButton: false }) }))).toBe(false);
    expect(await ask(conv({}, { simpleConfig: published({}) }))).toBe(false);
  });
  it("vale a publicada: ligada só no rascunho não conta", async () => {
    expect(await ask(conv({}, { simpleConfig: published({}), draftConfig: published({ replyAfterCardButton: true }) }))).toBe(false);
  });
  it("conversa com pessoa, sem responsável, encerrada ou inexistente", async () => {
    expect(await ask(conv({ assignedTo: { type: "HUMAN", aiAgentConfig: null } }))).toBe(false);
    expect(await ask(conv({ assignedTo: null }))).toBe(false);
    expect(await ask(conv({ status: "RESOLVED" }))).toBe(false);
    expect(await ask(null)).toBe(false);
  });
  it("agente inativo, outro motor ou configuração ilegível", async () => {
    expect(await ask(conv({}, { active: false }))).toBe(false);
    expect(await ask(conv({}, { engine: "legacy" }))).toBe(false);
    expect(await ask(conv({}, { simpleConfig: null }))).toBe(false);
  });
  it("erro na leitura = false", async () => {
    mocks.findUnique.mockRejectedValueOnce(new Error("banco"));
    expect(await agentRepliesAfterProductButton("conv-1")).toBe(false);
  });
});

describe("documento enviado pelo botão do cartão", () => {
  const doc = { id: "d1", direction: "out", messageType: "document", authorType: "bot", senderName: "Sistema", aiAgentUserId: null, content: "arquivo.pdf", createdAt: new Date(2000) };
  const click = { id: "m1", direction: "in", messageType: "interactive", content: "Ver", createdAt: new Date(1000) };

  it("só o do próprio botão: pessoa, automação, agente e texto não contam", () => {
    expect(isCardButtonDocument(doc)).toBe(true);
    for (const over of [{ authorType: "human" }, { senderName: "Automação" }, { senderName: null }, { aiAgentUserId: "ai-1" }, { messageType: "text" }]) expect(isCardButtonDocument({ ...doc, ...over })).toBe(false);
  });
  it("só os que saíram depois de um clique deste turno", () => {
    expect(cardButtonDocuments([doc, click], ["m1"])).toEqual([doc]);
    expect(cardButtonDocuments([doc, click], ["m2"])).toEqual([]);
    expect(cardButtonDocuments([doc, { ...click, messageType: "text" }], ["m1"])).toEqual([]);
    expect(cardButtonDocuments([{ ...doc, createdAt: new Date(500) }, click], ["m1"])).toEqual([]);
  });
  it("leitura com erro = nenhum; nota neutra só quando há documento", async () => {
    mocks.findMany.mockRejectedValueOnce(new Error("banco"));
    expect(await loadCardButtonDocuments("conv-1", ["m1"])).toEqual([]);
    expect(cardButtonDocumentsNote([])).toBe("");
    expect(cardButtonDocumentsNote([doc])).toContain("arquivo.pdf");
  });
});
