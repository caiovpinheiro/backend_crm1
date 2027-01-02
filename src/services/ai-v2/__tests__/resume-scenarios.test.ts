/**
 * Integração da retomada: só banco, modelo e envio são simulados. Leitura dos
 * fatos, ponto de parada, passo de automação, evento, agenda e redator são os
 * reais. Critérios A (caso 3.5), B (etapa externa) e L (cinco cenários).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Msg = Row & { direction: string; createdAt: Date };

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    world: {
      messages: [] as Array<Record<string, unknown>>,
      tags: [] as string[],
      notes: [] as Array<{ id: string; content: string; createdAt: Date }>,
      gateway: {} as Record<string, unknown>,
      rows: [] as Array<Record<string, unknown>>,
      agentConfig: {} as Record<string, unknown>,
    },
    finished: [] as Array<{ status: unknown; outcome: unknown }>,
    sendText: vi.fn(async (_a: Record<string, unknown>) => ({ sent: true })),
    task: vi.fn(async (_a: Record<string, unknown>) => ({ id: "task-1" })),
    generate: vi.fn(async (_a: Record<string, unknown>) => ({ text: "" })),
  };
});

vi.mock("@/lib/prisma", () => {
  const pick = (a: { where: Record<string, unknown>; orderBy?: { createdAt?: string } }) => {
    const w = a.where as { direction?: string; aiAgentUserId?: string; authorType?: string; referral?: unknown; createdAt?: { gt: Date } };
    if (w.referral) return [];
    const list = (h.world.messages as Msg[]).filter((m) =>
      (!w.direction || m.direction === w.direction)
      && (!w.aiAgentUserId || m.aiAgentUserId === w.aiAgentUserId)
      && (!w.authorType || m.authorType === w.authorType)
      && (!w.createdAt || m.createdAt > w.createdAt.gt));
    list.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
    return a.orderBy?.createdAt === "desc" ? list.reverse() : list;
  };
  const record = async () => ({ tags: h.world.tags.map((name) => ({ tag: { name } })), customFields: [] });
  return {
    prisma: {
      user: { findUnique: async () => ({ id: "ai-1", type: "AI", name: "Agente", aiAgentConfig: { id: "agent-1", active: true, archetype: null, enabledTools: [], simpleConfig: h.world.agentConfig } }) },
      conversation: {
        findFirst: async () => null,
        findUnique: async () => ({
          contactId: "ct-1", assignedTo: null, assignedToId: "ai-1", channel: "whatsapp", channelRef: { provider: "META_CLOUD_API" },
          lastInboundAt: pick({ where: { direction: "in" }, orderBy: { createdAt: "desc" } })[0]?.createdAt ?? null,
        }),
        updateMany: async () => ({ count: 1 }),
      },
      message: { findMany: async (a: never) => pick(a), findFirst: async (a: never) => pick(a)[0] ?? null },
      note: { findMany: async () => h.world.notes },
      contact: { findUnique: record },
      deal: { findUnique: async () => ({ ...(await record()), stageId: "st-1", stage: { name: "Etapa um" } }) },
      aISimpleConversationState: { findUnique: async () => ({ collectedVariables: { gateway: h.world.gateway } }) },
      activity: { findMany: async () => [] },
      aIV2ScheduledSend: {
        findMany: async () => [],
        findFirst: async (a: { where: { idempotencyKey?: string } }) =>
          (a.where.idempotencyKey ? h.world.rows.find((r) => r.idempotencyKey === a.where.idempotencyKey) ?? null : null),
        updateMany: async () => ({ count: 0 }),
        create: async (a: { data: Row }) => {
          h.world.rows.push({ ...a.data, createdAt: new Date() });
          return { id: a.data.id };
        },
      },
    },
  };
});
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: { findFirst: async () => null },
    $queryRawUnsafe: async (sql: string) => {
      const lastIn = (h.world.messages as Msg[]).filter((m) => m.direction === "in").at(-1)?.createdAt ?? null;
      const has = (part: string) => sql.includes(part);
      if (has("/* resume_agents */")) return [{ userId: "ai-1", organizationId: "org-1" }];
      if (has("/* resume_state */")) return [{ assigned_to_id: "ai-1", assigned_to_type: "AI", owner: "agente", vars: { gateway: h.world.gateway }, last_inbound_at: lastIn, queued: false, scheduled: false, open_question: false }];
      if (has("/* resume_anchor */")) return [];
      if (has("/* resume_")) return [];
      if (has("to_regclass")) return [{ ok: true }];
      if (has(`SELECT "userId", "organizationId", md5(`)) return [{ userId: "ai-1", organizationId: "org-1", sequences: "a" }];
      if (has("jsonb_typeof")) return [{ conversation_id: "conv-1", organization_id: "org-1", contact_id: "ct-1", agent_user_id: "ai-1", agent_config_id: "agent-1", simple_config: h.world.agentConfig, last_inbound_at: lastIn, last_out_id: "out-1", last_out_at: (h.world.messages as Msg[]).at(-1)!.createdAt, deal_id: "deal-1", deal_stage_id: "st-1", stage_name: null, pipeline_name: null }];
      if (has(`WHERE "status" = 'PENDING' AND "dueAt" <= $1`)) return h.world.rows.filter((r) => r.status === "PENDING");
      if (has(`FROM "ai_agent_configs"`)) return [{ active: true, simpleConfig: h.world.agentConfig, userId: "ai-1" }];
      if (has(`LEFT JOIN "channels" ch`)) return [{ status: "OPEN", assigned_to_id: "ai-1", assigned_to_type: "AI", last_inbound_at: lastIn, channel: "whatsapp", provider: "META_CLOUD_API", contact_name: "Pessoa", contact_phone: "0000000000" }];
      if (has(`FROM "deals" WHERE "id"`)) return [{ status: "OPEN", stageId: "st-1" }];
      if (has(`SELECT "id" FROM "messages"`)) return [{ id: "msg-new" }];
      return [];
    },
    $executeRawUnsafe: async (sql: string, ...p: unknown[]) => {
      if (sql.includes(`WHERE "id" = $1 AND "status" = 'SENDING'`) && sql.includes(`"outcome" = $3`)) h.finished.push({ status: p[1], outcome: p[2] });
      return 1;
    },
  },
}));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: object) => ({ ...d, organizationId: "org-1" }) }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/services/deals", () => ({ assignDealOwner: vi.fn(), propagateOwnerToContactAndChat: vi.fn(), createDealEvent: vi.fn(), logConversationAssigneeChanges: vi.fn() }));
vi.mock("@/services/distribution/deal-owner-scope", () => ({ assignConversationOnly: vi.fn(async () => null) }));
vi.mock("@/services/automation-triggers", () => ({ fireTrigger: vi.fn(async () => undefined), notifyDealStageChanged: vi.fn() }));
vi.mock("@/services/ai/turn-manager", () => ({ enqueueTurnForUnansweredInbound: async () => null }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "chave-de-teste" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: h.generate }));
vi.mock("../agent-task", () => ({ createAgentTask: h.task }));
vi.mock("../actions", () => ({ sendV2TextMessage: h.sendText, sendV2WhatsappTemplate: vi.fn(), v2HumanBehavior: () => ({ simulateTyping: false }) }));
vi.mock("../log", () => ({ logV2Turn: async () => undefined }));
vi.mock("../state", () => ({ upsertV2ConversationState: async () => ({}) }));

