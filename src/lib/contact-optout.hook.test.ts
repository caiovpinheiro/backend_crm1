/**
 * Paridade entre o REGISTRO do bloqueio (turno da IA) e o gancho de mensagem recebida (que só revoga):
 * os dois usam o MESMO detector (`stop-request`), com os mesmos termos (padrão, agentes da organização) e o
 * mesmo contexto da palavra solta (decisão do dono, 12/12). Os 4 pontos de entrada do gancho passam
 * conversa e hora da mensagem. Banco em memória; textos sintéticos.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  stop: null as null | ReturnType<typeof import("@/test-setup/stop-request-fake").createStopRequestFake>,
  opt: null as null | ReturnType<typeof import("@/test-setup/contact-optout-fake").createOptOutFake>,
  config: null as string | null,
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
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/metrics", () => ({ metrics: { errors: { inc: vi.fn() } } }));

import { __resetContactOptOutConfigCache, noteInboundForOptOut, readContactOptOut, recordContactOptOut } from "@/lib/contact-optout";
import { __resetStopRequestCache, isStopRequest } from "@/lib/stop-request";
import { captureOptOutFromTurn } from "@/services/ai-v2/optout-capture";
import type { FMessage } from "@/test-setup/stop-request-fake";

const ORG = "org-1";
const CONV = "cv-1";
const BLOCKED_AT = new Date("2026-12-01T00:00:00Z");
/** Hora da mensagem do cliente (a do gancho e a primeira do turno). */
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

beforeEach(() => {
  const s = h.stop!.s;
  s.messages.length = 0; s.aiSends.length = 0; s.scheduled.length = 0; s.csat.length = 0; s.recipients.length = 0; s.agents.length = 0;
  s.fail.clear();
  for (const k of Object.keys(s.reads) as Array<keyof typeof s.reads>) s.reads[k] = 0;
  h.opt!.rows.length = 0;
  h.config = null;
  __resetContactOptOutConfigCache();
  __resetStopRequestCache();
});

const blockedNow = async () => (await readContactOptOut(ORG, "ct-1")).optedOut;
const block = () => recordContactOptOut({ organizationId: ORG, contactId: "ct-1", source: "human", eventAt: BLOCKED_AT });
const hook = (text: string) => noteInboundForOptOut({ organizationId: ORG, contactId: "ct-1", text, at: F, conversationId: CONV });

describe("os 4 pontos de entrada do gancho passam conversa e hora da mensagem", () => {
  const files: Array<[string, string]> = [
    ["meta-webhook/handler.ts (WhatsApp Cloud)", "src/lib/meta-webhook/handler.ts"],
    ["meta-webhook/messaging-handler.ts (Messenger e Instagram)", "src/lib/meta-webhook/messaging-handler.ts"],
    ["webchat/inbound.ts", "src/lib/webchat/inbound.ts"],
    ["baileys/message-handler.ts", "src/workers/baileys/message-handler.ts"],
  ];
  for (const [nome, rel] of files) {
    it(`${nome}: a chamada de noteInboundForOptOut leva conversationId e at`, () => {
      const src = readFileSync(path.join(process.cwd(), rel), "utf8");
      const calls = src.match(/noteInboundForOptOut\(\{[^}]*\}\)/g) ?? [];
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatch(/conversationId:\s*conversation\.id/);
      expect(calls[0]).toMatch(/\bat:/);
    });
  }
});

