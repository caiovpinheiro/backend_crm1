import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Passada de inatividade da v2 (`processIdleV2`): aviso, encerramento e o
 * registro de cada um. A decisão em si (`decideV2Idle`) tem os seus casos em
 * engine-params.test.ts; aqui é o que acontece depois dela.
 */

const mocks = vi.hoisted(() => ({
  // Kill switch de envio proativo (E0.1): null = chave ausente (liberado).
  killSwitch: null as string | null,
  settingFindFirst: vi.fn(async (_a: Record<string, unknown>) => null as { value: string } | null),
  queryRaw: vi.fn(async (_sql: string, ..._params: unknown[]): Promise<unknown[]> => []),
  send: vi.fn(async (_args: { conversationId: string; text: string }): Promise<{ sent: boolean; reason?: string }> => ({ sent: true })),
  closeState: vi.fn(async (..._args: unknown[]) => undefined),
  logTurn: vi.fn(async (_args: Record<string, unknown>) => undefined),
  executeRaw: vi.fn(async (..._args: unknown[]) => 1),
  apiKey: vi.fn(async (_id: string): Promise<string | null> => "chave"),
  generate: vi.fn(async (_args: Record<string, unknown>) => ({ text: "" })),
  handoff: vi.fn(async (_args: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
  tabulation: vi.fn(async (_args: Record<string, unknown>): Promise<string | null> => "tab-1"),
  summary: vi.fn(async (_args: Record<string, unknown>): Promise<string | null> => null),
  upsertState: vi.fn(async (_args: Record<string, unknown>) => ({})),
}));

const claimed = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cache")>()),
  // Cache compartilhado simulado (SET NX): vale entre "réplicas" (módulos recarregados).
  tryClaim: async (k: string) => (claimed.has(k) ? false : (claimed.add(k), true)),
}));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: mocks.apiKey }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: mocks.generate }));

