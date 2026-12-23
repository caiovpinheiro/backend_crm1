import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Transferência para departamento com a opção do agente: distribuição da
 * organização (padrão, nada muda), distribuição própria do departamento e
 * só marcar o departamento; "o que transferir"; e o departamento gravado em
 * todos os casos, inclusive quando a distribuição falha ou está desligada.
 */

const mocks = vi.hoisted(() => ({
  executeDistribution: vi.fn(async (_args: Record<string, unknown>): Promise<Record<string, unknown>> => ({ success: true, selectedUserId: "u-1", selectedUserName: "Ana" })),
  conversationUpdateMany: vi.fn(async (_args: unknown) => ({ count: 1 })),
  conversationUpdate: vi.fn(async (_args: unknown) => ({})),
  conversationFindUnique: vi.fn(async (_args: unknown): Promise<Record<string, unknown> | null> => ({ departmentId: null, assignedToId: "ai-user", contactId: "ct-1", externalId: "ext-1" })),
  departmentFindFirst: vi.fn(async (_args: unknown): Promise<{ id: string } | null> => ({ id: "dep-1" })),
  logDepartmentChange: vi.fn(async (_args: Record<string, unknown>) => undefined),
  leadsExecute: vi.fn(async (_args: unknown) => ({ success: true, selectedUserId: "u-9", selectedUserName: "Bia" })),
  traceStep: vi.fn((_step: string, _detail: string) => undefined),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { updateMany: mocks.conversationUpdateMany, update: mocks.conversationUpdate, findUnique: mocks.conversationFindUnique },
    department: { findFirst: mocks.departmentFindFirst },
    aIAgentConfig: { findUnique: vi.fn() },
    distributionRule: { findUnique: vi.fn(), update: vi.fn() },
    deal: { findUnique: vi.fn() },
  },
}));
vi.mock("@/lib/request-context", () => ({ getOrgIdOrThrow: () => "org-1" }));
vi.mock("@/services/distribution", () => ({ executeDistribution: mocks.executeDistribution }));
vi.mock("@/services/distribution/leads/engine", () => ({ executeLeadsDistribution: mocks.leadsExecute }));
vi.mock("../leads-handoff", () => ({ eligibleUserIdsForScope: vi.fn(async () => ["u-9"]) }));
vi.mock("@/services/conversation-department-event", () => ({ logConversationDepartmentChange: mocks.logDepartmentChange }));
vi.mock("@/services/lead-distribution", () => ({ isAgentAvailable: vi.fn(async () => true) }));
vi.mock("@/services/ai/turn-manager", () => ({ requeueTurnForAssignee: vi.fn() }));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("../trace", () => ({ traceStep: mocks.traceStep }));

import { normalizeV2Config } from "@/lib/ai-v2/config";
import { simpleHandoff } from "../handoff";
import { handoffRoutingOptions, handoffSummaryReason } from "../handoff-options";

const DEPT = { type: "department" as const, id: "dep-1" };
const released = () => mocks.conversationUpdateMany.mock.calls.some((c) => (c[0] as { data: { assignedToId: unknown } }).data.assignedToId === null);
const stamped = () => mocks.conversationUpdate.mock.calls.some((c) => (c[0] as { data: { departmentId?: string } }).data.departmentId === "dep-1");
const distCall = () => mocks.executeDistribution.mock.calls[0][0];

function cfg(handoff: Record<string, unknown> = {}) {
  return normalizeV2Config({ name: "Agente", tone: "cordial", handoff: { defaultDestination: DEPT, ...handoff } });
}
const run = (handoff: Record<string, unknown> = {}) =>
  simpleHandoff({ conversationId: "conv-1", contactId: "ct-1", dealId: "deal-1", destination: DEPT, ...handoffRoutingOptions(cfg(handoff)) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.executeDistribution.mockResolvedValue({ success: true, selectedUserId: "u-1", selectedUserName: "Ana" });
  mocks.conversationFindUnique.mockResolvedValue({ departmentId: null, assignedToId: "ai-user", contactId: "ct-1", externalId: "ext-1" });
  mocks.departmentFindFirst.mockResolvedValue({ id: "dep-1" });
});

describe("padrão (org): a distribuição da organização, como sempre", () => {
  it("chama o motor exatamente como antes: sem modo explícito e sem 'só a conversa'", async () => {
    await run();
    expect(distCall()).toEqual({
      conversationId: "conv-1",
      contactId: "ct-1",
      dealId: "deal-1",
      triggerSource: "AI_AGENT",
      ownershipOrigin: "ai_agent",
      departmentId: "dep-1",
      reassign: true,
      allowOrgWideFallback: false,
    });
    expect(distCall()).not.toHaveProperty("explicitStepMode");
    expect(distCall()).not.toHaveProperty("keepDealOwner");
    expect(released()).toBe(true);
  });

  it("org desligada (motor devolve DISTRIBUTION_DISABLED): o departamento fica gravado e a conversa sai da IA", async () => {
    mocks.executeDistribution.mockResolvedValue({ success: false, reason: "DISTRIBUTION_DISABLED" });
    await run();
    expect(stamped()).toBe(true);
    expect(mocks.logDepartmentChange).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-1", fromDepartmentId: null, toDepartmentId: "dep-1", fromAssigneeId: "ai-user" }));
    expect(released()).toBe(true);
  });

  it("não deixa a transferência cair se gravar o departamento falhar", async () => {
    mocks.departmentFindFirst.mockRejectedValue(new Error("banco fora"));
    await run();
    expect(mocks.executeDistribution).toHaveBeenCalledTimes(1);
    expect(mocks.traceStep).toHaveBeenCalledWith("transferência", expect.stringContaining("Não gravou o departamento"));
    expect(released()).toBe(true);
  });
});