import { blankPreset } from "@/lib/ai-v2/config";
import { executeStep } from "@/services/automation-executor";
import { planFollowUpsV2, processAgendaV2, resetAgendaPlanStateForTest, resetAgendaTableCheckForTest } from "../agenda-worker";

const NOW = new Date("2026-11-25T18:00:00.000Z");
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);

const RETURNED = "O serviço externo devolveu o pedido para ajuste.";
const RELEASED = "A etapa externa está liberada e a pessoa ainda não iniciou.";
const CONFIG = {
  ...blankPreset(),
  autonomyMode: "auto",
  scheduling: { enabled: true, maxDaysAhead: 7 },
  followUpSequences: [{ id: "seq-1", name: "Sem resposta", dealStages: ["st-1"], steps: [{ after: 10, mode: "generated" }] }],
  resume: {
    enabled: true,
    notePrefixes: ["Retorno:"],
    signals: [
      { id: "done", tag: "etapa-aprovada", meaning: "A etapa externa foi aprovada.", followUp: "hold" },
      { id: "released", tag: "etapa-liberada", meaning: RELEASED, followUp: "allow" },
      { id: "returned", tag: "etapa-devolvida", meaning: RETURNED, followUp: "allow" },
    ],
  },
};

let n = 0;
const message = (hoursAgo: number, over: Row): Row => ({
  id: `m-${++n}`, content: "", messageType: "text", aiAgentUserId: null, senderName: null, productId: null, flowToken: null, replyToId: null, createdAt: ago(hoursAgo), ...over,
});
const person = (at: number, content: string, over: Row = {}) => message(at, { direction: "in", content, authorType: "human", ...over });
const agent = (at: number, content: string, over: Row = {}) => message(at, { direction: "out", content, authorType: "bot", aiAgentUserId: "ai-1", ...over });

