import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Incidente 10/12: o lembrete de inatividade saía N vezes por conversa
 * (passadas sobrepostas, retratos velhos, sem reserva antes do envio). Aqui o
 * banco é simulado com compare-and-set sobre `counters.idleFollowUp`.
 */

const mocks = vi.hoisted(() => ({
  state: new Map<string, unknown>(),
  queryRaw: vi.fn(async (_sql: string, ..._p: unknown[]): Promise<unknown[]> => []),
  send: vi.fn(async (_a: { conversationId: string; text: string }): Promise<{ sent: boolean }> => ({ sent: true })),
  closeState: vi.fn(async (..._a: unknown[]) => undefined),
  executeRaw: null as unknown as (sql: string, ...p: unknown[]) => Promise<number>,
}));

// Simula o UPDATE condicional (reserva, release e saveProgress) por conversa.
mocks.executeRaw = async (sql: string, ...p: unknown[]): Promise<number> => {
  const conv = String(p[0]);
  if (sql.includes("IS NOT DISTINCT FROM")) {
    const canon = (v: unknown): string | null => (v === null || v === undefined ? null : JSON.stringify(sortKeys(typeof v === "string" ? JSON.parse(v) : v)));
    const sortKeys = (o: unknown): unknown => (o && typeof o === "object" && !Array.isArray(o)
      ? Object.fromEntries(Object.entries(o as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => [k, sortKeys(v)])) : o);
    const current = mocks.state.has(conv) ? mocks.state.get(conv) : null;
    if (canon(current) !== canon(p[1])) return 0;
    if (p[2] === null) mocks.state.delete(conv); else mocks.state.set(conv, JSON.parse(String(p[2])));
    return 1;
  }
  mocks.state.set(conv, JSON.parse(String(p[1])));
  return 1;
};

