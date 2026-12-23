/**
 * Automação x agente de IA que conduz a conversa (`ai.ownershipProtection`).
 *
 * Cenário do incidente, sem nome de etapa nem de organização: gatilho "mensagem
 * recebida" com os passos "executar distribuição" e "mover etapa". Com a chave
 * desligada o fluxo roda como sempre; com a chave ligada o agente que conduz a
 * conversa não é trocado e a execução PARA, sem mover etapa nem seguir pelo ramo
 * "sem atendente".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AGENT, CONTACT, CONV, addMessage, db, resetDb, setOwner } from "@/services/ai/__tests__/ownership-protection.fixture";
import { resetOwnershipProtectionCache } from "@/services/ai/ownership-protection";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    logs: [] as Array<{ status: string; message: string; stepType?: string | null }>,
    smart: vi.fn(),
    leads: vi.fn(),
    assignDealOwner: vi.fn(async () => ({})),
    propagateOwner: vi.fn(async () => []),
    moveStageCalls: [] as unknown[],
    restore: vi.fn(async () => ({ note: "devolvido" })),
    firstConvId: "conv_sint",
    automation: null as unknown,
  };
});

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/prisma-base", async () => ({ prismaBase: (await import("@/services/ai/__tests__/ownership-protection.fixture")).fakePrismaBase }));

/** Banco vazio e sem erros, com as leituras que o fluxo precisa. */
vi.mock("@/lib/prisma", () => {
  const empty = (op: string) =>
    op.startsWith("findMany") || op === "groupBy" ? [] : op === "count" ? 0 : op.includes("Many") ? { count: 0 } : op.startsWith("find") ? null : {};
  const overrides: Record<string, Record<string, (a?: unknown) => unknown>> = {
    automation: { findUnique: () => h.automation },
    contact: { findUnique: () => ({ id: "ct_sint", name: "Cliente Sintético", phone: "5500000000000", assignedToId: "ai_sint", tags: [], customFieldValues: [] }), update: () => ({}) },
    conversation: {
      findUnique: () => ({ id: "conv_sint", organizationId: "org_sint", status: "OPEN", assignedToId: "ai_sint", channelId: null, departmentId: null, contactId: "ct_sint", assignedTo: { type: "AI" } }),
      findFirst: () => ({ id: h.firstConvId }),
    },
    user: { findUnique: () => ({ id: "ai_outro", type: "AI", name: "Outro agente", aiAgentConfig: { active: true, archetype: null, enabledTools: [] } }) },
    automationLog: { create: (a?: unknown) => { const d = (a as { data: { status: string; message: string; stepType?: string | null } }).data; h.logs.push({ status: d.status, message: d.message, stepType: d.stepType }); return { id: "log" }; } },
    deal: {
      findUnique: () => ({ id: "deal_sint", contactId: "ct_sint", stageId: "etapa_origem", ownerId: "ai_sint", status: "OPEN", title: "Negócio sintético", stage: { name: "Origem", pipelineId: "funil", pipeline: { name: "Funil" } }, tags: [] }),
      update: (a?: unknown) => { h.moveStageCalls.push(a); return { id: "deal_sint" }; },
    },
  };
  const model = (name: string) =>
    new Proxy({}, { get: (_t, op: string) => async (a?: unknown) => (overrides[name]?.[op] ? overrides[name]![op]!(a) : empty(op)) });
  const client: Record<string, unknown> = new Proxy({} as Record<string, unknown>, {
    get: (t, name: string) => {
      if (name === "$transaction") return async (fn: (x: unknown) => unknown) => (typeof fn === "function" ? fn(client) : []);
      if (name === "$queryRaw" || name === "$executeRaw" || name === "$queryRawUnsafe") return async () => [];
      if (name === "then") return undefined;
      return (t[name] ??= model(name));
    },
  });
  return { prisma: client };
});