const followUpRow = (): Row => ({
  id: "row-1", organizationId: "org-1", conversationId: "conv-1", contactId: "ct-1", agentId: "agent-1", agentUserId: "ai-1",
  kind: "followup", sequenceId: "seq-1", stepIndex: 0, anchorMessageId: "out-1", anchorAt: ago(2), dealId: "deal-1", dealStageIdAtCreate: "st-1",
  status: "PENDING", dueAt: NOW, reason: null, resumeContext: null, createdAt: ago(1),
});

/** Bloco de fatos que chegou ao redator (o modelo simulado não decide nada sobre ele). */
const writerInput = () => String((h.generate.mock.calls[0]![0] as { messages: Array<{ content: string }> }).messages[0]!.content);
const factsBlock = () => writerInput().split("\n\nOrientação do negócio:")[0]!.split("\n\nObjetivo do atendimento:")[0]!.split("\n\nTom do atendente:")[0]!.split("\n\nConversa:")[0]!;
const writer = (mensagem: (input: string) => string) =>
  h.generate.mockImplementation(async (a: Row) => ({
    text: String(a.system).startsWith("Você confere")
      ? "OK"
      : JSON.stringify({ enviar: true, motivo: "há algo novo", mensagem: mensagem(String((a.messages as Array<{ content: string }>)[0]!.content)) }),
  }));

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.clearAllMocks();
  resetAgendaTableCheckForTest();
  resetAgendaPlanStateForTest();
  Object.assign(h.world, { messages: [], tags: [], notes: [], gateway: {}, rows: [], agentConfig: CONFIG });
  h.finished.length = 0;
  writer(() => "Posso te explicar como seguir daqui?");
});
afterEach(() => vi.useRealTimers());

const SCENARIOS: Array<{ name: string; code: string; fact: string; arrange: () => void }> = [
  {
    name: "parou depois da oferta", code: "offer_seen", fact: "Ofertas já enviadas",
    arrange: () => { h.world.messages = [person(3, "quero conhecer a opção"), agent(2.5, "Opção A disponível.", { productId: "p-1" }), person(2.4, "vi aqui"), agent(2, "Fico à disposição.")]; },
  },
  {
    name: "nunca respondeu", code: "no_engagement", fact: "ainda não respondeu a nenhuma mensagem",
    arrange: () => { h.world.messages = [person(3, "Quero", { messageType: "interactive" }), agent(2, "Como posso ajudar?")]; },
  },
  {
    name: "formulário pendente", code: "form_pending", fact: "Formulário enviado há 2 h, sem resposta",
    arrange: () => { h.world.messages = [person(3, "oi"), agent(2.5, "Posso enviar?"), person(2.2, "pode mandar"), agent(2, "Segue o formulário.", { flowToken: "f-1" })]; },
  },
  {
    name: "parou antes da oferta", code: "interest_no_offer", fact: "critério dito pela pessoa «atendimento à distância»",
    arrange: () => {
      h.world.messages = [person(3, "oi"), agent(2.5, "Olá, o que procura?"), person(2.2, "atendimento à distância"), agent(2, "Entendi.")];
      h.world.gateway = { read: { criterio: "atendimento à distância" } };
    },
  },
  {
    name: "etapa externa pendente", code: "external_signal", fact: RELEASED,
    arrange: () => { h.world.messages = [person(3, "oi"), agent(2.5, "Posso liberar?"), person(2.2, "ok"), agent(2, "Liberei o acesso.")]; h.world.tags = ["etapa-liberada"]; },
  },
];

describe("L cinco cenários chegam ao redator com pontos de parada distintos", () => {
  it("código e fatos diferentes no texto entregue ao modelo", async () => {
    const blocks: string[] = [];
    for (const s of SCENARIOS) {
      h.generate.mockClear();
      resetAgendaTableCheckForTest();
      Object.assign(h.world, { messages: [], tags: [], notes: [], gateway: {}, rows: [followUpRow()] });
      s.arrange();
      await processAgendaV2(NOW);
      expect(h.generate, s.name).toHaveBeenCalled();
      const block = factsBlock();
      expect(block, s.name).toContain(`(${s.code}).`);
      expect(block, s.name).toContain(s.fact);
      blocks.push(block);
    }
    expect(h.sendText).toHaveBeenCalledTimes(SCENARIOS.length);
    // Cada fato marcante aparece só no bloco do próprio cenário.
    SCENARIOS.forEach((s, i) => expect(blocks.filter((b) => b.includes(s.fact)), s.name).toEqual([blocks[i]]));
  });
});

