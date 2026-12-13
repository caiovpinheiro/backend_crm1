import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Acesso real do alerta de prazo (consultas): a reserva é um `updateMany`
 * condicional e todo destinatário sai da org da própria linha.
 */

const m = vi.hoisted(() => ({
  updateMany: vi.fn(async (_a: Record<string, unknown>) => ({ count: 1 })),
  memberFindMany: vi.fn(async (_a: Record<string, unknown>) => [{ userId: "m1" }]),
  userFindMany: vi.fn(async (_a: Record<string, unknown>) => [{ id: "adm" }]),
  stateFindMany: vi.fn(async (_a: Record<string, unknown>) => [] as unknown[]),
  agentFindFirst: vi.fn(async (_a: Record<string, unknown>): Promise<unknown> => null),
  convFindFirst: vi.fn(async (_a: Record<string, unknown>): Promise<unknown> => null),
  msgFindFirst: vi.fn(async (_a: Record<string, unknown>): Promise<unknown> => null),
  push: vi.fn(async (_u: string[], _p: Record<string, unknown>) => ({ delivered: 1, targetedUsers: 1 })),
  orgs: [] as string[],
}));

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: async (org: string, fn: () => Promise<unknown>) => {
    m.orgs.push(org);
    return fn();
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    aISimpleConversationState: { updateMany: m.updateMany },
    conversation: { findFirst: m.convFindFirst },
    message: { findFirst: m.msgFindFirst },
  },
}));
vi.mock("@/lib/web-push", () => ({ sendPushToUsers: m.push }));
vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    aISimpleConversationState: { findMany: m.stateFindMany },
    aIAgentConfig: { findFirst: m.agentFindFirst },
    departmentMember: { findMany: m.memberFindMany },
    user: { findMany: m.userFindMany },
  },
}));

import { processHandoffSla, type SlaRow } from "../handoff-sla-worker";

const row: SlaRow = { id: "s1", organizationId: "org-a", conversationId: "c1", agentId: "ag1", handoffAt: new Date(0), dueAt: new Date(0) };

describe("acesso do alerta de prazo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.orgs.length = 0;
  });

  it("sem linha armada: uma leitura (só armadas e ainda sem aviso) e nada mais", async () => {
    const res = await processHandoffSla(new Date("2026-12-11T12:00:00Z"));
    expect(res.scanned).toBe(0);
    expect(m.stateFindMany).toHaveBeenCalledTimes(1);
    expect(m.stateFindMany.mock.calls[0][0]).toMatchObject({ where: { handoffSlaAlertedAt: null, handoffSlaDueAt: { lte: expect.any(Date) } } });
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  const dueRow = { id: row.id, organizationId: "org-a", conversationId: "c1", agentId: "ag1", handoffAt: new Date(0), handoffSlaDueAt: new Date(0) };
  const armedConfig = { name: "Agente", tone: "cordial", handoff: { defaultDestination: { type: "department" }, slaAlert: { minutes: 15, notify: "admins" } } };

  it("reserva: updateMany só com aviso ainda nulo e prazo vencido, na org da linha; perdeu (0 linhas) = ninguém é avisado", async () => {
    const now = new Date("2026-12-11T12:00:00Z");
    m.stateFindMany.mockResolvedValueOnce([dueRow]);
    m.agentFindFirst.mockResolvedValueOnce({ simpleConfig: armedConfig, active: true });
    m.convFindFirst.mockResolvedValueOnce({ status: "OPEN", number: 5, departmentId: null, assignedTo: { type: "HUMAN" } });
    m.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await processHandoffSla(now);
    expect(res).toMatchObject({ alerted: 0, skipped: 1 });
    expect(m.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", handoffSlaAlertedAt: null, handoffSlaDueAt: { lte: now } },
      data: { handoffSlaAlertedAt: now },
    });
    expect(m.push).not.toHaveBeenCalled();
    // Agente lido pela org da própria linha.
    expect(m.agentFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "ag1", organizationId: "org-a" } }));
    expect(m.orgs).toContain("org-a");
  });

  it("ganhou a reserva: avisa só administradores humanos da org da linha; resposta de pessoa é buscada só depois da transferência", async () => {
    const now = new Date("2026-12-11T12:00:00Z");
    m.stateFindMany.mockResolvedValueOnce([dueRow]);
    m.agentFindFirst.mockResolvedValueOnce({ simpleConfig: armedConfig, active: true });
    m.convFindFirst.mockResolvedValueOnce({ status: "OPEN", number: 5, departmentId: null, assignedTo: null });
    const res = await processHandoffSla(now);
    expect(res.alerted).toBe(1);
    expect(m.userFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: "org-a", role: "ADMIN", type: "HUMAN" }) }));
    expect(m.push).toHaveBeenCalledWith(["adm"], expect.objectContaining({ url: "/inbox?c=5" }));
    expect(m.msgFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ conversationId: "c1", direction: "out", authorType: "human", isPrivate: false, createdAt: { gte: dueRow.handoffAt } }),
    }));
  });

  it("notify=department: só membros do departamento dentro da org da linha", async () => {
    m.stateFindMany.mockResolvedValueOnce([dueRow]);
    m.agentFindFirst.mockResolvedValueOnce({ simpleConfig: { ...armedConfig, handoff: { ...armedConfig.handoff, slaAlert: { minutes: 15, notify: "department" } } }, active: true });
    m.convFindFirst.mockResolvedValueOnce({ status: "OPEN", number: 5, departmentId: "dep-1", assignedTo: null });
    await processHandoffSla(new Date("2026-12-11T12:00:00Z"));
    expect(m.memberFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: "org-a", departmentId: "dep-1" }) }));
    expect(m.push).toHaveBeenCalledWith(["m1"], expect.anything());
  });

  it("config sem slaAlert (opção desligada): nada é reservado nem enviado", async () => {
    m.stateFindMany.mockResolvedValueOnce([dueRow]);
    m.agentFindFirst.mockResolvedValueOnce({ simpleConfig: { name: "Agente", tone: "cordial", handoff: { defaultDestination: { type: "department" } } }, active: true });
    await processHandoffSla(new Date("2026-12-11T12:00:00Z"));
    expect(m.push).not.toHaveBeenCalled();
    expect(m.updateMany).toHaveBeenCalledWith({ where: { id: "s1", handoffSlaAlertedAt: null }, data: { handoffSlaDueAt: null } });
  });
});