describe("departamento: distribuição própria, igual ao bloco da automação", () => {
  it("pede o modo explícito (não depende do interruptor da org) e conta quem assumiu", async () => {
    await run({ departmentDistribution: "department" });
    expect(distCall()).toMatchObject({ departmentId: "dep-1", reassign: true, allowOrgWideFallback: false, explicitStepMode: true });
    expect(mocks.traceStep).toHaveBeenCalledWith("transferência", expect.stringContaining("Ana assumiu"));
  });

  it("sem ninguém elegível: o departamento fica gravado e o rastro diz que entra na fila dele", async () => {
    mocks.executeDistribution.mockResolvedValue({ success: false, reason: "NO_ELIGIBLE_RESPONSIBLE" });
    await run({ departmentDistribution: "department" });
    expect(stamped()).toBe(true);
    expect(mocks.traceStep).toHaveBeenCalledWith("transferência", expect.stringContaining("fila do departamento"));
    expect(released()).toBe(true);
  });

  it("freio da org ainda ligado (DISTRIBUTION_DISABLED): fica no departamento, sem responsável, e o rastro explica", async () => {
    mocks.executeDistribution.mockResolvedValue({ success: false, reason: "DISTRIBUTION_DISABLED" });
    await run({ departmentDistribution: "department" });
    expect(stamped()).toBe(true);
    expect(mocks.traceStep).toHaveBeenCalledWith("transferência", expect.stringContaining("desligada"));
  });
});

describe("só marcar o departamento", () => {
  it("grava o departamento, não distribui e solta a conversa da IA", async () => {
    await run({ departmentDistribution: "tag_only" });
    expect(mocks.executeDistribution).not.toHaveBeenCalled();
    expect(stamped()).toBe(true);
    expect(released()).toBe(true);
  });
});

describe("o que transferir", () => {
  it("'só a conversa' vai ao motor como keepDealOwner, na org e no departamento", async () => {
    await run({ transferScope: "conversation_only" });
    expect(distCall()).toMatchObject({ keepDealOwner: true });
    expect(distCall()).not.toHaveProperty("explicitStepMode");
    vi.clearAllMocks();
    mocks.executeDistribution.mockResolvedValue({ success: true, selectedUserName: "Ana" });
    await run({ transferScope: "conversation_only", departmentDistribution: "department" });
    expect(distCall()).toMatchObject({ keepDealOwner: true, explicitStepMode: true });
  });

  it("'segue o departamento' (padrão) não manda nada: vale o 'manter dono do negócio' do departamento", async () => {
    await run({ transferScope: "follow_department" });
    expect(distCall()).not.toHaveProperty("keepDealOwner");
  });
});

describe("departamento gravado", () => {
  it("já é o mesmo: não atualiza (preserva a ordem do Inbox) e não registra evento", async () => {
    mocks.conversationFindUnique.mockResolvedValue({ departmentId: "dep-1", assignedToId: "ai-user", contactId: "ct-1", externalId: "ext-1" });
    await run({ departmentDistribution: "tag_only" });
    expect(mocks.conversationUpdate).not.toHaveBeenCalled();
    expect(mocks.logDepartmentChange).not.toHaveBeenCalled();
  });

  it("departamento de outra organização ou inexistente: não grava, e o modo da org segue igual", async () => {
    mocks.departmentFindFirst.mockResolvedValue(null);
    await run();
    expect(mocks.conversationUpdate).not.toHaveBeenCalled();
    expect(mocks.executeDistribution).toHaveBeenCalledTimes(1);
    expect(mocks.departmentFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "dep-1", organizationId: "org-1" } }));
  });

  it("por leads ligado vale o por leads: a opção do departamento não entra", async () => {
    await run({ departmentDistribution: "tag_only", leads: { enabled: true, roleIds: [], userIds: [] } });
    expect(mocks.executeDistribution).not.toHaveBeenCalled();
    expect(mocks.leadsExecute).toHaveBeenCalledTimes(1);
  });
});

describe("opções vindas da config", () => {
  it("sem nada configurado: padrão 'org' e 'segue o departamento'", () => {
    expect(handoffRoutingOptions(cfg())).toEqual({ leads: undefined, departmentDistribution: "org", keepDealOwner: null });
  });

  it("valor desconhecido volta ao padrão em vez de derrubar a config", () => {
    const c = cfg({ departmentDistribution: "qualquer", transferScope: "outra" });
    expect(c.handoff.departmentDistribution).toBeUndefined();
    expect(handoffRoutingOptions(c)).toMatchObject({ departmentDistribution: "org", keepDealOwner: null });
  });

  it("motivo do resumo: só 'tag_only' muda o rótulo", () => {
    expect(handoffSummaryReason(DEPT, cfg({ departmentDistribution: "tag_only" }))).toBe("department_tag_only");
    expect(handoffSummaryReason(DEPT, cfg({ departmentDistribution: "department" }))).toBe("department");
    expect(handoffSummaryReason(DEPT, cfg())).toBe("department");
    expect(handoffSummaryReason({ type: "user" }, cfg({ departmentDistribution: "tag_only" }))).toBe("user");
    expect(handoffSummaryReason(DEPT, cfg({ departmentDistribution: "tag_only", leads: { enabled: true } }))).toBe("department");
  });
});