describe("A caso 3.5: do sinal devolvido à mensagem", () => {
  const NOTE = "Retorno: falta anexar o comprovante.";
  const arrange = () => {
    h.world.messages = [person(3, "já enviei o formulário"), agent(2, "Recebido, agora é só aguardar.")];
    h.world.tags = ["etapa-devolvida"];
    h.world.notes = [{ id: "note-1", content: NOTE, createdAt: ago(0.1) }];
  };
  const transfer = () => executeStep(
    "transfer_to_ai_agent",
    { agentUserId: "ai-1", ownership: "conversation_only", replyNow: true, resumeIfIdle: true, resumeReason: "Pedido devolvido pelo serviço externo", __stepId: "step-1" },
    {
      automationId: "auto-1", automationName: "Fluxo", contactId: "ct-1", dealId: "deal-1", event: "tag_added", data: {}, contact: null, deal: null,
      conversation: { id: "conv-1", assignedToId: null }, contactTagIds: [], contactTagNames: [], dealTagIds: [], dealTagNames: [],
      contactCustomFields: {}, dealCustomFields: {}, depth: 0,
    } as unknown as Parameters<typeof executeStep>[2],
  );

  it("sinal, nota, passo de automação, linha event, disparo e mensagem só com o que está nos fatos", async () => {
    arrange();
    await transfer();
    expect(h.world.rows).toHaveLength(1);
    expect(h.world.rows[0]).toMatchObject({ kind: "event", status: "PENDING", reason: "Pedido devolvido pelo serviço externo", idempotencyKey: "evt:conv-1:step-1:note-1" });
    // O modelo simulado só repete o registro que recebeu.
    writer((input) => `Precisamos de um ajuste: ${/Registro sobre o sinal: Retorno: (.+)/.exec(input)![1]}`);
    await processAgendaV2(new Date());
    const input = writerInput();
    expect(input).toContain(RETURNED);
    expect(input).toContain(NOTE);
    expect(input).toContain("Motivo da retomada: Pedido devolvido pelo serviço externo");
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(h.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: "Precisamos de um ajuste: falta anexar o comprovante." }));
    expect(h.finished.at(-1)).toMatchObject({ status: "SENT" });
    expect(h.task).not.toHaveBeenCalled();
  });

  it("redator falha: tarefa para a equipe, nunca silêncio", async () => {
    arrange();
    await transfer();
    h.generate.mockImplementation(async () => { throw new Error("modelo fora do ar"); });
    await processAgendaV2(new Date());
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.finished.at(-1)).toMatchObject({ outcome: "writer_failed" });
    expect(h.task).toHaveBeenCalledTimes(1);
    expect(h.task).toHaveBeenCalledWith(expect.objectContaining({ contactId: "ct-1", content: expect.stringContaining("Pedido devolvido") }));
  });
});

describe("B etapa externa acompanhada pelo estado", () => {
  const arrange = (tag: string) => {
    h.world.messages = [person(3, "ok"), agent(2, "Combinado.")];
    h.world.tags = [tag];
  };

  it("aprovado (hold): não planeja e o passo já pendente não sai", async () => {
    arrange("etapa-aprovada");
    expect(await planFollowUpsV2(NOW)).toBe(0);
    h.world.rows = [followUpRow()];
    await processAgendaV2(NOW);
    expect(h.generate).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.finished.at(-1)).toMatchObject({ status: "CANCELLED", outcome: "signal_hold" });
  });

  it("liberado e não iniciado (allow): planeja e sai com o contexto próprio", async () => {
    arrange("etapa-liberada");
    expect(await planFollowUpsV2(NOW)).toBe(1);
    h.world.rows = [followUpRow()];
    await processAgendaV2(NOW);
    expect(factsBlock()).toContain(`Sinal atual do negócio: ${RELEASED}`);
    expect(factsBlock()).not.toContain(RETURNED);
    expect(h.sendText).toHaveBeenCalledTimes(1);
  });
});
