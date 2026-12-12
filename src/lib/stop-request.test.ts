/**
 * Detector único de pedido de bloqueio (decisão do dono, 12/12): frases padrão, termos dos agentes da
 * organização (união, sem substituição) e as palavras soltas "pare", "stop" e "sair" SÓ com contexto claro
 * (a mensagem inteira é a palavra e a última mensagem enviada ao cliente foi proativa comprovável, dentro
 * do prazo, sem resposta livre nem mensagem do cliente no meio). Banco em memória; textos sintéticos.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  fake: null as null | ReturnType<typeof import("@/test-setup/stop-request-fake").createStopRequestFake>,
  metrics: [] as Array<{ scope: string; kind: string }>,
  warns: [] as unknown[][],
}));

vi.mock("@/lib/prisma-base", async () => {
  const { createStopRequestFake } = await import("@/test-setup/stop-request-fake");
  h.fake = createStopRequestFake();
  return { prismaBase: h.fake.model };
});
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: (...a: unknown[]) => void h.warns.push(a), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/metrics", () => ({ metrics: { errors: { inc: (l: { scope: string; kind: string }) => void h.metrics.push(l) } } }));

import {
  __resetStopRequestCache,
  classifyStopText,
  isStopRequest,
  STOP_WORD_CONTEXT_MS,
  stopTermsOfAgentConfigs,
} from "@/lib/stop-request";
import { DEFAULT_OPT_OUT_TERMS, isOptOut } from "@/services/ai-v2/agenda";
import type { FMessage } from "@/test-setup/stop-request-fake";

const ORG = "org-1";
const CONV = "cv-1";
/** Hora da PRIMEIRA mensagem do cliente do turno (a palavra solta). */
const F = new Date("2026-12-12T12:00:00Z");
const hoursBefore = (h: number) => new Date(F.getTime() - h * 3_600_000);

let seq = 0;
function msg(over: Partial<FMessage> = {}): FMessage {
  const row: FMessage = {
    id: `m-${++seq}`, organizationId: ORG, conversationId: CONV, direction: "out", createdAt: hoursBefore(1), isPrivate: false,
    authorType: "bot", messageType: "text", sendStatus: "sent", externalId: null, ...over,
  };
  h.fake!.s.messages.push(row);
  return row;
}
const f = () => h.fake!.s;
const ask = (text: string, over: Partial<Parameters<typeof isStopRequest>[0]> = {}) =>
  isStopRequest({ organizationId: ORG, conversationId: CONV, text, firstMessageAt: F, ...over });

beforeEach(() => {
  const s = f();
  s.messages.length = 0; s.aiSends.length = 0; s.scheduled.length = 0; s.csat.length = 0; s.recipients.length = 0; s.agents.length = 0;
  s.fail.clear();
  for (const k of Object.keys(s.reads) as Array<keyof typeof s.reads>) s.reads[k] = 0;
  h.metrics.length = 0;
  h.warns.length = 0;
  __resetStopRequestCache();
});

describe("classifyStopText (só o texto)", () => {
  it("palavra solta: pare, stop e sair, com caixa, acento, pontuação, emoji e cortesia mínima", () => {
    for (const t of ["pare", "PARE!!", "Pare.", "stop 🛑", "Sair", "sáir", "pare por favor", "Stop, please", "sair pfv", "  STOP  "]) {
      expect(classifyStopText(t), t).toBe("palavra_solta");
    }
  });
  it("palavra dentro de frase ou com outra palavra NÃO é pedido: \"quero sair do curso\", \"pare um pouco...\", \"stop loss\", \"sair hoje?\", \"pare pare\"", () => {
    for (const t of [
      "quero sair do curso", "pare um pouco que vou pegar o documento", "stop loss", "sair hoje?", "pare pare de novo", "pare pare",
      "pare por favor por favor", "ok", "", "   ", "👍", "paremos", "stopp",
    ]) expect(classifyStopText(t), t).toBeNull();
  });
  it("frases padrão valem em qualquer contexto (variações de escrita)", () => {
    for (const t of ["Pare de mandar mensagem", "NÃO QUERO MAIS", "nao me mande nada", "me tira da lista, por favor.", "Oi, não tenho interesse, obrigado", "descadastrar"]) {
      expect(classifyStopText(t), t).toBe("frase");
    }
  });
  it("termos de agente: frase (2+ palavras) vale como frase; 1 palavra vale como palavra solta; UNEM com os padrão", () => {
    const terms = ["encerrar atendimento", "basta"];
    expect(classifyStopText("Pode encerrar atendimento agora", terms)).toBe("frase");
    expect(classifyStopText("basta", terms)).toBe("palavra_solta");
    expect(classifyStopText("basta de mensagens", terms)).toBeNull();
    expect(classifyStopText("pare de mandar", terms)).toBe("frase");
    expect(classifyStopText("pare", terms)).toBe("palavra_solta");
    expect(classifyStopText("basta", [])).toBeNull();
    expect(classifyStopText("encerrar atendimento", [])).toBeNull();
  });
});

