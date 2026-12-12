/**
 * Captura do pedido de bloqueio no encerramento do turno da IA (decisão do dono, 12/12): usa o detector
 * único (`stop-request`): frases padrão UNIDAS aos termos dos agentes da organização e do agente do turno,
 * e palavra solta ("pare", "stop", "sair") só com contexto claro. O contexto é a mensagem anterior à
 * PRIMEIRA mensagem do cliente do turno (a resposta que a IA acabou de enviar não quebra). Banco em memória.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  stop: null as null | ReturnType<typeof import("@/test-setup/stop-request-fake").createStopRequestFake>,
  opt: null as null | ReturnType<typeof import("@/test-setup/contact-optout-fake").createOptOutFake>,
  config: null as string | null,
  metrics: [] as Array<{ scope: string; kind: string }>,
  warns: [] as unknown[][],
}));

vi.mock("@/lib/prisma-base", async () => {
  const { createStopRequestFake } = await import("@/test-setup/stop-request-fake");
  const { createOptOutFake } = await import("@/test-setup/contact-optout-fake");
  h.stop = createStopRequestFake();
  h.opt = createOptOutFake();
  return {
    prismaBase: {
      ...h.stop.model,
      message: {
        ...h.stop.model.message,
        findMany: vi.fn(async (a: { where: { id: { in: string[] }; organizationId: string } }) =>
          h.stop!.s.messages.filter((m) => a.where.id.in.includes(m.id) && m.organizationId === a.where.organizationId).map((m) => ({ createdAt: m.createdAt }))),
      },
      contactProactiveOptOut: h.opt.model,
      organizationSetting: { findFirst: vi.fn(async () => (h.config === null ? null : { value: h.config })) },
    },
  };
});
vi.mock("@/lib/audit/log", () => ({ logAudit: vi.fn(async () => undefined) }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: (...a: unknown[]) => void h.warns.push(a), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/metrics", () => ({ metrics: { errors: { inc: (l: { scope: string; kind: string }) => void h.metrics.push(l) } } }));

import { readContactOptOut } from "@/lib/contact-optout";
import { __resetStopRequestCache } from "@/lib/stop-request";
import { captureOptOutFromTurn } from "@/services/ai-v2/optout-capture";
import type { FMessage } from "@/test-setup/stop-request-fake";

const ORG = "org-1";
const CONV = "cv-1";
/** Primeira (e única) mensagem do cliente do turno. */
const F = new Date("2026-12-12T12:00:00Z");
const hoursBefore = (n: number) => new Date(F.getTime() - n * 3_600_000);
let seq = 0;
function msg(over: Partial<FMessage> = {}): FMessage {
  const row: FMessage = {
    id: `m-${++seq}`, organizationId: ORG, conversationId: CONV, direction: "out", createdAt: hoursBefore(1), isPrivate: false,
    authorType: "bot", messageType: "text", sendStatus: "sent", externalId: null, ...over,
  };
  h.stop!.s.messages.push(row);
  return row;
}
const turn = (text: string, over: Partial<Parameters<typeof captureOptOutFromTurn>[0]> = {}) =>
  captureOptOutFromTurn({ organizationId: ORG, contactId: "ct-1", conversationId: CONV, agentConfigId: "ag-1", channel: "meta", text, optOutTerms: undefined, ...over });
/** Cria a mensagem do cliente do turno e devolve o id (messageIds). */
const clientMsg = (createdAt = F) => msg({ direction: "in", authorType: "human", createdAt }).id;
const blocked = async () => (await readContactOptOut(ORG, "ct-1")).optedOut;

beforeEach(() => {
  const s = h.stop!.s;
  s.messages.length = 0; s.aiSends.length = 0; s.scheduled.length = 0; s.csat.length = 0; s.recipients.length = 0; s.agents.length = 0;
  s.fail.clear();
  h.opt!.rows.length = 0;
  h.opt!.state.failReads = false;
  h.config = JSON.stringify({ captureFromAi: true });
  h.metrics.length = 0;
  h.warns.length = 0;
  __resetStopRequestCache();
});

