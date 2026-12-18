import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Agenda × etiqueta de parar lida com a chave `ai.gateway` ligada: etiqueta gravada cancela como antes;
 * leitura que falha NÃO é pedido de parar (adia, não cancela, não envia); chave ausente não consulta etiqueta. Banco e envio simulados.
 */

type Db = {
  tableOk: boolean;
  config: Record<string, unknown>;
  conv: Record<string, unknown> | null;
  state: Record<string, unknown> | null;
  inbound: Array<{ content: string; createdAt: Date }>;
  human: number;
  automation?: number;
  deal: Record<string, unknown> | null;
  sent24h: number;
  templates: Array<Record<string, unknown>>;
  due: Array<Record<string, unknown>>;
};
const gw = vi.hoisted(() => ({ raw: null as string | null, tagCalls: 0, tag: (async () => 0) as () => Promise<number> }));

const mocks = vi.hoisted(() => ({
  // Kill switch de envio proativo (E0.1): null = chave ausente (liberado).
  killSwitch: null as string | null,
  settingFindFirst: vi.fn(async (_a: Record<string, unknown>) => null as { value: string } | null),
  db: {} as Db,
  claims: new Map<string, number>(),
  exec: [] as Array<{ sql: string; params: unknown[] }>,
  sendText: vi.fn(async (_a: Record<string, unknown>) => ({ sent: true } as { sent: boolean; reason?: string })),
  sendTemplate: vi.fn(async (_a: Record<string, unknown>) => ({ ok: true, externalId: "wamid", messageId: "msg-tpl" } as Record<string, unknown>)),
  logTurn: vi.fn(async (_a: Record<string, unknown>) => undefined),
  createActivity: vi.fn(async (_a: Record<string, unknown>) => ({ id: "act-1" })),
  convUpdateMany: vi.fn(async (_a: Record<string, unknown>) => ({ count: 1 })),
  upsertState: vi.fn(async (_a: Record<string, unknown>) => ({})),
  handoff: vi.fn(async (_a: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
}));

function queryRaw(sql: string): unknown[] {
  const d = mocks.db;
  if (sql.includes("to_regclass")) return [{ ok: d.tableOk }];
  if (sql.includes("jsonb_typeof")) return [];
  if (sql.includes(`WHERE "status" = 'PENDING' AND "dueAt" <= $1`)) return d.due;
  if (sql.includes(`SELECT "active", "simpleConfig", "userId"`)) return [{ active: true, simpleConfig: d.config, userId: "ai-1" }];
  if (sql.includes(`SELECT "simpleConfig" FROM "ai_agent_configs"`)) return [{ simpleConfig: d.config }];
  if (sql.includes(`LEFT JOIN "channels" ch`)) return d.conv ? [d.conv] : [];
  if (sql.includes(`FROM "ai_simple_conversation_states"`)) return d.state ? [d.state] : [];
  if (sql.includes(`m."direction" = 'in'`)) return d.inbound;
  if (sql.includes(`"authorType" = 'human'`)) return [{ n: d.human }];
  if (sql.includes(`"aiAgentUserId" IS NULL`)) return [{ n: d.automation ?? 0 }];
  if (sql.includes(`FROM "deals" WHERE "id"`)) return d.deal ? [d.deal] : [];
  if (sql.includes(`COUNT(*)::int AS n FROM "ai_v2_scheduled_sends"`)) return [{ n: d.sent24h }];
  if (sql.includes(`FROM "whatsapp_template_configs"`)) return d.templates;
  if (sql.includes(`SELECT "id" FROM "messages"`)) return [{ id: "msg-new" }];
  return [];
}

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: { findFirst: (a: Record<string, unknown>) => mocks.settingFindFirst(a).then((r) => r ?? (mocks.killSwitch === null ? null : { value: mocks.killSwitch })) },
    tagOnContact: { count: async () => { gw.tagCalls++; return gw.tag(); } },
    $queryRawUnsafe: vi.fn(async (sql: string) => queryRaw(sql)),
    $executeRawUnsafe: vi.fn(async (sql: string, ...params: unknown[]) => {
      mocks.exec.push({ sql, params });
      if (sql.includes(`SET "status" = 'SENDING'`)) {
        const id = String(params[0]);
        const n = mocks.claims.get(id) ?? 0;
        mocks.claims.set(id, n + 1);
        return n === 0 ? 1 : 0; // só a primeira passada recebe a linha
      }
      return 1;
    }),
  },
}));
vi.mock("@/lib/org-settings", async (orig) => ({ ...(await orig<object>()), getOrgSettingFor: async () => gw.raw }));
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { updateMany: mocks.convUpdateMany } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_org: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => null }));
vi.mock("@/services/ai/phone-allowlist", () => ({
  normalizePhoneDigits: (p: string) => p.replace(/\D/g, ""),
  phoneMatchesAllowlist: (phone: string, set: Set<string>) => set.has(phone.replace(/\D/g, "")),
}));
vi.mock("../agent-task", () => ({ createAgentTask: mocks.createActivity }));
vi.mock("../actions", () => ({
  sendV2TextMessage: mocks.sendText,
  sendV2WhatsappTemplate: mocks.sendTemplate,
  v2HumanBehavior: () => ({ simulateTyping: false }),
}));
vi.mock("../log", () => ({ logV2Turn: mocks.logTurn }));
vi.mock("../state", () => ({ upsertV2ConversationState: mocks.upsertState }));
vi.mock("../handoff", () => ({ simpleHandoff: mocks.handoff, leadsHandoffOption: () => undefined }));