const stop = vi.hoisted(() => ({ stopped: false }));
vi.mock("@/services/ai-gateway/switch", () => ({ contactStopped: async () => stop.stopped, contactStopState: async () => (stop.stopped ? "stopped" : "free") }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: { $queryRawUnsafe: mocks.queryRaw, $executeRawUnsafe: mocks.executeRaw, organizationSetting: { findFirst: (a: Record<string, unknown>) => mocks.settingFindFirst(a).then((r) => r ?? (mocks.killSwitch === null ? null : { value: mocks.killSwitch })) } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_org: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("../actions", () => ({
  sendV2TextMessage: mocks.send,
  v2HumanBehavior: () => ({ simulateTyping: false }),
}));
vi.mock("../engine", () => ({ closeState: mocks.closeState }));
vi.mock("../log", () => ({ logV2Turn: mocks.logTurn }));
vi.mock("../handoff", () => ({ simpleHandoff: mocks.handoff, leadsHandoffOption: () => undefined }));
vi.mock("../tabulation", () => ({ applyV2Tabulation: mocks.tabulation }));
vi.mock("../summary", () => ({ writeV2Summary: mocks.summary }));
vi.mock("../state", () => ({ upsertV2ConversationState: mocks.upsertState }));
vi.mock("../rules", async (importOriginal) => ({ ...(await importOriginal<typeof import("../rules")>()), outsideHoursNote: () => "" }));

import { effectiveInactivity, NUDGE_MESSAGE_DEFAULT, processIdleV2 } from "../inactivity";

const NOW = new Date("2026-03-10T15:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

const row = (over: Record<string, unknown> = {}) => ({
  conversation_id: "conv-1",
  organization_id: "org-1",
  contact_id: "ct-1",
  contact_name: "Ana",
  assigned_to_id: "ai-user-1",
  agent_config_id: "agent-1",
  simple_config: {
    name: "Agente",
    tone: "Objetivo",
    autonomyMode: "auto",
    inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 1440 },
  },
  channel_kind: "meta",
  theme_id: null,
  deal_id: "deal-1",
  last_out_content: "Posso ajudar em mais alguma coisa?",
  last_out_at: minutesAgo(45),
  last_inbound_at: minutesAgo(50),
  ...over,
});

describe("passada de inatividade", () => {
  beforeEach(() => {
    claimed.clear();
    vi.clearAllMocks();
    mocks.send.mockResolvedValue({ sent: true });
  });

  it("ticket novo com a pergunta pós-encerramento sem resposta: fecha no prazo, sem mensagem", async () => {
    const config = { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, closeAfter: 30, closeMessage: "Vou encerrar por aqui." } };
    mocks.queryRaw.mockResolvedValue([row({ simple_config: config, post_close_asked: true, last_out_at: minutesAgo(40), last_inbound_at: minutesAgo(41) })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
    expect(mocks.logTurn).toHaveBeenCalledWith(expect.objectContaining({ prompt: "inactivity", closed: true }));

    // Antes do prazo: nada.
    vi.clearAllMocks();
    mocks.queryRaw.mockResolvedValue([row({ simple_config: config, post_close_asked: true, last_out_at: minutesAgo(10), last_inbound_at: minutesAgo(11) })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.closeState).not.toHaveBeenCalled();
  });

  describe("regra própria do assunto", () => {
    const THEME = {
      id: "t-saida", name: "Saída", when: [], examples: [], instructions: "",
      handoffDestination: { type: "department", id: "dep-1" },
      idle: {
        followUps: [{ after: 10, mode: "by_reply", questionMessage: "Ainda está por aí? Me conta o motivo para eu seguir." }],
        closeAfter: 30,
        onTimeout: "handoff",
        timeoutMessage: "Vou te passar para a equipe que cuida disso.",
      },
    };
    const config = {
      name: "Agente", tone: "Objetivo", autonomyMode: "auto",
      inactivity: { enabled: true, closeAfter: 1440, closeMessage: "Vou encerrar por aqui." },
      themes: [THEME],
    };

    it("lembrete do assunto no lugar do do agente", async () => {
      mocks.queryRaw.mockResolvedValue([row({
        simple_config: config, theme_id: "t-saida",
        last_out_content: "O que está pesando nessa decisão?", last_out_at: minutesAgo(12), last_inbound_at: minutesAgo(13),
      })]);
      expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
      expect(mocks.send.mock.calls[0][0].text).toBe("Ainda está por aí? Me conta o motivo para eu seguir.");
    });

    it("fim do prazo do assunto: transfere para o destino dele, com mensagem, tabulação e resumo", async () => {
      mocks.queryRaw.mockResolvedValue([row({
        simple_config: config, theme_id: "t-saida",
        last_out_content: "Ainda está por aí? Me conta o motivo para eu seguir.",
        last_out_at: minutesAgo(25), last_inbound_at: minutesAgo(36),
        idle_follow_up: { anchorAt: minutesAgo(35).toISOString(), sent: 1, lastAt: minutesAgo(25).toISOString(), kind: "question" },
      })]);
      await processIdleV2(NOW);
      expect(mocks.send.mock.calls.map((c) => c[0].text)).toEqual(["Vou te passar para a equipe que cuida disso."]);
      expect(mocks.handoff).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-1", destination: { type: "department", id: "dep-1" } }));
      expect(mocks.tabulation).toHaveBeenCalledWith(expect.objectContaining({ moment: "transfer" }));
      expect(mocks.summary).toHaveBeenCalledWith(expect.objectContaining({ moment: "transfer", tabulation: "tab-1" }));
      expect(mocks.closeState).not.toHaveBeenCalled();
      expect(mocks.logTurn).toHaveBeenCalledWith(expect.objectContaining({ prompt: "inactivity", handoff: true }));
    });

    it("transferência do fim do prazo que falha: registro sem ok falso, erro handoff_failed, dono pessoa (fila)", async () => {
      mocks.queryRaw.mockResolvedValue([row({
        simple_config: config, theme_id: "t-saida",
        last_out_content: "Ainda está por aí? Me conta o motivo para eu seguir.",
        last_out_at: minutesAgo(25), last_inbound_at: minutesAgo(36),
        idle_follow_up: { anchorAt: minutesAgo(35).toISOString(), sent: 1, lastAt: minutesAgo(25).toISOString(), kind: "question" },
      })]);
      mocks.handoff.mockResolvedValueOnce({ ok: false, error: "handoff_failed", queued: true, keptWithAi: false });
      await processIdleV2(NOW);
      const turn = mocks.logTurn.mock.calls.map((c) => c[0] as { prompt: string; executedActions: unknown[] }).find((a) => a.prompt === "inactivity");
      expect(turn).toMatchObject({ handoff: false, error: "handoff_failed", owner: "pessoa" });
      expect(turn?.executedActions[0]).toMatchObject({ ok: false, error: "handoff_failed" });
    });

    it("assunto sem regra própria: vale a do agente (encerra)", async () => {
      const plain = { ...config, themes: [{ ...THEME, idle: undefined }] };
      mocks.queryRaw.mockResolvedValue([row({
        simple_config: { ...plain, inactivity: { enabled: true, closeAfter: 30, closeMessage: "Vou encerrar por aqui." } },
        theme_id: "t-saida", last_out_at: minutesAgo(40), last_inbound_at: minutesAgo(41),
      })]);
      expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
      expect(mocks.handoff).not.toHaveBeenCalled();
    });

    it("effectiveInactivity: lembretes e prazo do assunto por cima; vazio não muda nada", () => {
      const base = { enabled: true, nudgeAfter: 20, closeAfter: 60 };
      expect(effectiveInactivity(base as never, { idle: undefined })).toBe(base);
      expect(effectiveInactivity(base as never, { idle: { onTimeout: "handoff" } } as never)).toBe(base);
      const eff = effectiveInactivity(base as never, { idle: { followUps: [{ after: 5, mode: "fixed" }], closeAfter: 15 } } as never);
      expect(eff).toMatchObject({ nudgeAfter: 0, closeAfter: 15, followUps: [{ after: 5 }] });
    });
  });

  it("sem conversas paradas: não carrega nada e não registra", async () => {
    mocks.queryRaw.mockResolvedValue([]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.logTurn).not.toHaveBeenCalled();
  });

  it("prazo do aviso vencido: manda o aviso com a voz do agente e registra o turno sem encerrar", async () => {
    mocks.queryRaw.mockResolvedValue([row()]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "conv-1",
      contactId: "ct-1",
      agentUserId: "ai-user-1",
      text: NUDGE_MESSAGE_DEFAULT,
      channel: "meta",
      autonomyMode: "AUTONOMOUS",
    }));
    expect(mocks.closeState).not.toHaveBeenCalled();
    expect(mocks.logTurn).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: "org-1",
      conversationId: "conv-1",
      agentId: "agent-1",
      prompt: "inactivity",
      reply: NUDGE_MESSAGE_DEFAULT,
      handoff: false,
      owner: "agente",
      stage: "active",
    }));
    expect(mocks.logTurn.mock.calls[0][0]).not.toHaveProperty("closed");
  });

  it("aviso configurado com variável: sai renderizado; agente em modo sugestão vira rascunho", async () => {
    mocks.queryRaw.mockResolvedValue([row({
      simple_config: {
        name: "Agente",
        tone: "Objetivo",
        autonomyMode: "suggest",
        inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 1440, nudgeMessage: "Ainda por aí, @contact.name?" },
      },
    })]);
    await processIdleV2(NOW);
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ text: "Ainda por aí, Ana?", autonomyMode: "DRAFT" }));
  });

  it("lembrete: rótulo de cadastro da org não é chamado de nome; sem a lista, igual a antes", async () => {
    const cfg = (privacy?: Record<string, unknown>) => ({
      simple_config: {
        name: "Agente", tone: "Objetivo", autonomyMode: "auto",
        ...(privacy ? { privacy } : {}),
        inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 1440, nudgeMessage: "Oi @contact.name, ainda está aí?" },
      },
      contact_name: "Indicação",
    });
    mocks.queryRaw.mockResolvedValue([row(cfg({ contactPlaceholderNames: ["Indicação"] }))]);
    await processIdleV2(NOW);
    expect(mocks.send.mock.calls[0][0].text).not.toContain("Indicação");
    mocks.send.mockClear();
    mocks.queryRaw.mockResolvedValue([row({ ...cfg(), conversation_id: "conv-label-2" })]);
    await processIdleV2(NOW);
    expect(mocks.send.mock.calls[0][0].text).toBe("Oi Indicação, ainda está aí?");
  });

  it("aviso não enviado (trava de repetição, canal): não conta e o turno fica sem resposta", async () => {
    mocks.queryRaw.mockResolvedValue([row()]);
    mocks.send.mockResolvedValue({ sent: false, reason: "duplicate" });
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.logTurn).toHaveBeenCalledTimes(1);
    expect(mocks.logTurn.mock.calls[0][0]).not.toHaveProperty("reply");
  });

  it("prazo de encerramento vencido após o aviso: encerra pelo motor (motivo inatividade) e registra encerrado", async () => {
    mocks.queryRaw.mockResolvedValue([row({
      last_out_content: NUDGE_MESSAGE_DEFAULT,
      last_out_at: minutesAgo(1500),
      last_inbound_at: minutesAgo(1600),
      theme_id: "t-1",
      simple_config: {
        name: "Agente",
        tone: "Objetivo",
        autonomyMode: "auto",
        themes: [{ id: "t-1", name: "Fatura", instructions: "x", when: ["fatura"] }],
        inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 1440, closeMessage: "Vou encerrar por aqui." },
      },
    })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    // Fora da janela de 24h da última mensagem do cliente: não dá para mandar texto.
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
    const args = mocks.closeState.mock.calls[0] as unknown[];
    expect(args[0]).toBe("org-1");
    expect(args[1]).toBe("conv-1");
    expect(args[2]).toBe("agent-1");
    expect(args[3]).toBe("deal-1");
    expect(args[6]).toBe("inactivity");
    expect(args[7]).toBe("ct-1");
    expect(args[9]).toMatchObject({ id: "t-1", name: "Fatura" });
    expect(mocks.logTurn).toHaveBeenCalledWith(expect.objectContaining({ prompt: "inactivity", closed: true, stage: "closed" }));
    expect(mocks.logTurn.mock.calls[0][0]).not.toHaveProperty("reply");
  });

  it("encerramento dentro das 24h: manda a mensagem de fecho antes de encerrar", async () => {
    mocks.queryRaw.mockResolvedValue([row({
      last_out_at: minutesAgo(70),
      last_inbound_at: minutesAgo(80),
      deal_id: null,
      simple_config: {
        name: "Agente",
        tone: "Objetivo",
        autonomyMode: "auto",
        inactivity: { enabled: true, nudgeAfter: 0, closeAfter: 60, closeMessage: "Vou encerrar por aqui, @contact.name." },
      },
    })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ text: "Vou encerrar por aqui, Ana." }));
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
    expect((mocks.closeState.mock.calls[0] as unknown[])[3]).toBeUndefined();
    expect(mocks.logTurn).toHaveBeenCalledWith(expect.objectContaining({ reply: "Vou encerrar por aqui, Ana.", closed: true }));
  });

  it("sem mensagem de fecho configurada: encerra em silêncio", async () => {
    mocks.queryRaw.mockResolvedValue([row({
      last_out_at: minutesAgo(70),
      last_inbound_at: minutesAgo(80),
      simple_config: { name: "Agente", tone: "Objetivo", inactivity: { enabled: true, nudgeAfter: 0, closeAfter: 60 } },
    })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
  });

  it("ainda no prazo: não faz nada com a conversa", async () => {
    mocks.queryRaw.mockResolvedValue([row({ last_out_at: minutesAgo(10), last_inbound_at: minutesAgo(12) })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).not.toHaveBeenCalled();
    expect(mocks.logTurn).not.toHaveBeenCalled();
  });

  it("configuração inválida de um agente não trava a passada; falha numa conversa não trava as outras", async () => {
    mocks.queryRaw.mockResolvedValue([
      row({ conversation_id: "conv-bad", simple_config: { inactivity: "x" } }),
      row({ conversation_id: "conv-err" }),
      row({ conversation_id: "conv-ok" }),
    ]);
    mocks.send.mockImplementation(async (args) => {
      if (args.conversationId === "conv-err") throw new Error("canal fora do ar");
      return { sent: true };
    });
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
    expect(mocks.send.mock.calls.map((c) => c[0].conversationId)).toEqual(["conv-err", "conv-ok"]);
    expect(mocks.logTurn).toHaveBeenCalledTimes(1);
    expect(mocks.logTurn).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-ok" }));
  });

  it("consulta recebe o instante da passada como parâmetro", async () => {
    mocks.queryRaw.mockResolvedValue([]);
    await processIdleV2(NOW);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.queryRaw.mock.calls[0][1]).toBe(NOW);
    const sql = String(mocks.queryRaw.mock.calls[0][0]);
    // Só conversas abertas cuja última mensagem enviada é do próprio agente,
    // com inatividade ligada, fora da fila de pessoas e não encerradas — menos
    // o ticket novo que espera a resposta da pergunta pós-encerramento.
    expect(sql).toContain(`c."status" = 'OPEN'`);
    expect(sql).toContain(`last_out."aiAgentUserId" = c."assignedToId"`);
    expect(sql).toContain(`'inactivity'->>'enabled') = 'true'`);
    expect(sql).toContain(`s."owner" <> 'pessoa' AND (s."stage" <> 'closed' OR s."counters"->>'postCloseAsked' = 'true')`);
  });
});

