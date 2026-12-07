import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
vi.mock("@/lib/prisma", () => ({ prisma: { message: { findFirst: (...a: unknown[]) => findFirst(...a) } } }));

import {
  webhookUsesLastInboundMessage,
  withLastInboundMessage,
} from "@/services/automation-last-inbound-message";

beforeEach(() => findFirst.mockReset());

describe("webhookUsesLastInboundMessage", () => {
  it("detecta o token no body", () => {
    expect(webhookUsesLastInboundMessage({ body: '{"msg":"{{conversation.lastInboundMessage}}"}' })).toBe(true);
    expect(webhookUsesLastInboundMessage({ body: '{"id":"{{conversation.id}}"}' })).toBe(false);
  });
});

describe("withLastInboundMessage", () => {
  it("busca a última recebida (não privada) da conversa do snapshot", async () => {
    findFirst.mockResolvedValue({ content: "Oi tudo bem?" });
    const root: Record<string, unknown> = { conversation: { id: "c1", status: "OPEN" } };
    await withLastInboundMessage(root, "ct1");
    expect(findFirst.mock.calls[0][0].where).toEqual({ conversationId: "c1", direction: "in", isPrivate: false });
    expect(findFirst.mock.calls[0][0].orderBy).toEqual({ createdAt: "desc" });
    expect(root.conversation).toEqual({ id: "c1", status: "OPEN", lastInboundMessage: "Oi tudo bem?" });
  });

  it("sem conversa no snapshot, procura nas conversas do contato", async () => {
    findFirst.mockResolvedValue({ content: "Olá" });
    const root: Record<string, unknown> = { conversation: null };
    await withLastInboundMessage(root, "ct1");
    expect(findFirst.mock.calls[0][0].where).toEqual({
      conversation: { contactId: "ct1" },
      direction: "in",
      isPrivate: false,
    });
    expect(root.conversation).toEqual({ lastInboundMessage: "Olá" });
  });

  it("sem mensagem → string vazia; sem contato nem conversa → não consulta", async () => {
    findFirst.mockResolvedValue(null);
    const root: Record<string, unknown> = { conversation: { id: "c1" } };
    await withLastInboundMessage(root, null);
    expect(root.conversation).toEqual({ id: "c1", lastInboundMessage: "" });

    findFirst.mockReset();
    const empty: Record<string, unknown> = { conversation: null };
    await withLastInboundMessage(empty, null);
    expect(findFirst).not.toHaveBeenCalled();
    expect(empty.conversation).toEqual({ lastInboundMessage: "" });
  });
});
