import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Cliente que se despediu (marca gravada SÓ pelo gateway): nenhum lembrete de inatividade, nenhum passo de régua,
 * nenhuma mensagem de encerramento; a conversa fecha em silêncio no prazo e o negócio não é movido para perdido.
 * Sem a marca (motor atual) o comportamento é o de sempre. Textos sintéticos; banco simulado.
 */
const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(async (_sql: string, ..._p: unknown[]): Promise<unknown[]> => []),
  send: vi.fn(async (_a: { conversationId: string; text: string }): Promise<{ sent: boolean }> => ({ sent: true })),
  closeState: vi.fn(async (..._a: unknown[]) => undefined),
}));
vi.mock("@/lib/cache", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/cache")>()), tryClaim: async () => true }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "k" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: async () => ({ text: "" }) }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { $queryRawUnsafe: mocks.queryRaw, $executeRawUnsafe: vi.fn(async () => 1), organizationSetting: { findFirst: async () => null } } }));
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
import { exitMarkActiveSql } from "@/services/ai-gateway/conv-state";

const NOW = new Date("2026-03-10T15:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const row = (over: Record<string, unknown> = {}) => ({
  conversation_id: "conv-1", organization_id: "org-1", contact_id: "ct-1", contact_name: "Cliente Teste", assigned_to_id: "ai-user-1", agent_config_id: "agent-1",
  simple_config: { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, nudgeAfter: 15, closeAfter: 240, closeMessage: "Vou encerrar por aqui." } },
  channel_kind: "meta", theme_id: null, deal_id: null, last_out_content: "Boa pesquisa!", last_out_at: minutesAgo(20), last_inbound_at: minutesAgo(21),
  last_in_content: "obrigado, era só isso", has_state: true, idle_follow_up: null, ...over,
});

beforeEach(() => { vi.clearAllMocks(); mocks.send.mockImplementation(async () => ({ sent: true })); });

describe("inatividade × despedida (marca do gateway)", () => {
  it("o SQL traz a marca na consulta e ela vale só para despedida com hora válida", async () => {
    mocks.queryRaw.mockResolvedValue([]);
    await processIdleV2(NOW);
    expect(mocks.queryRaw.mock.calls.some((c) => String(c[0]).includes(exitMarkActiveSql("s", "c")))).toBe(true);
    expect(exitMarkActiveSql()).toContain("IN ('farewell', 'space')");
    expect(exitMarkActiveSql()).toMatch(/COALESCE\(/);
  });
  it("com a marca: nenhum lembrete mesmo passado o prazo do lembrete", async () => {
    mocks.queryRaw.mockResolvedValue([row({ gw_departed: true })]);
    const res = await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(res).toEqual({ nudged: 0, closed: 0 });
  });
  it("com a marca, no prazo de encerramento: fecha em silêncio (sem mensagem de encerramento)", async () => {
    mocks.queryRaw.mockResolvedValue([row({ gw_departed: true, last_out_at: minutesAgo(300), last_inbound_at: minutesAgo(301) })]);
    const res = await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
    expect(res.closed).toBe(1);
  });
  it("com a marca, passo da régua de follow-up (inatividade) também não sai", async () => {
    const cfg = { ...(row().simple_config as Record<string, any>), inactivity: { ...(row().simple_config as Record<string, any>).inactivity, followUps: [{ after: 60, message: "Passando para saber se ficou alguma dúvida." }] } };
    mocks.queryRaw.mockResolvedValue([row({ simple_config: cfg, gw_departed: true, last_out_at: minutesAgo(90), last_inbound_at: minutesAgo(91) })]);
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    // controle: a mesma linha sem a marca dispara o passo
    mocks.queryRaw.mockResolvedValue([row({ simple_config: cfg, last_out_at: minutesAgo(90), last_inbound_at: minutesAgo(91) })]);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
  it("SEM a marca (motor atual ou cliente escreveu de novo): lembrete e encerramento como sempre", async () => {
    mocks.queryRaw.mockResolvedValue([row({ last_in_content: "quero saber o preço", last_out_content: "Posso ajudar em mais alguma coisa?" })]);
    expect((await processIdleV2(NOW)).nudged).toBe(1);
    vi.clearAllMocks(); mocks.send.mockImplementation(async () => ({ sent: true }));
    mocks.queryRaw.mockResolvedValue([row({ gw_departed: false, last_in_content: "quero saber o preço", last_out_content: "Posso ajudar em mais alguma coisa?", last_out_at: minutesAgo(300), last_inbound_at: minutesAgo(301) })]);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0][0].text).toContain("encerrar");
  });
});