describe("vários lembretes", () => {
  beforeEach(() => {
    claimed.clear();
    vi.clearAllMocks();
    mocks.send.mockResolvedValue({ sent: true });
  });

  it("primeiro lembrete conforme a última mensagem (passo a passo) e o registro do que saiu", async () => {
    const config = { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, closeAfter: 120, followUps: [{ after: 10, mode: "by_reply" }, { after: 40, mode: "fixed", message: "Sigo por aqui se precisar." }] } };
    mocks.queryRaw.mockResolvedValueOnce([row({ simple_config: config, has_state: true, last_out_content: "Faça assim:\n1. Abra o app.\n2. Toque em Pedidos.", last_out_at: minutesAgo(15), last_inbound_at: minutesAgo(16) })]);
    mocks.queryRaw.mockResolvedValueOnce([{ createdAt: NOW }]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
    expect(mocks.send.mock.calls[0][0].text).toContain("Conseguiu fazer?");
    const saved = JSON.parse(String(mocks.executeRaw.mock.calls.at(-1)![2]));
    expect(saved).toMatchObject({ sent: 1, kind: "procedure", anchorAt: minutesAgo(15).toISOString(), lastAt: NOW.toISOString() });
  });

  it("segundo lembrete: a última mensagem é o primeiro lembrete (registro) → conta da âncora e manda o segundo", async () => {
    const config = { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, closeAfter: 120, followUps: [{ after: 10, mode: "by_reply" }, { after: 40, mode: "fixed", message: "Sigo por aqui se precisar." }] } };
    mocks.queryRaw.mockResolvedValueOnce([row({
      simple_config: config, has_state: true,
      last_out_content: "Conseguiu fazer?", last_out_at: minutesAgo(31), last_inbound_at: minutesAgo(42),
      idle_follow_up: { anchorAt: minutesAgo(41).toISOString(), sent: 1, lastAt: minutesAgo(31).toISOString(), kind: "procedure" },
    })]);
    mocks.queryRaw.mockResolvedValueOnce([{ createdAt: NOW }]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
    expect(mocks.send.mock.calls[0][0].text).toBe("Sigo por aqui se precisar.");
    expect(JSON.parse(String(mocks.executeRaw.mock.calls.at(-1)![2]))).toMatchObject({ sent: 2 });
  });
});

