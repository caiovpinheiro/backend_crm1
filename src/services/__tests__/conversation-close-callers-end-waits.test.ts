/**
 * Os encerramentos que não passam por `updateConversationStatusInDb`
 * (ticket de disparo sem resposta, ticket só com "ok", freio de rajada) chamam
 * o hook da política `end` (#422). Com `consume`/`release` a saída é a de
 * hoje: só a soltura legada nos dois primeiros e nada no freio de rajada.
 */
import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  delete process.env.REDIS_URL;
  process.env.CRM_SKIP_BACKGROUND_SERVERS = "1";
  return {
    conversation: { findUnique: vi.fn(), update: vi.fn(), findFirst: vi.fn() },
    prismaBase: {
      channel: { findMany: vi.fn() },
      conversation: { findMany: vi.fn(), updateMany: vi.fn() },
      message: { findFirst: vi.fn() },
    },
    endWaits: vi.fn(),
    release: vi.fn(),
  };
});

vi.mock("@/lib/logger", () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { conversation: h.conversation } }));
vi.mock("@/lib/prisma-base", () => ({ prismaBase: h.prismaBase }));
vi.mock("@/lib/prisma-helpers", () => ({ withOrgFromCtx: (d: unknown) => d }));
vi.mock("@/services/activity-log", () => ({ logEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/services/automation-triggers", () => ({ emitConversationCreated: vi.fn() }));
vi.mock("@/services/automation-context", () => ({ releaseOtherAutomationContexts: h.release }));
vi.mock("@/services/conversations", () => ({ endAutomationWaitsOnClose: h.endWaits }));
vi.mock("@/services/automation-closing-protocol", () => ({ isClosingProtocolEnabled: async () => true }));
vi.mock("@/lib/realtime-events", () => ({
  publishConversationUpdated: vi.fn(),
  publishConversationTimelineUpdated: vi.fn(),
}));
vi.mock("@/lib/cache/keys", () => ({ invalidateInboxTabCounts: vi.fn() }));
vi.mock("@/services/ai/inbound-debounce", () => ({ cancelAiReplyDebounce: vi.fn() }));
vi.mock("@/lib/webhook-context", () => ({
  withSystemContext: (_org: string, fn: () => unknown) => fn(),
}));
vi.mock("@/services/ai/agent-key", () => ({ tryGetAgentApiKey: vi.fn() }));
vi.mock("@/services/ai/provider", () => ({ DEFAULT_CHAT_MODEL: "x", generateWithTools: vi.fn() }));

import { haltInboundBurst } from "@/services/ai/halt-inbound-burst";
import { maybeResolveIdleReopenTicket } from "@/services/ai/idle-inbound";
import { maybeResolveUnansweredOutboundTicket } from "@/services/whatsapp-conversation";

const CLOSED_AT = new Date("2026-12-10T10:30:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  h.endWaits.mockResolvedValue({ ended: 0, kept: 0 });
  h.release.mockResolvedValue(0);
});

describe("ticket de disparo sem resposta (maybeResolveUnansweredOutboundTicket)", () => {
  it("chama o hook (closedBy rule) e mantém a soltura legada, que pula o que o hook trata", async () => {
    h.conversation.findUnique.mockResolvedValue({ status: "OPEN", lastInboundAt: null, hasHumanReply: false });
    h.conversation.update.mockResolvedValue({ contactId: "contact-1", organizationId: "org-a", closedAt: CLOSED_AT });
    expect(await maybeResolveUnansweredOutboundTicket("conv-1")).toBe(true);
    expect(h.endWaits).toHaveBeenCalledWith({
      organizationId: "org-a",
      conversationId: "conv-1",
      contactId: "contact-1",
      closedAt: CLOSED_AT,
      closedBy: "rule",
    });
    expect(h.release).toHaveBeenCalledWith({
      contactId: "contact-1",
      conversationId: "conv-1",
      skipEndPolicy: true,
    });
  });

  it("ticket com inbound não fecha nem chama o hook", async () => {
    h.conversation.findUnique.mockResolvedValue({ status: "OPEN", lastInboundAt: new Date(), hasHumanReply: false });
    expect(await maybeResolveUnansweredOutboundTicket("conv-1")).toBe(false);
    expect(h.endWaits).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });
});

describe("ticket novo só com 'ok' (maybeResolveIdleReopenTicket)", () => {
  it("chama o hook (closedBy rule) e mantém a soltura legada", async () => {
    h.conversation.findUnique.mockResolvedValue({
      id: "conv-2",
      status: "OPEN",
      channelId: "ch-1",
      assignedToId: null,
      organizationId: "org-a",
      externalId: null,
    });
    h.conversation.findFirst.mockResolvedValue({ id: "conv-old" });
    h.conversation.update.mockResolvedValue({});
    const ok = await maybeResolveIdleReopenTicket({
      conversationId: "conv-2",
      contactId: "contact-1",
      content: "ok",
      messageType: "text",
    });
    expect(ok).toBe(true);
    expect(h.endWaits).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-a",
        conversationId: "conv-2",
        contactId: "contact-1",
        closedBy: "rule",
      }),
    );
    expect(h.release).toHaveBeenCalledWith({
      contactId: "contact-1",
      conversationId: "conv-2",
      skipEndPolicy: true,
    });
  });
});

