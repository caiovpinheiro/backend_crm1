import { beforeEach, describe, expect, it, vi } from "vitest";

/** Armar o prazo no estado da conversa: só quando pedido, e uma vez por conversa. */

const m = vi.hoisted(() => ({
  findUnique: vi.fn(),
  update: vi.fn(async (a: { data: Record<string, unknown> }) => a.data),
  create: vi.fn(async (a: { data: Record<string, unknown> }) => a.data),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { aISimpleConversationState: { findUnique: m.findUnique, update: m.update, create: m.create } },
}));

import { upsertV2ConversationState } from "../state";

const base = { organizationId: "org-1", conversationId: "c1", agentId: "ag1", owner: "pessoa" as const };

describe("estado da conversa × prazo da transferência", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sem pedido de prazo (padrão): as colunas nem entram na gravação", async () => {
    m.findUnique.mockResolvedValue(null);
    await upsertV2ConversationState(base);
    const data = m.create.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("handoffAt");
    expect(data).not.toHaveProperty("handoffSlaDueAt");
  });

  it("com pedido: arma horário da transferência e vencimento em N minutos", async () => {
    m.findUnique.mockResolvedValue(null);
    const before = Date.now();
    await upsertV2ConversationState({ ...base, handoffSla: { minutes: 20 } });
    const data = m.create.mock.calls[0][0].data as { handoffAt: Date; handoffSlaDueAt: Date };
    expect(data.handoffAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(data.handoffSlaDueAt.getTime() - data.handoffAt.getTime()).toBe(20 * 60_000);
  });

  it("depois de reservado/avisado, nova transferência não rearma (uma vez por conversa)", async () => {
    const due = new Date("2026-12-11T10:00:00Z");
    m.findUnique.mockResolvedValue({ id: "st1", handoffSlaDueAt: due, handoffSlaAlertedAt: new Date("2026-12-11T10:01:00Z") });
    await upsertV2ConversationState({ ...base, handoffSla: { minutes: 20 } });
    expect((m.update.mock.calls[0][0].data as { handoffSlaDueAt: Date }).handoffSlaDueAt).toEqual(due);
  });

  it("transferência nova ainda sem aviso: rearma com o novo prazo", async () => {
    m.findUnique.mockResolvedValue({ id: "st1", handoffSlaDueAt: new Date("2026-12-11T10:00:00Z"), handoffSlaAlertedAt: null });
    await upsertV2ConversationState({ ...base, handoffSla: { minutes: 5 } });
    const data = m.update.mock.calls[0][0].data as { handoffAt: Date; handoffSlaDueAt: Date };
    expect(data.handoffSlaDueAt.getTime() - data.handoffAt.getTime()).toBe(5 * 60_000);
  });
});