describe("contexto da palavra solta (isStopRequest)", () => {
  const campaignText = () => {
    const m = msg({ externalId: "wamid.camp" });
    f().recipients.push({ organizationId: ORG, metaMessageId: "wamid.camp" });
    return m;
  };
  const sources: Array<[string, () => FMessage]> = [
    ["modelo (template)", () => msg({ messageType: "template" })],
    ["campanha em texto (CampaignRecipient.metaMessageId)", campaignText],
    ["follow-up ou agenda (AIV2ScheduledSend.sentMessageId)", () => { const m = msg(); f().aiSends.push({ organizationId: ORG, conversationId: CONV, sentMessageId: m.id }); return m; }],
    ["mensagem agendada (ScheduledMessage.sentMessageId)", () => { const m = msg({ authorType: "human" }); f().scheduled.push({ organizationId: ORG, conversationId: CONV, sentMessageId: m.id }); return m; }],
    ["pesquisa de satisfação (ConversationCsat.messageId)", () => { const m = msg(); f().csat.push({ organizationId: ORG, conversationId: CONV, messageId: m.id }); return m; }],
  ];

  for (const [nome, make] of sources) {
    it(`${nome}: a palavra solta logo depois registra (pare, PARE!!, Pare., stop 🛑, Sair, sáir, pare por favor)`, async () => {
      make();
      for (const t of ["pare", "PARE!!", "Pare.", "stop 🛑", "Sair", "sáir", "pare por favor"]) expect(await ask(t), t).toBe(true);
    });
    it(`${nome}: depois de resposta livre de pessoa ou da IA no meio, NÃO registra`, async () => {
      const m = make();
      msg({ createdAt: new Date(m.createdAt.getTime() + 60_000), authorType: "human" });
      expect(await ask("pare")).toBe(false);
      msg({ createdAt: new Date(m.createdAt.getTime() + 120_000), authorType: "bot" });
      expect(await ask("pare")).toBe(false);
    });
    it(`${nome}: mensagem do cliente entre a proativa e a palavra: NÃO registra`, async () => {
      const m = make();
      msg({ direction: "in", authorType: "human", createdAt: new Date(m.createdAt.getTime() + 60_000) });
      expect(await ask("pare")).toBe(false);
    });
  }

  it("só a ÚLTIMA mensagem enviada conta: modelo antigo seguido de resposta livre não vale", async () => {
    msg({ messageType: "template", createdAt: hoursBefore(5) });
    msg({ createdAt: hoursBefore(2) });
    expect(await ask("pare")).toBe(false);
  });

  it("prazo: com 71 h registra; com 72 h e 1 min não registra (constante única STOP_WORD_CONTEXT_MS = 72 h)", async () => {
    expect(STOP_WORD_CONTEXT_MS).toBe(72 * 3_600_000);
    const m = msg({ messageType: "template", createdAt: hoursBefore(71) });
    expect(await ask("pare")).toBe(true);
    m.createdAt = new Date(F.getTime() - STOP_WORD_CONTEXT_MS);
    expect(await ask("pare")).toBe(true);
    m.createdAt = new Date(F.getTime() - STOP_WORD_CONTEXT_MS - 60_000);
    expect(await ask("pare")).toBe(false);
  });

  it("proativa que falhou (sendStatus failed) não vale", async () => {
    msg({ messageType: "template", sendStatus: "failed" });
    expect(await ask("pare")).toBe(false);
  });

  it("nota, privada, rascunho de IA, resumo, evento, reação e mensagem de sistema entre as duas são ignorados", async () => {
    const m = msg({ messageType: "template", createdAt: hoursBefore(5) });
    msg({ messageType: "note", authorType: "human", createdAt: hoursBefore(4) });
    msg({ isPrivate: true, authorType: "human", createdAt: hoursBefore(3.9) });
    msg({ messageType: "ai_draft", createdAt: hoursBefore(3.8) });
    msg({ messageType: "ai_summary", createdAt: hoursBefore(3.7) });
    msg({ messageType: "event", authorType: "system", createdAt: hoursBefore(3.6) });
    msg({ messageType: "event_transfer", createdAt: hoursBefore(3.5) });
    msg({ messageType: "reaction", direction: "in", authorType: "human", createdAt: hoursBefore(3.4) });
    msg({ authorType: "system", createdAt: hoursBefore(3.3) });
    expect(m).toBeTruthy();
    expect(await ask("pare")).toBe(true);
  });

  it("palavra solta sem proativa comprovada (saída livre sem nenhum dos sinais), sem mensagem anterior ou de outra conversa: não registra", async () => {
    expect(await ask("pare")).toBe(false);
    msg({ conversationId: "cv-outra", messageType: "template" });
    expect(await ask("pare")).toBe(false);
    msg({});
    expect(await ask("pare")).toBe(false);
  });

  it("sinal de OUTRA organização ou de outra conversa não conta", async () => {
    const m = msg({ externalId: "wamid.x" });
    f().recipients.push({ organizationId: "org-2", metaMessageId: "wamid.x" });
    f().aiSends.push({ organizationId: "org-2", conversationId: CONV, sentMessageId: m.id });
    f().scheduled.push({ organizationId: ORG, conversationId: "cv-outra", sentMessageId: m.id });
    f().csat.push({ organizationId: ORG, conversationId: "cv-outra", messageId: m.id });
    expect(await ask("pare")).toBe(false);
    f().recipients.push({ organizationId: ORG, metaMessageId: "wamid.x" });
    expect(await ask("pare")).toBe(true);
  });

  it("modelo é resolvido sem nenhuma leitura extra; texto comum e frase não leem mensagens", async () => {
    msg({ messageType: "template" });
    f().reads.message = 0;
    expect(await ask("pare")).toBe(true);
    expect(f().reads).toMatchObject({ message: 1, aiSends: 0, scheduled: 0, csat: 0, recipients: 0 });
    f().reads.message = 0;
    expect(await ask("Qual o valor da mensalidade?")).toBe(false);
    expect(await ask("quero sair do curso")).toBe(false);
    expect(await ask("não quero mais")).toBe(true);
    expect(f().reads.message).toBe(0);
  });

  it("firstMessageAt preguiçoso: só é chamado para palavra solta candidata", async () => {
    msg({ messageType: "template" });
    const first = vi.fn(async () => F);
    expect(await ask("não quero mais", { firstMessageAt: first })).toBe(true);
    expect(await ask("quero sair do curso", { firstMessageAt: first })).toBe(false);
    expect(first).not.toHaveBeenCalled();
    expect(await ask("pare", { firstMessageAt: first })).toBe(true);
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("sem hora da primeira mensagem ou sem conversa: a palavra solta não vale; a frase continua valendo", async () => {
    msg({ messageType: "template" });
    expect(await ask("pare", { firstMessageAt: undefined })).toBe(false);
    expect(await ask("pare", { firstMessageAt: async () => undefined })).toBe(false);
    expect(await ask("pare", { conversationId: null })).toBe(false);
    expect(await ask("pare de mandar", { firstMessageAt: undefined, conversationId: null })).toBe(true);
  });

  it("a hora da PRIMEIRA mensagem do turno: a resposta que a IA acabou de enviar não quebra o contexto", async () => {
    msg({ messageType: "template", createdAt: hoursBefore(2) });
    // A IA já respondeu "no turno" (depois da palavra do cliente): não é anterior a F.
    msg({ createdAt: new Date(F.getTime() + 30_000), authorType: "bot" });
    expect(await ask("pare")).toBe(true);
  });
});

describe("termos configurados pelos agentes da organização", () => {
  const agent = (organizationId: string, simple: unknown, draft: unknown = null) => f().agents.push({ organizationId, simpleConfig: simple, draftConfig: draft });

  it("termo-frase de agente da mesma organização registra sem contexto (publicado ou rascunho); UNEM com os padrão", async () => {
    agent(ORG, { autoSend: { optOutTerms: ["encerrar atendimento"] } }, { autoSend: { optOutTerms: ["basta de mensagens"] } });
    expect(await ask("pode encerrar atendimento")).toBe(true);
    expect(await ask("basta de mensagens")).toBe(true);
    expect(await ask("pare de mandar")).toBe(true);
    expect(await ask("não quero mais")).toBe(true);
  });
  it("termo do agente DO TURNO (ownTerms) também vale e também UNE (lista própria não substitui a padrão)", async () => {
    expect(await ask("pare de mandar", { ownTerms: ["encerrar atendimento"] })).toBe(true);
    expect(await ask("encerrar atendimento", { ownTerms: ["encerrar atendimento"] })).toBe(true);
    expect(await ask("encerrar atendimento")).toBe(false);
  });
  it("termo de agente de UMA palavra: só com o mesmo contexto exigido das palavras soltas", async () => {
    agent(ORG, { autoSend: { optOutTerms: ["basta"] } });
    expect(await ask("basta")).toBe(false);
    msg({ messageType: "template" });
    expect(await ask("basta")).toBe(true);
    expect(await ask("basta por hoje")).toBe(false);
  });
  it("termo de agente de OUTRA organização não vale", async () => {
    agent("org-2", { autoSend: { optOutTerms: ["encerrar atendimento", "basta"] } });
    msg({ messageType: "template" });
    expect(await ask("pode encerrar atendimento")).toBe(false);
    expect(await ask("basta")).toBe(false);
    expect(await ask("pare")).toBe(true);
  });
  it("configuração de agente ilegível: frases padrão e as 3 palavras continuam; termo de agente não vale; com métrica sem conteúdo", async () => {
    agent(ORG, { autoSend: { optOutTerms: "basta" } });
    agent(ORG, { autoSend: { optOutTerms: ["encerrar atendimento"] } });
    msg({ messageType: "template" });
    expect(await ask("pare de mandar")).toBe(true);
    expect(await ask("pare")).toBe(true);
    expect(await ask("encerrar atendimento")).toBe(false);
    await vi.waitFor(() => expect(h.metrics).toContainEqual({ scope: "stop_request.agent_terms_unreadable", kind: "read" }));
    expect(JSON.stringify([h.metrics, h.warns])).not.toMatch(/encerrar|basta/);
  });
  it("leitura da configuração falhando: mesmo efeito (sem termos próprios), e a falha não fica em cache", async () => {
    agent(ORG, { autoSend: { optOutTerms: ["encerrar atendimento"] } });
    f().fail.add("agents");
    expect(await ask("encerrar atendimento")).toBe(false);
    expect(await ask("pare de mandar")).toBe(true);
    f().fail.clear();
    expect(await ask("encerrar atendimento")).toBe(true);
  });
  it("cache de 60 s por organização: uma leitura para várias mensagens; outra organização lê a sua", async () => {
    agent(ORG, { autoSend: { optOutTerms: ["encerrar atendimento"] } });
    await ask("oi");
    await ask("tudo bem?");
    await ask("quero sair do curso");
    expect(f().reads.agents).toBe(1);
    await isStopRequest({ organizationId: "org-2", conversationId: CONV, text: "oi", firstMessageAt: F });
    expect(f().reads.agents).toBe(2);
  });
  it("stopTermsOfAgentConfigs: lê autoSend.optOutTerms; forma inesperada lança (não presume 'sem termos')", () => {
    expect(stopTermsOfAgentConfigs([{ autoSend: { optOutTerms: ["sair", " "] } }, {}, null, undefined, { autoSend: {} }, { autoSend: { optOutTerms: ["basta", 7] } }])).toEqual(["sair", "basta"]);
    expect(() => stopTermsOfAgentConfigs(["texto"])).toThrow();
    expect(() => stopTermsOfAgentConfigs([{ autoSend: { optOutTerms: "sair" } }])).toThrow();
  });
});

describe("falha de leitura do contexto", () => {
  for (const kind of ["message", "aiSends", "scheduled", "csat", "recipients"] as const) {
    it(`leitura de ${kind} falhando: não é pedido, com métrica e sem texto em log`, async () => {
      msg({ externalId: "wamid.z" });
      f().fail.add(kind);
      expect(await ask("pare")).toBe(false);
      await vi.waitFor(() => expect(h.metrics).toContainEqual({ scope: "stop_request.context_read_failed", kind: "read" }));
      expect(JSON.stringify(h.warns)).not.toMatch(/pare/);
    });
  }
  it("a frase não depende da leitura do contexto: continua valendo com o banco de mensagens fora do ar", async () => {
    f().fail.add("message");
    expect(await ask("não quero mais")).toBe(true);
  });
});

describe("inalterados: lista padrão e demais usos de isOptOut", () => {
  it("DEFAULT_OPT_OUT_TERMS idêntico (sem palavras soltas) e isOptOut com lista própria continua SUBSTITUINDO a padrão", () => {
    expect(DEFAULT_OPT_OUT_TERMS).toEqual([
      "pare de mandar", "para de mandar", "parem de mandar", "não quero mais", "não me mande", "não mande mais",
      "não tenho interesse", "sair da lista", "me tira da lista", "descadastrar",
    ]);
    expect(isOptOut("pare de mandar", ["encerrar"])).toBe(false);
    expect(isOptOut("encerrar", ["encerrar"])).toBe(true);
    expect(isOptOut("pare", undefined)).toBe(false);
    expect(isOptOut("stop", undefined)).toBe(false);
    expect(isOptOut("sair", undefined)).toBe(false);
  });
});