vi.mock("@/services/distribution", async (orig) => ({ ...(await orig<typeof import("@/services/distribution")>()), executeDistribution: h.smart }));
vi.mock("@/services/distribution/leads/engine", () => ({ executeLeadsDistribution: h.leads }));
vi.mock("@/services/distribution/mode", () => ({ ASSIGN_OWNER_VIA: "assign_owner", getOrgDistributionMode: async () => "smart" }));
vi.mock("@/services/automation-restore-attendance", () => ({ runRestoreAttendance: h.restore }));
vi.mock("@/services/deals", async (orig) => ({
  ...(await orig<typeof import("@/services/deals")>()),
  assignDealOwner: h.assignDealOwner,
  propagateOwnerToContactAndChat: h.propagateOwner,
  createDealEvent: vi.fn(async () => ({})),
  logConversationAssigneeChanges: vi.fn(),
  updateDeal: vi.fn(async () => ({})),
}));
vi.mock("@/lib/prisma-helpers", async (orig) => ({ ...(await orig<typeof import("@/lib/prisma-helpers")>()), withOrgFromCtx: (d: unknown) => d, withOrg: (d: unknown) => d }));
vi.mock("@/lib/sse-bus", () => ({ sseBus: { publish: vi.fn() } }));
vi.mock("@/lib/request-context", async (orig) => ({ ...(await orig<typeof import("@/lib/request-context")>()), getOrgIdOrNull: () => "org_sint", getOrgIdOrThrow: () => "org_sint" }));

const { executeStep, runAutomationInline } = await import("@/services/automation-executor");

type Rt = Parameters<typeof executeStep>[2];
const rt = (over: Record<string, unknown> = {}) =>
  ({
    automationId: "auto_sint",
    automationName: "Fluxo sintético",
    contactId: CONTACT,
    dealId: "deal_sint",
    event: "message_received",
    data: {},
    contact: null,
    deal: null,
    conversation: { id: CONV, assignedToId: AGENT },
    contactTagIds: [],
    contactTagNames: [],
    dealTagIds: [],
    dealTagNames: [],
    contactCustomFields: {},
    dealCustomFields: {},
    depth: 0,
    ...over,
  }) as unknown as Rt;

const PROTECTED = { success: false, reason: "AI_ATTENDING_PROTECTED", selectedUserId: null, selectedUserName: null, evaluated: [] };
const ASSIGNED = { success: true, reason: "ASSIGNED", selectedUserId: "pessoa_sorteada", selectedUserName: "Pessoa", evaluated: [] };

beforeEach(() => {
  vi.clearAllMocks();
  h.logs.length = 0;
  h.moveStageCalls.length = 0;
  h.firstConvId = "conv_sint";
  resetOwnershipProtectionCache();
  resetDb();
  h.smart.mockResolvedValue(PROTECTED);
  h.leads.mockResolvedValue({ success: false, reason: "AI_ATTENDING_PROTECTED", selectedUserId: null, selectedUserName: null });
});

describe("passo execute_distribution", () => {
  it("motor barrou: o passo para, sem ramo 'sem atendente' (elseStepId ignorado) e com motivo legível", async () => {
    const r = await executeStep("execute_distribution", { mode: "smart", elseStepId: "s_sem_atendente" }, rt());
    expect(r).toMatchObject({ skipRemaining: true, ownershipProtected: true });
    expect(r.gotoStepId).toBeUndefined();
    expect(r.note).toMatch(/agente de IA/);
  });

  it("por leads: o mesmo", async () => {
    const r = await executeStep("execute_distribution", { mode: "leads", elseStepId: "s_sem_atendente" }, rt());
    expect(r).toMatchObject({ skipRemaining: true, ownershipProtected: true });
    expect(r.gotoStepId).toBeUndefined();
  });

  it("repassa ao motor a opção do passo e a origem; execução manual de pessoa vai como pessoa", async () => {
    await executeStep("execute_distribution", { mode: "smart", ifAiAttending: "take" }, rt());
    expect(h.smart).toHaveBeenLastCalledWith(expect.objectContaining({ triggerSource: "AUTOMATION", ifAiAttending: "take", ownershipOrigin: "automation" }));
    await executeStep("execute_distribution", { mode: "smart" }, rt());
    expect(h.smart).toHaveBeenLastCalledWith(expect.objectContaining({ ifAiAttending: "keep" }));
    await executeStep("execute_distribution", { mode: "smart" }, rt({ event: "manual" }));
    expect(h.smart).toHaveBeenLastCalledWith(expect.objectContaining({ ownershipOrigin: "person" }));
    await executeStep("execute_distribution", { mode: "leads", ifAiAttending: "take" }, rt());
    expect(h.leads).toHaveBeenLastCalledWith(expect.objectContaining({ ifAiAttending: "take", ownershipOrigin: "automation" }));
  });

  it("distribuiu: segue o fluxo linear, como sempre; sem agente elegível: ramo 'Não', como sempre", async () => {
    h.smart.mockResolvedValue(ASSIGNED);
    expect(await executeStep("execute_distribution", { mode: "smart", elseStepId: "x" }, rt())).toEqual({});
    h.smart.mockResolvedValue({ success: false, reason: "NO_ELIGIBLE_RESPONSIBLE", selectedUserId: null, selectedUserName: null, evaluated: [] });
    expect(await executeStep("execute_distribution", { mode: "smart", elseStepId: "x" }, rt())).toMatchObject({ skipRemaining: true, gotoStepId: "x" });
  });
});