describe("palavra solta no turno da IA (com captureFromAi ligado)", () => {
  it("logo depois de modelo, campanha em texto, follow-up/agenda, mensagem agendada e pesquisa: registra (pare, PARE!!, Pare., stop 🛑, Sair, sáir, pare por favor)", async () => {
    const setups: Array<() => void> = [
      () => void msg({ messageType: "template" }),
      () => { msg({ externalId: "wamid.c" }); h.stop!.s.recipients.push({ organizationId: ORG, metaMessageId: "wamid.c" }); },
      () => { const m = msg(); h.stop!.s.aiSends.push({ organizationId: ORG, conversationId: CONV, sentMessageId: m.id }); },
      () => { const m = msg(); h.stop!.s.scheduled.push({ organizationId: ORG, conversationId: CONV, sentMessageId: m.id }); },
      () => { const m = msg(); h.stop!.s.csat.push({ organizationId: ORG, conversationId: CONV, messageId: m.id }); },
    ];
    for (const setup of setups) {
      for (const t of ["pare", "PARE!!", "Pare.", "stop 🛑", "Sair", "sáir", "pare por favor"]) {
        h.stop!.s.messages.length = 0; h.stop!.s.aiSends.length = 0; h.stop!.s.scheduled.length = 0; h.stop!.s.csat.length = 0; h.stop!.s.recipients.length = 0;
        h.opt!.rows.length = 0;
        setup();
        const id = clientMsg();
        expect(await turn(t, { messageIds: [id] }), t).toBe(true);
        expect(await blocked(), t).toBe(true);
      }
    }
  });

  it("a mesma palavra depois de resposta livre de pessoa ou da IA, ou de mensagem do cliente no meio: não registra", async () => {
    const m = msg({ messageType: "template", createdAt: hoursBefore(5) });
    msg({ authorType: "human", createdAt: hoursBefore(4) });
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(false);
    h.stop!.s.messages.length = 0;
    msg({ messageType: "template", createdAt: hoursBefore(5) });
    msg({ authorType: "bot", createdAt: hoursBefore(4) });
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(false);
    h.stop!.s.messages.length = 0;
    msg({ messageType: "template", createdAt: hoursBefore(5) });
    msg({ direction: "in", authorType: "human", createdAt: hoursBefore(4) });
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(false);
    expect(m).toBeTruthy();
    expect(await blocked()).toBe(false);
  });

  it("usa a hora da PRIMEIRA mensagem do turno: a resposta que a IA acabou de enviar (depois dela) não quebra o contexto; e a rajada vira texto composto", async () => {
    msg({ messageType: "template", createdAt: hoursBefore(2) });
    const first = clientMsg(F);
    msg({ authorType: "bot", createdAt: new Date(F.getTime() + 20_000) }); // resposta que a IA acabou de enviar
    expect(await turn("pare", { messageIds: [first] })).toBe(true);
    // Rajada juntada no turno ("oi pare"): a palavra deixa de estar sozinha, não registra.
    h.opt!.rows.length = 0;
    expect(await turn("oi pare", { messageIds: [first] })).toBe(false);
  });

  it("prazo: 71 h registra; 72 h e 1 min não registra", async () => {
    const m = msg({ messageType: "template", createdAt: hoursBefore(71) });
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(true);
    h.opt!.rows.length = 0;
    m.createdAt = new Date(F.getTime() - 72 * 3_600_000 - 60_000);
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(false);
  });

  it("proativa que falhou, e nota/privada/rascunho/reação no meio: falha não registra; ignoráveis no meio registram", async () => {
    msg({ messageType: "template", sendStatus: "failed" });
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(false);
    h.stop!.s.messages.length = 0;
    msg({ messageType: "template", createdAt: hoursBefore(5) });
    msg({ messageType: "note", authorType: "human", createdAt: hoursBefore(4) });
    msg({ isPrivate: true, authorType: "human", createdAt: hoursBefore(3) });
    msg({ messageType: "ai_draft", createdAt: hoursBefore(2) });
    msg({ messageType: "reaction", direction: "in", authorType: "human", createdAt: hoursBefore(1.5) });
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(true);
  });

  it("sem as mensagens do turno (sem messageIds, só claim): a palavra solta não vale; a frase continua valendo", async () => {
    msg({ messageType: "template" });
    expect(await turn("pare", { claimedAt: F })).toBe(false);
    expect(await turn("pare de mandar", { claimedAt: F })).toBe(true);
  });
});

