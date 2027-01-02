/**
 * Chave `resume` desligada: planejamento e despacho da agenda sobre um conjunto
 * sintético fixo, comparados com o resultado congelado aqui. Vale para a chave
 * ausente e para `enabled: false`. Se este teste quebrar, o comportamento de
 * quem não ligou a retomada mudou: não atualize o esperado sem decisão.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  exec: [] as Array<{ sql: string; params: unknown[] }>,
  sendText: vi.fn(async (_a: Record<string, unknown>) => ({ sent: true })),
  sendTemplate: vi.fn(async (_a: Record<string, unknown>) => ({ ok: true, messageId: "msg-tpl" })),
  logTurn: vi.fn(async (_a: Record<string, unknown>) => undefined),
  task: vi.fn(async (_a: Record<string, unknown>) => ({ id: "task-1" })),
  generate: vi.fn(async (_a: Record<string, unknown>) => ({ text: "Quer que eu continue por aqui?" })),
}));

const NOW = new Date("2026-11-25T18:00:00.000Z");
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);

/** Uma conversa por situação; `last` = horas desde a última mensagem da pessoa. */
const CASES: Record<string, { last: number; assigned: [string, string]; human: number; row: Row }> = {
  regua: { last: 3, assigned: ["ai-1", "AI"], human: 0, row: { kind: "followup", sequenceId: "seq-1", stepIndex: 0 } },
  retorno: { last: 3, assigned: ["ai-1", "AI"], human: 0, row: { kind: "scheduled", sequenceId: null, stepIndex: null, reason: "combinado de voltar", resumeContext: "sobre o material" } },
  equipe: { last: 3, assigned: ["u-9", "HUMAN"], human: 1, row: { kind: "followup", sequenceId: "seq-1", stepIndex: 0 } },
  responsavel: { last: 3, assigned: ["u-9", "HUMAN"], human: 0, row: { kind: "followup", sequenceId: "seq-1", stepIndex: 1 } },
  fora: { last: 30, assigned: ["ai-1", "AI"], human: 0, row: { kind: "followup", sequenceId: "seq-1", stepIndex: 0 } },
};
const NAMES = Object.keys(CASES);
const nameOf = (v: unknown) => String(v).replace(/^(conv|ct|row|deal)-/, "");

const dueRow = (name: string): Row => ({
  id: `row-${name}`, organizationId: "org-1", conversationId: `conv-${name}`, contactId: `ct-${name}`, agentId: "agent-1", agentUserId: "ai-1",
  anchorMessageId: "out-1", anchorAt: ago(2), dealId: `deal-${name}`, dealStageIdAtCreate: "st-1", dueAt: NOW, reason: null, resumeContext: null,
  createdAt: ago(1), lastError: null, ...CASES[name]!.row,
});

function query(sql: string, params: unknown[]): unknown[] {
  const has = (part: string) => sql.includes(part);
  const name = nameOf(params[0]);
  const c = CASES[name];
  if (has("to_regclass")) return [{ ok: true }];
  if (has(`SELECT "userId", "organizationId", md5(`)) return [{ userId: "ai-1", organizationId: "org-1", sequences: "a" }];
  if (has("/* resume_")) return [];
  if (has("jsonb_typeof(a.")) return NAMES.map((n) => ({
    conversation_id: `conv-${n}`, organization_id: "org-1", contact_id: `ct-${n}`, agent_user_id: "ai-1", agent_config_id: "agent-1", simple_config: h.config,
    last_inbound_at: ago(CASES[n]!.last), last_out_id: "out-1", last_out_at: ago(2), deal_id: `deal-${n}`, deal_stage_id: "st-1", stage_name: null, pipeline_name: null,
  }));
  if (has(`WHERE "status" = 'PENDING' AND "dueAt" <= $1`)) return NAMES.map(dueRow);
  if (has(`FROM "ai_agent_configs"`)) return [{ active: true, simpleConfig: h.config, userId: "ai-1" }];
  if (has(`LEFT JOIN "channels" ch`)) return [{ status: "OPEN", assigned_to_id: c!.assigned[0], assigned_to_type: c!.assigned[1], last_inbound_at: ago(c!.last), channel: "whatsapp", provider: "META_CLOUD_API", contact_name: "Pessoa Sintética", contact_phone: "0000000000" }];
  if (has(`"authorType" = 'human'`)) return [{ n: c!.human }];
  if (has(`FROM "deals" WHERE "id"`)) return [{ status: "OPEN", stageId: "st-1" }];
  if (has(`FROM "whatsapp_template_configs"`)) return [];
  if (has(`SELECT m."direction", m."content"`)) return [{ direction: "out", content: "Aqui está o material." }, { direction: "in", content: "quero conhecer o produto" }];
  if (has(`SELECT "id" FROM "messages"`)) return [{ id: "msg-new" }];
  if (has(`COUNT(*)::int AS n FROM "ai_v2_scheduled_sends"`)) return [{ n: 0 }];
  return [];
}

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organizationSetting: { findFirst: async () => null },
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => query(sql, params),
    $executeRawUnsafe: async (sql: string, ...params: unknown[]) => {
      h.exec.push({ sql, params });
      return 1;
    },
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: { updateMany: async () => ({ count: 1 }) } } }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({ withSystemContext: async (_o: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: async () => "chave-de-teste" }));
vi.mock("@/services/ai/provider", () => ({ generateWithTools: h.generate }));
vi.mock("../agent-task", () => ({ createAgentTask: h.task }));
vi.mock("../actions", () => ({ sendV2TextMessage: h.sendText, sendV2WhatsappTemplate: h.sendTemplate, v2HumanBehavior: () => ({ simulateTyping: false }) }));
vi.mock("../log", () => ({ logV2Turn: h.logTurn }));
vi.mock("../state", () => ({ upsertV2ConversationState: async () => ({}) }));