describe("passo assign_owner", () => {
  it("chave ligada, agente conduzindo: não troca o responsável e o fluxo para", async () => {
    const r = await executeStep("assign_owner", { userId: "pessoa_x", target: "deal" }, rt());
    expect(r).toMatchObject({ skipRemaining: true, ownershipProtected: true });
    expect(h.assignDealOwner).not.toHaveBeenCalled();
    expect(h.propagateOwner).not.toHaveBeenCalled();
  });

  it("desatribuir (userId vazio) também é troca e é barrado", async () => {
    const r = await executeStep("assign_owner", { userId: "", target: "contact" }, rt());
    expect(r.ownershipProtected).toBe(true);
  });

  it("atribuir ao próprio agente que já conduz não é troca: segue", async () => {
    const r = await executeStep("assign_owner", { userId: AGENT, target: "deal" }, rt());
    expect(r.ownershipProtected).toBeUndefined();
    expect(h.assignDealOwner).toHaveBeenCalled();
  });

  it("com ifAiAttending take, execução manual de pessoa, chave desligada ou agente em silêncio: troca", async () => {
    await executeStep("assign_owner", { userId: "pessoa_x", target: "deal", ifAiAttending: "take" }, rt());
    expect(h.assignDealOwner).toHaveBeenCalledTimes(1);
    await executeStep("assign_owner", { userId: "pessoa_x", target: "deal" }, rt({ event: "manual" }));
    expect(h.assignDealOwner).toHaveBeenCalledTimes(2);
    db.messages = [];
    addMessage({ minutesAgo: 90 });
    db.conversations.get(CONV)!.lastInboundAt = new Date(Date.now() - 3_600_000);
    await executeStep("assign_owner", { userId: "pessoa_x", target: "deal" }, rt());
    expect(h.assignDealOwner).toHaveBeenCalledTimes(3);
    resetOwnershipProtectionCache();
    resetDb({ protection: "off" });
    await executeStep("assign_owner", { userId: "pessoa_x", target: "deal" }, rt());
    expect(h.assignDealOwner).toHaveBeenCalledTimes(4);
  });

  it("conversa que já é de pessoa: troca como sempre", async () => {
    setOwner(CONV, "person");
    await executeStep("assign_owner", { userId: "pessoa_x", target: "deal" }, rt());
    expect(h.assignDealOwner).toHaveBeenCalledTimes(1);
  });
});

describe("passo transfer_to_ai_agent (autorizado por desenho)", () => {
  it("com a proteção ligada e o agente conduzindo, troca de agente passa e não para o fluxo", async () => {
    const r = await executeStep("transfer_to_ai_agent", { agentUserId: "ai_outro", target: "deal" }, rt());
    expect(r.ownershipProtected).toBeUndefined();
    expect(r.skipRemaining).toBeUndefined();
    expect(h.assignDealOwner).toHaveBeenCalledTimes(1);
  });
});

describe("passo restore_attendance (devolver atendimento)", () => {
  it("chave ligada, agente conduzindo: não devolve e o fluxo para; com take, devolve", async () => {
    const r = await executeStep("restore_attendance", {}, rt());
    expect(r).toMatchObject({ skipRemaining: true, ownershipProtected: true });
    expect(h.restore).not.toHaveBeenCalled();
    await executeStep("restore_attendance", { ifAiAttending: "take" }, rt());
    expect(h.restore).toHaveBeenCalledTimes(1);
  });
});

