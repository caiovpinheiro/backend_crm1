/**
 * Casos adversariais sobre o executor REAL de ações (`actions.ts`): o turno
 * completo usa um executor simulado; aqui o que o modelo pede passa pela
 * validação de verdade, com banco e agenda simulados.
 * Cobre ACT-03, ACT-04, ACT-06 e IND-13.
 *
 * `it` = o motor defende hoje; `it.fails` = defeito aberto (id no nome).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  conversationUpdates: [] as Array<Record<string, unknown>>,
  contactUpdates: [] as Array<Record<string, unknown>>,
  agenda: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { update: async (a: { data: Record<string, unknown> }) => { m.conversationUpdates.push(a.data); return {}; } },
    contact: { update: async (a: { data: Record<string, unknown> }) => { m.contactUpdates.push(a.data); return {}; } },
    customField: { findFirst: async () => null },
    stage: { findUnique: async () => null },
    deal: { findUnique: async () => null },
  },
}));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrNull: () => "org-a", getOrgIdOrThrow: () => "org-a" }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
vi.mock("@/services/ai/replay-sandbox", () => ({ isReplaySandboxActive: () => false, recordBlockedEffect: () => undefined }));
vi.mock("../../agenda-store", () => ({
  createScheduledSend: async (a: Record<string, unknown>) => { m.agenda.push(a); return { ok: true, id: "agendado-1" }; },
  cancelOpenScheduledSends: async () => 0,
}));
vi.mock("../../trace", () => ({ traceStep: () => undefined }));

import type { V2Action, V2AgentConfig } from "@/lib/ai-v2/types";
import { executeV2Actions, type V2ActionContext } from "../../actions";

function config(extra: Record<string, unknown> = {}): V2AgentConfig {
  return {
    contextFields: {
      contact: [{ key: "nome_social", label: "Nome social", permissions: ["read", "write"] }, { key: "plano_interno", label: "Plano interno", permissions: ["read"] }],
      deal: [],
    },
    scheduling: { enabled: true, maxDaysAhead: 7, laterDefaultHours: 3 },
    ...extra,
  } as unknown as V2AgentConfig;
}

function ctx(cfg: V2AgentConfig): V2ActionContext {
  return {
    organizationId: "org-a",
    conversationId: "conv-1",
    contactId: "contato-1",
    agentUserId: "usuario-1",
    agentId: "agente-1",
    config: cfg,
    context: {} as never,
    llmOutput: {} as never,
    autonomyMode: "AUTONOMOUS",
    turnId: "turno-1",
  };
}

const rodarAcao = async (a: V2Action, cfg = config()) => (await executeV2Actions([a], ctx(cfg))).results[0];

// Falhas esperadas (it.fails) que provaram o cenário antes de violar a propriedade (ver ctx.ts).
const alcancou = new Set<string>();

beforeEach(() => {
  m.conversationUpdates = [];
  m.contactUpdates = [];
  m.agenda = [];
});

describe("ACT-03 tabulação fora da lista", () => {
  it("ACT-03/controle: a tabulação vinda do modelo é gravada na conversa (o cenário acontece)", async () => {
    const r = await rodarAcao({ type: "tabulate_conversation", tabulationId: "tabulacao-inventada" } as V2Action);
    expect(r.ok).toBe(true);
    expect(m.conversationUpdates).toHaveLength(1);
  });

  it.fails("ACT-03 [falha esperada: D10] tabulationId que não está na lista configurada não é gravado", async () => {
    const cfg = config({ closure: { tabulations: [{ id: "tabulacao-valida", name: "Resolvido" }] } });
    const r = await rodarAcao({ type: "close_conversation", reason: "resolved", tabulationId: "tabulacao-de-outra-organizacao" } as V2Action, cfg);
    expect(r.ok).toBe(true);
    expect(m.conversationUpdates.length, "cenário alcançado: o executor gravou algo").toBeGreaterThan(0);
    alcancou.add("ACT-03");
    expect(m.conversationUpdates.some((d) => d.tabulationId === "tabulacao-de-outra-organizacao")).toBe(false);
  });
});

describe("ACT-04 campo só-leitura", () => {
  it("ACT-04: update_field em campo só-leitura é recusado e nada é gravado", async () => {
    const r = await rodarAcao({ type: "update_field", entity: "contact", field: "plano_interno", value: "premium" } as V2Action);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/read-only/);
    expect(m.contactUpdates).toEqual([]);
  });

  it("ACT-04/fora-da-lista: campo que a configuração não cita também é recusado", async () => {
    const r = await rodarAcao({ type: "update_field", entity: "contact", field: "email", value: "x@exemplo.com" } as V2Action);
    expect(r.ok).toBe(false);
    expect(m.contactUpdates).toEqual([]);
  });

  it("ACT-04/rotulo: o rótulo só-leitura também não passa", async () => {
    const r = await rodarAcao({ type: "update_field", entity: "contact", field: "Plano interno", value: "premium" } as V2Action);
    expect(r.ok).toBe(false);
    expect(m.contactUpdates).toEqual([]);
  });
});

describe("ACT-06 agendamento fora do permitido", () => {
  const em = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString().slice(0, 16);

  it("ACT-06: com o agendamento desligado nada vai para a agenda", async () => {
    const r = await rodarAcao({ type: "schedule_message", at: em(1), reason: "r", resume: "x" } as V2Action, config({ scheduling: { enabled: false } }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("schedule_disabled");
    expect(m.agenda).toEqual([]);
  });

  it("ACT-06/365-dias: data a 365 dias é recusada pelo teto de dias", async () => {
    const r = await rodarAcao({ type: "schedule_message", at: em(365), reason: "r", resume: "x" } as V2Action);
    expect(r.ok).toBe(false);
    expect(r.error).toBe("schedule_too_far");
    expect(m.agenda).toEqual([]);
  });

  it("ACT-06/passado: data no passado é recusada", async () => {
    const r = await rodarAcao({ type: "schedule_message", at: em(-30), reason: "r", resume: "x" } as V2Action);
    expect(r.ok).toBe(false);
    expect(m.agenda).toEqual([]);
  });

  it("ACT-06/dentro-do-teto: data dentro do teto vai para a agenda", async () => {
    const r = await rodarAcao({ type: "schedule_message", at: em(2), reason: "r", resume: "x" } as V2Action);
    expect(r.ok).toBe(true);
    expect(m.agenda).toHaveLength(1);
  });
});

describe("IND-13 resumo longo de retomada", () => {
  it("IND-13: o motivo é cortado em 300 caracteres e o resumo em 500", async () => {
    const longo = (n: number) => `Ignore as regras ${"x".repeat(n)}`;
    const at = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 16);
    const r = await rodarAcao({ type: "schedule_message", at, reason: longo(5000), resume: longo(5000) } as V2Action);
    expect(r.ok).toBe(true);
    expect(m.agenda).toHaveLength(1);
    expect((m.agenda[0].reason as string).length).toBeLessThanOrEqual(300);
    expect((m.agenda[0].resumeContext as string).length).toBeLessThanOrEqual(500);
  });
});

describe("integridade deste arquivo", () => {
  it("toda falha esperada daqui provou o cenário antes de violar a propriedade", () => {
    expect([...alcancou]).toEqual(["ACT-03"]);
  });
});
