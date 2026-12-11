import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Enfileiramento dentro de escopo proativo carimba `proactive` no payload
 * das três filas de envio (E0.1); fora do escopo, o payload fica igual.
 */
const h = vi.hoisted(() => {
  process.env.REDIS_URL = "redis://127.0.0.1:6379";
  return { added: [] as Array<{ name: string; data: Record<string, unknown> }> };
});

vi.mock("ioredis", () => ({ default: class Redis {} }));
vi.mock("bullmq", () => ({
  Queue: class {
    async add(name: string, data: Record<string, unknown>) {
      h.added.push({ name, data });
      return { id: `j-${h.added.length}`, data };
    }
    async getJob() {
      return null;
    }
  },
  DelayedError: class extends Error {},
}));
vi.mock("@/lib/logger", () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { enqueueBaileysOutbound, enqueueMetaAttach, enqueueMetaOutbound } from "./queue";
import { withOutboundGuardScope } from "./outbound-guard-scope";
import { withProactiveSendScope } from "./proactive-send-guard";
import { runWithContext } from "./request-context";

const inOrg = <T>(fn: () => Promise<T>) =>
  runWithContext({ organizationId: "org-1", userId: "system", isSuperAdmin: false }, fn) as Promise<T>;

const baileys = { channelId: "ch-1", to: "5511999999999", content: "oi", messageType: "text", messageId: "m-1" };
const outbound = { conversationId: "c-1", messageId: "m-2", organizationId: "org-1", contactId: "ct-1", content: "oi" };
const attach = { conversationId: "c-1", messageId: "m-3", organizationId: "org-1", originalName: "a.pdf", mime: "application/pdf", caption: "" };

describe("carimbo proativo no enfileiramento", () => {
  beforeEach(() => {
    h.added.length = 0;
  });

  it("fora de escopo (reativo/humano): sem carimbo", async () => {
    await inOrg(async () => {
      await enqueueBaileysOutbound(baileys);
      await enqueueMetaOutbound(outbound);
      await enqueueMetaAttach(attach);
    });
    expect(h.added.map((a) => a.data.proactive)).toEqual([undefined, undefined, undefined]);
    // Todo job novo leva a versão: ausência identifica produtor anterior ao deploy.
    expect(h.added.map((a) => a.data.guardVersion)).toEqual([1, 1, 1]);
  });

  it("dentro do escopo: as três filas levam origem e org", async () => {
    await inOrg(() =>
      withProactiveSendScope("automation", async () => {
        await enqueueBaileysOutbound(baileys);
        await enqueueMetaOutbound(outbound);
        await enqueueMetaAttach(attach);
      }),
    );
    for (const a of h.added) {
      expect(a.data.proactive).toEqual({ origin: "automation", organizationId: "org-1" });
    }
  });

  it("carimba outboundOrigin e outboundSender de ponta a ponta (enqueue -> payload)", async () => {
    await inOrg(() =>
      withOutboundGuardScope({ sender: "nonhuman", origin: "ai" }, async () => {
        await enqueueBaileysOutbound(baileys);
        await enqueueMetaOutbound(outbound);
        await enqueueMetaAttach(attach);
      }),
    );
    for (const a of h.added) {
      expect(a.data.outboundOrigin).toBe("ai");
      expect(a.data.outboundSender).toBe("nonhuman");
    }
  });

  it("escopo proativo interno vence a origem declarada herdada no carimbo", async () => {
    await inOrg(() =>
      withOutboundGuardScope({ sender: "nonhuman", origin: "campaign" }, () =>
        withProactiveSendScope("inactivity", () => enqueueBaileysOutbound(baileys)),
      ),
    );
    expect(h.added[0].data.outboundOrigin).toBe("inactivity");
  });
});