describe("lembrete escrito pelo agente", () => {
  beforeEach(() => {
    claimed.clear();
    vi.clearAllMocks();
    mocks.send.mockResolvedValue({ sent: true });
  });
  const config = { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, closeAfter: 120, followUps: [{ after: 10, mode: "generated" }] } };

  it("sai o texto escrito a partir da conversa", async () => {
    mocks.queryRaw.mockResolvedValueOnce([row({ simple_config: config, has_state: true, last_out_content: "Qual é o número do pedido?", last_out_at: minutesAgo(15), last_inbound_at: minutesAgo(16) })]);
    mocks.queryRaw.mockResolvedValueOnce([{ direction: "in", content: "meu pedido não chegou" }, { direction: "out", content: "Qual é o número do pedido?" }]);
    mocks.queryRaw.mockResolvedValueOnce([{ createdAt: NOW }]);
    mocks.generate.mockResolvedValueOnce({ text: "Conseguiu achar o número do pedido? Com ele eu verifico para você." });
    await processIdleV2(NOW);
    expect(mocks.send.mock.calls[0][0].text).toBe("Conseguiu achar o número do pedido? Com ele eu verifico para você.");
    expect(String(mocks.generate.mock.calls[0][0].messages)).not.toBe("");
  });

  it("texto com número (dado sem conferência) ou falha: sai o texto conforme a última mensagem", async () => {
    mocks.queryRaw.mockResolvedValueOnce([row({ simple_config: config, has_state: true, last_out_content: "Qual é o número do pedido?", last_out_at: minutesAgo(15), last_inbound_at: minutesAgo(16) })]);
    mocks.queryRaw.mockResolvedValueOnce([{ direction: "out", content: "Qual é o número do pedido?" }]);
    mocks.queryRaw.mockResolvedValueOnce([{ createdAt: NOW }]);
    mocks.generate.mockResolvedValueOnce({ text: "O prazo vence dia 15, conseguiu?" });
    await processIdleV2(NOW);
    expect(mocks.send.mock.calls[0][0].text).toContain("Ainda está por aí?");
  });
});

