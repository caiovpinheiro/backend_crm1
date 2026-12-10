import { beforeEach, describe, expect, it, vi } from "vitest";

// Sem mockar isAssigneeCurrentlyEligible: passa pela elegibilidade real.
const mocks = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
  department: { findFirst: vi.fn() },
  distributionResponsible: { findMany: vi.fn(), findFirst: vi.fn() },
  agentStatus: { findFirst: vi.fn() },
  getDistributionResponsibles: vi.fn(),
  isDistributionEnabled: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks }));
vi.mock("@/services/distribution/responsibles", () => ({ getDistributionResponsibles: mocks.getDistributionResponsibles }));
vi.mock("@/services/distribution/enabled", () => ({ isDistributionEnabled: mocks.isDistributionEnabled }));
vi.mock("../handoff", () => ({ isRuleMemberAvailable: vi.fn() }));

import { defaultReadinessDeps, checkDestinationReadiness } from "../handoff-readiness";

const view = (over: Record<string, unknown> = {}) => ({
  userId: "u1", eligible: false, blockedReasons: ["QUEUE_LIMIT_REACHED"], departments: [], ...over,
});

describe("destino pessoa e recorte por leads: pessoa sem cadastro não é julgada pela fila", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.findUnique.mockResolvedValue({ id: "u1", type: "HUMAN" });
    mocks.user.findFirst.mockResolvedValue({ id: "u1" });
    mocks.distributionResponsible.findFirst.mockResolvedValue(null);
    mocks.agentStatus.findFirst.mockResolvedValue({ status: "OFFLINE" });
  });
  const user = async (treat = false) =>
    checkDestinationReadiness({ type: "user", id: "u1" }, { conversationId: "c", requireOnline: true, treatFullQueueAsUnavailable: treat }, await defaultReadinessDeps("org-1"));

  it("sem cadastro, online (só 'fila cheia' do padrão): pronto", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view()]);
    expect(await user()).toEqual({ ready: true, reason: "ready" });
  });

  it("sem cadastro e sem registro de presença: pronto (destino pessoa e recorte por leads)", async () => {
    mocks.agentStatus.findFirst.mockResolvedValue(null);
    mocks.getDistributionResponsibles.mockResolvedValue([view({ blockedReasons: ["QUEUE_LIMIT_REACHED", "OFFLINE"] })]);
    expect(await user()).toEqual({ ready: true, reason: "ready" });
    mocks.department.findFirst.mockResolvedValue({ id: "dep-1" });
    const deps = await defaultReadinessDeps("org-1");
    deps.scopeMembers = async () => ["u1"];
    const r = await checkDestinationReadiness({ type: "department", id: "dep-1" }, { conversationId: "c", requireOnline: true, scope: { roleIds: [], userIds: ["u1"] } }, deps);
    expect(r).toEqual({ ready: true, reason: "ready" });
  });

  it("sem cadastro, sem presença, mas fora do expediente: continua bloqueada", async () => {
    mocks.agentStatus.findFirst.mockResolvedValue(null);
    mocks.getDistributionResponsibles.mockResolvedValue([view({ blockedReasons: ["QUEUE_LIMIT_REACHED", "OFFLINE", "OUTSIDE_WORKING_HOURS"] })]);
    expect((await user()).ready).toBe(false);
  });

  it("sem cadastro e offline explícito: continua sem quem atenda", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view({ blockedReasons: ["QUEUE_LIMIT_REACHED", "OFFLINE"] })]);
    expect((await user()).reason).toBe("no_one_online");
  });

  it.each(["PRE_LUNCH", "PRE_END"])("sem cadastro, online, dentro do expediente: %s do padrão da Distribuição não bloqueia", async (motivo) => {
    mocks.getDistributionResponsibles.mockResolvedValue([view({ blockedReasons: [motivo, "QUEUE_LIMIT_REACHED"] })]);
    expect(await user()).toEqual({ ready: true, reason: "ready" });
    expect(await user(true)).toEqual({ ready: true, reason: "ready" });
  });

  it.each(["PRE_LUNCH", "PRE_END"])("com cadastro: %s continua bloqueando", async (motivo) => {
    mocks.distributionResponsible.findFirst.mockResolvedValue({ userId: "u1" });
    mocks.getDistributionResponsibles.mockResolvedValue([view({ blockedReasons: [motivo] })]);
    expect((await user()).ready).toBe(false);
  });

  it("sem cadastro, PRE_END e fora do expediente: continua bloqueada", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view({ blockedReasons: ["PRE_END", "OUTSIDE_WORKING_HOURS"] })]);
    expect((await user()).ready).toBe(false);
  });

  it("com cadastro e fila cheia: pronto por padrão; sem quem atenda só com a opção ligada", async () => {
    mocks.distributionResponsible.findFirst.mockResolvedValue({ userId: "u1" });
    mocks.getDistributionResponsibles.mockResolvedValue([view()]);
    expect((await user()).ready).toBe(true);
    expect((await user(true)).ready).toBe(false);
  });

  it("recorte por leads: participante sem cadastro e online é pronto", async () => {
    mocks.getDistributionResponsibles.mockResolvedValue([view()]);
    mocks.department.findFirst.mockResolvedValue({ id: "dep-1" });
    const deps = await defaultReadinessDeps("org-1");
    deps.scopeMembers = async () => ["u1"];
    const r = await checkDestinationReadiness({ type: "department", id: "dep-1" }, { conversationId: "c", requireOnline: true, scope: { roleIds: [], userIds: ["u1"] } }, deps);
    expect(r).toEqual({ ready: true, reason: "ready" });
  });
});
