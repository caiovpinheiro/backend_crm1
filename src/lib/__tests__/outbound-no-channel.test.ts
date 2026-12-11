import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ logAudit: vi.fn(async (_input: Record<string, unknown>) => undefined) }));
vi.mock("@/lib/audit/log", () => ({ logAudit: h.logAudit }));

import { recordNoOrgChannel, recordNoOrgChannelOnce } from "@/lib/outbound-no-channel";

beforeEach(() => vi.clearAllMocks());

describe("recordNoOrgChannel", () => {
  it("org null/undefined não vai explícita (logAudit usa a org do contexto)", async () => {
    await recordNoOrgChannel({ organizationId: null, source: "x" });
    await recordNoOrgChannel({ source: "x" });
    for (const c of h.logAudit.mock.calls) {
      expect("organizationId" in c[0]).toBe(false);
    }
  });

  it("org informada é gravada", async () => {
    await recordNoOrgChannel({ organizationId: "org-1", source: "x" });
    expect(h.logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-1", action: "no_org_channel" }),
    );
  });
});

describe("recordNoOrgChannelOnce", () => {
  it("uma linha por chave, mesmo com N destinatários", async () => {
    for (let i = 0; i < 50; i++) {
      const msg = await recordNoOrgChannelOnce("campaign:c1", { organizationId: "org-1", source: "campaign" });
      expect(msg).toContain("no_org_channel");
    }
    expect(h.logAudit).toHaveBeenCalledTimes(1);
    await recordNoOrgChannelOnce("campaign:c2", { organizationId: "org-1", source: "campaign" });
    expect(h.logAudit).toHaveBeenCalledTimes(2);
  });
});
