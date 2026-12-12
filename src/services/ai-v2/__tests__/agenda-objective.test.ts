import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Objetivo da missão no follow-up da agenda (parte 2). Mesmo molde do caso 1 da
 * auditoria (worker real da agenda, banco e envio simulados, nada vai ao
 * WhatsApp). T-1D invertido e controle, T-1E/1F com objetivo, pré-envio,
 * modo sombra, janela, teto, desconhecido, repetição do job e privacidade do registro.
 */

type Db = {
  config: Record<string, unknown>;
  conv: Record<string, unknown> | null;
  state: Record<string, unknown> | null;
  inbound: Array<{ content: string; createdAt: Date }>;
  human: number;
  deal: Record<string, unknown> | null;
  sent24h: number;
  due: Array<Record<string, unknown>>;
  /** Valor do campo do negócio por leitura (a última se repete): simula o fato mudando durante a escrita. */
  fieldReads: Array<string | null>;
  tags: string[];
  totals: { sent: number; first: Date | null };
  automationAt: Date | null;
  /** A leitura do estado de entrega do áudio falha. */
  voiceReadFails?: boolean;
};

const mocks = vi.hoisted(() => ({
  db: {} as Db,
  claims: new Map<string, number>(),
  exec: [] as Array<{ sql: string; params: unknown[] }>,
  queries: [] as string[],
  sendText: vi.fn(async (_a: Record<string, unknown>) => ({ sent: true } as { sent: boolean; reason?: string })),
  sendTemplate: vi.fn(async (_a: Record<string, unknown>) => ({ ok: true, externalId: "wamid", messageId: "msg-tpl" } as Record<string, unknown>)),
  logTurn: vi.fn(async (_a: Record<string, unknown>) => undefined),
}));

function queryRaw(sql: string): unknown[] {
  mocks.queries.push(sql.replace(/\s+/g, " ").trim());
  const d = mocks.db;
  if (sql.includes("to_regclass")) return [{ ok: true }];
  if (d.voiceReadFails && sql.includes(`'voiceDelivery'->>'since'`)) throw new Error("banco fora");
  if (sql.includes(`FROM "deal_custom_field_values"`)) {
    const v = d.fieldReads.length > 1 ? d.fieldReads.shift()! : d.fieldReads[0];
    return v === null || v === undefined ? [] : [{ customFieldId: "cf_prova", value: v }];
  }
  if (sql.includes(`FROM "tags_on_deals"`)) return d.tags.flatMap((t) => [{ id: `id-${t}`, name: t }]);
  if (sql.includes(`FROM "deals" d WHERE d."id"`)) return d.deal ? [{ status: (d.deal as { status: string }).status, stageId: (d.deal as { stageId: string }).stageId }] : [];
  if (sql.includes(`FILTER (WHERE "status" = 'SENT'`)) return [d.totals];
  if (sql.includes(`MAX(m."createdAt") AS "at"`)) return [{ at: d.automationAt }];
  if (sql.includes("jsonb_typeof")) return [];
  if (sql.includes(`WHERE "status" = 'PENDING' AND "dueAt" <= $1`)) return d.due;
  if (sql.includes(`SELECT "active", "simpleConfig", "userId"`)) return [{ active: true, simpleConfig: d.config, userId: "ai-1" }];
  if (sql.includes(`SELECT "simpleConfig" FROM "ai_agent_configs"`)) return [{ simpleConfig: d.config }];
  if (sql.includes(`LEFT JOIN "channels" ch`)) return d.conv ? [d.conv] : [];
  if (sql.includes(`FROM "ai_simple_conversation_states"`)) return d.state ? [d.state] : [];
  if (sql.includes(`m."direction" = 'in'`)) return d.inbound;
  if (sql.includes(`"authorType" = 'human'`)) return [{ n: d.human }];
  if (sql.includes(`"aiAgentUserId" IS NULL`)) return [{ n: 0 }];
  if (sql.includes(`FROM "deals" WHERE "id"`)) return d.deal ? [d.deal] : [];
  if (sql.includes(`COUNT(*)::int AS n FROM "ai_v2_scheduled_sends"`)) return [{ n: d.sent24h }];
  if (sql.includes(`FROM "whatsapp_template_configs"`)) return [];
  if (sql.includes(`SELECT "id" FROM "messages"`)) return [{ id: "msg-new" }];
  return [];
}

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    // Bloqueio de contato (consulta de proactive-send-guard no #421): aqui só se lê um registro ativo; "sem bloqueio" = nenhum. Declarado no teste, sem depender de arquivo de outra frente.
    contactProactiveOptOut: { findFirst: async () => null },
    organizationSetting: { findFirst: async () => null },
    $queryRawUnsafe: vi.fn(async (sql: string) => queryRaw(sql)),
    $executeRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => {
      mocks.exec.push({ sql, params });
      if (sql.includes(`SET "status" = 'SENDING'`)) {
        const id = String(params[0]);
        const n = mocks.claims.get(id) ?? 0;
        mocks.claims.set(id, n + 1);
        return n === 0 ? 1 : 0;
      }
      return 1;
    }),
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { updateMany: vi.fn(async () => ({ count: 1 })) } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_org: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => null }));
vi.mock("@/services/ai/phone-allowlist", () => ({
  normalizePhoneDigits: (p: string) => p.replace(/\D/g, ""),
  phoneMatchesAllowlist: (phone: string, set: Set<string>) => set.has(phone.replace(/\D/g, "")),
}));
vi.mock("../agent-task", () => ({ createAgentTask: vi.fn(async () => ({ id: "act-1" })) }));
vi.mock("../actions", () => ({
  sendV2TextMessage: mocks.sendText,
  sendV2WhatsappTemplate: mocks.sendTemplate,
  v2HumanBehavior: () => ({ simulateTyping: false }),
}));
vi.mock("../log", () => ({ logV2Turn: mocks.logTurn }));
vi.mock("../state", () => ({ upsertV2ConversationState: vi.fn(async () => ({})) }));
vi.mock("../handoff", () => ({ simpleHandoff: vi.fn(async () => ({ ok: true })), leadsHandoffOption: () => undefined }));

