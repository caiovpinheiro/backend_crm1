/**
 * Job `stuck-inbound`: ordem e falha iguais ao principal.
 * Se a distribuição falha, o job rejeita antes de qualquer rede (silêncio da IA
 * e da automação). No sucesso, rede da IA e depois a soltura da automação.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const distributeStuckInbound = vi.fn();
const releaseSilentAiConversations = vi.fn();
const releaseSilentAutomationConversations = vi.fn();

vi.mock("@/services/ai/stuck-inbound-distribution", () => ({
  distributeStuckInbound: (...a: unknown[]) => distributeStuckInbound(...a),
}));
vi.mock("@/services/ai/silence-safety-net", () => ({
  releaseSilentAiConversations: (...a: unknown[]) => releaseSilentAiConversations(...a),
}));
vi.mock("@/services/automation-silent-release", () => ({
  releaseSilentAutomationConversations: (...a: unknown[]) => releaseSilentAutomationConversations(...a),
}));

import { processDistributionStuckInboundJob } from "../stuck-inbound.job";

describe("processDistributionStuckInboundJob", () => {
  beforeEach(() => {
    calls.length = 0;
    vi.clearAllMocks();
    distributeStuckInbound.mockImplementation(async () => {
      calls.push("distribute");
      return { candidates: 1, distributed: 1, queued: 0, failed: 0 };
    });
    releaseSilentAiConversations.mockImplementation(async () => {
      calls.push("ai-net");
      return { released: 0, failed: 0 };
    });
    releaseSilentAutomationConversations.mockImplementation(async () => {
      calls.push("automation-net");
      return { orgs: 0, released: 0, skipped: 0, failed: 0 };
    });
  });

  it("distribuição lança: rejeita e nenhuma rede é chamada (igual ao principal)", async () => {
    distributeStuckInbound.mockRejectedValueOnce(new Error("falha na distribuição"));
    await expect(processDistributionStuckInboundJob({})).rejects.toThrow("falha na distribuição");
    expect(releaseSilentAiConversations).not.toHaveBeenCalled();
    expect(releaseSilentAutomationConversations).not.toHaveBeenCalled();
  });

  it("sucesso: distribui, rede da IA, depois soltura da automação", async () => {
    await processDistributionStuckInboundJob({ organizationId: "org1" });
    expect(calls).toEqual(["distribute", "ai-net", "automation-net"]);
    expect(releaseSilentAutomationConversations).toHaveBeenCalledWith({ apply: true, organizationId: "org1" });
  });

  it("falha da soltura da automação não derruba o job", async () => {
    releaseSilentAutomationConversations.mockRejectedValueOnce(new Error("x"));
    await expect(processDistributionStuckInboundJob({})).resolves.toBeUndefined();
  });
});
