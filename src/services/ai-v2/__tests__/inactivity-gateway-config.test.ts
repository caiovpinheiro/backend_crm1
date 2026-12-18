import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Chave `ai.gateway` inválida de um agente não interrompe a passada de inatividade dos demais. Banco simulado.
 */

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(async (_sql: string, ..._p: unknown[]): Promise<unknown[]> => []),
  executeRaw: vi.fn(async (..._a: unknown[]) => 1),
  send: vi.fn(async (_a: { conversationId: string; text: string }): Promise<{ sent: boolean }> => ({ sent: true })),
  closeState: vi.fn(async (..._a: unknown[]) => undefined),
  gw: null as string | null,
  info: vi.fn(),
  tags: vi.fn(async (_q?: any): Promise<number> => 0),
}));

vi.mock("@/lib/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache")>()),
  tryClaim: async () => true,
}));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "k" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: async () => ({ text: "" }) }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { $queryRawUnsafe: mocks.queryRaw, $executeRawUnsafe: mocks.executeRaw, organizationSetting: { findFirst: async () => null }, tagOnContact: { count: (q: unknown) => mocks.tags(q) } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: mocks.info, warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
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

vi.mock("@/lib/org-settings", () => ({ getOrgSettingFor: async () => mocks.gw }));
import { processIdleV2 } from "../inactivity";

const NOW = new Date("2026-03-10T15:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

const row = (over: Record<string, unknown> = {}) => ({
  conversation_id: "conv-1", organization_id: "org-1", contact_id: "ct-1", contact_name: "Cliente Teste",
  assigned_to_id: "ai-user-1", agent_config_id: "agent-1",
  simple_config: { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, nudgeAfter: 15, closeAfter: 240, closeMessage: "Vou encerrar por aqui." } },
  channel_kind: "meta", theme_id: null, deal_id: null,
  last_out_content: "Tudo bem, não vou mais enviar mensagens.", last_out_at: minutesAgo(20), last_inbound_at: minutesAgo(21),
  last_in_content: "não quero mais, para de mandar mensagem",
  has_state: true, idle_follow_up: null,
  ...over,
});

describe("inatividade v2 × configuração inválida do gateway", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.send.mockImplementation(async () => ({ sent: true })); mocks.tags.mockImplementation(async (q: any) => { if (typeof q?.where?.tag?.name?.equals !== "string") throw new Error("nome de etiqueta inválido"); return 0; }); });
  const normal = (id: string, agent: string) => row({ conversation_id: id, agent_config_id: agent, last_in_content: "quero saber o preço", last_out_content: "Posso ajudar em mais alguma coisa?" });

  it("stopTag que não é texto em um agente: a passada segue e o lembrete do outro agente sai", async () => {
    mocks.gw = JSON.stringify({ enabled: true, agents: { "agent-1": { stopTag: 123, allPhones: true }, "agent-2": { stopTag: "parar", allPhones: true } } });
    mocks.queryRaw.mockResolvedValue([normal("c1", "agent-1"), normal("c2", "agent-2")]);
    const res = await processIdleV2(NOW);
    expect(res.nudged).toBe(2);
  });
  const ON = JSON.stringify({ enabled: true, agents: { "agent-1": { stopTag: "parar", allPhones: true } } });
  it("(2b) erro ao ler a etiqueta: a linha é pulada nesta passada (nada enviado, conversa NÃO fechada) e a passada segue", async () => {
    mocks.gw = ON;
    mocks.tags.mockImplementationOnce(async () => { throw new Error("banco"); });
    mocks.queryRaw.mockResolvedValue([normal("c1", "agent-1"), normal("c2", "agent-1")]);
    const res = await processIdleV2(NOW);
    expect(res.nudged).toBe(1);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.closeState).not.toHaveBeenCalled();
  });
  it("(3) a passada conta no resumo as linhas puladas por leitura de etiqueta que falhou", async () => {
    mocks.gw = ON;
    mocks.tags.mockImplementation(async () => { throw new Error("banco"); });
    mocks.queryRaw.mockResolvedValue([normal("c1", "agent-1"), normal("c2", "agent-1")]);
    await processIdleV2(NOW);
    expect(mocks.info).toHaveBeenCalledWith(expect.objectContaining({ puladas_etiqueta: 2, lembretes: 0 }), "[ai-v2 inatividade] resumo");
  });
  it("(2b') erro de leitura no prazo de encerramento: não fecha; com a leitura de volta, fecha em silêncio como antes se a etiqueta existe", async () => {
    mocks.gw = ON;
    const late = () => row({ last_out_at: minutesAgo(300), last_inbound_at: minutesAgo(301), last_in_content: "ok", last_out_content: "Posso ajudar?" });
    mocks.tags.mockImplementation(async () => { throw new Error("banco"); });
    mocks.queryRaw.mockResolvedValue([late()]);
    await processIdleV2(NOW);
    expect(mocks.closeState).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    mocks.tags.mockImplementation(async () => 1);
    const res = await processIdleV2(NOW);
    expect(res.closed).toBe(1);
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it("(5-1) chave ausente: o resumo tem exatamente os três campos de antes (sem o campo das linhas puladas)", async () => {
    mocks.gw = null;
    mocks.queryRaw.mockResolvedValue([normal("c1", "agent-1")]);
    await processIdleV2(NOW);
    const calls = mocks.info.mock.calls.filter((c) => c[1] === "[ai-v2 inatividade] resumo");
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toStrictEqual({ lembretes: 1, encerradas: 0, transferidas: 0 });
    expect(Object.keys(calls[0][0])).toEqual(["lembretes", "encerradas", "transferidas"]);
  });
  it("(5-1b) chave ligada e sem nenhuma linha pulada: também sem o campo", async () => {
    mocks.gw = ON;
    mocks.queryRaw.mockResolvedValue([normal("c1", "agent-1")]);
    await processIdleV2(NOW);
    const calls = mocks.info.mock.calls.filter((c) => c[1] === "[ai-v2 inatividade] resumo");
    expect("puladas_etiqueta" in calls[0][0]).toBe(false);
  });
  it("(2d) chave ausente: a etiqueta nem é consultada e o lembrete sai como antes", async () => {
    mocks.gw = null;
    mocks.tags.mockImplementation(async () => { throw new Error("não devia ser consultada"); });
    mocks.queryRaw.mockResolvedValue([normal("c1", "agent-1")]);
    const res = await processIdleV2(NOW);
    expect(mocks.tags).not.toHaveBeenCalled();
    expect(res.nudged).toBe(1);
  });
});
