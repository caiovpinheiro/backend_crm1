/**
 * Etapa 2.1 — suspensão efetiva: filas, envios automáticos e cache do status.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  status: new Map<string, string>(),
  reads: 0,
  fail: false,
}));

vi.mock("@/lib/prisma-base", () => ({
  prismaBase: {
    organization: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        h.reads += 1;
        if (h.fail) throw new Error("db fora");
        return h.status.has(where.id) ? { status: h.status.get(where.id) } : null;
      },
    },
  },
}));

import {
  guardOrgJob,
  invalidateOrgStatus,
  isOrgBlocked,
  resetOrgStatusCacheForTests,
} from "@/lib/platform/org-status";

beforeEach(() => {
  h.status.clear();
  h.reads = 0;
  h.fail = false;
  resetOrgStatusCacheForTests();
  h.status.set("ativa", "ACTIVE");
  h.status.set("suspensa", "SUSPENDED");
  h.status.set("arquivada", "ARCHIVED");
});

describe("isOrgBlocked", () => {
  it("SUSPENDED e ARCHIVED bloqueiam; ACTIVE, inexistente e vazio não", async () => {
    expect(await isOrgBlocked("suspensa")).toBe(true);
    expect(await isOrgBlocked("arquivada")).toBe(true);
    expect(await isOrgBlocked("ativa")).toBe(false);
    expect(await isOrgBlocked("sumiu")).toBe(false);
    expect(await isOrgBlocked(null)).toBe(false);
  });

  it("usa cache; invalidar relê na hora", async () => {
    await isOrgBlocked("ativa");
    await isOrgBlocked("ativa");
    expect(h.reads).toBe(1);
    h.status.set("ativa", "SUSPENDED");
    expect(await isOrgBlocked("ativa")).toBe(false);
    invalidateOrgStatus("ativa");
    expect(await isOrgBlocked("ativa")).toBe(true);
  });

  it("banco fora: libera (fail-open)", async () => {
    h.fail = true;
    expect(await isOrgBlocked("suspensa")).toBe(false);
  });
});

describe("guardOrgJob", () => {
  it("job de empresa suspensa não roda e chama onBlocked; ativa roda", async () => {
    const processor = vi.fn(async () => "ok");
    const onBlocked = vi.fn(async () => undefined);
    const guarded = guardOrgJob("fila", processor, onBlocked);
    expect(await guarded({ id: "1", data: { organizationId: "suspensa" } } as never)).toBeUndefined();
    expect(processor).not.toHaveBeenCalled();
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(await guarded({ id: "2", data: { organizationId: "ativa" } } as never)).toBe("ok");
    expect(await guarded({ id: "3", data: {} } as never)).toBe("ok");
  });
});

describe("trava de saída", () => {
  it("envio automático de empresa suspensa é recusado; humano passa", async () => {
    const { reserveOutbound, isOutboundGuardBlockedError, withOutboundGuardScope } = await import("@/lib/outbound-guard");
    const fp = { recipient: "5511999990000", hash: "h".repeat(64) };
    await expect(
      withOutboundGuardScope({ sender: "nonhuman" }, () =>
        reserveOutbound({ point: "meta", channelKey: "pn", fingerprint: fp, organizationId: "suspensa" }),
      ),
    ).rejects.toSatisfy((e: unknown) => isOutboundGuardBlockedError(e) && (e as { reason: string }).reason === "org_suspended");
    await expect(
      withOutboundGuardScope({ sender: "human" }, () =>
        reserveOutbound({ point: "meta", channelKey: "pn", fingerprint: fp, organizationId: "suspensa" }),
      ),
    ).resolves.toBeDefined();
  });
});

describe("fila de envio (Meta/Baileys)", () => {
  it("empresa suspensa: provedor não é chamado e a bolha é marcada", async () => {
    const { runProactiveAwareJob } = await import("@/lib/proactive-send-queue");
    const send = vi.fn(async () => "enviado");
    const onOrgSuspended = vi.fn(async () => undefined);
    const out = await runProactiveAwareJob(
      { id: "j1", data: {}, opts: {} } as never,
      undefined,
      { queue: "meta-outbound", payload: {}, resolveOrganizationId: async () => "suspensa", onOrgSuspended },
      send,
    );
    expect(out).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(onOrgSuspended).toHaveBeenCalledTimes(1);
  });
});