import { failStaleSending, processAgendaV2, resetAgendaTableCheckForTest } from "../agenda-worker";

const NOW = new Date("2026-11-25T18:00:00.000Z");
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const CONFIG = {
  name: "Agente",
  tone: "Objetivo",
  autonomyMode: "auto",
  scheduling: { enabled: true, fallbackMessage: "Oi @firstName! Combinamos de retomar agora. Podemos continuar?" },
  autoSend: { templates: [{ name: "retomada_atendimento", variables: ["@firstName"] }] },
};

const dueRow = (over: Record<string, unknown> = {}) => ({
  id: "row-1",
  organizationId: "org-1",
  conversationId: "conv-1",
  contactId: "ct-1",
  agentId: "agent-1",
  agentUserId: "ai-1",
  kind: "scheduled",
  sequenceId: null,
  stepIndex: null,
  anchorMessageId: null,
  dealId: "deal-1",
  dealStageIdAtCreate: "st-1",
  dueAt: NOW,
  reason: "cliente pediu para falar amanhã",
  resumeContext: "dúvida sobre a inscrição",
  createdAt: ago(20 * HOUR),
  ...over,
});

function setDb(over: Partial<Db> = {}) {
  mocks.db = {
    tableOk: true,
    config: CONFIG,
    conv: { status: "OPEN", assigned_to_id: "ai-1", last_inbound_at: ago(21 * HOUR), channel: "whatsapp", provider: "META_CLOUD_API", contact_name: "Ana Souza", contact_phone: "5511999990000" },
    state: { owner: "agente", stage: "active", closeReason: null },
    inbound: [],
    human: 0,
    deal: { status: "OPEN", stageId: "st-1" },
    sent24h: 0,
    templates: [],
    due: [dueRow()],
    ...over,
  };
}

const finishCalls = () => mocks.exec.filter((e) => e.sql.includes(`WHERE "id" = $1 AND "status" = 'SENDING'`) && e.sql.includes(`"outcome" = $3`));
const lastFinish = () => {
  const f = finishCalls().at(-1);
  return f ? { status: f.params[1], outcome: f.params[2], sentVia: f.params[3], templateName: f.params[4], sentMessageId: f.params[5], lastError: f.params[6] } : null;
};

const rescheduled = () => mocks.exec.filter((e) => e.sql.includes(`SET "status" = 'PENDING', "dueAt" = $2`));
const ON = JSON.stringify({ enabled: true, agents: { "agent-1": { stopTag: "parar", allPhones: true } } });

describe("agenda × leitura da etiqueta de parar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.exec.length = 0;
    mocks.claims.clear();
    mocks.killSwitch = null;
    gw.raw = ON; gw.tagCalls = 0; gw.tag = async () => 0;
    resetAgendaTableCheckForTest();
    setDb();
  });

  it("(2a) leitura da etiqueta falha: nada é enviado, a linha volta a PENDING em 5 min e NÃO é cancelada", async () => {
    gw.tag = async () => { throw new Error("banco"); };
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(mocks.sendTemplate).not.toHaveBeenCalled();
    expect(lastFinish()).toBeNull();
    expect(rescheduled()).toHaveLength(1);
    expect((rescheduled()[0].params[1] as Date).getTime()).toBe(NOW.getTime() + 5 * 60_000);
  });
  it("(2a') na passada seguinte, com a leitura de volta, a retomada sai", async () => {
    gw.tag = async () => { throw new Error("banco"); };
    await processAgendaV2(NOW);
    mocks.exec.length = 0; mocks.claims.clear(); gw.tag = async () => 0;
    await processAgendaV2(NOW);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
  });
  it("(2c) etiqueta gravada: cancela como antes (opt_out) e não envia", async () => {
    gw.tag = async () => 1;
    await processAgendaV2(NOW);
    expect(mocks.sendText).not.toHaveBeenCalled();
    expect(lastFinish()).toMatchObject({ status: "CANCELLED", outcome: "opt_out" });
    expect(rescheduled()).toHaveLength(0);
  });
  it("(2d) chave ausente: nenhuma consulta de etiqueta e a retomada sai como antes", async () => {
    gw.raw = null;
    gw.tag = async () => { throw new Error("não devia ser consultada"); };
    await processAgendaV2(NOW);
    expect(gw.tagCalls).toBe(0);
    expect(mocks.sendText).toHaveBeenCalledTimes(1);
    expect(lastFinish()).toMatchObject({ status: "SENT" });
  });
  it("pedido de parar por texto na conversa: cancela sem consultar a etiqueta", async () => {
    setDb({ inbound: [{ content: "pare de mandar mensagem", createdAt: ago(5 * 24 * HOUR) }] });
    gw.tag = async () => { throw new Error("não devia ser consultada"); };
    await processAgendaV2(NOW);
    expect(gw.tagCalls).toBe(0);
    expect(lastFinish()).toMatchObject({ status: "CANCELLED", outcome: "opt_out" });
  });
});