const claimed = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache")>()),
  // Cache compartilhado simulado (SET NX): vale entre "réplicas" (módulos recarregados).
  tryClaim: async (k: string) => (claimed.has(k) ? false : (claimed.add(k), true)),
}));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "k" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: async () => ({ text: "" }) }));
vi.mock("@/lib/prisma-base", async () => ({ prismaBase: { contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(), $queryRawUnsafe: mocks.queryRaw, $executeRawUnsafe: (sql: string, ...p: unknown[]) => mocks.executeRaw(sql, ...p), organizationSetting: { findFirst: async () => null } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("../actions", () => ({ sendV2TextMessage: mocks.send, v2HumanBehavior: () => ({ simulateTyping: false }) }));
vi.mock("../engine", () => ({ closeState: mocks.closeState }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("../handoff", () => ({ simpleHandoff: async () => ({ ok: true }), leadsHandoffOption: () => undefined }));
vi.mock("../tabulation", () => ({ applyV2Tabulation: async () => null }));
vi.mock("../summary", () => ({ writeV2Summary: async () => null }));
vi.mock("../state", () => ({ upsertV2ConversationState: async () => ({}) }));
vi.mock("../log", () => ({ logV2Turn: async () => undefined }));
vi.mock("../rules", async (i) => ({ ...(await i<typeof import("../rules")>()), outsideHoursNote: () => "" }));

import { processIdleV2 } from "../inactivity";

const NOW = new Date("2026-03-10T15:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const row = (over: Record<string, unknown> = {}) => ({
  conversation_id: "conv-1", organization_id: "org-1", contact_id: "ct-1", contact_name: "Ana",
  assigned_to_id: "ai-user-1", agent_config_id: "agent-1",
  simple_config: { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 1440, closeMessage: "Vou encerrar por aqui." } },
  channel_kind: "meta", theme_id: null, deal_id: null,
  last_out_content: "Posso ajudar em mais alguma coisa?", last_out_at: minutesAgo(45), last_inbound_at: minutesAgo(50),
  has_state: true, idle_follow_up: null,
  ...over,
});
const closeRow = (over: Record<string, unknown> = {}) => row({ last_out_at: minutesAgo(1500), last_inbound_at: minutesAgo(60 * 24 - 5), ...over });

describe("rajada de lembrete (incidente 10/12)", () => {
  beforeEach(() => {
    claimed.clear();
    vi.clearAllMocks();
    mocks.state.clear();
    mocks.send.mockImplementation(async () => { await sleep(50); return { sent: true }; });
  });

  it("duas passadas simultâneas com o mesmo retrato: 1 envio por conversa", async () => {
    mocks.queryRaw.mockResolvedValue([row(), row({ conversation_id: "conv-2" })]);
    await Promise.all([processIdleV2(NOW), processIdleV2(NOW)]);
    const byConv = mocks.send.mock.calls.map((c) => c[0].conversationId).sort();
    expect(byConv).toEqual(["conv-1", "conv-2"]);
  });

  it("mesma conversa vista em 2 retratos (um velho): 1 envio", async () => {
    const stale = [row()];
    mocks.queryRaw.mockResolvedValue(stale);
    await processIdleV2(NOW);
    mocks.queryRaw.mockResolvedValue(stale); // retrato velho, anterior ao registro gravado
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("mesma conversa duplicada no mesmo retrato: 1 envio", async () => {
    mocks.queryRaw.mockResolvedValue([row(), row()]);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("encerramento concorrente: mensagem de encerramento 1 vez só", async () => {
    mocks.queryRaw.mockResolvedValue([closeRow()]);
    await Promise.all([processIdleV2(NOW), processIdleV2(NOW), processIdleV2(NOW)]);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0].text).toBe("Vou encerrar por aqui.");
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
  });

  it("falha de envio: sem rajada nas passadas seguintes; reenvio só depois do prazo", async () => {
    mocks.send.mockResolvedValue({ sent: false });
    mocks.queryRaw.mockImplementation(async () => [row({ idle_follow_up: mocks.state.get("conv-1") ?? null })]);
    await processIdleV2(NOW);
    await processIdleV2(NOW);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    // Reserva antiga (> 5 min) sem desfecho: um reenvio, e só um.
    const old = mocks.state.get("conv-1") as { claim: { at: string } };
    mocks.state.set("conv-1", { ...old, claim: { ...old.claim, at: new Date(Date.now() - 10 * 60_000).toISOString() } });
    await processIdleV2(NOW);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    // Segunda reserva vencida: sem terceira tentativa.
    const old2 = mocks.state.get("conv-1") as { claim: { at: string } };
    mocks.state.set("conv-1", { ...old2, claim: { ...old2.claim, at: new Date(Date.now() - 10 * 60_000).toISOString() } });
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("3 passadas com a reserva vencida: 2 envios no total (lembrete que lança depois de entregue)", async () => {
    mocks.send.mockRejectedValue(new Error("message.create falhou"));
    mocks.queryRaw.mockImplementation(async () => [row({ idle_follow_up: mocks.state.get("conv-1") ?? null })]);
    for (let i = 0; i < 3; i++) {
      await processIdleV2(NOW);
      const cur = mocks.state.get("conv-1") as { claim: { at: string } } | undefined;
      if (cur) mocks.state.set("conv-1", { ...cur, claim: { ...cur.claim, at: new Date(Date.now() - 10 * 60_000).toISOString() } });
    }
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("encerramento: closeState falha sempre; o texto de encerramento sai 1 vez e há no máximo 2 tentativas", async () => {
    mocks.closeState.mockRejectedValue(new Error("closeState falhou"));
    mocks.queryRaw.mockImplementation(async () => [closeRow({ idle_follow_up: mocks.state.get("conv-1") ?? null })]);
    for (let i = 0; i < 4; i++) {
      await processIdleV2(NOW);
      const cur = mocks.state.get("conv-1") as { claim: { at: string } } | undefined;
      if (cur) mocks.state.set("conv-1", { ...cur, claim: { ...cur.claim, at: new Date(Date.now() - 10 * 60_000).toISOString() } });
    }
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.closeState).toHaveBeenCalledTimes(2);
  });

  it("lembrete falha 2x e depois vence o prazo de encerramento: encerra 1x, texto de encerramento 1x", async () => {
    const cfg = { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 120, closeMessage: "Vou encerrar por aqui." } };
    const age = () => {
      const cur = mocks.state.get("conv-1") as { claim: { at: string } } | undefined;
      if (cur) mocks.state.set("conv-1", { ...cur, claim: { ...cur.claim, at: new Date(Date.now() - 10 * 60_000).toISOString() } });
    };
    mocks.send.mockResolvedValue({ sent: false });
    mocks.queryRaw.mockImplementation(async () => [row({ simple_config: cfg, last_out_at: minutesAgo(45), idle_follow_up: mocks.state.get("conv-1") ?? null })]);
    await processIdleV2(NOW); age();
    await processIdleV2(NOW); age();
    await processIdleV2(NOW); // teto do lembrete: sem 3o envio
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.closeState).not.toHaveBeenCalled();
    // 90 min depois: prazo de encerramento; a falha do lembrete não bloqueia.
    mocks.send.mockResolvedValue({ sent: true });
    const later = new Date(NOW.getTime() + 90 * 60_000);
    mocks.queryRaw.mockImplementation(async () => [row({ simple_config: cfg, last_out_at: minutesAgo(45), last_inbound_at: minutesAgo(50), idle_follow_up: mocks.state.get("conv-1") ?? null })]);
    await processIdleV2(later);
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledTimes(3);
    expect(mocks.send.mock.calls[2][0].text).toBe("Vou encerrar por aqui.");
  });

  it("envio que lança erro: reserva fica e não há rajada", async () => {
    mocks.send.mockRejectedValue(new Error("meta fora"));
    mocks.queryRaw.mockImplementation(async () => [row({ idle_follow_up: mocks.state.get("conv-1") ?? null })]);
    await processIdleV2(NOW);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("conversa SEM estado, duas instâncias do módulo (réplicas): 1 envio", async () => {
    mocks.queryRaw.mockResolvedValue([row({ has_state: false })]);
    await processIdleV2(NOW);
    vi.resetModules();
    // Segunda "réplica": módulo novo, mesmo cache compartilhado (Redis simulado).
    const { processIdleV2: second } = await import("../inactivity");
    await second(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("JSON null em idleFollowUp é reservável", async () => {
    mocks.state.set("conv-1", null);
    mocks.queryRaw.mockResolvedValue([row({ idle_follow_up: null })]);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});