describe("gancho: o pedido de parar (detector único) impede a revogação", () => {
  const OPT_IN_AND_STOP = "quero voltar a receber, mas encerrar atendimento";

  it("termo-frase de agente da MESMA organização: frase de volta + termo do agente não revoga (com a lista padrão sozinha revogaria)", async () => {
    await block();
    expect(await hook(OPT_IN_AND_STOP)).toBe(true);
    expect(await blockedNow()).toBe(false);
    h.opt!.rows.length = 0;
    await block();
    h.stop!.s.agents.push({ organizationId: ORG, simpleConfig: { autoSend: { optOutTerms: ["encerrar atendimento"] } }, draftConfig: null });
    __resetStopRequestCache();
    expect(await hook(OPT_IN_AND_STOP)).toBe(false);
    expect(await blockedNow()).toBe(true);
  });
  it("termo de agente de OUTRA organização não impede", async () => {
    await block();
    h.stop!.s.agents.push({ organizationId: "org-2", simpleConfig: { autoSend: { optOutTerms: ["encerrar atendimento"] } }, draftConfig: null });
    expect(await hook(OPT_IN_AND_STOP)).toBe(true);
  });
  it("frase de volta com pedido padrão no mesmo texto continua sem revogar", async () => {
    await block();
    expect(await hook("quero voltar a receber, não quero mais ligações")).toBe(false);
  });
  it("palavra solta como frase de volta da organização: com contexto proativo é pedido de parar (não revoga); depois de resposta livre é só a palavra (revoga)", async () => {
    h.config = JSON.stringify({ optInTerms: ["pare"] });
    await block();
    msg({ messageType: "template" });
    expect(await hook("pare")).toBe(false);
    expect(await blockedNow()).toBe(true);
    msg({ authorType: "human", createdAt: hoursBefore(0.5) });
    expect(await hook("pare")).toBe(true);
    expect(await blockedNow()).toBe(false);
  });
  it("falha de leitura do contexto no gancho: a palavra solta não é pedido (como no registro); nunca lança", async () => {
    h.config = JSON.stringify({ optInTerms: ["pare"] });
    await block();
    msg({ messageType: "template" });
    h.stop!.s.fail.add("message");
    await expect(hook("pare")).resolves.toBe(true);
  });
  it("sem leitura extra no caminho comum: texto sem frase de volta nem lê agentes nem mensagens", async () => {
    await block();
    expect(await hook("qual o valor da mensalidade?")).toBe(false);
    expect(await hook("pare")).toBe(false);
    expect(h.stop!.s.reads).toMatchObject({ message: 0, agents: 0 });
  });
});

describe("paridade: a mesma mensagem e o mesmo histórico dão o mesmo veredito no registro e no gancho", () => {
  type Hist = () => void;
  const casos: Array<[string, string, Hist, boolean]> = [
    ["pare depois de modelo", "pare", () => void msg({ messageType: "template" }), true],
    ["PARE!! depois de modelo", "PARE!!", () => void msg({ messageType: "template" }), true],
    ["stop depois de modelo", "stop 🛑", () => void msg({ messageType: "template" }), true],
    ["pare depois de resposta livre", "pare", () => void msg({ authorType: "human" }), false],
    ["pare sem histórico", "pare", () => undefined, false],
    ["quero sair do curso depois de modelo", "quero sair do curso", () => void msg({ messageType: "template" }), false],
    ["frase padrão sem proativa", "não quero mais", () => void msg({ authorType: "human" }), true],
    ["pare por favor depois de modelo", "pare por favor", () => void msg({ messageType: "template" }), true],
    ["pare depois de 73 h", "pare", () => void msg({ messageType: "template", createdAt: hoursBefore(73) }), false],
  ];
  for (const [nome, text, hist, esperado] of casos) {
    it(`${nome}: detector = ${esperado}, registro = ${esperado}, gancho ${esperado ? "não revoga" : "revoga"}`, async () => {
      hist();
      expect(await isStopRequest({ organizationId: ORG, conversationId: CONV, text, firstMessageAt: F })).toBe(esperado);
      // Registro pelo turno da IA (captureFromAi ligado).
      h.config = JSON.stringify({ captureFromAi: true, optInTerms: [text] });
      __resetContactOptOutConfigCache();
      const first = msg({ direction: "in", authorType: "human", createdAt: F });
      const captured = await captureOptOutFromTurn({ organizationId: ORG, contactId: "ct-1", conversationId: CONV, agentConfigId: "ag", channel: "meta", text, optOutTerms: undefined, messageIds: [first.id] });
      expect(captured).toBe(esperado);
      // Gancho: o texto é, por configuração da organização, uma frase de volta; revoga se e só se NÃO é pedido de parar.
      h.opt!.rows.length = 0;
      await block();
      h.stop!.s.messages.splice(h.stop!.s.messages.indexOf(first), 1);
      expect(await hook(text)).toBe(!esperado);
      expect(await blockedNow()).toBe(esperado);
    });
  }
});
