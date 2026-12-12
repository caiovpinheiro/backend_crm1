import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Lembrete de inatividade com objetivo da missão: porta (concluído / pendente / desconhecido / erro),
 * reconferência logo antes de sair (fato mudou, mensagem nova, pedido de parar) e automação recente.
 * Dados sintéticos; banco e leitura do fato simulados.
 */

const mocks = vi.hoisted(() => ({
  list: [] as Array<Record<string, unknown>>,
  presend: null as null | "throw" | { last_inbound_at: Date | null; last_in_content: string | null },
  automationAt: null as Date | null,
  facts: [] as Array<{ state: "pending" | "concluded" | "unknown" } | "throw">,
  factCalls: 0,
  decisions: [] as Array<Record<string, unknown>>,
  send: vi.fn(async (_a: { conversationId: string; text: string }): Promise<{ sent: boolean }> => ({ sent: true })),
  exec: [] as string[],
}));

vi.mock("@/lib/cache", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/cache")>()), tryClaim: async () => true }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "k" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: async () => ({ text: "" }) }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    // Bloqueio de contato (consulta de proactive-send-guard no #421): aqui só se lê um registro ativo; "sem bloqueio" = nenhum. Declarado no teste, sem depender de arquivo de outra frente.
    contactProactiveOptOut: { findFirst: async () => null },
    $queryRawUnsafe: vi.fn(async (sql: string) => {
      if (sql.includes("AS last_in_content") && sql.includes("FROM \"conversations\" c WHERE c.\"id\" = $1")) {
        if (mocks.presend === "throw") throw new Error("banco fora");
        return mocks.presend ? [mocks.presend] : [];
      }
      if (sql.includes(`"authorType" = 'bot'`)) return [{ at: mocks.automationAt }];
      if (sql.includes("AS agent_config_id")) return mocks.list;
      return [];
    }),
    $executeRawUnsafe: vi.fn(async (sql: string) => { mocks.exec.push(sql); return 1; }),
    organizationSetting: { findFirst: async () => null },
  },
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("../actions", () => ({ sendV2TextMessage: mocks.send, v2HumanBehavior: () => ({ simulateTyping: false }) }));
vi.mock("../engine", () => ({ closeState: vi.fn(async () => undefined) }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("../handoff", () => ({ simpleHandoff: async () => ({ ok: true }), leadsHandoffOption: () => undefined }));
vi.mock("../tabulation", () => ({ applyV2Tabulation: async () => null }));
vi.mock("../summary", () => ({ writeV2Summary: async () => null }));
vi.mock("../state", () => ({ upsertV2ConversationState: async () => ({}) }));
vi.mock("../log", () => ({ logV2Turn: async () => undefined }));
vi.mock("../rules", async (i) => ({ ...(await i<typeof import("../rules")>()), outsideHoursNote: () => "" }));
vi.mock("../objective-decisions", () => ({
  recordObjectiveDecision: vi.fn(async (i: Record<string, unknown>) => { mocks.decisions.push(i); return "dec-1"; }),
  recordCompletionObserved: vi.fn(async (i: Record<string, unknown>) => { mocks.decisions.push({ ...i, decision: "completion_observed" }); return null; }),
}));
vi.mock("../objective-facts", async (i) => ({
  ...(await i<typeof import("../objective-facts")>()),
  resolveObjectiveFact: vi.fn(async () => {
    const next = mocks.facts[Math.min(mocks.factCalls, mocks.facts.length - 1)];
    mocks.factCalls += 1;
    if (next === "throw") throw new Error("leitura falhou");
    return { fact: { state: next.state, sources: ["contact_tag"], completionEventId: null }, snapshot: {}, deadlinePassed: null };
  }),
}));

import { processIdleV2 } from "../inactivity";

const NOW = new Date("2026-12-11T15:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

const config = (over: Record<string, unknown> = {}) => ({
  name: "Agente", tone: "Objetivo", autonomyMode: "auto",
  objectives: [{
    id: "obj-1", description: "Cliente envia o que falta",
    completionFact: [{ ref: { source: "contact_tag", tag: "resolvido" }, operator: "present" }],
    followupCondition: { maxFollowups: 3 }, unknownPolicy: "hold", onConflict: "unknown", recheckMinutes: 10, holdMaxMinutes: 120, sendEnabled: true,
  }],
  inactivity: { enabled: true, nudgeAfter: 15, closeAfter: 2000, objectiveId: "obj-1", followUps: [{ after: 15, mode: "fixed", message: "Conseguiu mandar o que faltava?" }] },
  ...over,
});

const row = (over: Record<string, unknown> = {}) => ({
  conversation_id: "conv-1", organization_id: "org-1", contact_id: "ct-1", contact_name: "Cliente Teste",
  assigned_to_id: "ai-user-1", agent_config_id: "agent-1", simple_config: config(),
  channel_kind: "meta", theme_id: null, deal_id: null, selected_deal_id: null,
  last_out_content: "Me manda o documento quando puder.", last_out_at: minutesAgo(20), last_inbound_at: minutesAgo(21), last_in_content: "ok vou ver",
  has_state: true, idle_follow_up: null, voice_delivery: null,
  ...over,
});

describe("inatividade v2 × objetivo da missão", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list = [row()];
    mocks.presend = null;
    mocks.automationAt = null;
    mocks.facts = [{ state: "pending" }];
    mocks.factCalls = 0;
    mocks.decisions.length = 0;
    mocks.exec.length = 0;
    mocks.send.mockImplementation(async () => ({ sent: true }));
  });

  it("objetivo pendente: o lembrete sai e a decisão 'enviar' é registrada sem conteúdo", async () => {
    const res = await processIdleV2(NOW);
    expect(res.nudged).toBe(1);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    const rec = mocks.decisions.find((d) => d.decision === "send");
    expect(rec).toMatchObject({ entryPoint: "inactivity", channel: "text", reason: "objective_pending" });
    // O registro recebe ids e códigos; o texto do lembrete não é passado a ele.
    expect(rec).not.toHaveProperty("text");
    expect(rec).not.toHaveProperty("message");
  });

  it("objetivo já concluído: nenhum lembrete, decisão 'cancelar' (objective_met) e a etapa conta como cumprida", async () => {
    mocks.facts = [{ state: "concluded" }];
    const res = await processIdleV2(NOW);
    expect(res.nudged).toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.decisions.find((d) => d.decision === "cancel")).toMatchObject({ reason: "objective_met", entryPoint: "inactivity" });
  });

  it("fato desconhecido: segura (nada sai, nada reservado)", async () => {
    mocks.facts = [{ state: "unknown" }];
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("erro ao ler o fato: na dúvida, não envia", async () => {
    mocks.facts = ["throw"];
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reconferência: o fato virou concluído durante a escrita → não envia, registra presend_changed", async () => {
    mocks.facts = [{ state: "pending" }, { state: "concluded" }];
    mocks.presend = { last_inbound_at: minutesAgo(21), last_in_content: "ok vou ver" };
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.decisions.find((d) => d.decision === "cancel")).toMatchObject({ reason: "presend_changed" });
  });

  it("reconferência com erro: o lembrete NÃO sai, a reserva é devolvida e a decisão registra 'segurar' sem conteúdo", async () => {
    mocks.presend = "throw";
    const res = await processIdleV2(NOW);
    expect(res.nudged).toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.decisions.find((d) => d.decision === "hold")).toMatchObject({ entryPoint: "inactivity", reason: "other" });
    expect(mocks.decisions.find((d) => d.decision === "send")).toBeUndefined();
    // sem progresso gravado (a próxima passada reconfere)
    expect(mocks.exec.some((q) => q.includes("idleFollowUp") && q.includes("sent"))).toBe(false);
  });

  it("reconferência com erro, sem objetivo e com presendRecheck ligado: também não envia", async () => {
    mocks.presend = "throw";
    mocks.list = [row({ simple_config: config({ autoSend: { presendRecheck: true }, inactivity: { enabled: true, nudgeAfter: 15, closeAfter: 2000, followUps: [{ after: 15, mode: "fixed", message: "Conseguiu mandar o que faltava?" }] } }) })];
    const res = await processIdleV2(NOW);
    expect(res.nudged).toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("reconferência: cliente respondeu durante a escrita → não envia", async () => {
    mocks.presend = { last_inbound_at: minutesAgo(0), last_in_content: "acabei de mandar" };
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.decisions.find((d) => d.decision === "cancel")).toMatchObject({ reason: "client_replied" });
  });

  it("reconferência: cliente pediu para parar durante a escrita → não envia, motivo opt_out", async () => {
    mocks.presend = { last_inbound_at: minutesAgo(0), last_in_content: "para de mandar mensagem" };
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.decisions.find((d) => d.decision === "cancel")).toMatchObject({ reason: "opt_out" });
  });

  it("automação (régua de inscrição) falou há pouco: o lembrete da IA espera", async () => {
    mocks.automationAt = minutesAgo(10);
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("sem objetivo ligado: comportamento de sempre (não lê fato nem automação)", async () => {
    mocks.list = [row({ simple_config: config({ inactivity: { enabled: true, nudgeAfter: 15, closeAfter: 2000, followUps: [{ after: 15, mode: "fixed", message: "Conseguiu mandar o que faltava?" }] } }) })];
    mocks.automationAt = minutesAgo(1);
    mocks.facts = [{ state: "concluded" }];
    const res = await processIdleV2(NOW);
    expect(res.nudged).toBe(1);
    expect(mocks.factCalls).toBe(0);
  });
});
