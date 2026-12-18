/**
 * ACT-07/guarda-real: a guarda de envio de PRODUÇÃO (`assertAiStillAuthorized`,
 * send-agent-message.ts) recusa o envio quando a pessoa assumiu a conversa.
 *
 * O turno completo (motor-adversarial.test.ts) usa um envio simulado; este
 * arquivo chama a função real, com banco e cache simulados. Se a guarda for
 * anulada, estes testes ficam vermelhos.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  conversation: null as null | { assignedToId: string | null; hasHumanReply: boolean; assignedTo: { type: string } | null },
  humanOut: false,
  generation: null as string | null,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: async () => m.conversation },
    message: { findFirst: async () => (m.humanOut ? { id: "msg-humana" } : null) },
  },
}));
vi.mock("@/lib/cache", () => ({ cache: { get: async () => m.generation } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));

import { assertAiStillAuthorized } from "@/services/ai/send-agent-message";

const AGENTE = "usuario-agente";
const base = { conversationId: "conv-1", expectedAgentUserId: AGENTE };

beforeEach(() => {
  m.conversation = { assignedToId: AGENTE, hasHumanReply: false, assignedTo: { type: "AI" } };
  m.humanOut = false;
  m.generation = null;
});

describe("ACT-07/guarda-real assertAiStillAuthorized", () => {
  it("controle: conversa com o agente, sem pessoa, autoriza o envio", async () => {
    expect(await assertAiStillAuthorized({ ...base, since: new Date(0) })).toEqual({ ok: true });
  });

  it("a pessoa assumiu a conversa: recusa com assignee_changed", async () => {
    m.conversation = { assignedToId: "usuario-humano", hasHumanReply: false, assignedTo: { type: "HUMAN" } };
    expect(await assertAiStillAuthorized(base)).toEqual({ ok: false, reason: "assignee_changed" });
  });

  it("conversa sem responsável: recusa com unassigned", async () => {
    m.conversation = { assignedToId: null, hasHumanReply: false, assignedTo: null };
    expect(await assertAiStillAuthorized(base)).toEqual({ ok: false, reason: "unassigned" });
  });

  it("responsável que não é IA: recusa com assignee_not_ai", async () => {
    m.conversation = { assignedToId: AGENTE, hasHumanReply: false, assignedTo: { type: "HUMAN" } };
    expect(await assertAiStillAuthorized(base)).toEqual({ ok: false, reason: "assignee_not_ai" });
  });

  it("a pessoa respondeu durante o processamento: recusa com human_replied_during_run", async () => {
    m.humanOut = true;
    expect(await assertAiStillAuthorized({ ...base, since: new Date(0) })).toEqual({ ok: false, reason: "human_replied_during_run" });
  });

  it("geração substituída por outra mais nova: recusa com generation_superseded", async () => {
    m.generation = "geracao-nova";
    expect(await assertAiStillAuthorized({ ...base, generationId: "geracao-velha" })).toEqual({ ok: false, reason: "generation_superseded" });
  });
});