describe("frases e termos de agentes", () => {
  it("\"quero sair do curso\", \"pare um pouco...\", \"stop loss\", \"sair hoje?\" e \"pare pare de novo\", mesmo depois de modelo: não registra", async () => {
    msg({ messageType: "template" });
    for (const t of ["quero sair do curso", "pare um pouco que vou pegar o documento", "stop loss", "sair hoje?", "pare pare de novo"]) {
      expect(await turn(t, { messageIds: [clientMsg()] }), t).toBe(false);
    }
    expect(await blocked()).toBe(false);
  });
  it("frases padrão registram em qualquer contexto (sem proativa, depois de resposta livre)", async () => {
    msg({ authorType: "human" });
    expect(await turn("não quero mais", { messageIds: [clientMsg()] })).toBe(true);
  });
  it("termo-frase do agente do turno e de OUTRO agente da mesma organização registram; os padrão continuam valendo com lista própria", async () => {
    expect(await turn("pode encerrar atendimento", { optOutTerms: ["encerrar atendimento"] })).toBe(true);
    h.opt!.rows.length = 0;
    h.stop!.s.agents.push({ organizationId: ORG, simpleConfig: { autoSend: { optOutTerms: ["basta de mensagens"] } }, draftConfig: null });
    __resetStopRequestCache(); // o cache de 60 s guardou a lista vazia da chamada anterior
    expect(await turn("basta de mensagens", { optOutTerms: undefined })).toBe(true);
    h.opt!.rows.length = 0;
    expect(await turn("pare de mandar", { optOutTerms: ["encerrar atendimento"] })).toBe(true);
  });
  it("termo de agente de UMA palavra: só com contexto; de OUTRA organização: não vale", async () => {
    expect(await turn("basta", { optOutTerms: ["basta"], messageIds: [clientMsg()] })).toBe(false);
    msg({ messageType: "template", createdAt: hoursBefore(3) });
    expect(await turn("basta", { optOutTerms: ["basta"], messageIds: [clientMsg()] })).toBe(true);
    h.opt!.rows.length = 0;
    h.stop!.s.agents.push({ organizationId: "org-2", simpleConfig: { autoSend: { optOutTerms: ["encerrar atendimento"] } }, draftConfig: null });
    __resetStopRequestCache();
    expect(await turn("pode encerrar atendimento")).toBe(false);
  });
  it("configuração de agente ilegível: frases padrão continuam; palavra solta de agente não vale", async () => {
    h.stop!.s.agents.push({ organizationId: ORG, simpleConfig: { autoSend: { optOutTerms: "basta" } }, draftConfig: null });
    __resetStopRequestCache();
    msg({ messageType: "template" });
    expect(await turn("não quero mais", { messageIds: [clientMsg()] })).toBe(true);
    h.opt!.rows.length = 0;
    expect(await turn("basta", { messageIds: [clientMsg()] })).toBe(false);
  });
});

describe("chave da organização e falhas", () => {
  it("captureFromAi desligado (padrão): só conta would_capture, nada grava", async () => {
    h.config = null;
    msg({ messageType: "template" });
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(false);
    expect(h.opt!.rows).toHaveLength(0);
    await vi.waitFor(() => expect(h.metrics).toContainEqual({ scope: "contact_optout.would_capture", kind: "ai" }));
  });
  it("texto comum não conta nem would_capture", async () => {
    h.config = null;
    msg({ messageType: "template" });
    expect(await turn("qual o valor?", { messageIds: [clientMsg()] })).toBe(false);
    await new Promise((r) => setTimeout(r, 5));
    expect(h.metrics.filter((m) => m.scope === "contact_optout.would_capture")).toHaveLength(0);
  });
  it("falha de leitura do contexto: não registra, com métrica e sem texto em log", async () => {
    msg({ messageType: "template" });
    h.stop!.s.fail.add("message");
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(false);
    await vi.waitFor(() => expect(h.metrics).toContainEqual({ scope: "stop_request.context_read_failed", kind: "read" }));
    expect(JSON.stringify(h.warns)).not.toMatch(/pare/);
    expect(await blocked()).toBe(false);
  });
  it("sem contato: nada acontece; a gravação leva a hora da mensagem, a origem ai, a conversa e o agente, sem texto", async () => {
    msg({ messageType: "template" });
    expect(await turn("pare", { contactId: null, messageIds: [clientMsg()] })).toBe(false);
    expect(await turn("pare", { messageIds: [clientMsg()] })).toBe(true);
    expect(h.opt!.rows[0]).toMatchObject({ source: "ai", channel: "whatsapp", originConversationId: CONV, aiAgentId: "ag-1", optedOutAt: F });
    expect(JSON.stringify(h.opt!.rows)).not.toMatch(/pare/);
  });
});
