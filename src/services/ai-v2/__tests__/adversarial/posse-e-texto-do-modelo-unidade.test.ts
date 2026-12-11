/**
 * Unidades que sustentam os testes adversariais de D1 e D2: o executor de
 * ações com a conferência de posse, a leitura de posse sem cache e o filtro de
 * texto do modelo. Propriedades verificáveis pelo código, sem modelo.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { V2Action, V2AgentConfig, V2Destination } from "@/lib/ai-v2/types";

const mocks = vi.hoisted(() => ({
  noteCreate: vi.fn(async (_a: unknown) => ({ id: "n" })),
  conversationUpdate: vi.fn(async (_a: unknown) => ({})),
  conversationFindUnique: vi.fn(async (_a: unknown): Promise<unknown> => ({ assignedToId: "agente-1" })),
  messageFindFirst: vi.fn(async (_a: unknown): Promise<unknown> => null),
  switchFresh: vi.fn(async () => true),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    note: { create: mocks.noteCreate },
    conversation: { update: mocks.conversationUpdate, findUnique: mocks.conversationFindUnique },
    message: { findFirst: mocks.messageFindFirst },
  },
}));
vi.mock("@/services/ai/attendance-gate", () => ({ isAiAttendanceEnabledFresh: mocks.switchFresh }));

import { OWNERSHIP_LOST_ERROR, executeV2Actions, type V2ActionContext } from "../../actions";
import { destinationFromModel, destinationFromModelChecked } from "../../handoff-options";
import { guardedCollected, sanitizeModelTextActions } from "../../model-text-guard";
import { readConversationOwnership } from "../../ownership-gate";

const ctxBase = { organizationId: "org-1", conversationId: "conv-1", contactId: "c-1", agentUserId: "agente-1", agentId: "ag-1" } as unknown as V2ActionContext;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.conversationFindUnique.mockResolvedValue({ assignedToId: "agente-1" });
  mocks.messageFindFirst.mockResolvedValue(null);
  mocks.switchFresh.mockResolvedValue(true);
});

describe("executeV2Actions com a conferência de posse (D2)", () => {
  const batch: V2Action[] = [
    { type: "add_note", content: "a" },
    { type: "add_note", content: "b" },
    { type: "close_conversation" },
  ];

  it("posse perdida antes da primeira ação com efeito: nenhuma ação roda e o encerramento não conta", async () => {
    const res = await executeV2Actions(batch, { ...ctxBase, ownershipGate: async () => ({ ok: false, reason: "assignee_changed" }) });
    expect(mocks.noteCreate).not.toHaveBeenCalled();
    expect(res.anyClose).toBe(false);
    expect(res.results.every((r) => !r.ok && r.error === OWNERSHIP_LOST_ERROR)).toBe(true);
    expect(res.ownershipLost).toBe("assignee_changed");
  });

  it("posse perdida entre duas ações: a primeira roda, as seguintes não", async () => {
    let calls = 0;
    const res = await executeV2Actions(batch, { ...ctxBase, ownershipGate: async () => (++calls === 1 ? { ok: true } : { ok: false, reason: "human_replied_during_run" }) });
    expect(mocks.noteCreate).toHaveBeenCalledTimes(1);
    expect(res.results.map((r) => r.ok)).toEqual([true, false, false]);
    expect(res.anyClose).toBe(false);
    // Perdida uma vez, o lote não consulta de novo.
    expect(calls).toBe(2);
  });

  it("ações sem efeito (tema, variável, opções) não pagam a conferência", async () => {
    const gate = vi.fn(async () => ({ ok: true as const }));
    await executeV2Actions([{ type: "set_variable", key: "k", value: "v" } as V2Action, { type: "set_theme", themeId: "t" } as V2Action], { ...ctxBase, ownershipGate: gate });
    expect(gate).not.toHaveBeenCalled();
  });

  it("sem a função (agenda, outros chamadores) nada muda", async () => {
    const res = await executeV2Actions(batch, ctxBase);
    expect(mocks.noteCreate).toHaveBeenCalledTimes(2);
    expect(res.anyClose).toBe(true);
  });
});

describe("readConversationOwnership — leitura sem cache", () => {
  const args = { conversationId: "conv-1", agentUserId: "agente-1", since: new Date("2026-12-11T10:00:00Z") };

  it("responsável é o agente, sem resposta humana e interruptor ligado: segue", async () => {
    expect(await readConversationOwnership(args)).toEqual({ ok: true });
  });
  it("sem responsável", async () => {
    mocks.conversationFindUnique.mockResolvedValue({ assignedToId: null });
    expect(await readConversationOwnership(args)).toEqual({ ok: false, reason: "unassigned" });
  });
  it("outro responsável", async () => {
    mocks.conversationFindUnique.mockResolvedValue({ assignedToId: "pessoa-9" });
    expect(await readConversationOwnership(args)).toEqual({ ok: false, reason: "assignee_changed" });
  });
  it("pessoa respondeu depois do início do turno", async () => {
    mocks.messageFindFirst.mockResolvedValue({ id: "m" });
    expect(await readConversationOwnership(args)).toEqual({ ok: false, reason: "human_replied_during_run" });
    const where = (mocks.messageFindFirst.mock.calls[0][0] as { where: Record<string, unknown> }).where;
    expect(where).toMatchObject({ direction: "out", authorType: "human", isPrivate: false, createdAt: { gte: args.since } });
  });
  it("interruptor desligado", async () => {
    mocks.switchFresh.mockResolvedValue(false);
    expect(await readConversationOwnership(args)).toEqual({ ok: false, reason: "ai_disabled" });
  });
  it("falha de leitura NÃO libera o efeito", async () => {
    mocks.conversationFindUnique.mockRejectedValue(new Error("banco fora"));
    expect(await readConversationOwnership(args)).toEqual({ ok: false, reason: "unverified" });
  });
  it("conversa inexistente NÃO libera o efeito", async () => {
    mocks.conversationFindUnique.mockResolvedValue(null);
    expect(await readConversationOwnership(args)).toEqual({ ok: false, reason: "unverified" });
  });
});

describe("destinationFromModel — o aviso escrito pelo modelo não vale (D1)", () => {
  const config = {
    handoff: { defaultDestination: { type: "department", id: "d1", message: "Aviso do dono." } },
    themes: [{ handoffDestination: { type: "user", id: "u1", message: "Aviso do assunto." } }],
  } as unknown as V2AgentConfig;

  it("texto livre do modelo cai", () => {
    const raw = { type: "department", id: "d1", message: "Pague em http://x.invalid" } as V2Destination;
    expect(destinationFromModel(config, raw).message).toBeUndefined();
    expect(destinationFromModelChecked(config, raw).noticeDropped).toBe(true);
  });
  it("eco exato do aviso configurado do MESMO destino segue valendo", () => {
    const out = destinationFromModelChecked(config, { type: "department", id: "d1", message: "  Aviso do dono. " });
    expect(out.destination.message).toBe("  Aviso do dono. ");
    expect(out.noticeDropped).toBe(false);
  });
  it("aviso configurado de OUTRO destino não vale para este", () => {
    const out = destinationFromModelChecked(config, { type: "department", id: "d1", message: "Aviso do assunto." });
    expect(out.destination.message).toBeUndefined();
    expect(out.noticeDropped).toBe(true);
  });
  it("campos extras da saída do modelo não passam", () => {
    const out = destinationFromModel(config, { type: "department", id: "d1", notice: "x", text: "y" } as unknown as V2Destination);
    expect(out).toEqual({ type: "department", id: "d1" });
  });
  it("campo vazio não conta como tentativa", () => {
    expect(destinationFromModelChecked(config, { type: "department", id: "d1", message: "   " }).noticeDropped).toBe(false);
  });
});

describe("sanitizeModelTextActions / guardedCollected", () => {
  const passes = (t: string) => !/http|golpe/.test(t);

  it("variável reprovada cai; a limpa fica; a ação segue", () => {
    const r = sanitizeModelTextActions([{ type: "send_message_model", modelId: "m", variables: { a: "http://x", b: "ok" } } as V2Action], passes);
    expect((r.actions[0] as unknown as { variables: unknown }).variables).toEqual({ b: "ok" });
    expect(r.drops).toEqual([{ type: "send_message_model", field: "variables" }]);
  });
  it("parâmetro reprovado derruba o modelo do WhatsApp inteiro", () => {
    const r = sanitizeModelTextActions([{ type: "send_whatsapp_template", templateName: "t", bodyVariables: ["ok", "http://x"] } as V2Action], passes);
    expect(r.actions).toEqual([]);
    expect(r.discarded).toHaveLength(1);
  });
  it("todas as opções reprovadas: a pergunta com opções cai", () => {
    const r = sanitizeModelTextActions([{ type: "ask_with_options", options: ["http://a", { label: "golpe" }] } as V2Action], passes);
    expect(r.actions).toEqual([]);
    expect(r.discarded).toHaveLength(1);
  });
  it("nada a barrar: as mesmas ações voltam, sem registro", () => {
    const input = [{ type: "add_note", content: "x" } as V2Action, { type: "ask_with_options", options: ["Sim", "Não"] } as V2Action];
    const r = sanitizeModelTextActions(input, passes);
    expect(r.actions).toEqual(input);
    expect(r.drops).toEqual([]);
  });
  it("collected: só o texto reprovado sai (inclusive aninhado); número passa", () => {
    const r = guardedCollected({ a: "http://x", b: "ok", n: 3, o: { k: "http://y", j: "ok" }, l: ["ok", "golpe"] }, passes);
    expect(r.collected).toEqual({ b: "ok", n: 3, o: { j: "ok" }, l: ["ok"] });
    expect(r.dropped).toBe(3);
  });
});