import { processAgendaV2, resetAgendaTableCheckForTest } from "../agenda-worker";
import { resetObjectiveDecisionsTableCheckForTest } from "../objective-decisions";

const NOW = new Date("2026-11-25T18:00:00.000Z");
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const STEP_TEXT = "Oi @firstName! Falta só a prova para seguir com a sua matrícula. Faça a prova pelo link que te enviei.";
const OBJECTIVE = {
  id: "prova_pendente",
  description: "Candidato conclui a prova",
  completionFact: [{ ref: { source: "deal_field", key: "cf_prova" }, operator: "in", value: ["aprovado", "reprovado"] }],
  pendingFact: [{ ref: { source: "deal_field", key: "cf_prova" }, operator: "in", value: ["liberada", "aberta"] }],
  followupCondition: { maxFollowups: 3 },
  sendEnabled: true,
};
const SEQ = { id: "seq-prova", name: "Lembrete da prova", dealStages: ["st-prova-pendente"], steps: [{ after: 60, mode: "fixed", message: STEP_TEXT }] };
const CONFIG = { name: "Comercial", tone: "Consultivo", autonomyMode: "auto", followUpSequences: [SEQ] };
const CONFIG_OBJ = (over: Record<string, unknown> = {}, objOver: Record<string, unknown> = {}) => ({
  ...CONFIG,
  objectives: [{ ...OBJECTIVE, ...objOver }],
  followUpSequences: [{ ...SEQ, objectiveId: "prova_pendente" }],
  ...over,
});

const dueRow = () => ({
  id: "row-prova-1", organizationId: "org-1", conversationId: "conv-1", contactId: "ct-1", agentId: "agent-1", agentUserId: "ai-1",
  kind: "followup", sequenceId: "seq-prova", stepIndex: 0, anchorMessageId: "m-1", anchorAt: ago(3 * HOUR), dealId: "deal-1",
  dealStageIdAtCreate: "st-prova-pendente", dueAt: NOW, reason: null, resumeContext: null, createdAt: ago(2 * HOUR), lastError: null,
});

function setDb(over: Partial<Db> = {}) {
  mocks.db = {
    config: CONFIG,
    conv: { status: "OPEN", assigned_to_id: "ai-1", last_inbound_at: ago(3 * HOUR), channel: "whatsapp", provider: "META_CLOUD_API", contact_name: "Ana Exemplo", contact_phone: "5500000000001" },
    state: { owner: "agente", stage: "active", closeReason: null },
    inbound: [],
    human: 0,
    // A prova foi concluída fora da conversa; o negócio segue na mesma etapa (caso 1D da auditoria).
    deal: { status: "OPEN", stageId: "st-prova-pendente" },
    sent24h: 0,
    due: [dueRow()],
    fieldReads: ["aprovado"],
    tags: [],
    totals: { sent: 0, first: ago(2 * HOUR) },
    automationAt: null,
    ...over,
  };
}

const finish = () => {
  const f = mocks.exec.filter((e) => e.sql.includes(`WHERE "id" = $1 AND "status" = 'SENDING'`) && e.sql.includes(`"outcome" = $3`)).at(-1);
  return f ? { status: f.params[1], outcome: f.params[2] } : null;
};
const records = () => mocks.exec.filter((e) => e.sql.includes(`INSERT INTO "ai_v2_objective_decisions"`));
// ordem dos parâmetros do INSERT: 7 = kind, 9 = decision, 10 = reason, 16 = entryPoint, 20 = shadow
const rec = (e: { params: unknown[] }) => ({ kind: e.params[6], decision: e.params[8], reason: e.params[9], entryPoint: e.params[15], shadow: e.params[19] });