/**
 * Lembrete em loop (10–12/11): o motor não reconhecia o próprio lembrete e
 * recomeçava a contagem a partir dele — "Ainda está aí?" a cada 16 min por
 * até 23 h, sem nunca chegar ao encerramento. Acontecia quando a conversa não
 * tinha estado gravado (o registro do lembrete não é salvo) ou quando o
 * registro não batia com a hora da mensagem enviada.
 */
describe("lembrete não pode virar loop", () => {
  beforeEach(() => {
    claimed.clear();
    vi.clearAllMocks();
    mocks.send.mockResolvedValue({ sent: true });
  });
  const LEMBRETE = "Ainda está aí? 😊 Me conta o que você precisa que eu já te direciono.";
  const config = {
    name: "Agente", tone: "Objetivo", autonomyMode: "auto",
    inactivity: {
      enabled: true, closeAfter: 30,
      followUps: [{ after: 15, mode: "by_reply", questionMessage: LEMBRETE, procedureMessage: "Conseguiu seguir o passo a passo?" }],
    },
  };

  it("sem estado gravado: reconhece o lembrete 'depois de uma pergunta' pelo texto e encerra no prazo", async () => {
    mocks.queryRaw.mockResolvedValueOnce([row({
      simple_config: config, has_state: false,
      last_out_content: LEMBRETE, last_out_at: minutesAgo(16), last_inbound_at: minutesAgo(33),
    })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
  });

  it("registro gravado com hora que não bate (mensagem saiu depois): vale pelo texto do lembrete", async () => {
    mocks.queryRaw.mockResolvedValueOnce([row({
      simple_config: config, has_state: true,
      last_out_content: LEMBRETE, last_out_at: minutesAgo(16), last_inbound_at: minutesAgo(33),
      idle_follow_up: { anchorAt: minutesAgo(32).toISOString(), sent: 1, lastAt: minutesAgo(17).toISOString(), kind: "question", text: LEMBRETE },
    })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("texto irreconhecível (lembrete escrito pelo agente ou em balões): o agente já falou sozinho há 15+ min → não manda outro, encerra", async () => {
    mocks.queryRaw.mockResolvedValueOnce([row({
      simple_config: config, has_state: false,
      last_out_content: "Conseguiu achar o boleto?", last_out_at: minutesAgo(16), last_inbound_at: minutesAgo(33),
      first_out_since_inbound: minutesAgo(32),
    })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("mesmo texto num atendimento novo (cliente escreveu depois do registro antigo): não usa o registro velho", async () => {
    mocks.queryRaw.mockResolvedValueOnce([row({
      simple_config: config, has_state: true,
      last_out_content: "Qual é o seu curso?", last_out_at: minutesAgo(16), last_inbound_at: minutesAgo(17),
      first_out_since_inbound: minutesAgo(16),
      idle_follow_up: { anchorAt: minutesAgo(600).toISOString(), sent: 1, lastAt: minutesAgo(585).toISOString(), kind: "question", text: LEMBRETE },
    })]);
    mocks.queryRaw.mockResolvedValueOnce([{ createdAt: NOW }]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
    expect(mocks.send.mock.calls[0][0].text).toBe(LEMBRETE);
    expect(JSON.parse(String(mocks.executeRaw.mock.calls.at(-1)![2]))).toMatchObject({ sent: 1, text: LEMBRETE, anchorAt: minutesAgo(16).toISOString() });
  });

  it("caso normal continua igual: agente perguntou há 16 min e ninguém respondeu → primeiro lembrete", async () => {
    mocks.queryRaw.mockResolvedValueOnce([row({
      simple_config: config, has_state: true,
      last_out_content: "Qual é o seu curso?", last_out_at: minutesAgo(16), last_inbound_at: minutesAgo(17),
      first_out_since_inbound: minutesAgo(16),
    })]);
    mocks.queryRaw.mockResolvedValueOnce([{ createdAt: NOW }]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
    expect(mocks.send.mock.calls[0][0].text).toBe(LEMBRETE);
  });
});

describe("convivência com a agenda (retomada agendada e follow-up por etapa)", () => {
  const withTable = (rows: unknown[]) =>
    mocks.queryRaw.mockImplementation(async (sql: string) => (sql.includes("to_regclass") ? [{ ok: true }] : rows));

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.send.mockResolvedValue({ sent: true });
    const { resetAgendaTableCheckForTest } = await import("../agenda-worker");
    resetAgendaTableCheckForTest();
  });

  it("retomada agendada aberta: sem lembrete", async () => {
    withTable([row({ agenda_open: true })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("última mensagem saiu da agenda: sem lembrete; no prazo, encerra sem mensagem", async () => {
    const config = { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 60, closeMessage: "Vou encerrar por aqui." } };
    withTable([row({ simple_config: config, last_out_is_agenda: true, last_out_at: minutesAgo(45) })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.send).not.toHaveBeenCalled();

    vi.clearAllMocks();
    withTable([row({ simple_config: config, last_out_is_agenda: true, last_out_at: minutesAgo(61), last_inbound_at: minutesAgo(70) })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).toHaveBeenCalledTimes(1);
  });

  it("régua de follow-up para a etapa do negócio: substitui os lembretes", async () => {
    const config = {
      name: "Agente", tone: "Objetivo", autonomyMode: "auto",
      inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 1440 },
      followUpSequences: [{ id: "seq-1", name: "Inscrição", dealStages: ["st-insc"], steps: [{ after: 120 }] }],
    };
    mocks.queryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes("to_regclass")) return [{ ok: true }];
      if (sql.includes(`d."stageId" AS stage_id`)) return [{ stage_id: "st-insc", stage_name: "Inscrição", pipeline_name: "Funil", status: "OPEN" }];
      return [row({ simple_config: config })];
    });
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("régua de outra etapa: o lembrete de sempre sai", async () => {
    const config = {
      name: "Agente", tone: "Objetivo", autonomyMode: "auto",
      inactivity: { enabled: true, nudgeAfter: 30, closeAfter: 1440 },
      followUpSequences: [{ id: "seq-1", name: "Inscrição", dealStages: ["st-insc"], steps: [{ after: 120 }] }],
    };
    mocks.queryRaw.mockImplementation(async (sql: string) => {
      if (sql.includes("to_regclass")) return [{ ok: true }];
      if (sql.includes(`d."stageId" AS stage_id`)) return [{ stage_id: "st-outra", stage_name: "Outra", pipeline_name: "Funil", status: "OPEN" }];
      if (sql.includes(`SELECT m."createdAt" FROM "messages"`)) return [{ createdAt: NOW }];
      return [row({ simple_config: config })];
    });
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
  });
});

describe("passada de inatividade — kill switch de envio proativo (E0.1)", () => {
  beforeEach(() => {
    claimed.clear();
    vi.clearAllMocks();
    mocks.killSwitch = null;
    mocks.send.mockResolvedValue({ sent: true });
  });

  it("acionado: lembrete não sai, progresso não é gravado, nada é encerrado", async () => {
    mocks.killSwitch = "true";
    mocks.queryRaw.mockResolvedValue([row()]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).not.toHaveBeenCalled();
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it("acionado: encerramento com mensagem por prazo fica retido (nem mensagem, nem fechamento)", async () => {
    mocks.killSwitch = "true";
    const config = { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, nudgeAfter: 0, closeAfter: 30, closeMessage: "Vou encerrar por aqui." } };
    mocks.queryRaw.mockResolvedValue([row({ simple_config: config, last_out_at: minutesAgo(40), last_inbound_at: minutesAgo(41) })]);
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.closeState).not.toHaveBeenCalled();
  });

  it("leitura falha: retém (falha fechada)", async () => {
    mocks.settingFindFirst.mockRejectedValueOnce(new Error("db down"));
    mocks.queryRaw.mockResolvedValue([row()]);
    await processIdleV2(NOW);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("pergunta pós-encerramento (fecha sem mensagem) não é envio: segue mesmo acionado", async () => {
    mocks.killSwitch = "true";
    const config = { name: "Agente", tone: "Objetivo", autonomyMode: "auto", inactivity: { enabled: true, closeAfter: 30 } };
    mocks.queryRaw.mockResolvedValue([row({ simple_config: config, post_close_asked: true, last_out_at: minutesAgo(40), last_inbound_at: minutesAgo(41) })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 1 });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("acionado no meio do envio: não conta lembrete nem grava progresso", async () => {
    const { ProactiveSendHeldError } = await import("@/lib/proactive-send-guard");
    mocks.send.mockRejectedValueOnce(new ProactiveSendHeldError("inactivity", "stopped"));
    mocks.queryRaw.mockResolvedValue([row()]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it("o envio roda no escopo proativo \"inactivity\"; liberado, o lembrete sai", async () => {
    const { currentProactiveSendScope } = await import("@/lib/proactive-send-guard");
    let seen: unknown = null;
    mocks.send.mockImplementationOnce(async () => {
      seen = currentProactiveSendScope();
      return { sent: true };
    });
    mocks.queryRaw.mockResolvedValue([row()]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
    expect(seen).toEqual({ origin: "inactivity", organizationId: "org-1" });
  });
});

describe("passada de inatividade — validade do lembrete (E0.1, ajuste do dono)", () => {
  beforeEach(() => {
    claimed.clear();
    vi.clearAllMocks();
    mocks.killSwitch = null;
    mocks.send.mockResolvedValue({ sent: true });
  });

  it("lembrete cujo horário passou da validade da org (2 h) não sai atrasado", async () => {
    mocks.settingFindFirst.mockImplementation(async (a: Record<string, unknown>) =>
      (a as { where: { key: string } }).where.key === "proactive.holdMaxHours" ? { value: "2" } : null,
    );
    // Âncora há 5 h, lembrete aos 30 min: venceu há 4 h 30.
    mocks.queryRaw.mockResolvedValue([row({ last_out_at: minutesAgo(300), last_inbound_at: minutesAgo(310) })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 0, closed: 0 });
    expect(mocks.send).not.toHaveBeenCalled();
    mocks.settingFindFirst.mockImplementation(async () => null);
  });

  it("dentro da validade padrão (24 h): sai", async () => {
    mocks.queryRaw.mockResolvedValue([row({ last_out_at: minutesAgo(300), last_inbound_at: minutesAgo(310) })]);
    expect(await processIdleV2(NOW)).toEqual({ nudged: 1, closed: 0 });
  });
});
