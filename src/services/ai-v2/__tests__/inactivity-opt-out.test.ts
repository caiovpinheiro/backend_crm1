import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Cliente que pediu para parar não recebe lembrete de inatividade nem a
 * mensagem de encerramento; a conversa fecha em silêncio no prazo. Textos
 * sintéticos; o banco é simulado.
 */

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(async (_sql: string, ..._p: unknown[]): Promise<unknown[]> => []),
  executeRaw: vi.fn(async (..._a: unknown[]) => 1),
  send: vi.fn(async (_a: { conversationId: string; text: string }): Promise<{ sent: boolean }> => ({ sent: true })),
  closeState: vi.fn(async (..._a: unknown[]) => undefined),
}));

vi.mock("@/lib/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache")>()),
  tryClaim: async () => true,
}));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "k" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: async () => ({ text: "" }) }));
vi.mock("@/lib/prisma-base", async () => ({ prismaBase: { contactProactiveOptOut: (await import("@/test-setup/contact-optout-fake")).installOptOutFake(), $queryRawUnsafe: mocks.queryRaw, $executeRawUnsafe: mocks.executeRaw, organizationSetting: { findFirst: async () => null } } }));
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
import { getOptOutFake, resetOptOutFake } from "@/test-setup/contact-optout-fake";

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

describe("inatividade v2 × pedido para parar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetOptOutFake();
    mocks.send.mockImplementation(async () => ({ sent: true }));
  });

  it("última mensagem do cliente é pedido para parar: nenhum lembrete", async () => {
    mocks.queryRaw.mockResolvedValue([row()]);
    const res = await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).not.toHaveBeenCalled();
    expect(res).toEqual({ nudged: 0, closed: 0 });
  });

  it("no prazo de encerramento: fecha em silêncio, sem lembrete nem mensagem de encerramento", async () => {
    mocks.queryRaw.mockResolvedValue([row({ last_out_at: minutesAgo(300), last_inbound_at: minutesAgo(301) })]);
    const res = await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
    expect(res.closed).toBe(1);
  });

  it("termos próprios da config (optOutTerms) também valem", async () => {
    const cfg = { ...(row().simple_config as object), autoSend: { optOutTerms: ["chega de recado"] } };
    mocks.queryRaw.mockResolvedValue([row({ simple_config: cfg, last_in_content: "chega de recado, por favor" })]);
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("última mensagem normal: lembrete sai como antes", async () => {
    mocks.queryRaw.mockResolvedValue([row({ last_in_content: "quero saber o preço", last_out_content: "Posso ajudar em mais alguma coisa?" })]);
    const res = await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(res.nudged).toBe(1);
    expect(mocks.closeState).not.toHaveBeenCalled();
  });

  it("sem mensagem do cliente registrada (null): comportamento inalterado", async () => {
    mocks.queryRaw.mockResolvedValue([row({ last_in_content: null, last_out_content: "Posso ajudar em mais alguma coisa?" })]);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  describe("pedido gravado no contato (não depende do texto da última mensagem)", () => {
    const record = (org = "org-1") =>
      getOptOutFake().rows.push({
        id: "oo-1", organizationId: org, contactId: "ct-1", active: true, optedOutAt: new Date("2026-03-01T00:00:00Z"),
        source: "human", channel: "whatsapp", originConversationId: null, actorUserId: null, aiAgentId: null, automationId: null,
        revokedAt: null, revokedSource: null, revokedByUserId: null,
      });
    const normal = (over: Record<string, unknown> = {}) =>
      row({ last_in_content: "quero saber o preço", last_out_content: "Posso ajudar em mais alguma coisa?", ...over });

    it("com registro, mesmo com última mensagem normal: nenhum lembrete", async () => {
      record();
      mocks.queryRaw.mockResolvedValue([normal()]);
      const res = await processIdleV2(NOW);
      expect(mocks.send).not.toHaveBeenCalled();
      expect(res).toEqual({ nudged: 0, closed: 0 });
    });

    it("no prazo de encerramento: fecha em silêncio, sem mensagem", async () => {
      record();
      mocks.queryRaw.mockResolvedValue([normal({ last_out_at: minutesAgo(300), last_inbound_at: minutesAgo(301) })]);
      const res = await processIdleV2(NOW);
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.closeState).toHaveBeenCalledTimes(1);
      expect(res.closed).toBe(1);
    });

    it("registro de outra organização não afeta: o lembrete sai", async () => {
      record("org-outra");
      mocks.queryRaw.mockResolvedValue([normal()]);
      expect((await processIdleV2(NOW)).nudged).toBe(1);
    });

    it("falha ao ler o registro: nada muda nesta passada (sem lembrete nem fechamento)", async () => {
      getOptOutFake().state.failReads = true;
      mocks.queryRaw.mockResolvedValue([normal()]);
      const res = await processIdleV2(NOW);
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.closeState).not.toHaveBeenCalled();
      expect(res).toEqual({ nudged: 0, closed: 0 });
    });

    it("falha de leitura no prazo de encerramento: não fecha (nem manda) naquela passada; relida, a próxima passada fecha", async () => {
      // Sem a retenção por falha de leitura, `!allowed` contaria como pedido para parar e fecharia aqui.
      getOptOutFake().state.failReads = true;
      mocks.queryRaw.mockResolvedValue([normal({ last_out_at: minutesAgo(300), last_inbound_at: minutesAgo(301) })]);
      const held = await processIdleV2(NOW);
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.closeState).not.toHaveBeenCalled();
      expect(held).toEqual({ nudged: 0, closed: 0 });

      getOptOutFake().state.failReads = false;
      record();
      const next = await processIdleV2(NOW);
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.closeState).toHaveBeenCalledTimes(1);
      expect(next.closed).toBe(1);
    });

    it("falha de leitura com lembrete devido: o lembrete fica retido; a passada seguinte, sem registro, envia", async () => {
      getOptOutFake().state.failReads = true;
      mocks.queryRaw.mockResolvedValue([normal()]);
      await processIdleV2(NOW);
      expect(mocks.send).not.toHaveBeenCalled();

      getOptOutFake().state.failReads = false;
      expect((await processIdleV2(NOW)).nudged).toBe(1);
      expect(mocks.send).toHaveBeenCalledTimes(1);
    });

    it("registro revogado: lembrete sai como antes", async () => {
      record();
      getOptOutFake().rows[0].active = false;
      mocks.queryRaw.mockResolvedValue([normal()]);
      expect((await processIdleV2(NOW)).nudged).toBe(1);
    });
  });
});
