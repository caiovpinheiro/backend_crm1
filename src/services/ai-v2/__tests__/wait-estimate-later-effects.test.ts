import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ updateMany: vi.fn(), tabulate: vi.fn() }));

vi.mock("@/lib/prisma", () => ({ prisma: { distributionPending: { updateMany: mocks.updateMany } } }));
vi.mock("@/services/ai/tabulation-classify", () => ({ applyConversationTabulation: mocks.tabulate }));

import { runLaterEffects } from "../wait-estimate";

const base = { action: "close" as const, organizationId: "org-1", conversationId: "conv-1", contactId: "ct-1", agentUserId: "u-1" };

describe("runLaterEffects (encerrar)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.updateMany.mockResolvedValue({ count: 1 });
  });

  it("tabulação aplicada: cancela a pendência da distribuição", async () => {
    mocks.tabulate.mockResolvedValue({ ok: true });
    const r = await runLaterEffects({ ...base, tabulationId: "tab-1" });
    expect(r.tabulated).toBe(true);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { organizationId: "org-1", conversationId: "conv-1", status: "PENDING" },
      data: { status: "CANCELLED" },
    });
  });

  it("tabulação falha (ok:false): não cancela a pendência", async () => {
    mocks.tabulate.mockResolvedValue({ ok: false, error: "Conversa já tabulada" });
    const r = await runLaterEffects({ ...base, tabulationId: "tab-1" });
    expect(r.tabulated).toBe(false);
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("tabulação lança erro: devolve erro e não cancela", async () => {
    mocks.tabulate.mockRejectedValue(new Error("falhou"));
    const r = await runLaterEffects({ ...base, tabulationId: "tab-1" });
    expect(r.error).toBe("falhou");
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it("sem tabulação configurada: não cancela", async () => {
    const r = await runLaterEffects(base);
    expect(r.tabulated).toBe(false);
    expect(mocks.tabulate).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
});