describe("freio de rajada (haltInboundBurst)", () => {
  beforeEach(() => {
    h.prismaBase.channel.findMany.mockResolvedValue([
      { id: "ch-1", name: "Canal", status: "ACTIVE", organizationId: "org-a" },
    ]);
    h.prismaBase.conversation.findMany.mockResolvedValue([
      { id: "c1", number: 1, organizationId: "org-a", contactId: "contact-1", contact: { name: null } },
      { id: "c2", number: 2, organizationId: "org-a", contactId: "contact-2", contact: { name: null } },
    ]);
    h.prismaBase.message.findFirst.mockResolvedValue({ content: "já pedi para a equipe" });
  });

  it("apply: chama o hook por conversa encerrada (closedBy rule) com o closedAt gravado", async () => {
    h.prismaBase.conversation.updateMany.mockResolvedValue({ count: 2 });
    const out = await haltInboundBurst({ apply: true });
    expect(out.resolved).toBe(2);
    expect(h.endWaits).toHaveBeenCalledTimes(2);
    const writtenAt = (h.prismaBase.conversation.updateMany.mock.calls[0]![0] as { data: { closedAt: Date } }).data.closedAt;
    expect(h.endWaits).toHaveBeenCalledWith({
      organizationId: "org-a",
      conversationId: "c1",
      contactId: "contact-1",
      closedAt: writtenAt,
      closedBy: "rule",
    });
  });

  it("simulação (apply false): nada é encerrado, o hook não roda", async () => {
    await haltInboundBurst({ apply: false });
    expect(h.endWaits).not.toHaveBeenCalled();
  });

  it("nada encerrado no banco: o hook não roda", async () => {
    h.prismaBase.conversation.updateMany.mockResolvedValue({ count: 0 });
    await haltInboundBurst({ apply: true });
    expect(h.endWaits).not.toHaveBeenCalled();
  });
});

describe("chamadores que passam quem encerra (guarda estática)", () => {
  const src = (p: string) => readFileSync(p, "utf8");

  it("finish_conversation passa closedBy automation e a automação que encerra; a soltura legada pula `end`", () => {
    const s = src("src/services/automation-executor.ts");
    expect(s).toMatch(/closedBy: "automation",\s+closingAutomationId: rt\.automationId/);
    expect(s).toMatch(/exceptAutomationId: rt\.automationId,\s+skipEndPolicy: true/);
  });

  it("encerramento por pessoa e pela IA passam closedBy", () => {
    expect(src("src/app/api/conversations/[id]/actions/route.ts")).toMatch(/closedBy: "human"/);
    expect(src("src/services/ai/tabulation-classify.ts")).toMatch(/closedBy: "ai"/);
  });

  it("espera armada grava __armedAt em persistPausedContext", () => {
    expect(src("src/services/automation-executor.ts")).toMatch(/const vars = markArmedAt\(\s+markPausedTtl\(/);
  });
});
