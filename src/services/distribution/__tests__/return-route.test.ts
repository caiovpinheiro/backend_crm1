/**
 * Rota humana do retorno após encerramento: por org, sem vazar de uma para outra.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  orgs: {} as Record<string, { mode: string; enabled: boolean; widget: boolean }>,
  current: "" as string,
  skips: [] as unknown[],
  failRead: false,
}));

vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: async (org: string, fn: () => Promise<unknown>) => {
    if (state.failRead) throw new Error("db");
    const prev = state.current;
    state.current = org;
    try {
      return await fn();
    } finally {
      state.current = prev;
    }
  },
}));
vi.mock("@/services/distribution/mode", () => ({ getOrgDistributionModeFresh: async () => state.orgs[state.current].mode }));
vi.mock("@/services/distribution/enabled", () => ({ isDistributionEnabled: async () => state.orgs[state.current].enabled }));
vi.mock("@/services/organization-widgets", () => ({ hasOrganizationWidget: async () => state.orgs[state.current].widget }));
vi.mock("@/services/ai-v2/inbound-skip", () => ({ recordAiInboundSkip: (i: unknown) => state.skips.push(i) }));

import { orgHasHumanRoute, POST_CLOSE_RETURN_UNROUTED, recordPostCloseReturnUnrouted } from "../return-route";

describe("orgHasHumanRoute", () => {
  beforeEach(() => {
    state.failRead = false;
    state.skips.length = 0;
    state.orgs = {
      ok: { mode: "smart", enabled: true, widget: true },
      off: { mode: "smart", enabled: false, widget: true },
      leads: { mode: "leads", enabled: true, widget: true },
      nowidget: { mode: "smart", enabled: true, widget: false },
    };
  });

  it("distribuição ligada com widget no modo inteligente: há rota humana", async () => {
    expect(await orgHasHumanRoute("ok")).toBe(true);
  });

  it.each(["off", "leads", "nowidget"])("org %s: sem rota humana", async (org) => {
    expect(await orgHasHumanRoute(org)).toBe(false);
  });

  it("cross-org: cada org lê o próprio estado", async () => {
    const out = [await orgHasHumanRoute("off"), await orgHasHumanRoute("ok"), await orgHasHumanRoute("leads")];
    expect(out).toEqual([false, true, false]);
  });

  it("erro de leitura: segue como equipe (comportamento atual)", async () => {
    state.failRead = true;
    expect(await orgHasHumanRoute("off")).toBe(true);
  });

  it("registra o skip auditável post_close_return_unrouted", () => {
    recordPostCloseReturnUnrouted({
      organizationId: "ok",
      conversationId: "c1",
      contactId: "ct1",
      outcome: "queued",
      cause: "auto_on_inbound_off",
      previousConversationId: "c0",
    });
    expect(state.skips).toEqual([
      expect.objectContaining({
        organizationId: "ok",
        conversationId: "c1",
        reason: POST_CLOSE_RETURN_UNROUTED,
        detail: { outcome: "queued", cause: "auto_on_inbound_off", previousConversationId: "c0" },
      }),
    ]);
    expect(POST_CLOSE_RETURN_UNROUTED).toBe("post_close_return_unrouted");
  });
});