import { planFollowUpsV2, processAgendaV2, resetAgendaPlanStateForTest, resetAgendaTableCheckForTest } from "../agenda-worker";

const BASE = {
  name: "Agente",
  tone: "Objetivo",
  autonomyMode: "auto",
  scheduling: { enabled: true, fallbackMessage: "Combinamos de retomar agora. Podemos continuar?" },
  autoSend: { templates: [{ name: "retomada_atendimento", variables: [] }] },
  followUpSequences: [{ id: "seq-1", name: "Sem resposta", dealStages: ["st-1"], steps: [{ after: 10, mode: "generated" }, { after: 120, message: "Ainda por aqui?" }] }],
};

/** Resultado observável da passada: linhas criadas, destino de cada linha, envios, tarefas, modelo e registro. */
function observed() {
  const exec = (part: string) => h.exec.filter((e) => e.sql.includes(part));
  return {
    planejadas: exec(`INSERT INTO "ai_v2_scheduled_sends"`).map((e) => {
      const p = e.params;
      return [p[3], p[6], p[7], (p[12] as Date).toISOString(), p[13], p[14]];
    }),
    destinos: exec(`"outcome" = $3, "sentVia" = $4`).map((e) => e.params.slice(0, 5)),
    adiadas: exec(`"status" = 'PENDING', "dueAt" = $2`).map((e) => e.params),
    textos: h.sendText.mock.calls.map(([a]) => ({ ...a, humanBehavior: Object.keys(a.humanBehavior as Row) })),
    modelos: h.sendTemplate.mock.calls.map(([a]) => a),
    tarefas: h.task.mock.calls.map(([a]) => a),
    redator: h.generate.mock.calls.map(([a]) => [a.system, a.messages, a.maxOutputTokens, a.temperature]),
    registro: h.logTurn.mock.calls.map(([a]) => [a.conversationId, a.prompt, a.reply ?? null, a.executedActions]),
  };
}

beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

const OFF = { resume: { enabled: false, guidance: "não usar", signals: [{ id: "s", tag: "sinal", meaning: "sinal de teste", followUp: "hold" }], afterSpaceMinutes: 60 } };

async function pass(extra: Row) {
  h.config = { ...BASE, ...extra };
  vi.clearAllMocks();
  h.exec.length = 0;
  resetAgendaTableCheckForTest();
  resetAgendaPlanStateForTest();
  await planFollowUpsV2(NOW);
  await processAgendaV2(new Date(NOW));
  return observed();
}