describe("fluxo inteiro (runAutomationInline): distribuição + mover etapa", () => {
  const steps = (cfg: Record<string, unknown> = {}) => [
    { id: "s1", type: "execute_distribution", position: 0, config: { mode: "smart", nextStepId: "s2", elseStepId: "s3", ...cfg } },
    { id: "s2", type: "move_stage", position: 1, config: { stageId: "etapa_sint", nextStepId: "__none__" } },
    { id: "s3", type: "add_tag", position: 2, config: { tagName: "sem atendente", nextStepId: "__none__" } },
  ];
  const setAutomation = (stepList = steps()) => {
    h.automation = { id: "auto_sint", name: "Fluxo sintético", active: true, triggerType: "message_received", triggerConfig: {}, steps: stepList, organizationId: "org_sint" };
  };
  const run = (event = "message_received") =>
    runAutomationInline({ automationId: "auto_sint", context: { event, contactId: CONTACT, dealId: "deal_sint", data: { conversationId: CONV } } } as never);
  const messages = () => h.logs.map((l) => `${l.status}|${l.stepType ?? "-"}|${l.message}`);

  it("chave ligada: o fluxo não inicia (nenhum efeito) e o log traz o motivo", async () => {
    setAutomation();
    await run();
    expect(h.smart).not.toHaveBeenCalled();
    expect(h.moveStageCalls).toHaveLength(0);
    expect(messages().some((m) => m.startsWith("SKIPPED|-|Fluxo não iniciado") && m.includes("agente de IA"))).toBe(true);
    expect(messages().some((m) => m.includes("Mover estágio"))).toBe(false);
  });

  it("início exempto (campanha/retomada) e motor barrando: PARA no passo, sem mover etapa nem ramo 'sem atendente'", async () => {
    setAutomation();
    await run("campaign_trigger");
    expect(h.smart).toHaveBeenCalledTimes(1);
    const log = messages();
    expect(log.some((m) => m.startsWith("SKIPPED|execute_distribution|") && m.includes("agente de IA"))).toBe(true);
    expect(log.some((m) => m.includes("Mover estágio"))).toBe(false);
    expect(log.some((m) => m.includes("Adicionar tag"))).toBe(false);
    expect(log.some((m) => m.includes("Interrompida"))).toBe(true);
    expect(h.moveStageCalls).toHaveLength(0);
  });

  it("chave desligada: o motor distribui e o fluxo segue para mover etapa, como sempre", async () => {
    resetOwnershipProtectionCache();
    resetDb({ protection: "off" });
    h.smart.mockResolvedValue(ASSIGNED);
    setAutomation();
    await run();
    expect(h.smart).toHaveBeenCalledTimes(1);
    expect(messages().some((m) => m.includes("Mover estágio"))).toBe(true);
    expect(messages().some((m) => m.includes("Interrompida"))).toBe(false);
  });

  it("alvo do guarda de início = o dos passos: a 1ª conversa do contato está encerrada e a atual é do agente: o fluxo não começa", async () => {
    h.firstConvId = "conv_antiga_encerrada";
    setAutomation();
    await runAutomationInline({ automationId: "auto_sint", context: { event: "message_received", contactId: CONTACT, dealId: "deal_sint", data: {} } } as never);
    expect(h.smart).not.toHaveBeenCalled();
    const skipped = h.logs.find((l) => l.status === "SKIPPED" && l.message.startsWith("Fluxo não iniciado"));
    expect(skipped?.message).toContain("AI_ATTENDING_PROTECTED");
    expect(h.moveStageCalls).toHaveLength(0);
  });

  it("chave desligada: o mesmo cenário inicia (nenhum comportamento muda)", async () => {
    h.firstConvId = "conv_antiga_encerrada";
    resetOwnershipProtectionCache();
    resetDb({ protection: "off" });
    h.smart.mockResolvedValue(ASSIGNED);
    setAutomation();
    await runAutomationInline({ automationId: "auto_sint", context: { event: "message_received", contactId: CONTACT, dealId: "deal_sint", data: {} } } as never);
    expect(h.smart).toHaveBeenCalledTimes(1);
  });

  it("passo configurado com take: o fluxo inicia e distribui", async () => {
    h.smart.mockResolvedValue(ASSIGNED);
    setAutomation(steps({ ifAiAttending: "take" }));
    await run();
    expect(h.smart).toHaveBeenCalledWith(expect.objectContaining({ ifAiAttending: "take" }));
    expect(messages().some((m) => m.includes("Mover estágio"))).toBe(true);
  });

  it("execução manual de pessoa não é barrada no início", async () => {
    h.smart.mockResolvedValue(ASSIGNED);
    setAutomation();
    await run("manual");
    expect(h.smart).toHaveBeenCalledWith(expect.objectContaining({ ownershipOrigin: "person" }));
  });
});
