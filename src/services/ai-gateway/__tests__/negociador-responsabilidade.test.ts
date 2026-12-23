/**
 * Combinação gateway × predicado `evaluateAiResponsibility` (proteção contra distribuição automática, ownership-protection.ts).
 * O predicado é lido como está (não é deste pacote); aqui se registra o que ele devolve nos estados que o gateway deixa.
 * Banco em memória sintético (fixture do pacote da proteção).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/prisma-base", async () => ({ prismaBase: (await import("@/services/ai/__tests__/ownership-protection.fixture")).fakePrismaBase }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org_sint" }));

import { evaluateAiResponsibility, guardAutomaticOwnershipChange, resetOwnershipProtectionCache } from "@/services/ai/ownership-protection";
import { CONV, addMessage, addTurn, db, resetDb } from "@/services/ai/__tests__/ownership-protection.fixture";

beforeEach(() => { resetOwnershipProtectionCache(); resetDb(); db.messages = []; });

describe("(a) turno absorvido pelo ponto de conferência", () => {
  it("o turno novo vira INVALIDATED e o antigo segue PROCESSING: a conversa continua 'agente conduzindo', sem 'turno preso' nem 'falha'", async () => {
    addTurn("PROCESSING", 2);
    addTurn("INVALIDATED", 1);
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 60_000);
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: true, reason: "conducting_turn" });
    // fim do turno: respondeu depois da mensagem mais nova; o turno antigo concluído
    db.turns[0].status = "COMPLETED";
    addMessage({ minutesAgo: 0.2 });
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: true, reason: "conducting_replied" });
  });
  it("turno que morreu (sem atualizar há mais de 10 min) e cliente sem resposta há mais de 15 min: NÃO protege (varredor cuida)", async () => {
    addTurn("PROCESSING", 30);
    addTurn("INVALIDATED", 29);
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 28 * 60_000);
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: false, reason: "agent_silent" });
  });
});

describe("(b) depois de saida = despedida (marca gravada)", () => {
  it("o predicado não conhece a marca: com resposta do agente e cliente calado, devolve conducting_replied (protegida) até a conversa fechar", async () => {
    addMessage({ minutesAgo: 120 });
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 121 * 60_000);
    db.states.set(CONV, { owner: "agente", stage: "active", humanActive: false });
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: true, reason: "conducting_replied" });
    expect(await guardAutomaticOwnershipChange({ origin: "automation", conversationId: CONV })).toMatchObject({ blocked: true });
    // fechamento silencioso (inatividade) encerra a proteção
    db.conversations.get(CONV)!.status = "RESOLVED";
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: false, reason: "conversation_closed" });
  });
  it("cliente que escreve de novo e fica sem resposta passa a 'silêncio' (não protege) depois de 15 min", async () => {
    addMessage({ minutesAgo: 120 });
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 20 * 60_000);
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: false, reason: "agent_silent" });
  });
});

describe("(c) o gateway pede transferência (call_team)", () => {
  it("estado 'pessoa' gravado pelo turno: reconhecido como fora do agente", async () => {
    addMessage({ minutesAgo: 1 });
    db.states.set(CONV, { owner: "pessoa", stage: "active", humanActive: false });
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: false, reason: "state_with_person" });
  });
  it("distribuição pendente pedida pelo agente (AI_AGENT): reconhecida como transferência pedida", async () => {
    addMessage({ minutesAgo: 1 });
    db.states.set(CONV, { owner: "agente", stage: "active", humanActive: false });
    db.pendings.push({ conversationId: CONV, status: "PENDING", triggerSource: "AI_AGENT" });
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: false, reason: "transfer_requested" });
  });
  it("LACUNA registrada: transferência pedida que FALHOU (estado segue 'agente', nada pendente) continua protegida", async () => {
    addMessage({ minutesAgo: 1 });
    db.states.set(CONV, { owner: "agente", stage: "active", humanActive: false });
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: true, reason: "conducting_replied" });
  });
});
