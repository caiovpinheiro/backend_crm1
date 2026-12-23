import { beforeEach, describe, expect, it, vi } from "vitest";

/** "Responder enquanto espera": no fim do turno a conversa volta à fila só se ainda for do agente que a pegou. */
const h = vi.hoisted(() => ({ conv: { closedAt: null as Date | null, assignedToId: null as string | null }, released: 0, owner: 0 }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversation: { findUnique: async () => h.conv, updateMany: async () => { h.released++; return { count: 1 }; } },
    aISimpleConversationState: { updateMany: async () => { h.owner++; return { count: 1 }; } },
  },
}));
import { returnQueuedConversationAfterTurn } from "../engine";

describe("returnQueuedConversationAfterTurn", () => {
  beforeEach(() => { h.released = 0; h.owner = 0; h.conv = { closedAt: null, assignedToId: "ia-1" }; });
  it("ainda com o agente que pegou: volta para a fila", async () => {
    await returnQueuedConversationAfterTurn("c", "ia-1");
    expect([h.released, h.owner]).toEqual([1, 1]);
  });
  it("entregue a outro agente durante o turno: não desfaz a entrega", async () => {
    h.conv.assignedToId = "ia-2";
    await returnQueuedConversationAfterTurn("c", "ia-1");
    expect([h.released, h.owner]).toEqual([0, 0]);
  });
});