describe("Objetivo da missão na agenda", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.exec.length = 0;
    mocks.queries.length = 0;
    mocks.claims.clear();
    resetAgendaTableCheckForTest();
    resetObjectiveDecisionsTableCheckForTest();
    setDb();
  });

  it("ANTES (1D0, sem objetivo): a prova está concluída fora da conversa e o lembrete 'faça a prova' ainda sai", async () => {
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    expect(finish()).toMatchObject({ status: "SENT" });
    expect(records()).toHaveLength(0); // sem objetivo: nada novo é gravado
  });

  it("DEPOIS (1D invertido, com objetivo): o mesmo cenário cancela com objective_met, sem texto, e o registro não leva texto", async () => {
    setDb({ config: CONFIG_OBJ() });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finish()).toMatchObject({ status: "CANCELLED", outcome: "objective_met" });
    const cancel = records().map(rec).find((r) => r.kind === "objective_followup_decision");
    expect(cancel).toMatchObject({ decision: "cancel", reason: "objective_met", entryPoint: "agenda_gate", shadow: false });
    expect(records().map(rec).some((r) => r.kind === "completion_observed")).toBe(true);
    for (const r of records()) expect(JSON.stringify(r.params)).not.toMatch(/Falta só a prova|Ana|5500000000001|Exemplo/);
  });

  it("objetivo ainda pendente: o lembrete sai normalmente e o envio é conferido de novo antes de sair", async () => {
    setDb({ config: CONFIG_OBJ(), fieldReads: ["liberada"] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    expect(finish()).toMatchObject({ status: "SENT" });
    expect(records().map(rec).some((r) => r.decision === "send")).toBe(true);
  });

  it("pré-envio: o fato muda enquanto o texto é escrito → não sai, cancela objective_presend_changed", async () => {
    setDb({ config: CONFIG_OBJ(), fieldReads: ["liberada", "aprovado"] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finish()).toMatchObject({ status: "CANCELLED", outcome: "objective_presend_changed" });
  });

  it("1E com objetivo: cliente respondeu depois do passo → client_replied (a trava de antes continua)", async () => {
    setDb({ config: CONFIG_OBJ(), fieldReads: ["liberada"], inbound: [{ content: "terminei a prova", createdAt: ago(HOUR) }] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finish()).toMatchObject({ status: "CANCELLED", outcome: "client_replied" });
  });

  it("1F com objetivo: o negócio mudou de etapa → stage_changed", async () => {
    setDb({ config: CONFIG_OBJ(), fieldReads: ["liberada"], deal: { status: "OPEN", stageId: "st-prova-feita" } });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finish()).toMatchObject({ status: "CANCELLED", outcome: "stage_changed" });
  });

  it("modo sombra (padrão sendEnabled=false): decide, registra como sombra e NÃO envia", async () => {
    setDb({ config: CONFIG_OBJ({}, { sendEnabled: false }), fieldReads: ["liberada"] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finish()).toMatchObject({ status: "CANCELLED", outcome: "objective_send_disabled" });
    expect(records().map(rec).find((r) => r.reason === "send_disabled")).toMatchObject({ shadow: true });
  });

  it("desconhecido (campo vazio): hold segura e reagenda; política 'cancel' cancela; nada sai", async () => {
    setDb({ config: CONFIG_OBJ(), fieldReads: [null] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.exec.some((e) => e.sql.includes(`"status" = 'PENDING'`) && JSON.stringify(e.params).includes("objective_hold_since="))).toBe(true);
    mocks.exec.length = 0; mocks.claims.clear(); resetObjectiveDecisionsTableCheckForTest();
    setDb({ config: CONFIG_OBJ({}, { unknownPolicy: "cancel" }), fieldReads: [null] });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finish()).toMatchObject({ status: "CANCELLED", outcome: "objective_unknown" });
  });

  it("janela fechada e teto: cancelam com o motivo certo", async () => {
    setDb({ config: CONFIG_OBJ({}, { followupCondition: { windowDays: 1, maxFollowups: 3 } }), fieldReads: ["liberada"], totals: { sent: 0, first: ago(3 * 24 * HOUR) } });
    await processAgendaV2(NOW);
    expect(finish()).toMatchObject({ status: "CANCELLED", outcome: "objective_window_closed" });
    mocks.exec.length = 0; mocks.claims.clear();
    setDb({ config: CONFIG_OBJ(), fieldReads: ["liberada"], totals: { sent: 3, first: ago(2 * HOUR) } });
    await processAgendaV2(NOW);
    expect(finish()).toMatchObject({ status: "CANCELLED", outcome: "objective_cap" });
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it("automação (régua da inscrição) falou há pouco: o passo espera em vez de somar mensagem", async () => {
    setDb({ config: CONFIG_OBJ(), fieldReads: ["liberada"], automationAt: ago(10 * 60_000) });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finish()).toBeNull(); // não terminou: foi reagendado
  });

  it("estado do áudio ilegível (erro de leitura): na dúvida o passo espera, nada sai nem é cancelado", async () => {
    setDb({ config: CONFIG_OBJ(), fieldReads: ["liberada"], voiceReadFails: true });
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(finish()).toBeNull(); // reagendado, não terminou
    expect(mocks.exec.some((e) => e.sql.includes(`"status" = 'PENDING'`))).toBe(true);
  });

  it("repetição do job: a mesma linha processada duas vezes envia uma vez só", async () => {
    setDb({ config: CONFIG_OBJ(), fieldReads: ["liberada"] });
    await processAgendaV2(NOW);
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });
});
