/**
 * Predicado "conversa sob responsabilidade legítima da IA" e guarda de troca
 * automática de responsável (`ownership-protection.ts`).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/prisma-base", async () => ({ prismaBase: (await import("./ownership-protection.fixture")).fakePrismaBase }));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org_sint" }));

import {
  AI_ATTENDING_PROTECTED,
  AI_SILENCE_THRESHOLD_MS,
  evaluateAiResponsibility,
  guardAutomaticOwnershipChange,
  originFromTriggerSource,
  parseIfAiAttending,
  parseOwnershipProtection,
  readOwnershipProtection,
  resetOwnershipProtectionCache,
} from "../ownership-protection";
import { AGENT, CONTACT, CONV, ORG, addMessage, addTurn, addTurnLog, db, resetDb, setOwner } from "./ownership-protection.fixture";

beforeEach(() => {
  resetOwnershipProtectionCache();
  resetDb();
});

describe("chave ai.ownershipProtection", () => {
  it("valor ausente ou inválido = off; on/off válidos", () => {
    expect(parseOwnershipProtection(null)).toBe("off");
    expect(parseOwnershipProtection("")).toBe("off");
    expect(parseOwnershipProtection("talvez")).toBe("off");
    expect(parseOwnershipProtection(" ON ")).toBe("on");
    expect(parseOwnershipProtection("off")).toBe("off");
  });

  it("lê por organização, com cache; erro de banco = off", async () => {
    expect(await readOwnershipProtection(ORG)).toBe("on");
    db.settings["ai.ownershipProtection"] = "off";
    expect(await readOwnershipProtection(ORG)).toBe("on"); // cache
    resetOwnershipProtectionCache();
    expect(await readOwnershipProtection(ORG)).toBe("off");
    resetOwnershipProtectionCache();
    db.failAll = true;
    expect(await readOwnershipProtection(ORG)).toBe("off");
    expect(await readOwnershipProtection(null)).toBe("off");
  });

  it("origem pelo triggerSource e opção do passo", () => {
    expect(originFromTriggerSource("AI_AGENT")).toBe("ai_agent");
    expect(originFromTriggerSource("MANUAL")).toBe("person");
    expect(originFromTriggerSource("AUTOMATION")).toBe("automation");
    expect(originFromTriggerSource("SYSTEM")).toBe("system");
    expect(originFromTriggerSource(undefined)).toBe("system");
    expect(parseIfAiAttending("take")).toBe("take");
    expect(parseIfAiAttending("keep")).toBe("keep");
    expect(parseIfAiAttending(undefined)).toBe("keep");
    expect(parseIfAiAttending("TAKE")).toBe("keep");
  });
});

describe("predicado: conversa sob responsabilidade legítima da IA", () => {
  it("agente ativo que já respondeu, sem estado com pessoa = conduz", async () => {
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: true, reason: "conducting_replied", agentUserId: AGENT });
  });

  it("turno em curso (corrida entre a mensagem do cliente e a resposta) conta como conduzindo, mesmo sem resposta anterior", async () => {
    db.messages = [];
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("not_started");
    addTurn("READY", 0);
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: true, reason: "conducting_turn" });
    db.turns = [];
    addTurn("PROCESSING", 1);
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("conducting_turn");
  });

  it("recém atribuída ao agente, sem resposta nem turno = ainda não conduz", async () => {
    db.messages = [];
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: false, reason: "not_started" });
  });

  it("não protege: conversa de pessoa, sem responsável, encerrada, inexistente", async () => {
    setOwner(CONV, "person");
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("not_ai_owner");
    setOwner(CONV, "none");
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("not_ai_owner");
    setOwner(CONV, "agent");
    db.conversations.get(CONV)!.status = "RESOLVED";
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("conversation_closed");
    expect((await evaluateAiResponsibility("nao_existe")).reason).toBe("conversation_not_found");
  });

  it("sem agente ativo ou com o atendimento por IA desligado: não protege (cliente não fica preso)", async () => {
    db.conversations.get(CONV)!.assignedTo = { type: "AI", aiAgentConfig: { active: false } };
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("agent_inactive");
    db.conversations.get(CONV)!.assignedTo = { type: "AI", aiAgentConfig: null };
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("agent_inactive");
    setOwner(CONV, "agent");
    db.settings["ai.newAttendanceEnabled"] = "false";
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("attendance_disabled");
  });

  it("estado da conversa com pessoa, ou encerrado: não protege", async () => {
    db.states.set(CONV, { owner: "pessoa", stage: "active", humanActive: false });
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("state_with_person");
    db.states.set(CONV, { owner: "agente", stage: "active", humanActive: true });
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("state_with_person");
    db.states.set(CONV, { owner: "agente", stage: "closed", humanActive: false });
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("state_with_person");
    db.states.set(CONV, { owner: "agente", stage: "active", humanActive: false });
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
  });

  it("pessoa respondeu por último: não protege", async () => {
    addMessage({ minutesAgo: 0.5, authorType: "human" });
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("person_replied");
  });

  it("agente pediu transferência (fila do agente ou de pessoa): não protege; fila do sistema/automação não solta", async () => {
    db.pendings.push({ conversationId: CONV, status: "PENDING", triggerSource: "SYSTEM" });
    db.pendings.push({ conversationId: CONV, status: "PENDING", triggerSource: "AUTOMATION" });
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
    db.pendings.push({ conversationId: CONV, status: "PENDING", triggerSource: "AI_AGENT" });
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("transfer_requested");
    db.pendings = [{ conversationId: CONV, status: "PENDING", triggerSource: "MANUAL" }];
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("transfer_requested");
    db.pendings = [{ conversationId: CONV, status: "RESOLVED", triggerSource: "AI_AGENT" }];
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
  });

  it("agente em falha (último turno FAILED sem resposta depois): não protege; falou depois: protege", async () => {
    db.messages = [];
    addMessage({ minutesAgo: 20 });
    addTurn("FAILED", 5);
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("agent_failed");
    addMessage({ minutesAgo: 1 });
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
  });

  it("agente em silêncio (mensagem do cliente sem saída além do limite): não protege; dentro do limite protege", async () => {
    const c = db.conversations.get(CONV)!;
    db.messages = [];
    addMessage({ minutesAgo: 60 });
    c.lastInboundAt = new Date(Date.now() - AI_SILENCE_THRESHOLD_MS - 60_000);
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("agent_silent");
    c.lastInboundAt = new Date(Date.now() - 2 * 60_000);
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
    // Turno vivo vence o silêncio antigo: o agente está trabalhando nessa mensagem.
    c.lastInboundAt = new Date(Date.now() - AI_SILENCE_THRESHOLD_MS - 60_000);
    addTurn("PROCESSING", 1);
    expect((await evaluateAiResponsibility(CONV)).reason).toBe("conducting_turn");
  });

  it("turno parado há muito tempo está morto e não conta como conduzindo", async () => {
    db.messages = [];
    addTurn("PROCESSING", 45);
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(false);
  });

  it("o limite de silêncio é o mesmo da varredura de segurança do cliente preso", async () => {
    // Lê o valor do fonte: importar o módulo puxa o Prisma inteiro, que este teste substitui.
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../stuck-inbound-distribution.ts", import.meta.url), "utf8");
    const m = /export const STUCK_INBOUND_MS = (\d+) \* (\d+) \* (\d+);/.exec(src);
    expect(m).not.toBeNull();
    expect(AI_SILENCE_THRESHOLD_MS).toBe(Number(m![1]) * Number(m![2]) * Number(m![3]));
  });
});

describe("guarda: guardAutomaticOwnershipChange", () => {
  it("origem automática com agente conduzindo e chave ligada = barra, com motivo legível", async () => {
    for (const origin of ["automation", "system"] as const) {
      const r = await guardAutomaticOwnershipChange({ origin, conversationId: CONV });
      expect(r).toMatchObject({ blocked: true, code: AI_ATTENDING_PROTECTED, conversationId: CONV, agentUserId: AGENT });
      expect((r as { message: string }).message).toMatch(/agente de IA/);
    }
  });

  it("origens autorizadas passam sem consultar nada (pessoa, agente de IA, encerramento)", async () => {
    for (const origin of ["person", "ai_agent", "close"] as const) {
      db.calls = {};
      expect(await guardAutomaticOwnershipChange({ origin, conversationId: CONV })).toEqual({ blocked: false });
      expect(Object.keys(db.calls)).toHaveLength(0);
    }
  });

  it("passo com ifAiAttending take passa sem consultar nada", async () => {
    expect(await guardAutomaticOwnershipChange({ origin: "automation", ifAiAttending: "take", conversationId: CONV })).toEqual({ blocked: false });
    expect(Object.keys(db.calls)).toHaveLength(0);
    expect((await guardAutomaticOwnershipChange({ origin: "automation", ifAiAttending: "keep", conversationId: CONV })).blocked).toBe(true);
  });

  it("chave desligada ou ausente: não barra e só lê a chave (nenhuma outra consulta)", async () => {
    for (const protection of ["off", null] as const) {
      resetOwnershipProtectionCache();
      resetDb({ protection });
      expect(await guardAutomaticOwnershipChange({ origin: "automation", conversationId: CONV })).toEqual({ blocked: false });
      expect(Object.keys(db.calls)).toEqual(["organizationSetting"]);
    }
  });

  it("agente em falha, em silêncio ou conversa com pessoa: não barra", async () => {
    setOwner(CONV, "person");
    expect((await guardAutomaticOwnershipChange({ origin: "automation", conversationId: CONV })).blocked).toBe(false);
    setOwner(CONV, "agent");
    db.messages = [];
    addMessage({ minutesAgo: 90 });
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 3_600_000);
    expect((await guardAutomaticOwnershipChange({ origin: "system", conversationId: CONV })).blocked).toBe(false);
  });

  it("alvo só com contato ou negócio: acha a conversa aberta do contato conduzida pelo agente", async () => {
    expect((await guardAutomaticOwnershipChange({ origin: "automation", contactId: CONTACT })).blocked).toBe(true);
    expect((await guardAutomaticOwnershipChange({ origin: "automation", dealId: "deal_sint" })).blocked).toBe(true);
    expect((await guardAutomaticOwnershipChange({ origin: "automation", dealId: "deal_inexistente" })).blocked).toBe(false);
    setOwner(CONV, "person");
    expect((await guardAutomaticOwnershipChange({ origin: "automation", contactId: CONTACT })).blocked).toBe(false);
  });

  it("erro de leitura = não barra (comportamento de antes)", async () => {
    resetOwnershipProtectionCache();
    db.failAll = true;
    expect(await guardAutomaticOwnershipChange({ origin: "automation", conversationId: CONV })).toEqual({ blocked: false });
  });
});

describe("despedida e transferência que falhou não protegem", () => {
  const farewell = (inboundMinutesAgo: number) => ({
    gateway: { exit: { kind: "farewell", at: new Date(Date.now() - 30_000).toISOString(), inboundAt: new Date(Date.now() - inboundMinutesAgo * 60_000).toISOString() } },
  });

  beforeEach(() => {
    resetOwnershipProtectionCache();
    resetDb();
  });

  it("antes da marca: protege; com a marca ativa: não protege (client_departed)", async () => {
    db.states.set(CONV, { owner: "agente", stage: "open", humanActive: false, collectedVariables: {} });
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 60_000);
    db.states.set(CONV, { owner: "agente", stage: "open", humanActive: false, collectedVariables: farewell(1) });
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: false, reason: "client_departed" });
  });

  it("marca de espaço não tira a proteção: o agente segue conduzindo", async () => {
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 60_000);
    const cv = farewell(1);
    db.states.set(CONV, { owner: "agente", stage: "open", humanActive: false, collectedVariables: { gateway: { exit: { ...cv.gateway.exit, kind: "space" } } } });
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
  });

  it("o cliente escreve de novo e o agente responde: a marca cai e volta a proteger", async () => {
    db.states.set(CONV, { owner: "agente", stage: "open", humanActive: false, collectedVariables: farewell(10) });
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 60_000);
    addMessage({ minutesAgo: 0.5 });
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: true, reason: "conducting_replied" });
  });

  it("estado sem a chave do gateway ou com forma inválida: como antes (protege)", async () => {
    db.states.set(CONV, { owner: "agente", stage: "open", humanActive: false, collectedVariables: { gateway: { exit: { kind: "farewell", inboundAt: "lixo" } } } });
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
  });

  it("transferência que falhou (turno com handoff_failed, cliente sem escrever depois): não protege", async () => {
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 3 * 60_000);
    addTurnLog("handoff_failed", 2);
    expect(await evaluateAiResponsibility(CONV)).toMatchObject({ underAi: false, reason: "handoff_failed" });
  });

  it("depois da falha o cliente escreve: o turno novo volta a proteger", async () => {
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 1 * 60_000);
    addTurnLog("handoff_failed", 5);
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
  });

  it("outro erro de turno ou turno sem erro não é transferência falha", async () => {
    addTurnLog("llm_error", 2);
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
    addTurnLog(null, 1);
    expect((await evaluateAiResponsibility(CONV)).underAi).toBe(true);
  });

  it("o código lido é o que o motor grava", async () => {
    const { HANDOFF_FAILED } = await import("@/services/ai-v2/handoff-outcome");
    expect(HANDOFF_FAILED).toBe("handoff_failed");
  });
});