describe("chave `resume` desligada", () => {
  it("ausente e `enabled: false`: planejamento e despacho iguais ao esperado congelado", async () => {
    const absent = await pass({});
    expect(await pass(OFF)).toEqual(absent);
    expect(absent).toMatchInlineSnapshot(`
      {
        "adiadas": [],
        "destinos": [
          [
            "row-regua",
            "SENT",
            null,
            "text",
            null,
          ],
          [
            "row-retorno",
            "SENT",
            null,
            "text",
            null,
          ],
          [
            "row-equipe",
            "CANCELLED",
            "human",
            null,
            null,
          ],
          [
            "row-responsavel",
            "SENT",
            null,
            "text",
            null,
          ],
          [
            "row-fora",
            "SENT",
            null,
            "template",
            "retomada_atendimento",
          ],
        ],
        "modelos": [
          {
            "agentUserId": "ai-1",
            "bodyVariables": [],
            "contactId": "ct-fora",
            "conversationId": "conv-fora",
            "languageCode": "pt_BR",
            "proactiveOrigin": "agenda",
            "templateName": "retomada_atendimento",
          },
        ],
        "planejadas": [
          [
            "ct-regua",
            "seq-1",
            0,
            "2026-11-25T18:00:00.000Z",
            "PENDING",
            null,
          ],
          [
            "ct-retorno",
            "seq-1",
            0,
            "2026-11-25T18:00:00.000Z",
            "PENDING",
            null,
          ],
          [
            "ct-equipe",
            "seq-1",
            0,
            "2026-11-25T18:00:00.000Z",
            "PENDING",
            null,
          ],
          [
            "ct-responsavel",
            "seq-1",
            0,
            "2026-11-25T18:00:00.000Z",
            "PENDING",
            null,
          ],
          [
            "ct-fora",
            "seq-1",
            0,
            "2026-11-25T18:00:00.000Z",
            "PENDING",
            null,
          ],
        ],
        "redator": [
          [
            "Você escreve UMA mensagem curta para retomar um atendimento por mensagem com um cliente. Até 2 frases, no tom do atendente. Retome o ponto combinado ou em que a conversa parou e convide o cliente a continuar. Não traga informação nova, não cite números, datas, valores, prazos ou links, não prometa nada e não se despeça. Responda só com o texto da mensagem. Tom do atendente: Objetivo.",
            [
              {
                "content": "Motivo da retomada: Sem resposta

      Conversa:
      Cliente: quero conhecer o produto
      Atendente: Aqui está o material.",
                "role": "user",
              },
            ],
            120,
            0.3,
          ],
          [
            "Você escreve UMA mensagem curta para retomar um atendimento por mensagem com um cliente. Até 2 frases, no tom do atendente. Retome o ponto combinado ou em que a conversa parou e convide o cliente a continuar. Não traga informação nova, não cite números, datas, valores, prazos ou links, não prometa nada e não se despeça. Responda só com o texto da mensagem. Tom do atendente: Objetivo.",
            [
              {
                "content": "Motivo da retomada: combinado de voltar — sobre o material

      Conversa:
      Cliente: quero conhecer o produto
      Atendente: Aqui está o material.",
                "role": "user",
              },
            ],
            120,
            0.3,
          ],
        ],
        "registro": [
          [
            "conv-regua",
            "followup",
            "Quer que eu continue por aqui?",
            [
              {
                "action": {
                  "agenda": "followup",
                  "type": "send_message",
                },
                "ok": true,
              },
            ],
          ],
          [
            "conv-retorno",
            "scheduled_send",
            "Quer que eu continue por aqui?",
            [
              {
                "action": {
                  "agenda": "scheduled",
                  "type": "send_message",
                },
                "ok": true,
              },
            ],
          ],
          [
            "conv-responsavel",
            "followup",
            "Ainda por aqui?",
            [
              {
                "action": {
                  "agenda": "followup",
                  "type": "send_message",
                },
                "ok": true,
              },
            ],
          ],
          [
            "conv-fora",
            "followup",
            null,
            [
              {
                "action": {
                  "agenda": "followup",
                  "templateName": "retomada_atendimento",
                  "type": "send_whatsapp_template",
                },
                "ok": true,
              },
            ],
          ],
        ],
        "tarefas": [],
        "textos": [
          {
            "agentUserId": "ai-1",
            "autonomyMode": "AUTONOMOUS",
            "bypassAssignee": false,
            "channel": "meta",
            "contactId": "ct-regua",
            "conversationId": "conv-regua",
            "humanBehavior": [
              "simulateTyping",
            ],
            "text": "Quer que eu continue por aqui?",
          },
          {
            "agentUserId": "ai-1",
            "autonomyMode": "AUTONOMOUS",
            "bypassAssignee": false,
            "channel": "meta",
            "contactId": "ct-retorno",
            "conversationId": "conv-retorno",
            "humanBehavior": [
              "simulateTyping",
            ],
            "text": "Quer que eu continue por aqui?",
          },
          {
            "agentUserId": "ai-1",
            "autonomyMode": "AUTONOMOUS",
            "bypassAssignee": true,
            "channel": "meta",
            "contactId": "ct-responsavel",
            "conversationId": "conv-responsavel",
            "humanBehavior": [
              "simulateTyping",
            ],
            "text": "Ainda por aqui?",
          },
        ],
      }
    `);
  });
});
